// src/routes/v1/images.ts
// OpenAI-compatible POST /v1/images/generations
//
// Provider support (same routing primitives as chat completions —
// findProviderForModel resolves aliases and failover order, the circuit
// breaker gates unhealthy providers):
//   - openai (and any OpenAI-compatible upstream): direct passthrough to
//     `${baseUrl}/images/generations` — mirrors the chat direct-passthrough
//     pattern (low CPU, no AI SDK overhead).
//   - google_ai_studio / vertex_ai: native Gemini image generation
//     (`:generateContent` with `responseModalities`), mapped back to the
//     OpenAI images response shape.
//   - anthropic (and any other type): no image API — skipped during failover
//     WITHOUT counting against the circuit breaker (a static capability gap,
//     not a health problem).
//
// Image generation is non-streaming by nature — no SSE path here.

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env } from '../../types.js';
import type { ProviderMatch } from '../../router.js';
import { findProviderForModel } from '../../router.js';
import { getVertexAccessToken, getVertexServiceTierHeaders, isVertexApiKeyMode } from '../../google-auth.js';
import { recordUsage } from '../../usage.js';
import { getFailoverEnabled } from '../../config.js';
import { getClientKeyName } from '../../middleware/auth.js';
import { isProviderAllowed, recordFailure as recordCBFailure, recordSuccess as recordCBSuccess } from '../../circuit-breaker.js';
import {
	toJsonErrorBody,
	buildErrorHeaders,
	toProxySafeErrorStatus,
	extractUpstreamErrorMessage,
	errorTypeForStatus,
} from '../../upstream-errors.js';
import { getClientIp, anySignal } from '../../request-util.js';
import { normalizeOpenAIBaseUrl } from './upstream-util.js';

export const v1ImageRoutes = new Hono<{ Bindings: Env }>();

/** Maximum request body size: 5 MB (same as chat completions). */
const MAX_BODY_SIZE = 5_242_880;

/** 4xx codes that indicate a client-side problem — switching providers won't help. */
const FATAL_4XX = new Set([400, 401, 403]);

/** Provider types that can serve image generation. Others are skipped in failover. */
const IMAGE_CAPABLE_TYPES = new Set(['openai', 'google_ai_studio', 'vertex_ai']);

/** Upstream connect + generation timeout (image models are slower than chat). */
const UPSTREAM_TIMEOUT_MS = 180_000;

/**
 * An upstream provider answered with a non-2xx status. Carries the status and
 * raw body so the failover loop can apply the same fatal-4xx / retry policy as
 * chat completions and record the failure at a single choke point.
 */
class UpstreamHttpError extends Error {
	constructor(
		readonly status: number,
		readonly body: string,
		readonly headers?: Headers,
	) {
		super(`Upstream HTTP ${status}`);
	}
}

// ---- Helpers ----

/** Normalize OpenAI images `usage` shapes across providers:
 *  - gpt-image-1: input_tokens / output_tokens / total_tokens
 *  - dall-e-*: prompt_tokens / completion_tokens (or no usage at all) */
function extractImageTokens(usage: Record<string, unknown> | undefined): { prompt: number; completion: number } {
	if (!usage || typeof usage !== 'object') return { prompt: 0, completion: 0 };
	const u = usage as Record<string, unknown>;
	const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
	return {
		prompt: num(u.input_tokens) || num(u.prompt_tokens),
		completion: num(u.output_tokens) || num(u.completion_tokens),
	};
}

/**
 * Direct passthrough handler for OpenAI-compatible providers — POST the
 * request body verbatim to `${baseUrl}/images/generations`.
 */
