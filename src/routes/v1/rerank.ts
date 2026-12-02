// src/routes/v1/rerank.ts
// Rerank API: POST /v1/rerank (and alias POST /v1/reranks)
//
// Compatible with Cohere / Jina / SiliconFlow / Voyage / vLLM / Xinference
// rerank request and response shapes.
//
// Provider support:
//   - openai (any OpenAI-compatible upstream with a custom baseUrl, e.g.
//     SiliconFlow, Jina, Cohere, Voyage, vLLM, OneAPI): direct passthrough to
//     `${baseUrl}/rerank`.
//   - google_ai_studio / vertex_ai / anthropic: no standard /rerank API —
//     skipped during failover without counting against the circuit breaker.

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env } from '../../types.js';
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

export const v1RerankRoutes = new Hono<{ Bindings: Env }>();

/** Provider types that can serve /rerank. Others are skipped in failover. */
const RERANK_CAPABLE_TYPES = new Set(['openai']);

const UPSTREAM_TIMEOUT_MS = 120_000;

/**
 * Extract prompt/completion token counts from rerank response shapes:
 *  - Jina / SiliconFlow / vLLM / Voyage: `usage: { prompt_tokens?, input_tokens?, total_tokens?, output_tokens? }`
 *  - Cohere v1 / v2: `meta.tokens: { input_tokens?, output_tokens? }`
 */
function extractRerankTokens(data: Record<string, unknown>): { prompt: number; completion: number } {
	const usage = data.usage as Record<string, unknown> | undefined;
	if (usage && typeof usage === 'object') {
		const prompt = toPosInt(usage.prompt_tokens) || toPosInt(usage.input_tokens) || toPosInt(usage.total_tokens);
		const completion = toPosInt(usage.output_tokens) || toPosInt(usage.completion_tokens);
		if (prompt > 0 || completion > 0) return { prompt, completion };
	}
	const meta = data.meta as Record<string, unknown> | undefined;
	const metaTokens = meta?.tokens as Record<string, unknown> | undefined;
	if (metaTokens && typeof metaTokens === 'object') {
		return {
			prompt: toPosInt(metaTokens.input_tokens) || toPosInt(metaTokens.prompt_tokens),
			completion: toPosInt(metaTokens.output_tokens) || toPosInt(metaTokens.completion_tokens),
		};
	}
	return { prompt: 0, completion: 0 };
}

async function handleRerank(c: Context<{ Bindings: Env }>): Promise<Response> {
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

	if (typeof body.query !== 'string' || body.query.trim().length === 0) {
		return makeErrorResponse('query is required and must be a non-empty string', 400, 'invalid_request_error');
	}

	if (!Array.isArray(body.documents) || body.documents.length === 0) {
		return makeErrorResponse('documents is required and must be a non-empty array', 400, 'invalid_request_error');
	}
	const validDocs = body.documents.every(
		(doc: unknown) => typeof doc === 'string' || (typeof doc === 'object' && doc !== null && !Array.isArray(doc)),
	);
	if (!validDocs) {
		return makeErrorResponse('each document must be a string or an object', 400, 'invalid_request_error');
	}

	if (body.top_n !== undefined) {
		const topN = Number(body.top_n);
		if (!Number.isInteger(topN) || topN <= 0) {
			return makeErrorResponse('top_n must be a positive integer', 400, 'invalid_request_error');
		}
	}
	if (body.top_k !== undefined) {
		const topK = Number(body.top_k);
		if (!Number.isInteger(topK) || topK <= 0) {
			return makeErrorResponse('top_k must be a positive integer', 400, 'invalid_request_error');
		}
	}

	return runProviderFailover({
		c,
		modelId,
		capableTypes: RERANK_CAPABLE_TYPES,
		capabilityName: 'rerank',
		dialect: 'openai',
		execute: async ({ candidate, requestId, ip, execCtx, startMs, clientSignal, clientKeyName }) => {
			const targetModel = candidate.matchedModel || modelId;
			const apiKey = candidate.provider.config.apiKey;
			const baseUrl = normalizeOpenAIBaseUrl(candidate.provider.config.baseUrl);

			const upstreamBody: Record<string, unknown> = { ...(body as Record<string, unknown>), model: targetModel };
			delete upstreamBody.stream;

			const upstreamResponse = await fetch(`${baseUrl}/rerank`, {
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
				throw new UpstreamHttpError(502, 'Upstream returned a non-JSON rerank response');
			}

			const tokens = extractRerankTokens(data as Record<string, unknown>);
			if (execCtx) {
				execCtx.waitUntil(recordUsage(
					c.env,
					candidate.provider.id,
					targetModel,
					ip,
					{ prompt: tokens.prompt, completion: tokens.completion },
					true,
					Date.now() - startMs,
					requestId,
					false,
					{ endpoint: 'rerank' },
					0,
					0,
					clientKeyName,
				));
			}

			return new Response(JSON.stringify(data), {
				status: 200,
				headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
			});
		},
	});
}

v1RerankRoutes.post('/rerank', handleRerank);
v1RerankRoutes.post('/reranks', handleRerank);
