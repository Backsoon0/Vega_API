// src/routes/v1/embeddings.ts
// OpenAI-compatible POST /v1/embeddings
//
// Provider support (uses the same routing, alias resolution, failover, and
// circuit-breaker primitives as /v1/chat/completions and /v1/images/generations):
//   - openai (and any OpenAI-compatible upstream): direct passthrough to
//     `${baseUrl}/embeddings`.
//   - google_ai_studio: native Gemini `:embedContent` / `:batchEmbedContents`,
//     mapped back to the OpenAI embeddings response shape.
//   - vertex_ai: native Vertex `:predict` (with `global` → `us-central1` 404
//     fallback), mapped back to the OpenAI embeddings response shape.
//   - anthropic (and any other type): no embedding API — skipped during failover
//     without counting against the circuit breaker.

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env } from '../../types.js';
import type { ProviderMatch } from '../../router.js';
import { getVertexAccessToken, isVertexApiKeyMode } from '../../google-auth.js';
import { recordUsage } from '../../usage.js';
import { anySignal } from '../../request-util.js';
import {
	UpstreamHttpError,
	buildOpenAIAuthHeaders,
	guardRequestSize,
	makeErrorResponse,
	normalizeOpenAIBaseUrl,
	runProviderFailover,
	toPosInt,
} from './upstream-util.js';

export const v1EmbeddingRoutes = new Hono<{ Bindings: Env }>();

/** Provider types that can serve embeddings. Others are skipped in failover. */
export const EMBEDDING_CAPABLE_TYPES = new Set(['openai', 'google_ai_studio', 'vertex_ai']);

const UPSTREAM_TIMEOUT_MS = 120_000;

export interface EmbeddingItem {
	text: string;
	taskType?: string;
	title?: string;
}

export interface EmbeddingResult {
	vectors: number[][];
	promptTokens: number;
}

// ---- Helpers ----

/** Validate OpenAI `input` (non-empty string, string[], number[], or number[][]). */
function validateEmbeddingInput(input: unknown): string | null {
	if (typeof input === 'string') {
		return input.length > 0 ? null : 'input must not be an empty string';
	}
	if (!Array.isArray(input) || input.length === 0) {
		return 'input is required and must be a non-empty string or array';
	}
	if (input.every((x) => typeof x === 'string')) return null;
	if (input.every((x) => typeof x === 'number' && Number.isInteger(x))) return null;
	if (
		input.every(
			(x) =>
				Array.isArray(x) &&
				x.length > 0 &&
				x.every((n) => typeof n === 'number' && Number.isInteger(n)),
		)
	) {
		return null;
	}
	return 'input array elements must all be strings, integers, or non-empty integer arrays';
}

/** Encode float32 IEEE-754 little-endian vector as base64 (OpenAI encoding_format=base64). */
function floatsToBase64(values: number[]): string {
	const f32 = new Float32Array(values);
	const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
	let binary = '';
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return btoa(binary);
}

/** Extract prompt tokens from OpenAI embeddings `usage`. */
function extractOpenAIEmbeddingTokens(usage: Record<string, unknown> | undefined): number {
	if (!usage || typeof usage !== 'object') return 0;
	return toPosInt(usage.prompt_tokens) || toPosInt(usage.input_tokens) || toPosInt(usage.total_tokens);
}

/**
 * Call an OpenAI-compatible `${baseUrl}/embeddings` endpoint.
 * Used directly by `/v1/embeddings` (passthrough) and as a vector helper by
 * `/v1beta/models/:model:embedContent`.
 */
export async function fetchOpenAIEmbeddingsRaw(
	provider: ProviderMatch,
	body: Record<string, unknown>,
	clientSignal: AbortSignal,
): Promise<Record<string, unknown>> {
	const apiKey = provider.provider.config.apiKey;
	const baseUrl = normalizeOpenAIBaseUrl(provider.provider.config.baseUrl);
	const upstreamBody = { ...body };
	delete upstreamBody.stream;

	const upstreamResponse = await fetch(`${baseUrl}/embeddings`, {
		method: 'POST',
		headers: buildOpenAIAuthHeaders(baseUrl, apiKey),
		body: JSON.stringify(upstreamBody),
		signal: anySignal(AbortSignal.timeout(UPSTREAM_TIMEOUT_MS), clientSignal),
	}).catch((err) => {
		throw new UpstreamHttpError(502, err instanceof Error ? err.message : String(err));
	});

	if (!upstreamResponse.ok) {
		const errText = await upstreamResponse.text().catch(() => '');
		throw new UpstreamHttpError(upstreamResponse.status, errText, upstreamResponse.headers);
	}

	const data = await upstreamResponse.json().catch(() => null);
	if (!data || typeof data !== 'object') {
		throw new UpstreamHttpError(502, 'Upstream returned a non-JSON embeddings response');
	}
	return data as Record<string, unknown>;
}

/**
 * Call Google AI Studio native `:embedContent` (single) or `:batchEmbedContents` (multiple).
 * Shared by `/v1/embeddings` and `/v1beta/models/:model:embedContent`.
 */
