// src/routes/v1beta/embeddings.ts
// Google Gemini-native embedding handlers:
//   POST /v1beta/models/:model:embedContent
//   POST /v1beta/models/:model:batchEmbedContents
//
// Dispatched from v1betaChatRoutes when `:action` is `embedContent` or
// `batchEmbedContents`. Supports google_ai_studio, vertex_ai, and openai
// providers with alias resolution and failover.

import type { Context } from 'hono';
import type { Env } from '../../types.js';
import { recordUsage } from '../../usage.js';
import {
	EMBEDDING_CAPABLE_TYPES,
	type EmbeddingItem,
	fetchGoogleStudioEmbeddings,
	fetchOpenAIEmbeddingsRaw,
	fetchVertexEmbeddings,
} from '../v1/embeddings.js';
import {
	UpstreamHttpError,
	guardRequestSize,
	makeErrorResponse,
	runProviderFailover,
	toPosInt,
} from '../v1/upstream-util.js';

export type GeminiEmbedAction = 'embedContent' | 'batchEmbedContents';

/** Extract plain text from a Gemini Content object `{ parts: [{ text }] }`. */
function extractContentText(content: unknown): string | null {
	if (!content || typeof content !== 'object') return null;
	const parts = (content as { parts?: unknown }).parts;
	if (!Array.isArray(parts) || parts.length === 0) return null;
	const texts: string[] = [];
	for (const part of parts) {
		if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
			texts.push((part as { text: string }).text);
		}
	}
	const joined = texts.join('\n');
	return joined.length > 0 ? joined : null;
}

/** Parse one EmbedContentRequest into an internal EmbeddingItem. */
function parseEmbedRequest(req: Record<string, unknown>): { item?: EmbeddingItem; dimensions?: number; error?: string } {
	const text = extractContentText(req.content);
	if (!text) {
		return { error: 'content.parts[].text is required and must be non-empty' };
	}
	let dimensions: number | undefined;
	if (req.outputDimensionality !== undefined) {
		const d = Number(req.outputDimensionality);
		if (!Number.isInteger(d) || d <= 0) {
			return { error: 'outputDimensionality must be a positive integer' };
		}
		dimensions = d;
	}
	return {
		item: {
			text,
			...(typeof req.taskType === 'string' && req.taskType ? { taskType: req.taskType } : {}),
			...(typeof req.title === 'string' && req.title ? { title: req.title } : {}),
		},
		dimensions,
	};
}

/**
 * Handle POST /v1beta/models/:model:embedContent and :batchEmbedContents.
 */
export async function handleV1BetaEmbed(
	c: Context<{ Bindings: Env }>,
	modelId: string,
	action: GeminiEmbedAction,
): Promise<Response> {
	const sizeErr = guardRequestSize(c, 'google');
	if (sizeErr) return sizeErr;

	const body = await c.req.json().catch(() => null);
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return makeErrorResponse('Invalid JSON body', 400, 'invalid_request_error', 'google');
	}

	const items: EmbeddingItem[] = [];
	let dimensions: number | undefined;

	if (action === 'embedContent') {
		const parsed = parseEmbedRequest(body as Record<string, unknown>);
		if (parsed.error || !parsed.item) {
			return makeErrorResponse(parsed.error || 'Invalid embedContent request', 400, 'invalid_request_error', 'google');
		}
		items.push(parsed.item);
		dimensions = parsed.dimensions;
	} else {
		const requests = (body as { requests?: unknown }).requests;
		if (!Array.isArray(requests) || requests.length === 0) {
			return makeErrorResponse('requests must be a non-empty array', 400, 'invalid_request_error', 'google');
		}
		for (const req of requests) {
			if (!req || typeof req !== 'object' || Array.isArray(req)) {
				return makeErrorResponse('each item in requests must be an object', 400, 'invalid_request_error', 'google');
			}
			const parsed = parseEmbedRequest(req as Record<string, unknown>);
			if (parsed.error || !parsed.item) {
				return makeErrorResponse(parsed.error || 'Invalid batchEmbedContents item', 400, 'invalid_request_error', 'google');
			}
			items.push(parsed.item);
			if (parsed.dimensions !== undefined && dimensions === undefined) {
				dimensions = parsed.dimensions;
			}
		}
	}

	return runProviderFailover({
		c,
		modelId,
		capableTypes: EMBEDDING_CAPABLE_TYPES,
		capabilityName: 'embedding',
		dialect: 'google',
		execute: async ({ candidate, requestId, ip, execCtx, startMs, clientSignal, clientKeyName }) => {
			const type = candidate.provider.type;
			const targetModel = candidate.matchedModel || modelId;
			const cleanedModel = targetModel.replace(/^(google\/|models\/)+/, '');

			let vectors: number[][];
			let promptTokens = 0;

			if (type === 'google_ai_studio') {
				const res = await fetchGoogleStudioEmbeddings(candidate, cleanedModel, items, dimensions, clientSignal);
				vectors = res.vectors;
				promptTokens = res.promptTokens;
			} else if (type === 'vertex_ai') {
				const res = await fetchVertexEmbeddings(candidate, cleanedModel, items, dimensions, clientSignal);
				vectors = res.vectors;
				promptTokens = res.promptTokens;
			} else {
				// OpenAI-compatible provider: translate Gemini embedding request/response.
				const raw = await fetchOpenAIEmbeddingsRaw(
					candidate,
					{
						model: targetModel,
						input: items.length === 1 ? items[0].text : items.map((i) => i.text),
						...(dimensions ? { dimensions } : {}),
					},
					clientSignal,
				);
				const dataArr = Array.isArray(raw.data) ? raw.data : [];
				if (dataArr.length === 0) {
					throw new UpstreamHttpError(502, 'OpenAI embedding response contained no vectors');
				}
				const sorted = [...dataArr].sort((a: any, b: any) => (Number(a?.index) || 0) - (Number(b?.index) || 0));
				vectors = sorted.map((entry: any) => {
					if (!Array.isArray(entry?.embedding)) {
						throw new UpstreamHttpError(502, 'OpenAI embedding item missing numeric vector');
					}
					return entry.embedding as number[];
				});
				const usage = raw.usage as Record<string, unknown> | undefined;
				promptTokens = toPosInt(usage?.prompt_tokens) || toPosInt(usage?.input_tokens) || toPosInt(usage?.total_tokens);
			}

			if (execCtx) {
				execCtx.waitUntil(recordUsage(
					c.env,
					candidate.provider.id,
					cleanedModel,
					ip,
					{ prompt: promptTokens, completion: 0 },
					true,
					Date.now() - startMs,
					requestId,
					false,
					{ endpoint: action },
					0,
					0,
					clientKeyName,
				));
			}

			const responseBody = action === 'embedContent'
				? { embedding: { values: vectors[0] } }
				: { embeddings: vectors.map((values) => ({ values })) };

			return new Response(JSON.stringify(responseBody), {
				status: 200,
				headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
			});
		},
	});
}