async function handleOpenAIImagePassthrough(
	body: Record<string, unknown>,
	requestId: string,
	provider: ProviderMatch,
	env: Env,
	ip: string,
	execCtx: ExecutionContext | undefined,
	startMs: number,
	clientSignal: AbortSignal,
	clientKeyName: string,
): Promise<Response> {
	const modelId = String(body.model).trim();
	const apiKey = provider.provider.config.apiKey;
	const baseUrl = normalizeOpenAIBaseUrl(provider.provider.config.baseUrl);

	// Images never stream — strip the flag so upstreams don't reject it.
	const upstreamBody = { ...body };
	delete upstreamBody.stream;

	const isVertexApiKey = baseUrl.includes('aiplatform.googleapis.com') && apiKey && apiKey.length < 200;
	const authHeaders: Record<string, string> = isVertexApiKey
		? { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }
		: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` };

	const upstreamResponse = await fetch(`${baseUrl}/images/generations`, {
		method: 'POST',
		headers: authHeaders,
		body: JSON.stringify(upstreamBody),
		signal: anySignal(AbortSignal.timeout(UPSTREAM_TIMEOUT_MS), clientSignal),
	}).catch((err) => {
		throw new UpstreamHttpError(502, err instanceof Error ? err.message : String(err));
	});

	if (!upstreamResponse.ok) {
		const errText = await upstreamResponse.text().catch(() => '');
		throw new UpstreamHttpError(upstreamResponse.status, errText, upstreamResponse.headers);
	}

	const data: any = await upstreamResponse.json().catch(() => null);
	if (!data) {
		throw new UpstreamHttpError(502, 'Upstream returned a non-JSON images response');
	}

	const tokens = extractImageTokens(data.usage);
	if (execCtx) {
		execCtx.waitUntil(recordUsage(env, provider.provider.id, modelId, ip,
			{ prompt: tokens.prompt, completion: tokens.completion },
			true, Date.now() - startMs, requestId, false, {},
			0, 0, clientKeyName,
		));
	}

	return new Response(JSON.stringify(data), {
		status: 200,
		headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
	});
}

/**
 * Native Gemini image generation for google_ai_studio / vertex_ai.
 *
 * Google has no OpenAI-compatible images endpoint; image-capable Gemini models
 * (e.g. gemini-2.5-flash-image) generate via `:generateContent` with
 * `responseModalities: ['TEXT', 'IMAGE']`. The response's inlineData parts are
 * mapped to the OpenAI `data[].b64_json` shape; any text part becomes
 * `revised_prompt`. `n` maps to Gemini `candidateCount` (capped at 8, the
 * Gemini maximum); size/quality/style have no Gemini equivalent and are ignored.
 */
async function handleGoogleImageGeneration(
	provider: ProviderMatch,
	modelId: string,
	prompt: string,
	n: number,
	requestId: string,
	env: Env,
	ip: string,
	execCtx: ExecutionContext | undefined,
	startMs: number,
	clientSignal: AbortSignal,
	clientKeyName: string,
): Promise<Response> {
	const cfg = provider.provider.config;
	let url: string;
	let headers: Record<string, string>;

	if (provider.provider.type === 'google_ai_studio') {
		url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
		headers = { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey };
	} else {
		const loc = cfg.location || 'global';
		const tierHeaders = getVertexServiceTierHeaders(cfg, modelId);
		url = `https://aiplatform.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/locations/${encodeURIComponent(loc)}/publishers/google/models/${encodeURIComponent(modelId)}:generateContent`;
		headers = isVertexApiKeyMode(cfg)
			? { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey, ...tierHeaders }
			: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${await getVertexAccessToken(cfg)}`, ...tierHeaders };
	}

	const upstreamBody = {
		contents: [{ role: 'user', parts: [{ text: prompt }] }],
		generationConfig: {
			responseModalities: ['TEXT', 'IMAGE'],
			...(n > 1 ? { candidateCount: Math.min(n, 8) } : {}),
		},
	};

	const upstreamResponse = await fetch(url, {
		method: 'POST',
		headers,
		body: JSON.stringify(upstreamBody),
		signal: anySignal(AbortSignal.timeout(UPSTREAM_TIMEOUT_MS), clientSignal),
	}).catch((err) => {
		throw new UpstreamHttpError(502, err instanceof Error ? err.message : String(err));
	});

	if (!upstreamResponse.ok) {
		const errText = await upstreamResponse.text().catch(() => '');
		throw new UpstreamHttpError(upstreamResponse.status, errText, upstreamResponse.headers);
	}

	const data: any = await upstreamResponse.json().catch(() => null);
	if (!data) {
		throw new UpstreamHttpError(502, 'Upstream returned a non-JSON images response');
	}

	// Collect inlineData (base64) and text parts across all candidates.
	const images: string[] = [];
	const textParts: string[] = [];
	for (const candidate of Array.isArray(data.candidates) ? data.candidates : []) {
		for (const part of candidate?.content?.parts || []) {
			const inline = part?.inlineData || part?.inline_data;
			if (inline?.data && typeof inline.data === 'string') images.push(inline.data);
			else if (!part?.thought && typeof part?.text === 'string' && part.text.trim()) textParts.push(part.text.trim());
		}
	}

	if (images.length === 0) {
		// Deterministic (bad model name / model not image-capable) — return a
		// fatal 400 instead of failing over: another provider won't help.
		const reason = textParts.length > 0 ? ` Upstream message: ${textParts.join(' ').slice(0, 300)}` : '';
		return new Response(JSON.stringify({
			error: {
				message: `Model '${modelId}' did not return an image.${reason}`,
				type: 'invalid_request_error',
			},
		}), {
			status: 400,
			headers: buildErrorHeaders({ 'Content-Type': 'application/json', 'x-request-id': requestId }, 400),
		});
	}

	const um = data.usageMetadata || {};
	const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
	const promptTokens = num(um.promptTokenCount);
	const completionTokens = num(um.candidatesTokenCount);

	if (execCtx) {
		execCtx.waitUntil(recordUsage(env, provider.provider.id, modelId, ip,
			{ prompt: promptTokens, completion: completionTokens },
			true, Date.now() - startMs, requestId, false, {},
			0, 0, clientKeyName,
		));
	}

	const revisedPrompt = textParts.join('\n').trim() || undefined;
	return new Response(JSON.stringify({
		id: requestId,
		object: 'list',
		created: Math.floor(Date.now() / 1000),
		model: modelId,
		data: images.map((b64) => ({
			b64_json: b64,
			...(revisedPrompt ? { revised_prompt: revisedPrompt } : {}),
		})),
		usage: {
			input_tokens: promptTokens,
			output_tokens: completionTokens,
			total_tokens: promptTokens + completionTokens,
		},
	}), {
		status: 200,
		headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
	});
}

// ---- Route ----

/**
 * POST /v1/images/generations
 * OpenAI-compatible image generation. Supports all image-capable provider
 * types (openai, google_ai_studio, vertex_ai) with failover.
 */
v1ImageRoutes.post('/images/generations', async (c: Context<{ Bindings: Env }>) => {
	const contentLength = parseInt(c.req.header('Content-Length') || '0', 10);
	if (contentLength > MAX_BODY_SIZE) {
		return c.json(
			{
				error: {
					message: `Request body too large: ${contentLength} bytes (max ${MAX_BODY_SIZE})`,
					type: 'invalid_request_error',
				},
			},
			413,
		);
	}

	const body = await c.req.json().catch(() => null);
	if (!body?.model) {
		return c.json(
			{ error: { message: 'model is required', type: 'invalid_request_error' } },
			400,
		);
	}
	const modelId = String(body.model).trim();

	const prompt = body.prompt;
	if (typeof prompt !== 'string' || prompt.trim().length === 0) {
		return c.json(
			{ error: { message: 'prompt is required and must be a non-empty string', type: 'invalid_request_error' } },
			400,
		);
	}

	// Clamp n to the OpenAI range (1–10). Unknown/invalid values fall back to 1.
	const nRaw = Number(body.n);
	const n = Number.isFinite(nRaw) ? Math.min(Math.max(Math.floor(nRaw), 1), 10) : 1;

	const candidates: ProviderMatch[] = await findProviderForModel(c.env, modelId);
	if (!candidates.length) {
		return c.json(
			{ error: { message: `No enabled provider for model: ${modelId}`, type: 'invalid_request_error' } },
			400,
		);
	}

	// Check failover config — if disabled, only try the first candidate
	const failoverEnabled = await getFailoverEnabled(c.env);
	const tryCandidates = failoverEnabled ? candidates : [candidates[0]];

	// Drop provider types with no image API. This is a static capability gap,
	// not a health signal, so it must NOT feed the circuit breaker.
	const usable = tryCandidates.filter((cand) => IMAGE_CAPABLE_TYPES.has(cand.provider.type));
	if (usable.length === 0) {
		const skipped = [...new Set(tryCandidates.map((cand) => cand.provider.type))].join(', ');
		return c.json(
			{
				error: {
					message: `No image-capable provider for model: ${modelId} (skipped: ${skipped || 'none'}; supported types: openai, google_ai_studio, vertex_ai)`,
					type: 'invalid_request_error',
				},
			},
			400,
		);
	}

	const ip = getClientIp(c);
	const requestId = crypto.randomUUID();
	const execCtx = (c as any).executionCtx;
	const startMs = Date.now();
	// Request-scoped values (set by clientAuthMiddleware — never the shared env)
	const clientKeyName = getClientKeyName(c.req.raw);
	const clientSignal = c.req.raw.signal;

	let lastError = '';
	let lastErrorStatus: number | undefined;
	let lastRetryAfter: string | null = null;
	for (const candidate of usable) {
		// Circuit breaker: skip providers that have failed repeatedly
		if (!isProviderAllowed(candidate.provider.id)) {
			console.warn(`Circuit breaker: skipping provider ${candidate.provider.id} (circuit open)`);
			continue;
		}

		const isLastCandidate = candidate === usable[usable.length - 1];

		try {
			const type = candidate.provider.type;
			const targetModel = candidate.matchedModel || modelId;
			let response: Response;

			if (type === 'openai') {
				const targetBody = targetModel !== modelId
					? { ...(body as Record<string, unknown>), model: targetModel }
					: (body as Record<string, unknown>);
				response = await handleOpenAIImagePassthrough(
					targetBody, requestId, candidate, c.env, ip, execCtx, startMs, clientSignal, clientKeyName,
				);
			} else {
				// Google/Vertex native path. Strip provider prefixes the same way
				// the chat route does before calling the native API.
				const cleanedModel = targetModel.replace(/^(google\/|models\/)+/, '');
				response = await handleGoogleImageGeneration(
					candidate, cleanedModel, prompt.trim(), n, requestId, c.env, ip, execCtx, startMs, clientSignal, clientKeyName,
				);
			}

			if (response.status >= 400) {
				// 400/401/403: deterministic client/request error — won't be fixed by
				// switching providers, so return immediately without opening the circuit.
				if (FATAL_4XX.has(response.status)) {
					return response;
				}
				const errDetail = extractUpstreamErrorMessage(await response.text().catch(() => ''));
				lastError = errDetail
					? `Provider ${candidate.provider.id}: HTTP ${response.status} - ${errDetail}`
					: `Provider ${candidate.provider.id}: HTTP ${response.status}`;
				lastErrorStatus = response.status;
				lastRetryAfter = response.headers.get('Retry-After') || lastRetryAfter;
				recordCBFailure(candidate.provider.id);
				console.error(lastError);
				continue;
			}
			recordCBSuccess(candidate.provider.id);
			return response;
		} catch (err) {
			// Client disconnected — never failover and never trip the circuit breaker.
			if (clientSignal.aborted) {
				return new Response(null, { status: 499 });
			}
			const isUpstream = err instanceof UpstreamHttpError;
			const status = isUpstream ? err.status : 503;
			const errText = isUpstream
				? err.body
				: err instanceof Error ? err.message : String(err);
			const errDetail = extractUpstreamErrorMessage(errText);
			lastError = isUpstream
				? (errDetail ? `Provider ${candidate.provider.id}: HTTP ${status} - ${errDetail}` : `Provider ${candidate.provider.id}: HTTP ${status}`)
				: `Provider ${candidate.provider.id}: ${errText}`;
			lastErrorStatus = status;
			if (isUpstream && err.headers) {
				lastRetryAfter = err.headers.get('Retry-After') || lastRetryAfter;
			}

			if (FATAL_4XX.has(status)) {
				return new Response(toJsonErrorBody(errText, `Upstream ${status}`, 'openai', status), {
					status,
					headers: buildErrorHeaders({ 'Content-Type': 'application/json', 'x-request-id': requestId }, status, isUpstream ? err.headers : undefined),
				});
			}

			recordCBFailure(candidate.provider.id);
			// Single choke point for failed-request logging: record usage exactly
			// once per client request, on the final candidate.
			if (execCtx && isLastCandidate) {
				execCtx.waitUntil(recordUsage(c.env, candidate.provider.id, modelId, ip,
					{ prompt: 0, completion: 0 }, false, Date.now() - startMs, requestId, false,
					{ errorType: isUpstream ? 'upstream_error' : 'failover_error', errorMessage: errText.slice(0, 300) },
					0, 0, clientKeyName,
				));
			}
			console.error(lastError);
		}
	}

	const finalStatus = toProxySafeErrorStatus(lastErrorStatus);
	const finalHeaders: Record<string, string> = {
		'x-should-retry': finalStatus === 429 || finalStatus >= 500 ? 'true' : 'false',
	};
	if (lastRetryAfter) finalHeaders['Retry-After'] = lastRetryAfter;
	return c.json(
		{
			error: {
				message: `All providers failed for model '${modelId}'. Last error: ${lastError}`,
				type: errorTypeForStatus(finalStatus, false, 'openai'),
			},
		},
		finalStatus as any,
		finalHeaders,
	);
});