export async function fetchGoogleStudioEmbeddings(
	provider: ProviderMatch,
	cleanedModel: string,
	items: EmbeddingItem[],
	dimensions: number | undefined,
	clientSignal: AbortSignal,
): Promise<EmbeddingResult> {
	const apiKey = provider.provider.config.apiKey;
	const headers = { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey };
	const buildReq = (item: EmbeddingItem, includeModel: boolean) => ({
		...(includeModel ? { model: `models/${cleanedModel}` } : {}),
		content: { parts: [{ text: item.text }] },
		...(item.taskType ? { taskType: item.taskType } : {}),
		...(item.title ? { title: item.title } : {}),
		...(dimensions ? { outputDimensionality: dimensions } : {}),
	});

	const isBatch = items.length > 1;
	const action = isBatch ? 'batchEmbedContents' : 'embedContent';
	const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanedModel)}:${action}`;
	const payload = isBatch
		? { requests: items.map((item) => buildReq(item, true)) }
		: buildReq(items[0], false);

	const upstreamResponse = await fetch(url, {
		method: 'POST',
		headers,
		body: JSON.stringify(payload),
		signal: anySignal(AbortSignal.timeout(UPSTREAM_TIMEOUT_MS), clientSignal),
	}).catch((err) => {
		throw new UpstreamHttpError(502, err instanceof Error ? err.message : String(err));
	});

	if (!upstreamResponse.ok) {
		const errText = await upstreamResponse.text().catch(() => '');
		throw new UpstreamHttpError(upstreamResponse.status, errText, upstreamResponse.headers);
	}

	const data: any = await upstreamResponse.json().catch(() => null);
	if (!data || typeof data !== 'object') {
		throw new UpstreamHttpError(502, 'Upstream returned a non-JSON embeddings response');
	}

	const vectors: number[][] = [];
	if (isBatch) {
		const list = Array.isArray(data.embeddings) ? data.embeddings : [];
		for (const entry of list) {
			if (!Array.isArray(entry?.values)) {
				throw new UpstreamHttpError(502, 'Google batchEmbedContents response missing embedding values');
			}
			vectors.push(entry.values);
		}
	} else {
		if (!Array.isArray(data.embedding?.values)) {
			throw new UpstreamHttpError(502, 'Google embedContent response missing embedding values');
		}
		vectors.push(data.embedding.values);
	}

	if (vectors.length === 0) {
		throw new UpstreamHttpError(502, 'Google embedding response contained no vectors');
	}

	const um = data.usageMetadata || {};
	const promptTokens = toPosInt(um.promptTokenCount) || toPosInt(um.totalTokenCount);
	return { vectors, promptTokens };
}

/**
 * Call Vertex AI native `:predict` embedding endpoint.
 * Falls back from `global` to `us-central1` on HTTP 404 (since many Vertex
 * embedding models are hosted regionally rather than on `global`).
 */
export async function fetchVertexEmbeddings(
	provider: ProviderMatch,
	cleanedModel: string,
	items: EmbeddingItem[],
	dimensions: number | undefined,
	clientSignal: AbortSignal,
): Promise<EmbeddingResult> {
	const cfg = provider.provider.config;
	const configuredLoc = cfg.location || 'global';
	const locations = configuredLoc === 'global' ? ['global', 'us-central1'] : [configuredLoc];

	const headers: Record<string, string> = isVertexApiKeyMode(cfg)
		? { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey }
		: {
			'Content-Type': 'application/json',
			'Authorization': `Bearer ${await getVertexAccessToken(cfg)}`,
			'x-goog-user-project': cfg.projectId,
		};

	const payload = {
		instances: items.map((item) => ({
			content: item.text,
			...(item.taskType ? { task_type: item.taskType } : {}),
			...(item.title ? { title: item.title } : {}),
		})),
		...(dimensions ? { parameters: { outputDimensionality: dimensions } } : {}),
	};

	let upstreamResponse: Response | null = null;
	for (let i = 0; i < locations.length; i++) {
		const loc = locations[i];
		const url = `https://aiplatform.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/locations/${encodeURIComponent(loc)}/publishers/google/models/${encodeURIComponent(cleanedModel)}:predict`;
		upstreamResponse = await fetch(url, {
			method: 'POST',
			headers,
			body: JSON.stringify(payload),
			signal: anySignal(AbortSignal.timeout(UPSTREAM_TIMEOUT_MS), clientSignal),
		}).catch((err) => {
			throw new UpstreamHttpError(502, err instanceof Error ? err.message : String(err));
		});
		if (upstreamResponse.status !== 404 || i === locations.length - 1) break;
	}

	if (!upstreamResponse!.ok) {
		const errText = await upstreamResponse!.text().catch(() => '');
		throw new UpstreamHttpError(upstreamResponse!.status, errText, upstreamResponse!.headers);
	}

	const data: any = await upstreamResponse!.json().catch(() => null);
	if (!data || !Array.isArray(data.predictions)) {
		throw new UpstreamHttpError(502, 'Vertex embedding response missing predictions');
	}

	const vectors: number[][] = [];
	let promptTokens = 0;
	for (const pred of data.predictions) {
		const values = pred?.embeddings?.values;
		if (!Array.isArray(values)) {
			throw new UpstreamHttpError(502, 'Vertex embedding prediction missing values');
		}
		vectors.push(values);
		promptTokens += toPosInt(pred?.embeddings?.statistics?.token_count);
	}

	return { vectors, promptTokens };
}

