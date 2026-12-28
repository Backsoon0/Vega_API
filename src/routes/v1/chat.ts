// src/routes/v1/chat.ts
// OpenAI-compatible /v1/chat/completions — uses AI SDK streamText/generateText
// Supports all providers (OpenAI, Google, Vertex AI, Anthropic) with fallback
//
// POST /v1/chat/completions — streaming (stream=true) + non-streaming

import { Hono } from 'hono';
import type { Context } from 'hono';
import { streamText, generateText, jsonSchema } from 'ai';
import type { Env } from '../../types.js';
import type { ProviderMatch } from '../../router.js';
import { findProviderForModel } from '../../router.js';
import { createModelFromProvider } from '../../ai-providers.js';
import { getVertexAccessToken, getVertexServiceTierHeaders, isVertexApiKeyMode } from '../../google-auth.js';
import { recordUsage, extractCacheTokens, extractOpenAICacheTokens } from '../../usage.js';
import { getFailoverEnabled } from '../../config.js';
import { getClientKeyName } from '../../middleware/auth.js';
import { isProviderAllowed, recordFailure as recordCBFailure, recordSuccess as recordCBSuccess } from '../../circuit-breaker.js';
import {
	toJsonErrorBody,
	buildErrorHeaders,
	toProxySafeErrorStatus,
	extractUpstreamErrorMessage,
	errorTypeForStatus,
	isHtmlResponse,
} from '../../upstream-errors.js';
import { shouldUseAISDKForGoogleTools } from '../../google-tool-mode.js';
import { getClientIp, anySignal } from '../../request-util.js';
import {
	getUpstreamTimeouts,
	createUpstreamTimeout,
	readWithIdleTimeout,
	isTimeoutError,
	isClientAbortError,
} from '../../upstream-timeout.js';
import {
	normalizeGoogleOpenAIThinking,
	buildGoogleAISDKThinkingConfig,
	ThoughtTagStreamParser,
	normalizeStreamDeltaReasoning,
	normalizeMessageReasoning,
} from '../../google-thinking.js';
import { normalizeOpenAIBaseUrl } from './upstream-util.js';

export const v1ChatRoutes = new Hono<{ Bindings: Env }>();

/** Maximum request body size: 5 MB */
const MAX_BODY_SIZE = 5_242_880;

// 4xx codes that indicate a client-side problem — switching providers won't help.
// Module-scope so both the route loop and the handler functions can reference it.
const FATAL_4XX = new Set([400, 401, 403]);

// ---- Helpers ----

/** JSON-escape a string for inline embedding (faster than full object stringify) */
function escJson(s: string): string {
	return JSON.stringify(s).slice(1, -1);
}

/**
 * Extract ALL system/developer message contents from the messages array.
 * Removes system/developer messages in-place and joins non-empty texts.
 * Passed as the top-level `instructions` parameter to streamText/generateText
 * (ai@7 rejects any `role: 'system'` entry left inside `messages`).
 */
function extractSystem(messages: Array<{ role: string; content: unknown }>): string | undefined {
	const parts: string[] = [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role !== 'system' && m.role !== 'developer') continue;
		messages.splice(i, 1);
		let text = '';
		if (typeof m.content === 'string') {
			text = m.content;
		} else if (Array.isArray(m.content)) {
			text = m.content
				.filter((p: any) => p?.type === 'text')
				.map((p: any) => String(p.text ?? ''))
				.join('\n');
		}
		if (text.length > 0) parts.unshift(text);
	}
	return parts.length > 0 ? parts.join('\n\n') : undefined;
}

/**
 * Convert OpenAI chat completions messages to AI SDK model-message format.
 *
 * OpenAI: { role, content: string | array<{ type, text/image_url }>, tool_calls?, tool_call_id? }
 * AI SDK: { role, content: string | array<TextPart|FilePart|ReasoningPart|ToolCallPart|ToolResultPart> }
 *
 * This must round-trip tool calls (assistant `tool_calls`) and tool results
 * (`role: 'tool'`) so the Google provider can replay them with a valid
 * `thoughtSignature` (or inject the `skip_thought_signature_validator` sentinel
 * for Gemini 3). Without this, Google OpenAI-compat proxies reject replayed
 * function-call history with a 400 "Function call is missing a thought_signature".
 */
function openaiToAISDKMessages(
	openaiMessages: Array<{ role: string; content: unknown; name?: string; tool_calls?: any; tool_call_id?: string; reasoning_content?: string }>,
): Array<{ role: string; content: any }> {
	// Map tool_call_id → tool name. OpenAI `tool` messages only carry the id,
	// but the AI SDK tool-result part needs the tool name (from the prior
	// assistant `tool_calls`).
	const toolNameById = new Map<string, string>();
	for (const msg of openaiMessages) {
		if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
			for (const tc of msg.tool_calls) {
				if (tc && tc.id && tc.function?.name) toolNameById.set(tc.id, tc.function.name);
			}
		}
	}

	return openaiMessages.map((msg) => {
		// Map `developer` role (OpenAI o1/O3) → `system` (AI SDK compatible)
		const role = msg.role === 'developer' ? 'system' : msg.role;
		const content = msg.content;

		// Tool result → `tool` message with tool-result part(s).
		if (role === 'tool') {
			const toolCallId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : '';
			const toolName = toolNameById.get(toolCallId) || msg.name || 'tool';
			const text =
				typeof content === 'string' ? content
				: Array.isArray(content) ? content.map((p: any) => String(p?.text ?? '')).join('\n')
				: String(content ?? '');
			return { role: 'tool', content: [{ type: 'tool-result', toolCallId, toolName, output: { type: 'text', value: text } }] };
		}

		// Assistant message → text + tool-call parts.
		// Note: `reasoning_content` is deliberately dropped here. Prior thoughts
		// cannot be re-signed (Gemini thought_signature / Anthropic thinking
		// signature) from OpenAI-compat history, so sending them back to the
		// provider triggers a 400. The Google path strips them earlier anyway.
		if (role === 'assistant') {
			const parts: Array<any> = [];
			if (typeof content === 'string' && content.length > 0) {
				parts.push({ type: 'text', text: content });
			} else if (Array.isArray(content)) {
				for (const part of content) {
					if (part?.type === 'text') {
						if (String(part.text || '').length > 0) parts.push({ type: 'text', text: String(part.text) });
					} else if (part?.type === 'image_url') {
						const url = part.image_url?.url || '';
						let mediaType = 'image/png';
						const match = url.match(/^data:(image\/[a-zA-Z0-9.+-]+);/i);
						if (match) mediaType = match[1];
						parts.push({ type: 'file', data: url, mediaType });
					}
				}
			}
			if (Array.isArray(msg.tool_calls)) {
				for (const tc of msg.tool_calls) {
					let input: unknown = tc?.function?.arguments;
					if (typeof input === 'string') {
						try { input = JSON.parse(input); } catch { /* keep raw string */ }
					}
					parts.push({ type: 'tool-call', toolCallId: tc?.id, toolName: tc?.function?.name, input });
				}
			}
			return { role: 'assistant', content: parts };
		}

		// System / user messages.
		if (typeof content === 'string') {
			return { role, content };
		}
		if (Array.isArray(content)) {
			const parts = content
				.map((part: any) => {
					switch (part.type) {
						case 'text':
							return { type: 'text', text: String(part.text || '') };
					case 'image_url': {
						const url = part.image_url?.url || '';
						let mediaType = 'image/png';
						const match = url.match(/^data:(image\/[a-zA-Z0-9.+-]+);/i);
						if (match) mediaType = match[1];
						return {
							type: 'file' as const,
							data: url,
							mediaType,
						};
					}
						default:
							return { type: 'text' as const, text: String(part.text || '') };
					}
				})
				.filter((p) => p.type === 'text' ? (p.text?.length || 0) > 0 : true);
			return { role, content: parts };
		}
		return { role, content: '' };
	});
}

/**
 * Detect whether the request replays a prior assistant tool call in its history.
 * Google's OpenAI-compat endpoint cannot round-trip those without a Gemini
 * thought signature, so such requests must go through the AI SDK provider.
 */
