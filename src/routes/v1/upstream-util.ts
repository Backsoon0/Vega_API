// src/routes/v1/upstream-util.ts
// Shared request guards, OpenAI-compatible URL/auth helpers, and failover
// execution for JSON-only model endpoints (/v1/embeddings, /v1/rerank,
// /v1beta/models/:model:embedContent).

import type { Context } from 'hono';
import type { Env } from '../../types.js';
import type { ProviderMatch } from '../../router.js';
import { findProviderForModel } from '../../router.js';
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
import { getClientIp } from '../../request-util.js';

/** Maximum request body size: 5 MB (matches chat completions and images). */
export const MAX_BODY_SIZE = 5_242_880;

/** 4xx codes that indicate a client-side problem — switching providers won't help. */
export const FATAL_4XX = new Set([400, 401, 403]);

export type ErrorDialect = 'openai' | 'google';

/**
 * An upstream provider answered with a non-2xx status. Carries status, raw body,
 * and optional response headers so the failover loop can apply the fatal-4xx /
 * retry policy and record the failure at a single choke point.
 */
export class UpstreamHttpError extends Error {
	constructor(
		readonly status: number,
		readonly body: string,
		readonly headers?: Headers,
	) {
		super(`Upstream HTTP ${status}`);
	}
}

/** Parse a non-negative integer token count from an unknown upstream field. */
export function toPosInt(v: unknown): number {
	return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/**
 * Normalize an OpenAI-compatible provider baseUrl.
 * Preserves explicit version suffixes like `/v1`, `/v2`, `/v4`; appends `/v1`
 * only when no trailing `/v<digits>` segment is present.
 */
export function normalizeOpenAIBaseUrl(raw?: string): string {
	const base = (raw || 'https://api.openai.com/v1').replace(/\/+$/, '');
	return /\/v\d+$/.test(base) ? base : `${base}/v1`;
}

/**
 * Build auth headers for an OpenAI-compatible upstream request.
 * Vertex OpenAI-compat endpoints using API keys expect `x-goog-api-key`.
 */
export function buildOpenAIAuthHeaders(baseUrl: string, apiKey: string): Record<string, string> {
	const isVertexApiKey = baseUrl.includes('aiplatform.googleapis.com') && !!apiKey && apiKey.length < 200;
	return isVertexApiKey
		? { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }
		: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` };
}

/** Build a dialect-appropriate JSON error response. */
export function makeErrorResponse(
	message: string,
	status: number,
	type: string,
	dialect: ErrorDialect = 'openai',
	extraHeaders?: Record<string, string>,
): Response {
	const payload = dialect === 'google'
		? { error: { message, code: status } }
		: { error: { message, type } };
	return new Response(JSON.stringify(payload), {
		status,
		headers: { 'Content-Type': 'application/json', ...extraHeaders },
	});
}

/** Enforce Content-Length limit before reading JSON body. Returns 413 Response or null. */
export function guardRequestSize(
	c: Context<{ Bindings: Env }>,
	dialect: ErrorDialect = 'openai',
): Response | null {
	const contentLength = parseInt(c.req.header('Content-Length') || '0', 10);
	if (contentLength > MAX_BODY_SIZE) {
		return makeErrorResponse(
			`Request body too large: ${contentLength} bytes (max ${MAX_BODY_SIZE})`,
			413,
			'invalid_request_error',
			dialect,
		);
	}
	return null;
}

export interface FailoverContext {
	candidate: ProviderMatch;
	requestId: string;
	ip: string;
	execCtx: ExecutionContext | undefined;
	startMs: number;
	clientSignal: AbortSignal;
	clientKeyName: string;
}

export interface RunFailoverOptions {
	c: Context<{ Bindings: Env }>;
	modelId: string;
	capableTypes: Set<string>;
	capabilityName: string;
	dialect?: ErrorDialect;
	execute: (ctx: FailoverContext) => Promise<Response>;
}

/**
 * Run a non-streaming JSON API request across matching capable providers with
 * failover, circuit-breaker gating, fatal-4xx pass-through, and single-choke-point
 * failure usage recording.
 */
export async function runProviderFailover(opts: RunFailoverOptions): Promise<Response> {
	const { c, modelId, capableTypes, capabilityName, dialect = 'openai', execute } = opts;

	const candidates: ProviderMatch[] = await findProviderForModel(c.env, modelId);
	if (!candidates.length) {
		return makeErrorResponse(`No enabled provider for model: ${modelId}`, 400, 'invalid_request_error', dialect);
	}

	const failoverEnabled = await getFailoverEnabled(c.env);
	const tryCandidates = failoverEnabled ? candidates : [candidates[0]];

	// Drop provider types that cannot serve this capability without tripping the circuit breaker.
	const usable = tryCandidates.filter((cand) => capableTypes.has(cand.provider.type));
	if (usable.length === 0) {
		const skipped = [...new Set(tryCandidates.map((cand) => cand.provider.type))].join(', ');
		const supported = [...capableTypes].join(', ');
		return makeErrorResponse(
			`No ${capabilityName}-capable provider for model: ${modelId} (skipped: ${skipped || 'none'}; supported types: ${supported})`,
			400,
			'invalid_request_error',
			dialect,
		);
	}

	const ip = getClientIp(c);
	const requestId = crypto.randomUUID();
	const execCtx = (c as any).executionCtx;
	const startMs = Date.now();
	const clientKeyName = getClientKeyName(c.req.raw);
	const clientSignal = c.req.raw.signal;

	let lastError = '';
	let lastErrorStatus: number | undefined;
	let lastRetryAfter: string | null = null;
	for (const candidate of usable) {
		if (!isProviderAllowed(candidate.provider.id)) {
			console.warn(`Circuit breaker: skipping provider ${candidate.provider.id} (circuit open)`);
			continue;
		}

		const isLastCandidate = candidate === usable[usable.length - 1];

		try {
			const response = await execute({
				candidate,
				requestId,
				ip,
				execCtx,
				startMs,
				clientSignal,
				clientKeyName,
			});

			if (response.status >= 400) {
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
				return new Response(toJsonErrorBody(errText, `Upstream ${status}`, dialect, status), {
					status,
					headers: buildErrorHeaders(
						{ 'Content-Type': 'application/json', 'x-request-id': requestId },
						status,
						isUpstream ? err.headers : undefined,
					),
				});
			}

			recordCBFailure(candidate.provider.id);
			if (execCtx && isLastCandidate) {
				execCtx.waitUntil(recordUsage(
					c.env,
					candidate.provider.id,
					candidate.matchedModel || modelId,
					ip,
					{ prompt: 0, completion: 0 },
					false,
					Date.now() - startMs,
					requestId,
					false,
					{ errorType: isUpstream ? 'upstream_error' : 'failover_error', errorMessage: errText.slice(0, 300) },
					0,
					0,
					clientKeyName,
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
	return makeErrorResponse(
		`All providers failed for model '${modelId}'. Last error: ${lastError}`,
		finalStatus,
		errorTypeForStatus(finalStatus, false, dialect),
		dialect,
		finalHeaders,
	);
}