// ---- Route ----

/**
 * POST /v1/embeddings
 * OpenAI-compatible text embeddings. Supports openai, google_ai_studio, and
 * vertex_ai providers with alias resolution and failover.
 */
v1EmbeddingRoutes.post('/embeddings', async (c: Context<{ Bindings: Env }>) => {
	const sizeErr = guardRequestSize(c, 'openai');
	if (sizeErr) return sizeErr;

	const body = await c.req.json().catch(() => null);
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return makeErrorResponse('Invalid JSON body', 400, 'invalid_request_error');
	}
	if (!body.model || typeof body.model !== 'string' || !body.model.trim()) {
		return makeErrorResponse('model is required', 400, 'invalid_request_error');
	}
	const modelId = body.model.trim();

	const inputError = validateEmbeddingInput(body.input);
	if (inputError) {
		return makeErrorResponse(inputError, 400, 'invalid_request_error');
	}

	let dimensions: number | undefined;
	if (body.dimensions !== undefined) {
		const d = Number(body.dimensions);
		if (!Number.isInteger(d) || d <= 0) {
			return makeErrorResponse('dimensions must be a positive integer', 400, 'invalid_request_error');
		}
		dimensions = d;
	}

	const encodingFormat = body.encoding_format;

	return runProviderFailover({
		c,
		modelId,
		capableTypes: EMBEDDING_CAPABLE_TYPES,
		capabilityName: 'embedding',
		dialect: 'openai',
		execute: async ({ candidate, requestId, ip, execCtx, startMs, clientSignal, clientKeyName }) => {
			const type = candidate.provider.type;
			const targetModel = candidate.matchedModel || modelId;

			if (type === 'openai') {
				const data = await fetchOpenAIEmbeddingsRaw(
					candidate,
					{ ...(body as Record<string, unknown>), model: targetModel },
					clientSignal,
				);
				const promptTokens = extractOpenAIEmbeddingTokens(data.usage as Record<string, unknown> | undefined);
				if (execCtx) {
					execCtx.waitUntil(recordUsage(
						c.env,
						candidate.provider.id,
						targetModel,
						ip,
						{ prompt: promptTokens, completion: 0 },
						true,
						Date.now() - startMs,
						requestId,
						false,
						{ endpoint: 'embeddings' },
						0,
						0,
						clientKeyName,
					));
				}
				return new Response(JSON.stringify(data), {
					status: 200,
					headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
				});
			}

			// Google AI Studio / Vertex AI native translation only supports string | string[].
			const rawInputs = typeof body.input === 'string' ? [body.input] : body.input;
			if (!Array.isArray(rawInputs) || !rawInputs.every((x) => typeof x === 'string')) {
				return makeErrorResponse(
					'Google/Vertex embeddings only support string or string[] input',
					400,
					'invalid_request_error',
				);
			}
			if (encodingFormat !== undefined && encodingFormat !== 'float' && encodingFormat !== 'base64') {
				return makeErrorResponse(
					`Unsupported encoding_format '${String(encodingFormat)}' for Google/Vertex embeddings (supported: float, base64)`,
					400,
					'invalid_request_error',
				);
			}

			const cleanedModel = targetModel.replace(/^(google\/|models\/)+/, '');
			const items: EmbeddingItem[] = rawInputs.map((text) => ({ text }));
			const result = type === 'google_ai_studio'
				? await fetchGoogleStudioEmbeddings(candidate, cleanedModel, items, dimensions, clientSignal)
				: await fetchVertexEmbeddings(candidate, cleanedModel, items, dimensions, clientSignal);

			if (execCtx) {
				execCtx.waitUntil(recordUsage(
					c.env,
					candidate.provider.id,
					cleanedModel,
					ip,
					{ prompt: result.promptTokens, completion: 0 },
					true,
					Date.now() - startMs,
					requestId,
					false,
					{ endpoint: 'embeddings' },
					0,
					0,
					clientKeyName,
				));
			}

			const useBase64 = encodingFormat === 'base64';
			return new Response(JSON.stringify({
				object: 'list',
				data: result.vectors.map((values, index) => ({
					object: 'embedding',
					index,
					embedding: useBase64 ? floatsToBase64(values) : values,
				})),
				model: modelId,
				usage: {
					prompt_tokens: result.promptTokens,
					total_tokens: result.promptTokens,
				},
			}), {
				status: 200,
				headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
			});
		},
	});
});