function hasReplayedToolCalls(body: Record<string, unknown>): boolean {
	const messages = body.messages;
	if (!Array.isArray(messages)) return false;
	return messages.some(
		(m: any) => m && m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0,
	);
}

/**
 * Google OpenAI-compat rejects replayed assistant `reasoning_content` (thoughts)
 * that aren't signed with a Gemini thought signature. Strip them from the
 * message history forwarded to Google so the request isn't rejected. Tool calls
 * are preserved (the AI SDK path, used when tool calls are present, injects the
 * proper sentinel instead).
 */
function stripReasoningForGoogle(body: Record<string, unknown>): Record<string, unknown> {
	const messages = body.messages;
	if (!Array.isArray(messages)) return body;
	const cleaned = messages.map((m: any) => {
		if (m && m.role === 'assistant' && (m.reasoning_content !== undefined || m.reasoning !== undefined)) {
			const copy = { ...m };
			delete copy.reasoning_content;
			delete copy.reasoning;
			return copy;
		}
		return m;
	});
	return { ...body, messages: cleaned };
}

/**
 * Convert OpenAI `tools` (function definitions) to an AI SDK v7 ToolSet so the
 * model can actually invoke tools through the AI SDK provider. OpenAI tool
 * definitions are `{ type: 'function', function: { name, description, parameters } }`;
 * AI SDK v7 expects `{ [name]: { description?, inputSchema: jsonSchema(...) } }`.
 */
function openaiToolsToAISDK(tools: unknown): Record<string, { description?: string; inputSchema: ReturnType<typeof jsonSchema> }> | undefined {
	if (!Array.isArray(tools)) return undefined;
	const result: Record<string, { description?: string; inputSchema: ReturnType<typeof jsonSchema> }> = {};
	for (const t of tools) {
		if (t?.type === 'function' && t?.function?.name) {
			const fn = t.function;
			const schema = fn.parameters && typeof fn.parameters === 'object'
				? fn.parameters
				: { type: 'object', properties: {} };
			result[fn.name] = {
				description: typeof fn.description === 'string' ? fn.description : undefined,
				inputSchema: jsonSchema(schema),
			};
		}
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Convert OpenAI `tool_choice` to an AI SDK toolChoice so the model can be
 * told whether to call tools (or a specific one).
 *
 * OpenAI: "auto" | "none" | "required" | "any" | { type: "function", function: { name } }
 * AI SDK:  "auto" | "none" | "required" | { type: "tool", toolName }
 * (Gemini's `any` mode is expressed as AI SDK `required`; `validated` is a
 * Gemini-native mode OpenAI-compatible clients don't send.)
 */
function buildToolChoice(toolChoice: unknown): unknown {
	if (typeof toolChoice === 'string') {
		if (toolChoice === 'auto' || toolChoice === 'none') return toolChoice;
		// "required" (OpenAI) and "any" (Gemini-style) both mean "force a tool call".
		if (toolChoice === 'required' || toolChoice === 'any') return 'required';
		return undefined;
	}
	if (toolChoice && typeof toolChoice === 'object') {
		const tc = toolChoice as Record<string, any>;
		if (tc.type === 'function' && tc.function?.name) return { type: 'tool', toolName: String(tc.function.name) };
		if (tc.name) return { type: 'tool', toolName: String(tc.name) };
	}
	return undefined;
}

/**
 * Map AI SDK finishReason to OpenAI finish_reason.
 */
function mapFinishReason(reason: string): string {
	switch (reason) {
		case 'stop':
			return 'stop';
		case 'length':
			return 'length';
		case 'content-filter':
			return 'content_filter';
		case 'tool-calls':
			return 'tool_calls';
		default:
			return 'stop';
	}
}

/**
 * Build AI SDK providerOptions from request body.
 * Detects thinking-related fields (Anthropic/Google/OpenAI formats) and maps them
 * to provider-native options so thinking/reasoning is enabled at the API level.
 */
function buildProviderOptions(
	body: Record<string, unknown>,
	providerType?: string,
	modelId?: string,
): Record<string, Record<string, any>> {
	const opts: Record<string, Record<string, any>> = {};

	if (body.thinking && typeof body.thinking === 'object' && body.thinking !== null) {
		const t = body.thinking as Record<string, unknown>;
		// Anthropic format: { thinking: { type: "disabled" } } or { thinking: { type: "enabled", budget_tokens: 4000 } }
		opts.anthropic = { thinking: t };
	}

	if (providerType === 'google_ai_studio' || providerType === 'vertex_ai') {
		const googleThinking = buildGoogleAISDKThinkingConfig(body, modelId || String(body.model || ''));
		if (googleThinking) {
			opts.google = { thinkingConfig: googleThinking };
		}
	} else {
		// Legacy fallback when providerType is unspecified
		if (body.thinking && typeof body.thinking === 'object' && body.thinking !== null) {
			const t = body.thinking as Record<string, unknown>;
			if (t.type === 'disabled') {
				opts.google = { thinkingConfig: { thinkingBudget: 0 } };
			} else if (t.type === 'enabled') {
				const budget = typeof t.budget_tokens === 'number' ? t.budget_tokens : 8192;
				opts.google = { thinkingConfig: { thinkingBudget: budget, includeThoughts: true } };
			}
		}
		if (body.thinking_config && typeof body.thinking_config === 'object' && body.thinking_config !== null) {
			const tc = body.thinking_config as Record<string, unknown>;
			opts.google = {
				...(opts.google || {}),
				thinkingConfig: { ...tc, includeThoughts: tc.includeThoughts ?? true },
			};
		}
	}

	// OpenAI reasoning format: { reasoning_effort: "medium" }
	if (body.reasoning_effort && typeof body.reasoning_effort === 'string') {
		opts.openai = { ...(opts.openai || {}), reasoningEffort: body.reasoning_effort };
	}

	return opts;
}

// ---- Stream handler: AI SDK fullStream → OpenAI SSE ----

// ---- Direct fetch handlers (openai type only — no AI SDK overhead) ----

/**
 * Direct streaming handler for OpenAI-compatible providers.
 * Bypasses the AI SDK entirely: raw fetch + SSE passthrough with string-scan
 * reasoning remap. Eliminates the triple-layer SSE parse.
 */
async function handleOpenAIDirectStream(
	body: Record<string, unknown>,
	requestId: string,
	provider: ProviderMatch,
	env: Env,
	ip: string,
	execCtx: ExecutionContext | undefined,
	startMs: number,
	skipVersioning = false,
	clientSignal: AbortSignal,
	clientKeyName: string,
	isLastAttempt: boolean,
): Promise<Response> {
	const modelId = String(body.model).trim();
	const apiKey = provider.provider.config.apiKey;
	const rawBaseUrl = provider.provider.config.baseUrl || 'https://api.openai.com/v1';
	const baseUrl = skipVersioning ? rawBaseUrl.replace(/\/+$/, '') : normalizeOpenAIBaseUrl(rawBaseUrl);

	const upstreamBody = { ...body };
	upstreamBody.stream = true;

	const isGoogleStudio = baseUrl.includes('generativelanguage.googleapis.com');
	const isVertexOpenAI = baseUrl.includes('aiplatform.googleapis.com');
	const isVertexApiKey = isVertexOpenAI && apiKey && apiKey.length < 200;
	const isGoogleCompat = isGoogleStudio || isVertexOpenAI;
	// Google's OpenAI-compat layer authenticates via `Authorization: Bearer <API key>`
	// (x-goog-api-key alone returns 400 "Missing or invalid Authorization header").
	// Send both headers: Bearer satisfies the OpenAI-compat endpoint, x-goog-api-key
	// stays for endpoints that read the native header.
	const vertexTierHeaders = isVertexOpenAI ? getVertexServiceTierHeaders(provider.provider.config, provider.matchedModel || modelId) : {};
	const authHeaders: Record<string, string> = isGoogleStudio
		? { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}`, 'x-goog-api-key': apiKey }
		: isVertexApiKey
			? { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey, ...vertexTierHeaders }
			: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}`, ...vertexTierHeaders };

	const timeouts = getUpstreamTimeouts(env);
	// Connect timeout: covers TCP + TLS + waiting for response headers.
	// Configurable & platform-aware (180s Cloud Run, 120s Cloudflare, 55s Vercel).
	// Cancelled once fetch resolves so streaming body reads use idleTimeoutMs instead.
	const connectTimeout = createUpstreamTimeout(timeouts.connectTimeoutMs, 'connect');
	let upstreamResponse: Response;
	try {
		upstreamResponse = await fetch(`${baseUrl}/chat/completions`, {
			method: 'POST',
			headers: authHeaders,
			body: JSON.stringify(upstreamBody),
			signal: anySignal(connectTimeout.controller.signal, clientSignal),
		});
	} catch (err) {
		throw connectTimeout.classifyError(err, clientSignal);
	} finally {
		connectTimeout.clear();
	}

	if (!upstreamResponse.ok) {
		const errText = await upstreamResponse.text().catch(() => '');
		// Record usage only on the final attempt or for definitive client errors —
		// otherwise a retried/failover request would be double-counted.
		if (execCtx && (isLastAttempt || FATAL_4XX.has(upstreamResponse.status))) {
			execCtx.waitUntil(recordUsage(env, provider.provider.id, modelId, ip,
				{ prompt: 0, completion: 0 }, false, Date.now() - startMs, requestId, true,
				{ errorType: 'upstream_error', errorMessage: errText.slice(0, 300) },
				0, 0, clientKeyName,
			));
		}
		return new Response(toJsonErrorBody(errText, `Upstream ${upstreamResponse.status}`, 'openai', upstreamResponse.status), {
			status: upstreamResponse.status,
			headers: buildErrorHeaders({ 'Content-Type': 'application/json', 'x-request-id': requestId }, upstreamResponse.status, upstreamResponse.headers),
		});
	}

	if (isHtmlResponse(upstreamResponse)) {
		const htmlText = await upstreamResponse.text().catch(() => '');
		const summary = extractUpstreamErrorMessage(htmlText, 300);
		throw new Error(`Upstream returned unexpected HTML response${summary ? `: ${summary}` : ''}`);
	}

	// Prefetch first SSE data line to detect immediate stream errors (rate limits, quota).
	// Drains all complete lines buffered in each chunk so leading comments / blank lines
	// never stall waiting for a second TCP packet.
	const reader = upstreamResponse.body!.getReader();
	const decoder = new TextDecoder();
	let prefetchBuf = '';
	let prefetchError: string | null = null;
	let firstDataLine: string | null = null;

	try {
		prefetchLoop: while (true) {
			const { done, value } = await readWithIdleTimeout(reader, timeouts.connectTimeoutMs, 'first_chunk');
			if (done) {
				prefetchBuf += decoder.decode();
			} else {
				prefetchBuf += decoder.decode(value, { stream: true });
			}

			let pos = 0;
			let nlIdx: number;
			while ((nlIdx = prefetchBuf.indexOf('\n', pos)) >= 0) {
				const line = prefetchBuf.slice(pos, nlIdx);
				pos = nlIdx + 1;
				if (line.length === 0 || !line.startsWith('data:')) continue;
				firstDataLine = line;
				const json = line.slice(line.startsWith('data: ') ? 6 : 5).trim();
				if (json !== '[DONE]') {
					try {
						const parsed = JSON.parse(json);
						if (parsed?.error) {
							prefetchError = parsed.error.message || JSON.stringify(parsed.error);
						}
					} catch { /* not valid JSON */ }
				}
				prefetchBuf = prefetchBuf.slice(pos);
				break prefetchLoop;
			}
			if (pos > 0) prefetchBuf = prefetchBuf.slice(pos);
			if (done) break;
		}
	} catch (err) {
		// Failure is recorded once by the failover loop's catch (single choke point).
		reader.releaseLock();
		throw err;
	}

	if (prefetchError) {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
		throw new Error(`Upstream stream error: ${prefetchError}`);
	}

	if (firstDataLine) {
		prefetchBuf = firstDataLine + '\n' + prefetchBuf;
	}

	const encoder = new TextEncoder();
	const created = Math.floor(Date.now() / 1000);
	const REASONING_KEY = '"reasoning_content":"';
	const REASONING_ALT_KEY = '"reasoning":';
	const CONTENT_KEY = '"content":';
	const tagParser = isGoogleCompat ? new ThoughtTagStreamParser() : null;

	let streamCancelled = false;
	let activeHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

	const stream = new ReadableStream({
		async start(controller) {
			let streamError = false;
			let streamErrorMsg = '';
			let lastPromptTokens = 0;
			let lastCompletionTokens = 0;
			let lastCacheRead = 0;
			let lastCacheCreation = 0;
			let pendingFinishReason: string | null = null;
			let doneSent = false;

			const safeEnqueue = (chunk: Uint8Array) => {
				if (streamCancelled) return;
				try {
					controller.enqueue(chunk);
				} catch {
					streamCancelled = true;
				}
			};
			const safeClose = () => {
				if (streamCancelled) return;
				try {
					controller.close();
				} catch { /* already closed/errored */ }
			};
			const flushTagParser = () => {
				if (!tagParser) return;
				const tail = tagParser.flush();
				if (tail.reasoning) {
					safeEnqueue(encoder.encode(
						`data: ${JSON.stringify({
							id: requestId, object: 'chat.completion.chunk', created, model: modelId,
							choices: [{ index: 0, delta: { reasoning_content: tail.reasoning }, finish_reason: null }],
						})}\n\n`,
					));
				}
				if (tail.content) {
					safeEnqueue(encoder.encode(
						`data: ${JSON.stringify({
							id: requestId, object: 'chat.completion.chunk', created, model: modelId,
							choices: [{ index: 0, delta: { content: tail.content }, finish_reason: null }],
						})}\n\n`,
					));
				}
			};
			const emitFinishChunk = (usage: unknown) => {
				flushTagParser();
				const u = usage && typeof usage === 'object' ? usage : undefined;
				safeEnqueue(encoder.encode(
					`data: ${JSON.stringify({
						id: requestId, object: 'chat.completion.chunk', created, model: modelId,
						choices: [{ index: 0, delta: {}, finish_reason: pendingFinishReason! }],
						...(u ? { usage: u } : {}),
					})}\n\n`,
				));
				pendingFinishReason = null;
			};

			const emitNormalizedDelta = (parsed: any, delta: Record<string, any>): boolean => {
				const norm = normalizeStreamDeltaReasoning(delta, tagParser);
				if (!norm.handled) return false;
				delete delta.reasoning_content;
				delete delta.reasoning;
				delete delta.content;
				if (delta.extra_content?.google?.thought !== undefined) {
					delete delta.extra_content.google.thought;
					if (Object.keys(delta.extra_content.google).length === 0) delete delta.extra_content.google;
					if (Object.keys(delta.extra_content).length === 0) delete delta.extra_content;
				}
				if (norm.reasoning) {
					// Shallow-clone without re-parsing JSON
					const rChunk = {
						...parsed,
						choices: [
							{
								...parsed.choices[0],
								finish_reason: null,
								delta: {
									...(delta.role ? { role: delta.role } : {}),
									reasoning_content: norm.reasoning,
								},
							},
						],
					};
					safeEnqueue(encoder.encode(`data: ${JSON.stringify(rChunk)}\n\n`));
				}
				const hasOtherDeltaFields = Object.keys(delta).some((k) => k !== 'role');
				if (norm.content || hasOtherDeltaFields) {
					if (norm.content) delta.content = norm.content;
					const cChunk = {
						...parsed,
						choices: [{ ...parsed.choices[0], finish_reason: null, delta }],
					};
					safeEnqueue(encoder.encode(`data: ${JSON.stringify(cChunk)}\n\n`));
				}
				return true;
			};

			const processLine = (line: string) => {
				if (streamCancelled) return;
				if (!line.startsWith('data:')) {
					safeEnqueue(encoder.encode(line + '\n'));
					return;
				}

				const json = line.slice(line.startsWith('data: ') ? 6 : 5).trim();
				if (json === '[DONE]') {
					flushTagParser();
					if (pendingFinishReason !== null) emitFinishChunk(undefined);
					safeEnqueue(encoder.encode('data: [DONE]\n\n'));
					doneSent = true;
					return;
				}

				// Line-feature scan, computed once per line and reused by every branch.
				// Avoid parsing OpenAI's ubiquitous `"usage":null` chunks on the fast path.
				const usageIdx = json.indexOf('"usage"');
				const hasNonNullUsage =
					usageIdx >= 0 &&
					json.indexOf('"usage":null', usageIdx) !== usageIdx &&
					!/^"usage"\s*:\s*null\b/.test(json.slice(usageIdx, usageIdx + 24));
				const frKeyIdx = json.indexOf('"finish_reason"');
				const hasFinishReason =
					frKeyIdx >= 0 &&
					json.indexOf('"finish_reason":null', frKeyIdx) !== frKeyIdx &&
					/"finish_reason"\s*:\s*"/.test(json.slice(frKeyIdx, frKeyIdx + 48));
				const errIdx = json.indexOf('"error"');

				// Flush a held finish chunk before any other data event, except a
				// usage-only chunk (whose counts merge into the held chunk below).
				if (pendingFinishReason !== null && !(hasNonNullUsage && !hasFinishReason)) {
					emitFinishChunk(undefined);
				}

				// Error chunk from upstream (e.g., rate limit, quota exhausted)
				if (errIdx >= 0) {
					try {
						const parsed = JSON.parse(json);
						if (parsed?.error) {
							streamError = true;
							streamErrorMsg = parsed.error.message || JSON.stringify(parsed.error);
						}
					} catch { /* ignore parse errors */ }
					safeEnqueue(encoder.encode(line + '\n'));
					return;
				}

				// Usage chunk without finish_reason (e.g. {"choices":[],"usage":{...}})
				if (hasNonNullUsage && !hasFinishReason) {
					try {
						const parsed = JSON.parse(json);
						if (parsed?.usage && typeof parsed.usage === 'object') {
							lastPromptTokens = parsed.usage.prompt_tokens || 0;
							lastCompletionTokens = parsed.usage.completion_tokens || 0;
							const cache = extractOpenAICacheTokens(parsed.usage);
							if (cache.cacheReadInputTokens > 0) lastCacheRead = cache.cacheReadInputTokens;
							if (cache.cacheCreationInputTokens > 0) lastCacheCreation = cache.cacheCreationInputTokens;
							// Trailing usage-only chunk after a held finish chunk: merge into
							// the finish chunk and stop so we don't emit a duplicate usage chunk.
							if (pendingFinishReason !== null && (!Array.isArray(parsed.choices) || parsed.choices.length === 0)) {
								emitFinishChunk(parsed.usage);
								return;
							}
						}
					} catch { /* ignore parse errors */ }
				}

				// Finish event: emit any co-located delta content/reasoning/tool_calls FIRST
				// so trailing tokens on the finish chunk are never lost, then emit/hold finish.
				if (hasFinishReason) {
					try {
						const parsed = JSON.parse(json);
						const choice = parsed?.choices?.[0];
						const delta = choice?.delta;
						if (delta && typeof delta === 'object') {
							const hasDeltaPayload =
								(typeof delta.content === 'string' && delta.content.length > 0) ||
								(typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) ||
								(typeof delta.reasoning === 'string' && delta.reasoning.length > 0) ||
								(Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0);
							if (hasDeltaPayload) {
								if (!emitNormalizedDelta(parsed, delta)) {
									const deltaChunk = {
										...parsed,
										choices: [{ ...choice, finish_reason: null }],
									};
									delete deltaChunk.usage;
									safeEnqueue(encoder.encode(`data: ${JSON.stringify(deltaChunk)}\n\n`));
								}
							}
						}
						const usage = parsed?.usage;
						const hasUsage = usage && typeof usage === 'object';
						if (hasUsage) {
							lastPromptTokens = usage.prompt_tokens || 0;
							lastCompletionTokens = usage.completion_tokens || 0;
							const cache = extractOpenAICacheTokens(usage);
							if (cache.cacheReadInputTokens > 0) lastCacheRead = cache.cacheReadInputTokens;
							if (cache.cacheCreationInputTokens > 0) lastCacheCreation = cache.cacheCreationInputTokens;
						}
						const fr = choice?.finish_reason || 'stop';
						const finishReason = fr === 'stop' ? 'stop' : fr === 'length' ? 'length'
							: fr === 'tool_calls' ? 'tool_calls' : fr === 'content_filter' ? 'content_filter' : 'stop';
						pendingFinishReason = finishReason;
						if (hasUsage) emitFinishChunk(usage);
					} catch { /* ignore parse errors */ }
					return;
				}

				// Normalize Gemini/reasoning deltas (order-independent reasoning_content + content check)
				const rcIdx = json.indexOf(REASONING_KEY);
				const needsReasoningRewrite =
					(rcIdx >= 0 && json.indexOf(CONTENT_KEY) >= 0) ||
					json.indexOf(REASONING_ALT_KEY) >= 0 ||
					(isGoogleCompat && (
						json.indexOf('"extra_content"') >= 0 ||
						json.indexOf('<') >= 0 ||
						json.indexOf('\\u003c') >= 0 ||
						json.indexOf('\\u003C') >= 0 ||
						(tagParser !== null && tagParser.hasPendingState())
					));

				if (needsReasoningRewrite) {
					try {
						const parsed = JSON.parse(json);
						const delta = parsed?.choices?.[0]?.delta;
						if (delta && typeof delta === 'object' && emitNormalizedDelta(parsed, delta)) {
							return;
						}
					} catch { /* fall through to raw passthrough */ }
				}

				// Normal chunk: zero-parse passthrough
				safeEnqueue(encoder.encode(line + '\n'));
			};

			// SSE heartbeat: send comment every 15s to keep connection alive
			const HEARTBEAT_MS = 15_000;
			let lastActivity = Date.now();
			activeHeartbeatTimer = setInterval(() => {
				if (streamCancelled) return;
				if (Date.now() - lastActivity >= HEARTBEAT_MS) {
					safeEnqueue(encoder.encode(': heartbeat\n\n'));
					lastActivity = Date.now();
				}
			}, HEARTBEAT_MS);

			let buf = prefetchBuf;
			let firstDrain = true;

			try {
				while (!streamCancelled) {
					if (firstDrain) {
						firstDrain = false;
					} else {
						const { done, value } = await readWithIdleTimeout(reader, timeouts.idleTimeoutMs, 'idle');
						if (done) break;
						lastActivity = Date.now();
						buf += decoder.decode(value, { stream: true });
					}

					// Scan with moving offset (O(N) instead of O(N^2) per-line slicing)
					let pos = 0;
					let nl: number;
					while (!streamCancelled && (nl = buf.indexOf('\n', pos)) >= 0) {
						const line = buf.slice(pos, nl);
						pos = nl + 1;
						processLine(line);
					}
					if (pos > 0) buf = buf.slice(pos);
				}

				// Flush trailing decoder bytes and any final unterminated SSE line
				if (!streamCancelled) {
					buf += decoder.decode();
					const tailLine = buf.trim();
					if (tailLine) processLine(tailLine);
				}

				if (!streamCancelled && !doneSent && !streamError) {
					flushTagParser();
					if (pendingFinishReason !== null) emitFinishChunk(undefined);
					safeEnqueue(encoder.encode('data: [DONE]\n\n'));
					doneSent = true;
				}
			} catch (err) {
				if (!streamCancelled) {
					streamError = true;
					streamErrorMsg = err instanceof Error ? err.message : String(err);
					safeEnqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: streamErrorMsg, type: 'server_error' } })}\n\n`));
					safeEnqueue(encoder.encode('data: [DONE]\n\n'));
				}
			} finally {
				if (activeHeartbeatTimer) {
					clearInterval(activeHeartbeatTimer);
					activeHeartbeatTimer = null;
				}
				try { reader.releaseLock(); } catch { /* already released */ }
				if (execCtx) {
					const errType = isTimeoutError(new Error(streamErrorMsg)) ? 'timeout_error' : 'stream_error';
					execCtx.waitUntil(recordUsage(env, provider.provider.id, modelId, ip,
						{ prompt: lastPromptTokens, completion: lastCompletionTokens },
						!streamError, Date.now() - startMs, requestId, true,
						streamError ? { errorType: errType, errorMessage: streamErrorMsg.slice(0, 300) } : {},
						lastCacheRead, lastCacheCreation, clientKeyName,
					));
				}
				if (!streamError && !streamCancelled) recordCBSuccess(provider.provider.id);
				safeClose();
			}
		},
		cancel() {
			streamCancelled = true;
			if (activeHeartbeatTimer) {
				clearInterval(activeHeartbeatTimer);
				activeHeartbeatTimer = null;
			}
			void reader.cancel().catch(() => {});
		},
	});

	return new Response(stream, {
		status: 200,
		headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'x-request-id': requestId },
	});
}

/**
 * Direct non-streaming handler for OpenAI-compatible providers.
 */
async function handleOpenAIDirectNonStream(
	body: Record<string, unknown>,
	requestId: string,
	provider: ProviderMatch,
	env: Env,
	ip: string,
	execCtx: ExecutionContext | undefined,
	startMs: number,
	skipVersioning = false,
	clientSignal: AbortSignal,
	clientKeyName: string,
	isLastAttempt: boolean,
): Promise<Response> {
	const modelId = String(body.model).trim();
	const apiKey = provider.provider.config.apiKey;
	const rawBaseUrl = provider.provider.config.baseUrl || 'https://api.openai.com/v1';
	const baseUrl = skipVersioning ? rawBaseUrl.replace(/\/+$/, '') : normalizeOpenAIBaseUrl(rawBaseUrl);

		const upstreamBody = { ...body };
		delete upstreamBody.stream;

		const isGoogleStudio = baseUrl.includes('generativelanguage.googleapis.com');
		const isVertexOpenAI = baseUrl.includes('aiplatform.googleapis.com');
		const isVertexApiKey = isVertexOpenAI && apiKey && apiKey.length < 200;
		const isGoogleCompat = isGoogleStudio || isVertexOpenAI;
		// Google's OpenAI-compat layer authenticates via `Authorization: Bearer <API key>`
		// (x-goog-api-key alone returns 400 "Missing or invalid Authorization header").
		const vertexTierHeaders = isVertexOpenAI ? getVertexServiceTierHeaders(provider.provider.config, provider.matchedModel || modelId) : {};
		const authHeaders: Record<string, string> = isGoogleStudio
			? { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}`, 'x-goog-api-key': apiKey }
			: isVertexApiKey
				? { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey, ...vertexTierHeaders }
				: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}`, ...vertexTierHeaders };

		const timeouts = getUpstreamTimeouts(env);
		const responseTimeout = createUpstreamTimeout(timeouts.nonStreamTimeoutMs, 'response');
		let upstreamResponse: Response;
		try {
			upstreamResponse = await fetch(`${baseUrl}/chat/completions`, {
				method: 'POST',
				headers: authHeaders,
				body: JSON.stringify(upstreamBody),
				signal: anySignal(responseTimeout.controller.signal, clientSignal),
			});
		} catch (err) {
			throw responseTimeout.classifyError(err, clientSignal);
		} finally {
			responseTimeout.clear();
		}

	if (!upstreamResponse.ok) {
		const errText = await upstreamResponse.text().catch(() => '');
		if (execCtx && (isLastAttempt || FATAL_4XX.has(upstreamResponse.status))) {
			execCtx.waitUntil(recordUsage(env, provider.provider.id, modelId, ip,
				{ prompt: 0, completion: 0 }, false, Date.now() - startMs, requestId, false,
				{ errorType: 'upstream_error', errorMessage: errText.slice(0, 300) },
				0, 0, clientKeyName,
			));
		}
		return new Response(toJsonErrorBody(errText, `Upstream ${upstreamResponse.status}`, 'openai', upstreamResponse.status), {
			status: upstreamResponse.status,
			headers: buildErrorHeaders({ 'Content-Type': 'application/json', 'x-request-id': requestId }, upstreamResponse.status, upstreamResponse.headers),
		});
	}

	if (isHtmlResponse(upstreamResponse)) {
		const htmlText = await upstreamResponse.text().catch(() => '');
		const summary = extractUpstreamErrorMessage(htmlText, 300);
		throw new Error(`Upstream returned unexpected HTML response${summary ? `: ${summary}` : ''}`);
	}

	const data: any = await upstreamResponse.json();
	const choice = data.choices?.[0];
	const msg = choice?.message || {};
	const usage = data.usage || {};
	// Extract cache hits from upstream usage — supports DeepSeek's
	// prompt_cache_hit_tokens, OpenAI-standard prompt_tokens_details.cached_tokens,
	// and other third-party shapes (see extractOpenAICacheTokens).
	const cache = extractOpenAICacheTokens(usage);

	if (execCtx) {
		execCtx.waitUntil(recordUsage(env, provider.provider.id, modelId, ip,
			{ prompt: usage.prompt_tokens || 0, completion: usage.completion_tokens || 0 },
			true, Date.now() - startMs, requestId, false, {},
			cache.cacheReadInputTokens, cache.cacheCreationInputTokens, clientKeyName,
		));
	}

	const normalized = normalizeMessageReasoning(msg, isGoogleCompat);
	const message: Record<string, unknown> = {
		role: 'assistant',
		content: normalized.content,
	};
	if (normalized.reasoning) {
		message.reasoning_content = normalized.reasoning;
	}
	if (msg.tool_calls?.length) {
		message.tool_calls = msg.tool_calls;
	}

	const fr = choice?.finish_reason || 'stop';
	const finishReason = fr === 'stop' ? 'stop' : fr === 'length' ? 'length'
		: fr === 'tool_calls' ? 'tool_calls' : fr === 'content_filter' ? 'content_filter' : 'stop';

	return new Response(JSON.stringify({
		id: requestId,
		object: 'chat.completion',
		created: Math.floor(Date.now() / 1000),
		model: modelId,
		choices: [{ index: 0, message, finish_reason: finishReason }],
		usage: {
			prompt_tokens: usage.prompt_tokens || 0,
			completion_tokens: usage.completion_tokens || 0,
			total_tokens: usage.total_tokens || 0,
			// Surface cache hits to clients in the standard OpenAI shape. If the
			// upstream already sent prompt_tokens_details, pass it through verbatim;
			// otherwise synthesize it from the extracted cache tokens.
			...(usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
				? { prompt_tokens_details: usage.prompt_tokens_details }
				: cache.cacheReadInputTokens > 0
					? { prompt_tokens_details: { cached_tokens: cache.cacheReadInputTokens } }
					: {}),
		},
	}), {
		status: 200,
		headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
	});
}

// ---- AI SDK stream handler ----

async function handleOpenAIStream(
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
	const model = createModelFromProvider(provider.provider, provider.matchedModel);

	const messages = openaiToAISDKMessages(
		(body.messages as Array<{ role: string; content: unknown }>) || [],
	);
	const system = extractSystem(messages);

	const timeouts = getUpstreamTimeouts(env);
	// First-chunk timeout: covers TCP + TLS + response headers + first stream part
	// (important for thinking models with large prompts). Cancelled once the first
	// part arrives so subsequent streaming is not affected.
	const connectTimeout = createUpstreamTimeout(timeouts.connectTimeoutMs, 'first_chunk');

	const result = streamText({
		model,
		messages: messages as any,
		instructions: system,
		maxOutputTokens: body.max_tokens as number | undefined,
		temperature: body.temperature as number | undefined,
		topP: body.top_p as number | undefined,
		stopSequences: (typeof body.stop === 'string' ? [body.stop] : body.stop) as string[] | undefined,
		tools: openaiToolsToAISDK(body.tools) as any,
		toolChoice: buildToolChoice(body.tool_choice) as any,
		providerOptions: buildProviderOptions(body, provider.provider.type, provider.matchedModel),
		headers: undefined,
		abortSignal: anySignal(connectTimeout.controller.signal, clientSignal),
	});

	// Prefetch until the first substantive part from AI SDK fullStream so we
	// actually wait for upstream connection + headers + first token/error.
	// In ai@7.x, fullStream synchronously emits `{ type: 'start' }` (and
	// `start-step`) BEFORE the HTTP request even connects — stopping at the first
	// iterator item would prematurely cancel connectTimeout and break failover!
	const streamIterator = result.fullStream[Symbol.asyncIterator]();
	const prefetchedParts: any[] = [];
	let prefetchError: string | null = null;
	let prefetchErrorStatus: number | undefined;
	const META_PARTS = new Set(['start', 'start-step', 'text-start', 'reasoning-start']);

	try {
		while (true) {
			const { value, done } = await streamIterator.next();
			if (done) break;
			if (!value) continue;
			if (value.type === 'error') {
				prefetchError = value.error instanceof Error
					? value.error.message
					: typeof value.error === 'string'
						? value.error
						: JSON.stringify(value.error);
				if (typeof (value.error as any)?.statusCode === 'number') {
					prefetchErrorStatus = (value.error as any).statusCode;
				}
				break;
			}
			prefetchedParts.push(value);
			if (!META_PARTS.has(value.type)) break;
		}
		connectTimeout.clear(); // Connected and received first substantive chunk
	} catch (err) {
		connectTimeout.clear(); // Timeout fired or connection error
		// Failure is recorded once by the failover loop's catch (single choke point).
		throw connectTimeout.classifyError(err, clientSignal);
	}

	if (prefetchError) {
		const err = new Error(`Upstream stream error: ${prefetchError}`) as Error & { statusCode?: number };
		if (prefetchErrorStatus !== undefined) err.statusCode = prefetchErrorStatus;
		throw err;
	}

	// Wrap iterator to replay all buffered prefetched parts seamlessly
	const parts: AsyncIterable<any> = {
		[Symbol.asyncIterator]() {
			let idx = 0;
			return {
				async next() {
					if (idx < prefetchedParts.length) {
						return { value: prefetchedParts[idx++], done: false };
					}
					return streamIterator.next();
				},
			};
		},
	};

	const encoder = new TextEncoder();
	const created = Math.floor(Date.now() / 1000);

	// Pre-compute constant SSE frame parts
	const chunkPfx = `data: {"id":"${requestId}","object":"chat.completion.chunk","created":${created},"model":"${escJson(modelId)}","choices":[{"index":0,"delta":{"content":"`;
	const chunkSfx = `"},"finish_reason":null}]}\n\n`;
	const reasoningPfx = `data: {"id":"${requestId}","object":"chat.completion.chunk","created":${created},"model":"${escJson(modelId)}","choices":[{"index":0,"delta":{"reasoning_content":"`;
	const reasoningSfx = `"},"finish_reason":null}]}\n\n`;

	let aiStreamCancelled = false;
	let aiHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

	const stream = new ReadableStream({
		async start(controller) {
			let contentFiltered = false;
			let streamError = false;
			let streamErrorMsg = '';
			let lastPromptTokens = 0;
			let lastCompletionTokens = 0;
			// Index for parallel tool calls within one assistant response, so two
			// calls in the same response don't collide on index 0 in the client.
			let toolCallIndex = 0;

			const safeEnqueue = (chunk: Uint8Array) => {
				if (aiStreamCancelled) return;
				try {
					controller.enqueue(chunk);
				} catch {
					aiStreamCancelled = true;
				}
			};

			// SSE heartbeat: send comment every 15s to keep connection alive
			const HEARTBEAT_MS = 15_000;
			let lastActivity = Date.now();
			aiHeartbeatTimer = setInterval(() => {
				if (aiStreamCancelled) return;
				if (Date.now() - lastActivity >= HEARTBEAT_MS) {
					safeEnqueue(encoder.encode(': heartbeat\n\n'));
					lastActivity = Date.now();
				}
			}, HEARTBEAT_MS);

			try {
				for await (const part of parts) {
					if (aiStreamCancelled) break;
					lastActivity = Date.now();
					switch (part.type) {
				case 'text-delta':
					safeEnqueue(encoder.encode(chunkPfx + escJson(part.text) + chunkSfx));
					break;

						case 'finish': {
							const finishReason = mapFinishReason(part.finishReason);
							contentFiltered = part.finishReason === 'content-filter';
							lastPromptTokens = part.totalUsage?.inputTokens || 0;
							lastCompletionTokens = part.totalUsage?.outputTokens || 0;
							safeEnqueue(
								encoder.encode(
									`data: ${JSON.stringify({
										id: requestId,
										object: 'chat.completion.chunk',
										created,
										model: modelId,
										choices: [
											{
												index: 0,
												delta: {},
												finish_reason: finishReason,
											},
										],
										usage: {
											prompt_tokens: lastPromptTokens,
											completion_tokens: lastCompletionTokens,
											total_tokens: part.totalUsage?.totalTokens || 0,
										},
									})}\n\n`,
								),
							);
							safeEnqueue(encoder.encode('data: [DONE]\n\n'));
							toolCallIndex = 0; // next assistant turn starts fresh
							break;
						}

					case 'error': {
						streamError = true;
						streamErrorMsg = part.error instanceof Error
							? part.error.message
							: typeof part.error === 'string'
								? part.error
								: JSON.stringify(part.error);
						safeEnqueue(
							encoder.encode(
								`data: ${JSON.stringify({
									error: { message: streamErrorMsg, type: 'server_error' },
								})}\n\n`,
							),
						);
						safeEnqueue(encoder.encode('data: [DONE]\n\n'));
						break;
					}

				case 'reasoning-delta':
					safeEnqueue(encoder.encode(reasoningPfx + escJson(part.text) + reasoningSfx));
					break;

					case 'tool-call':
						safeEnqueue(
							encoder.encode(
								`data: ${JSON.stringify({
									id: requestId,
									object: 'chat.completion.chunk',
									created,
									model: modelId,
									choices: [{
										index: 0,
										delta: {
											tool_calls: [{
												index: toolCallIndex++,
												id: part.toolCallId,
												type: 'function',
												function: {
													name: part.toolName,
													arguments: JSON.stringify(part.input),
												},
											}],
										},
										finish_reason: null,
									}],
								})}\n\n`,
							),
						);
						break;
					}
				}

				// Extract cache tokens from provider metadata (available after stream)
				let cacheRead = 0;
				let cacheCreation = 0;
				try {
					const metadata = await result.providerMetadata;
					if (metadata) {
						const cache = extractCacheTokens(metadata);
						cacheRead = cache.cacheReadInputTokens;
						cacheCreation = cache.cacheCreationInputTokens;
					}
				} catch { /* provider metadata not available */ }

			if (execCtx) {
				execCtx.waitUntil(
					recordUsage(
						env,
						provider.provider.id,
						modelId,
						ip,
						{ prompt: lastPromptTokens, completion: lastCompletionTokens },
						!streamError,
						Date.now() - startMs,
						requestId,
						true,
						streamError ? { errorType: 'stream_error', errorMessage: streamErrorMsg.slice(0, 300) } : {},
						cacheRead,
						cacheCreation,
						clientKeyName,
					),
				);
			}
		} catch (err) {
			if (!aiStreamCancelled) {
				streamError = true;
				if (!contentFiltered) {
					const errMsg = err instanceof Error
						? err.message
						: typeof err === 'string'
							? err
							: JSON.stringify(err);
					if (execCtx) {
						execCtx.waitUntil(
							recordUsage(env, provider.provider.id, modelId, ip,
								{ prompt: 0, completion: 0 }, false,
								Date.now() - startMs, requestId, true,
								{ errorType: 'stream_error', errorMessage: errMsg.slice(0, 300) },
								0, 0, clientKeyName,
							),
						);
					}
					safeEnqueue(
						encoder.encode(
							`data: ${JSON.stringify({
								error: { message: errMsg, type: 'server_error' },
							})}\n\n`,
						),
					);
					safeEnqueue(encoder.encode('data: [DONE]\n\n'));
				}
			}
		} finally {
			if (aiHeartbeatTimer) {
				clearInterval(aiHeartbeatTimer);
				aiHeartbeatTimer = null;
			}
			// Circuit breaker: only count as success when the stream completed cleanly.
			if (!streamError && !aiStreamCancelled) recordCBSuccess(provider.provider.id);
			if (!aiStreamCancelled) {
				try { controller.close(); } catch { /* already closed */ }
			}
		}
		},
		cancel() {
			aiStreamCancelled = true;
			if (aiHeartbeatTimer) {
				clearInterval(aiHeartbeatTimer);
				aiHeartbeatTimer = null;
			}
			void streamIterator.return?.().catch(() => {});
		},
	});

	return new Response(stream, {
		status: 200,
		headers: {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache',
			Connection: 'keep-alive',
			'x-request-id': requestId,
		},
	});
}

// ---- Non-streaming handler ----

async function handleOpenAINonStream(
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
	const model = createModelFromProvider(provider.provider, provider.matchedModel);

	const messages = openaiToAISDKMessages(
		(body.messages as Array<{ role: string; content: unknown }>) || [],
	);
	const system = extractSystem(messages);

	const timeouts = getUpstreamTimeouts(env);
	const responseTimeout = createUpstreamTimeout(timeouts.nonStreamTimeoutMs, 'response');
	const result = await generateText({
		model,
		messages: messages as any,
		instructions: system,
		maxOutputTokens: body.max_tokens as number | undefined,
		temperature: body.temperature as number | undefined,
		topP: body.top_p as number | undefined,
		stopSequences: (typeof body.stop === 'string' ? [body.stop] : body.stop) as string[] | undefined,
		tools: openaiToolsToAISDK(body.tools) as any,
		toolChoice: buildToolChoice(body.tool_choice) as any,
		providerOptions: buildProviderOptions(body, provider.provider.type, provider.matchedModel),
		headers: undefined,
		abortSignal: anySignal(responseTimeout.controller.signal, clientSignal),
	}).catch((err) => {
		const classified = responseTimeout.classifyError(err, clientSignal);
		const msg = classified instanceof Error ? classified.message : String(classified);
		if (/empty assistant|no content generated/i.test(msg)) {
			return null;
		}
		// Failure is recorded once by the failover loop's catch (single choke point).
		throw classified;
	}).finally(() => responseTimeout.clear());

	if (!result) {
		return new Response(JSON.stringify({
			id: requestId,
			object: 'chat.completion',
			created: Math.floor(Date.now() / 1000),
			model: modelId,
			choices: [{ index: 0, message: { role: 'assistant', content: null }, finish_reason: 'stop' }],
			usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
		}), {
			status: 200,
			headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
		});
	}

	const finishReason = mapFinishReason(result.finishReason);

	// Extract cache tokens from provider metadata
	let cacheRead = 0;
	let cacheCreation = 0;
	try {
		const metadata = await result.providerMetadata;
		if (metadata) {
			const cache = extractCacheTokens(metadata);
			cacheRead = cache.cacheReadInputTokens;
			cacheCreation = cache.cacheCreationInputTokens;
		}
	} catch { /* provider metadata not available */ }

	if (execCtx) {
		execCtx.waitUntil(
			recordUsage(
				env,
				provider.provider.id,
				modelId,
				ip,
				{ prompt: result.usage?.inputTokens || 0, completion: result.usage?.outputTokens || 0 },
				true,
				Date.now() - startMs,
				requestId,
				false,
				{},
				cacheRead,
				cacheCreation,
				clientKeyName,
			),
		);
	}

	// Build message with optional reasoning and tool_calls
	const message: Record<string, unknown> = {
		role: 'assistant',
		content: result.text || null,
	};
	if (result.reasoningText) {
		message.reasoning_content = result.reasoningText;
	}
	const toolCalls = result.toolCalls;
	if (toolCalls?.length) {
		message.tool_calls = toolCalls.map((tc) => ({
			id: tc.toolCallId,
			type: 'function',
			function: {
				name: tc.toolName,
				arguments: JSON.stringify(tc.input),
			},
		}));
	}

	return new Response(
		JSON.stringify({
			id: requestId,
			object: 'chat.completion',
			created: Math.floor(Date.now() / 1000),
			model: modelId,
			choices: [
				{
					index: 0,
					message,
					finish_reason: finishReason,
				},
			],
			usage: {
				prompt_tokens: result.usage?.inputTokens || 0,
				completion_tokens: result.usage?.outputTokens || 0,
				total_tokens: result.usage?.totalTokens || 0,
			},
		}),
		{
			status: 200,
			headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
		},
	);
}

// ---- Route ----

/**
 * POST /v1/chat/completions
 * OpenAI-compatible chat completions using AI SDK.
 * Supports all provider types (OpenAI, Google, Vertex AI, Anthropic).
 */
v1ChatRoutes.post('/chat/completions', async (c: Context<{ Bindings: Env }>) => {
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
	const isStream = !!body.stream;

	const candidates: ProviderMatch[] = await findProviderForModel(c.env, modelId);
	if (!candidates.length) {
		return c.json(
			{ error: { message: `No enabled provider for model: ${modelId}`, type: 'invalid_request_error' } },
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

	// Check failover config — if disabled, only try the first candidate
	const failoverEnabled = await getFailoverEnabled(c.env);
	const tryCandidates = failoverEnabled ? candidates : [candidates[0]];

	// Try each candidate in weight order; fall back on failure (if failover enabled).
	// Each candidate gets up to MAX_RETRIES attempts (with exponential backoff) for transient errors.
	// Keep MAX_RETRIES at 1: with a 60s connect timeout, 3 attempts per provider
	// would occupy up to ~180s before failover even starts — a queued upstream
	// (Aliyun MaaS busy instance) won't recover within that window anyway.
	const MAX_RETRIES = 1;
	const BASE_RETRY_DELAY_MS = 100;

	let lastError = '';
	let lastErrorStatus: number | undefined;
	let lastRetryAfter: string | null = null;
	let lastErrorWasTimeout = false;
	let fatalResponse: Response | null = null;
	for (const candidate of tryCandidates) {
		// Circuit breaker: skip providers that have failed repeatedly
		if (!isProviderAllowed(candidate.provider.id)) {
			console.warn(`Circuit breaker: skipping provider ${candidate.provider.id} (circuit open)`);
			continue;
		}

		const isLastCandidate = candidate === tryCandidates[tryCandidates.length - 1];
		for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
			// Usage is only recorded for the final attempt of the final candidate
			// (retried/failover failures must not inflate usage counts).
			const isLastAttempt = attempt === MAX_RETRIES && isLastCandidate;
			try {
				const type = candidate.provider.type;
				// Google/Vertex replayed tool-call history cannot round-trip Gemini
				// thought signatures through the OpenAI-compat passthrough (Google
				// rejects it with HTTP 400 "Function call is missing a
				// thought_signature"). Route those requests through the AI SDK google
				// provider, which injects the documented `skip_thought_signature_validator`
				// sentinel and round-trips tool calls correctly. Non-tool Google chats keep
				// the fast direct passthrough.
				const googleWithTools =
					(type === 'google_ai_studio' || type === 'vertex_ai') &&
					hasReplayedToolCalls(body) &&
					shouldUseAISDKForGoogleTools(c.env);
				const useDirect =
					type === 'openai' || ((type === 'google_ai_studio' || type === 'vertex_ai') && !googleWithTools);

				const targetModel = candidate.matchedModel || modelId;
				let directBody: Record<string, unknown> = targetModel !== modelId
					? { ...(body as Record<string, unknown>), model: targetModel }
					: (body as Record<string, unknown>);
				let directProvider: ProviderMatch = { ...candidate, matchedModel: targetModel };
				let skipVersioning = false;

				if (type === 'google_ai_studio') {
					const cleanedModel = targetModel.replace(/^(google\/|models\/)+/, '');
					if (useDirect) {
						skipVersioning = true;
						directBody = normalizeGoogleOpenAIThinking(stripReasoningForGoogle({ ...body, model: cleanedModel }), cleanedModel);
						directProvider = {
							...candidate,
							matchedModel: cleanedModel,
							provider: { ...candidate.provider, config: { ...candidate.provider.config, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' } },
						};
					} else {
						// AI SDK path (native Google API) — normalize model, keep original creds.
						// Strip replayed thoughts: they can't be re-signed in OpenAI format,
						// so Google rejects them (Gemini 2.5) or needs the sentinel (Gemini 3).
						directBody = stripReasoningForGoogle({ ...body, model: cleanedModel });
						directProvider = { ...candidate, matchedModel: cleanedModel, provider: candidate.provider };
					}
				} else if (type === 'vertex_ai') {
					const cfg = candidate.provider.config;
					const loc = cfg.location || 'global';
					const cleanedModel = targetModel.replace(/^(google\/|models\/)+/, '');
					if (useDirect) {
						skipVersioning = true;
						const vertexModel = targetModel.startsWith('google/') ? targetModel : 'google/' + cleanedModel;
						directBody = normalizeGoogleOpenAIThinking(stripReasoningForGoogle({ ...body, model: vertexModel }), cleanedModel);
						const vConfig: Record<string, string> = { ...cfg, baseUrl: `https://aiplatform.googleapis.com/v1/projects/${cfg.projectId}/locations/${loc}/endpoints/openapi` };
						if (!isVertexApiKeyMode(cfg)) {
							vConfig.apiKey = await getVertexAccessToken(cfg);
						}
						directProvider = { ...candidate, matchedModel: cleanedModel, provider: { ...candidate.provider, config: vConfig } };
					} else {
						// AI SDK path (native Vertex API) — keep original config, drop `google/`/`models/` aliases.
						directBody = stripReasoningForGoogle({ ...body, model: cleanedModel });
						directProvider = { ...candidate, matchedModel: cleanedModel, provider: candidate.provider };
					}
				}

			const response = isStream
				? await (useDirect
					? handleOpenAIDirectStream(directBody, requestId, directProvider, c.env, ip, execCtx, startMs, skipVersioning, clientSignal, clientKeyName, isLastAttempt)
					: handleOpenAIStream(directBody, requestId, directProvider, c.env, ip, execCtx, startMs, clientSignal, clientKeyName))
				: await (useDirect
					? handleOpenAIDirectNonStream(directBody, requestId, directProvider, c.env, ip, execCtx, startMs, skipVersioning, clientSignal, clientKeyName, isLastAttempt)
					: handleOpenAINonStream(directBody, requestId, directProvider, c.env, ip, execCtx, startMs, clientSignal, clientKeyName));

				if (response.status >= 400) {
					// 400/401/403: deterministic client/request error — won't be fixed by
					// switching providers, so return immediately. These are NOT a provider
					// health problem, so they must not count toward the circuit breaker
					// (otherwise a handful of bad requests would open the circuit and
					// block every later request until the cooldown elapses).
					if (FATAL_4XX.has(response.status)) {
						fatalResponse = response;
						break;
					}
					const errBodyText = await response.text().catch(() => '');
					const errDetail = extractUpstreamErrorMessage(errBodyText);
					lastError = errDetail
						? `Provider ${candidate.provider.id}: HTTP ${response.status} - ${errDetail}`
						: `Provider ${candidate.provider.id}: HTTP ${response.status}`;
					lastErrorStatus = response.status;
					lastRetryAfter = response.headers.get('Retry-After') || lastRetryAfter;
					lastErrorWasTimeout = response.status === 504;
					// 5xx or 429 (rate limit): server error — retry with backoff (except 504 timeout)
					recordCBFailure(candidate.provider.id);
					if (response.status !== 504 && attempt < MAX_RETRIES) {
						const delay = BASE_RETRY_DELAY_MS * Math.pow(2, attempt) + Math.random() * 100;
						console.error(`${lastError} — retrying in ${Math.round(delay)}ms (attempt ${attempt + 1}/${MAX_RETRIES + 1})`);
						await new Promise((r) => setTimeout(r, delay));
						continue;
					}
					if (response.status === 504 && isLastCandidate && !isLastAttempt && execCtx) {
						execCtx.waitUntil(recordUsage(c.env, candidate.provider.id, modelId, ip,
							{ prompt: 0, completion: 0 }, false, Date.now() - startMs, requestId, isStream,
							{ errorType: 'timeout_error', errorMessage: lastError.slice(0, 300) },
							0, 0, clientKeyName));
					}
					console.error(lastError);
					break;
				}
				// Streaming success is recorded inside the stream's finally (so mid-stream
				// failures don't reset the breaker); non-stream success is final here.
				if (!isStream) recordCBSuccess(candidate.provider.id);
				return response;
		} catch (err) {
			// Client disconnected — never retry, never failover, never trip circuit breaker.
			if (isClientAbortError(err) || clientSignal.aborted) {
				return new Response(null, { status: 499 });
			}
			const timedOut = isTimeoutError(err);
			const errMessage = err instanceof Error
				? err.message
				: typeof err === 'string'
					? err
					: JSON.stringify(err);
			const errStatus = typeof (err as any)?.statusCode === 'number' ? (err as any).statusCode : undefined;
			// Fatal 4xx from AI SDK (400/401/403): deterministic client/request error —
			// return immediately without retrying or tripping the circuit breaker.
			if (errStatus !== undefined && FATAL_4XX.has(errStatus)) {
				if (execCtx) {
					execCtx.waitUntil(recordUsage(c.env, candidate.provider.id, modelId, ip,
						{ prompt: 0, completion: 0 }, false, Date.now() - startMs, requestId, isStream,
						{ errorType: 'upstream_error', errorMessage: errMessage.slice(0, 300) },
						0, 0, clientKeyName));
				}
				fatalResponse = new Response(toJsonErrorBody(errMessage, `Upstream ${errStatus}`, 'openai', errStatus), {
					status: errStatus,
					headers: buildErrorHeaders({ 'Content-Type': 'application/json', 'x-request-id': requestId }, errStatus),
				});
				break;
			}
			lastError = `Provider ${candidate.provider.id}: ${errMessage}`;
			lastErrorStatus = timedOut ? 504 : (errStatus ?? 503);
			lastErrorWasTimeout = timedOut;
			recordCBFailure(candidate.provider.id);
			// Skip same-provider retries on timeout: retrying an already timed-out
			// large/slow request on the same provider only doubles wait time and
			// risks hitting downstream proxy timeouts (e.g. Cloudflare 100s 524).
			const willRetry = !timedOut && attempt < MAX_RETRIES;
			if (willRetry) {
				const delay = BASE_RETRY_DELAY_MS * Math.pow(2, attempt) + Math.random() * 100;
				console.error(`${lastError} — retrying in ${Math.round(delay)}ms (attempt ${attempt + 1}/${MAX_RETRIES + 1})`);
				await new Promise((r) => setTimeout(r, delay));
				continue;
			}
			console.error(lastError);
			// Single choke point for failed-request logging: record once on the
			// final candidate when no more retries will run.
			if (execCtx && isLastCandidate && !willRetry) {
				execCtx.waitUntil(recordUsage(c.env, candidate.provider.id, modelId, ip,
					{ prompt: 0, completion: 0 }, false, Date.now() - startMs, requestId, isStream,
					{ errorType: timedOut ? 'timeout_error' : 'failover_error', errorMessage: errMessage.slice(0, 300) },
					0, 0, clientKeyName));
			}
			break;
		}
		}
		if (fatalResponse) return fatalResponse;
	}

	const finalStatus = toProxySafeErrorStatus(lastErrorStatus, lastErrorWasTimeout);
	const finalHeaders: Record<string, string> = {
		'x-should-retry': finalStatus === 429 || finalStatus >= 500 ? 'true' : 'false',
	};
	if (lastRetryAfter) finalHeaders['Retry-After'] = lastRetryAfter;
	return c.json(
		{
			error: {
				message: `All providers failed for model '${modelId}'. Last error: ${lastError}`,
				type: errorTypeForStatus(finalStatus, lastErrorWasTimeout, 'openai'),
			},
		},
		finalStatus as any,
		finalHeaders,
	);
});
