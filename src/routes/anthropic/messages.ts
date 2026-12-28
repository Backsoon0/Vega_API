// src/routes/anthropic/messages.ts
// Anthropic Messages API — native /anthropic/v1/messages endpoint
// Uses AI SDK @ai-sdk/anthropic provider, outputs Anthropic SSE format
//
// POST /anthropic/v1/messages — Anthropic Messages API (streaming + non-streaming)

import { Hono } from 'hono';
import type { Context } from 'hono';
import { streamText, generateText, jsonSchema } from 'ai';
import type { Env } from '../../types.js';
import type { ProviderMatch } from '../../router.js';
import { findProviderForModel, getPublicModels } from '../../router.js';
import { createModelFromProvider } from '../../ai-providers.js';
import { getVertexAccessToken, getVertexServiceTierHeaders, isVertexApiKeyMode } from '../../google-auth.js';
import { recordUsage, extractCacheTokens, extractOpenAICacheTokens } from '../../usage.js';
import { getFailoverEnabled } from '../../config.js';
import { getClientKeyName } from '../../middleware/auth.js';
import { isProviderAllowed, recordFailure as recordCBFailure, recordSuccess as recordCBSuccess } from '../../circuit-breaker.js';
import {
	toJsonErrorBody,
	toProxySafeErrorStatus,
	extractUpstreamErrorMessage,
	errorTypeForStatus,
	isHtmlResponse,
} from '../../upstream-errors.js';
import { getClientIp } from '../../request-util.js';
import {
	getUpstreamTimeouts,
	createUpstreamTimeout,
	readWithIdleTimeout,
	isTimeoutError,
	isClientAbortError,
} from '../../upstream-timeout.js';
import {
	normalizeGoogleOpenAIThinking,
	ThoughtTagStreamParser,
	normalizeStreamDeltaReasoning,
	normalizeMessageReasoning,
} from '../../google-thinking.js';
import { normalizeOpenAIBaseUrl } from '../v1/upstream-util.js';

export const anthropicMessagesRoutes = new Hono<{ Bindings: Env }>();

const MAX_BODY_SIZE = 5_242_880; // 5 MB

/**
 * Build error response headers with retry guidance for the client.
 * Passes through Retry-After from upstream, sets x-should-retry based on status.
 */
function buildErrorHeaders(
	baseHeaders: Record<string, string>,
	upstreamStatus: number,
	upstreamHeaders?: Headers,
): Record<string, string> {
	const headers: Record<string, string> = { ...baseHeaders };
	if (upstreamHeaders) {
		const retryAfter = upstreamHeaders.get('Retry-After') || upstreamHeaders.get('retry-after');
		if (retryAfter) headers['Retry-After'] = retryAfter;
	}
	if (upstreamStatus === 429 || upstreamStatus >= 500) {
		headers['x-should-retry'] = 'true';
	} else {
		headers['x-should-retry'] = 'false';
	}
	return headers;
}

/** Combine two AbortSignals — cancels when either fires. */
function anySignal(a: AbortSignal, b?: AbortSignal): AbortSignal {
	if (!b) return a;
	return AbortSignal.any([a, b]);
}

// ---- Helpers ----

/** JSON-escape a string for inline embedding (faster than full object stringify) */
function escJson(s: string): string {
	return JSON.stringify(s).slice(1, -1);
}

// 4xx codes that indicate a client-side problem — switching providers won't help.
// Module-scope so both the route loop and the handler functions can reference it.
const FATAL_4XX = new Set([400, 401, 403]);

/** Convert Anthropic Messages request to OpenAI-compatible format (including tool_use, tool_result, images, and tools). */
function anthropicToOpenAI(body: Record<string, unknown>): Record<string, unknown> {
	const messages: Array<Record<string, unknown>> = [];
	const sysMsg = body.system as string | Array<{ text: string; type: string }> | undefined;
	if (sysMsg) {
		const text = typeof sysMsg === 'string' ? sysMsg : sysMsg.map((b) => b.text || '').join('\n');
		if (text) messages.push({ role: 'system', content: text });
	}
	for (const msg of (body.messages as Array<Record<string, unknown>>) || []) {
		const role = String(msg.role || 'user');
		const content = msg.content;
		if (typeof content === 'string') {
			messages.push({ role, content });
		} else if (Array.isArray(content)) {
			const textParts: string[] = [];
			const multimodalParts: Array<Record<string, unknown>> = [];
			let hasMedia = false;
			const toolCalls: Array<Record<string, unknown>> = [];
			const toolResults: Array<Record<string, unknown>> = [];

			for (const b of content as Array<any>) {
				if (!b || typeof b !== 'object') continue;
				if (b.type === 'text' && typeof b.text === 'string') {
					textParts.push(b.text);
					multimodalParts.push({ type: 'text', text: b.text });
				} else if (b.type === 'image' && b.source?.data) {
					hasMedia = true;
					const mime = b.source.media_type || 'image/png';
					multimodalParts.push({
						type: 'image_url',
						image_url: { url: `data:${mime};base64,${b.source.data}` },
					});
				} else if (b.type === 'tool_use' && b.name) {
					toolCalls.push({
						id: b.id || `call_${generateMessageId()}`,
						type: 'function',
						function: {
							name: String(b.name),
							arguments: typeof b.input === 'string' ? b.input : JSON.stringify(b.input ?? {}),
						},
					});
				} else if (b.type === 'tool_result') {
					let resultText = '';
					if (typeof b.content === 'string') {
						resultText = b.content;
					} else if (Array.isArray(b.content)) {
						resultText = b.content
							.map((sub: any) => (typeof sub === 'string' ? sub : typeof sub?.text === 'string' ? sub.text : JSON.stringify(sub)))
							.join('\n');
					} else if (b.content != null) {
						resultText = JSON.stringify(b.content);
					}
					toolResults.push({
						role: 'tool',
						tool_call_id: String(b.tool_use_id || ''),
						content: resultText,
					});
				}
			}

			if (hasMedia || textParts.length > 0 || toolCalls.length > 0) {
				const outMsg: Record<string, unknown> = {
					role,
					content: hasMedia ? multimodalParts : (textParts.join('\n') || (toolCalls.length > 0 ? null : '')),
				};
				if (toolCalls.length > 0) outMsg.tool_calls = toolCalls;
				messages.push(outMsg);
			}
			for (const tr of toolResults) messages.push(tr);
		}
	}

	const req: Record<string, unknown> = {
		messages,
		max_tokens: body.max_tokens,
		temperature: body.temperature,
		top_p: body.top_p,
		stop: body.stop_sequences,
	};

	// Translate Anthropic tools → OpenAI tools
	if (Array.isArray(body.tools)) {
		const tools = (body.tools as Array<any>)
			.filter((t) => t?.name)
			.map((t) => ({
				type: 'function',
				function: {
					name: String(t.name),
					description: typeof t.description === 'string' ? t.description : undefined,
					parameters: t.input_schema && typeof t.input_schema === 'object' ? t.input_schema : { type: 'object', properties: {} },
				},
			}));
		if (tools.length > 0) req.tools = tools;
	}
	if (body.tool_choice && typeof body.tool_choice === 'object') {
		const tc = body.tool_choice as Record<string, any>;
		if (tc.type === 'auto') req.tool_choice = 'auto';
		else if (tc.type === 'any') req.tool_choice = 'required';
		else if (tc.type === 'none') req.tool_choice = 'none';
		else if (tc.type === 'tool' && tc.name) req.tool_choice = { type: 'function', function: { name: String(tc.name) } };
	}

	return req;
}

/** Match AI SDK finishReason → Anthropic stop_reason */
function mapStopReasonOpenAI(reason: string): string {
	switch (reason) {
		case 'stop': return 'end_turn';
		case 'length': return 'max_tokens';
		case 'content_filter': return 'content_filter';
		case 'tool_calls': return 'tool_use';
		default: return 'end_turn';
	}
}

/**
 * Convert Anthropic Messages API request to AI SDK format.
 * Anthropic: { model, messages, system, max_tokens, temperature, top_p, stop_sequences, stream }
 * AI SDK: { messages: ModelMessage[], system?: string, ... }
 */
function anthropicToAISDK(body: Record<string, unknown>): {
	messages: Array<{ role: string; content: Array<{ type: string; text?: string; data?: string; mediaType?: string }> }>;
	system?: string;
} {
	const anthropicMessages = (body.messages as Array<Record<string, unknown>>) || [];
	const systemPrompt = body.system;

	const systemParts: string[] = [];

	if (systemPrompt) {
		const topSys = typeof systemPrompt === 'string'
			? systemPrompt
			: (Array.isArray(systemPrompt) ? systemPrompt.map((b: any) => b.text || '').join('\n') : String(systemPrompt));
		if (topSys.length > 0) systemParts.push(topSys);
	}

	const messages: Array<{
		role: string;
		content: Array<{ type: string; text?: string; data?: string; mediaType?: string }>;
	}> = [];

	for (const msg of anthropicMessages) {
		const role = String(msg.role || 'user');
		const content = msg.content;
		if (role === 'system' || role === 'developer') {
			const sysText = typeof content === 'string'
				? content
				: Array.isArray(content)
					? content.filter((b: any) => b?.type === 'text').map((b: any) => String(b.text || '')).join('\n')
					: '';
			if (sysText.length > 0) systemParts.push(sysText);
			continue;
		}
		if (typeof content === 'string') {
			messages.push({ role, content: [{ type: 'text', text: content }] });
		} else if (Array.isArray(content)) {
			const parts = content
				.map((block: any) => {
					if (block.type === 'text') return { type: 'text', text: String(block.text || '') };
					if (block.type === 'image') {
						return {
							type: 'file',
							data: block.source?.data || '',
							mediaType: block.source?.media_type || 'image/png',
						};
					}
					if (block.type === 'tool_use') {
						return { type: 'text', text: JSON.stringify({ tool_use: block }) };
					}
					if (block.type === 'tool_result') {
						return {
							type: 'text',
							text: JSON.stringify({ tool_result: block }),
						};
					}
					return { type: 'text', text: String(block.text || '') };
				})
				.filter((p: any) => p.type === 'text' ? (p.text?.length || 0) > 0 : true);
			if (parts.length > 0) messages.push({ role, content: parts as any });
		}
	}

	return { messages, system: systemParts.length > 0 ? systemParts.join('\n\n') : undefined };
}

/**
 * Convert AI SDK finishReason to Anthropic stop_reason.
 */
function mapStopReason(reason: string): string {
	switch (reason) {
		case 'stop':
			return 'end_turn';
		case 'length':
			return 'max_tokens';
		case 'content-filter':
			return 'content_filter';
		case 'tool-calls':
			return 'tool_use';
		default:
			return 'end_turn';
	}
}

/**
 * Generate a unique message ID (Anthropic-style: msg_xxx).
 */
function generateMessageId(): string {
	return 'msg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
}

/**
 * Build extra body headers from explicit extra_body field.
 * ASCII-escapes non-ASCII codepoints as \uXXXX so Fetch header validation never throws TypeError.
 */
function buildExtraBodyHeaders(body: Record<string, unknown>): Record<string, string> | undefined {
	if (!body.extra_body || typeof body.extra_body !== 'object') return undefined;
	const asciiJson = JSON.stringify(body.extra_body).replace(
		/[^\x20-\x7E]/g,
		(ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
	);
	return { 'X-Vega-Extra-Body': asciiJson };
}

// ---- Direct fetch handlers (openai type only) ----

async function handleAnthropicDirectStream(
	body: Record<string, unknown>,
	requestId: string,
	provider: ProviderMatch,
	env: Env,
	ip: string,
	execCtx: ExecutionContext | undefined,
	startMs: number,
	rawModelId: string,
	skipVersioning = false,
	clientSignal: AbortSignal,
	clientKeyName: string,
	isLastAttempt: boolean,
): Promise<Response> {
	const apiKey = provider.provider.config.apiKey;
	const rawBaseUrl = provider.provider.config.baseUrl || 'https://api.openai.com/v1';
	const baseUrl = skipVersioning ? rawBaseUrl.replace(/\/+$/, '') : normalizeOpenAIBaseUrl(rawBaseUrl);

	let upstreamBody = anthropicToOpenAI(body);
	upstreamBody.stream = true;
	(upstreamBody as any).model = rawModelId;
	if (body.thinking && typeof body.thinking === 'object') {
		upstreamBody.thinking = body.thinking;
	}

	const isGoogleStudio = baseUrl.includes('generativelanguage.googleapis.com');
	const isVertexOpenAI = baseUrl.includes('aiplatform.googleapis.com');
	const isVertexApiKey = isVertexOpenAI && apiKey && apiKey.length < 200;
	const isGoogleCompat = isGoogleStudio || isVertexOpenAI;
	if (isGoogleCompat) {
		upstreamBody = normalizeGoogleOpenAIThinking(upstreamBody, rawModelId);
	}
	// Google's OpenAI-compat layer authenticates via `Authorization: Bearer <API key>`
	// (x-goog-api-key alone returns 400 "Missing or invalid Authorization header").
	const vertexTierHeaders = isVertexOpenAI ? getVertexServiceTierHeaders(provider.provider.config, provider.matchedModel || rawModelId) : {};
	const authHeaders: Record<string, string> = isGoogleStudio
		? { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}`, 'x-goog-api-key': apiKey }
		: isVertexApiKey
			? { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey, ...vertexTierHeaders }
			: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}`, ...vertexTierHeaders };

	const timeouts = getUpstreamTimeouts(env);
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
		if (execCtx && (isLastAttempt || FATAL_4XX.has(upstreamResponse.status))) execCtx.waitUntil(recordUsage(env, provider.provider.id, rawModelId, ip,
			{ prompt: 0, completion: 0 }, false, Date.now() - startMs, requestId, true,
			{ errorType: 'upstream_error', errorMessage: errText.slice(0, 300) }, 0, 0, clientKeyName));
		return new Response(toJsonErrorBody(errText, `Upstream ${upstreamResponse.status}`, 'anthropic', upstreamResponse.status), {
			status: upstreamResponse.status,
			headers: buildErrorHeaders({ 'Content-Type': 'application/json', 'x-request-id': requestId, 'anthropic-version': '2023-06-01' }, upstreamResponse.status, upstreamResponse.headers),
		});
	}

	if (isHtmlResponse(upstreamResponse)) {
		const htmlText = await upstreamResponse.text().catch(() => '');
		const summary = extractUpstreamErrorMessage(htmlText, 300);
		throw new Error(`Upstream returned unexpected HTML response${summary ? `: ${summary}` : ''}`);
	}

	// Prefetch first SSE data line to detect immediate stream errors (rate limits, quota).
	// Drains all complete lines per chunk so leading comments never stall prefetch.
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
	const msgId = generateMessageId();
	let contentIndex = 0;
	let openBlockType: 'none' | 'thinking' | 'text' = 'none';
	// OpenAI tool calls stream as fragments keyed by index: { id, name, arguments(partial) }
	const toolCallAcc = new Map<number, { id: string; name: string; args: string }>();

	let streamCancelled = false;
	let activeHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

	const stream = new ReadableStream({
		async start(controller) {
			let streamError = false;
			let streamErrorMsg = '';
			let lastInputTokens = 0;
			let lastOutputTokens = 0;
			let lastCacheRead = 0;
			let lastCacheCreation = 0;
			let pendingFinishStopReason: string | null = null;
			const tagParser = isGoogleCompat ? new ThoughtTagStreamParser() : null;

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
				} catch { /* already closed */ }
			};

			const closeBlock = () => {
				if (openBlockType !== 'none') {
					safeEnqueue(encoder.encode(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: contentIndex - 1 })}\n\n`));
					openBlockType = 'none';
				}
			};
			const openBlock = (type: 'thinking' | 'text') => {
				closeBlock();
				const contentBlock = type === 'thinking'
					? { type: 'thinking', thinking: '' }
					: { type: 'text', text: '' };
				safeEnqueue(encoder.encode(`event: content_block_start\ndata: ${JSON.stringify({
					type: 'content_block_start', index: contentIndex, content_block: contentBlock,
				})}\n\n`));
				openBlockType = type;
				contentIndex++;
			};
			const flushTagParser = () => {
				if (!tagParser) return;
				const tail = tagParser.flush();
				if (tail.reasoning) {
					if (openBlockType !== 'thinking') openBlock('thinking');
					safeEnqueue(encoder.encode(`event: content_block_delta\ndata: ${JSON.stringify({
						type: 'content_block_delta', index: contentIndex - 1, delta: { type: 'thinking_delta', thinking: tail.reasoning },
					})}\n\n`));
				}
				if (tail.content) {
					if (openBlockType !== 'text') openBlock('text');
					safeEnqueue(encoder.encode(`event: content_block_delta\ndata: ${JSON.stringify({
						type: 'content_block_delta', index: contentIndex - 1, delta: { type: 'text_delta', text: tail.content },
					})}\n\n`));
				}
			};
			const emitAnthropicFinish = () => {
				// Flush buffered <thought> / content BEFORE closing blocks and sending message_stop!
				flushTagParser();
				closeBlock();
				for (const [, tc] of toolCallAcc) {
					safeEnqueue(encoder.encode(`event: content_block_start\ndata: ${JSON.stringify({
						type: 'content_block_start', index: contentIndex,
						content_block: { type: 'tool_use', id: tc.id || `toolu_${generateMessageId()}`, name: tc.name || '', input: {} },
					})}\n\n`));
					safeEnqueue(encoder.encode(`event: content_block_delta\ndata: ${JSON.stringify({
						type: 'content_block_delta', index: contentIndex,
						delta: { type: 'input_json_delta', partial_json: tc.args || '{}' },
					})}\n\n`));
					safeEnqueue(encoder.encode(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: contentIndex })}\n\n`));
					contentIndex++;
				}
				toolCallAcc.clear();
				safeEnqueue(encoder.encode(`event: message_delta\ndata: ${JSON.stringify({
					type: 'message_delta', delta: { stop_reason: mapStopReasonOpenAI(pendingFinishStopReason!), stop_sequence: null }, usage: { output_tokens: lastOutputTokens },
				})}\n\n`));
				safeEnqueue(encoder.encode(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`));
				pendingFinishStopReason = null;
			};

			const processLine = (line: string) => {
				if (streamCancelled || !line.startsWith('data:')) return;
				const json = line.slice(line.startsWith('data: ') ? 6 : 5).trim();
				if (json === '[DONE]') return;

				try {
					const parsed = JSON.parse(json);
					const choice = parsed?.choices?.[0];
					const delta = choice?.delta;
					const usage = parsed?.usage;

					// Error chunk from upstream
					if (parsed?.error) {
						streamError = true;
						streamErrorMsg = parsed.error.message || JSON.stringify(parsed.error);
						if (pendingFinishStopReason !== null) emitAnthropicFinish();
						safeEnqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({
							type: 'error',
							error: { type: 'api_error', message: streamErrorMsg },
						})}\n\n`));
						return;
					}

					if (usage && typeof usage === 'object') {
						lastInputTokens = usage.prompt_tokens || 0;
						lastOutputTokens = usage.completion_tokens || 0;
						const cache = extractOpenAICacheTokens(usage);
						if (cache.cacheReadInputTokens > 0) lastCacheRead = cache.cacheReadInputTokens;
						if (cache.cacheCreationInputTokens > 0) lastCacheCreation = cache.cacheCreationInputTokens;
					}

					const isUsageOnly = !!(usage && typeof usage === 'object' && (!parsed?.choices || parsed.choices.length === 0));
					if (isUsageOnly) {
						if (pendingFinishStopReason !== null) emitAnthropicFinish();
						return;
					}

					if (pendingFinishStopReason !== null) {
						emitAnthropicFinish();
					}

					// Process delta content/reasoning/tool_calls BEFORE finish_reason so
					// trailing tokens co-located on the finish chunk are never dropped.
					if (delta && typeof delta === 'object') {
						const norm = normalizeStreamDeltaReasoning(delta, tagParser);
						if (norm.reasoning) {
							if (openBlockType !== 'thinking') openBlock('thinking');
							safeEnqueue(encoder.encode(`event: content_block_delta\ndata: ${JSON.stringify({
								type: 'content_block_delta', index: contentIndex - 1, delta: { type: 'thinking_delta', thinking: norm.reasoning },
							})}\n\n`));
						}
						if (norm.content) {
							if (openBlockType !== 'text') openBlock('text');
							safeEnqueue(encoder.encode(`event: content_block_delta\ndata: ${JSON.stringify({
								type: 'content_block_delta', index: contentIndex - 1, delta: { type: 'text_delta', text: norm.content },
							})}\n\n`));
						}
					}

					if (Array.isArray(delta?.tool_calls)) {
						for (const tcc of delta.tool_calls) {
							const idx = typeof tcc.index === 'number' ? tcc.index : 0;
							let acc = toolCallAcc.get(idx);
							if (!acc) {
								acc = { id: '', name: '', args: '' };
								toolCallAcc.set(idx, acc);
							}
							if (tcc.id) acc.id = tcc.id;
							const fn = tcc.function;
							if (fn?.name) acc.name = fn.name;
							if (typeof fn?.arguments === 'string') acc.args += fn.arguments;
						}
					}

					// Finish event
					if (choice?.finish_reason && choice.finish_reason !== 'null' && choice.finish_reason !== null) {
						pendingFinishStopReason = choice.finish_reason;
						if (usage && typeof usage === 'object') emitAnthropicFinish();
					}
				} catch { /* skip malformed line */ }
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

			// Emit message_start
			safeEnqueue(encoder.encode(`event: message_start\ndata: ${JSON.stringify({
				type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', content: [], model: rawModelId, stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
			})}\n\n`));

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

					let pos = 0;
					let nl: number;
					while (!streamCancelled && (nl = buf.indexOf('\n', pos)) >= 0) {
						const line = buf.slice(pos, nl);
						pos = nl + 1;
						processLine(line);
					}
					if (pos > 0) buf = buf.slice(pos);
				}

				if (!streamCancelled) {
					buf += decoder.decode();
					const tailLine = buf.trim();
					if (tailLine) processLine(tailLine);
				}

				if (!streamCancelled && !streamError) {
					if (pendingFinishStopReason !== null) {
						emitAnthropicFinish();
					} else {
						flushTagParser();
						if (openBlockType !== 'none' || toolCallAcc.size > 0) {
							pendingFinishStopReason = toolCallAcc.size > 0 ? 'tool_calls' : 'stop';
							emitAnthropicFinish();
						}
					}
				}
			} catch (err) {
				if (!streamCancelled) {
					streamError = true;
					streamErrorMsg = err instanceof Error ? err.message : String(err);
					safeEnqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({
						type: 'error',
						error: { type: 'api_error', message: streamErrorMsg },
					})}\n\n`));
				}
			} finally {
				if (activeHeartbeatTimer) {
					clearInterval(activeHeartbeatTimer);
					activeHeartbeatTimer = null;
				}
				try { reader.releaseLock(); } catch { /* already released */ }
				if (execCtx) {
					const errType = isTimeoutError(new Error(streamErrorMsg)) ? 'timeout_error' : 'stream_error';
					execCtx.waitUntil(recordUsage(env, provider.provider.id, rawModelId, ip,
						{ prompt: lastInputTokens, completion: lastOutputTokens }, !streamError, Date.now() - startMs, requestId, true,
						streamError ? { errorType: errType, errorMessage: streamErrorMsg.slice(0, 300) } : {},
						lastCacheRead, lastCacheCreation, clientKeyName));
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
		status: 200, headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'x-request-id': requestId, 'anthropic-version': '2023-06-01' },
	});
}

async function handleAnthropicDirectNonStream(
	body: Record<string, unknown>,
	requestId: string,
	provider: ProviderMatch,
	env: Env,
	ip: string,
	execCtx: ExecutionContext | undefined,
	startMs: number,
	rawModelId: string,
	skipVersioning = false,
	clientSignal: AbortSignal,
	clientKeyName: string,
	isLastAttempt: boolean,
): Promise<Response> {
	const apiKey = provider.provider.config.apiKey;
	const rawBaseUrl = provider.provider.config.baseUrl || 'https://api.openai.com/v1';
	const baseUrl = skipVersioning ? rawBaseUrl.replace(/\/+$/, '') : normalizeOpenAIBaseUrl(rawBaseUrl);

	const upstreamBody = anthropicToOpenAI(body);
	(upstreamBody as any).model = rawModelId;

	const isGoogleStudio = baseUrl.includes('generativelanguage.googleapis.com');
	const isVertexOpenAI = baseUrl.includes('aiplatform.googleapis.com');
	const isVertexApiKey = isVertexOpenAI && apiKey && apiKey.length < 200;
	const isGoogleCompat = isGoogleStudio || isVertexOpenAI;
	if (body.thinking && typeof body.thinking === 'object') {
		upstreamBody.thinking = body.thinking;
	}
	const finalUpstreamBody = isGoogleCompat ? normalizeGoogleOpenAIThinking(upstreamBody, rawModelId) : upstreamBody;
	// Google's OpenAI-compat layer authenticates via `Authorization: Bearer <API key>`
	// (x-goog-api-key alone returns 400 "Missing or invalid Authorization header").
	const vertexTierHeaders = isVertexOpenAI ? getVertexServiceTierHeaders(provider.provider.config, provider.matchedModel || rawModelId) : {};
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
			body: JSON.stringify(finalUpstreamBody),
			signal: anySignal(responseTimeout.controller.signal, clientSignal),
		});
	} catch (err) {
		throw responseTimeout.classifyError(err, clientSignal);
	} finally {
		responseTimeout.clear();
	}

	if (!upstreamResponse.ok) {
		const errText = await upstreamResponse.text().catch(() => '');
		if (execCtx && (isLastAttempt || FATAL_4XX.has(upstreamResponse.status))) execCtx.waitUntil(recordUsage(env, provider.provider.id, rawModelId, ip,
			{ prompt: 0, completion: 0 }, false, Date.now() - startMs, requestId, false,
			{ errorType: 'upstream_error', errorMessage: errText.slice(0, 300) }, 0, 0, clientKeyName));
		return new Response(toJsonErrorBody(errText, `Upstream ${upstreamResponse.status}`, 'anthropic', upstreamResponse.status), {
			status: upstreamResponse.status, headers: buildErrorHeaders({ 'Content-Type': 'application/json', 'x-request-id': requestId, 'anthropic-version': '2023-06-01' }, upstreamResponse.status, upstreamResponse.headers),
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

	const cache = extractOpenAICacheTokens(usage);
	if (execCtx) execCtx.waitUntil(recordUsage(env, provider.provider.id, rawModelId, ip,
		{ prompt: usage.prompt_tokens || 0, completion: usage.completion_tokens || 0 },
		true, Date.now() - startMs, requestId, false, {}, cache.cacheReadInputTokens, cache.cacheCreationInputTokens, clientKeyName));

	const sr = mapStopReasonOpenAI(choice?.finish_reason || 'stop');
	const normalized = normalizeMessageReasoning(msg, isGoogleCompat);
	const contentBlocks: Array<Record<string, unknown>> = [];
	if (normalized.reasoning) contentBlocks.push({ type: 'thinking', thinking: normalized.reasoning });
	if (normalized.content || !Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
		contentBlocks.push({ type: 'text', text: normalized.content || '' });
	}
	if (Array.isArray(msg.tool_calls)) {
		for (const tc of msg.tool_calls) {
			const fn = tc?.function || tc;
			let parsedInput: unknown = {};
			if (typeof fn?.arguments === 'string') {
				try { parsedInput = JSON.parse(fn.arguments); } catch { parsedInput = {}; }
			} else if (fn?.arguments && typeof fn.arguments === 'object') {
				parsedInput = fn.arguments;
			}
			contentBlocks.push({
				type: 'tool_use',
				id: tc?.id || `toolu_${generateMessageId()}`,
				name: String(fn?.name || ''),
				input: parsedInput,
			});
		}
	}

	return new Response(JSON.stringify({
		id: generateMessageId(), type: 'message', role: 'assistant',
		content: contentBlocks,
		model: rawModelId, stop_reason: sr, stop_sequence: null,
		usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0 },
	}), { status: 200, headers: { 'Content-Type': 'application/json', 'x-request-id': requestId, 'anthropic-version': '2023-06-01' } });
}

// ---- Existing AI SDK handlers (google_ai_studio / vertex_ai / anthropic) ----

async function handleAnthropicStream(
	body: Record<string, unknown>,
	requestId: string,
	provider: ProviderMatch,
	env: Env,
	ip: string,
	execCtx: ExecutionContext | undefined,
	startMs: number,
	rawModelId: string,
	clientSignal: AbortSignal,
	clientKeyName: string,
	isLastAttempt: boolean,
): Promise<Response> {
	const model = createModelFromProvider(provider.provider, provider.matchedModel);
	const { messages, system } = anthropicToAISDK(body);

	const timeouts = getUpstreamTimeouts(env);
	const connectTimeout = createUpstreamTimeout(timeouts.connectTimeoutMs, 'first_chunk');

	// Convert Anthropic tools + tool_choice + thinking for AI SDK v7
	const aiSdkTools: Record<string, { description?: string; inputSchema: ReturnType<typeof jsonSchema> }> = {};
	if (Array.isArray(body.tools)) {
		for (const t of body.tools as Array<any>) {
			if (t?.name) {
				const schema = t.input_schema && typeof t.input_schema === 'object'
					? t.input_schema
					: { type: 'object', properties: {} };
				aiSdkTools[String(t.name)] = {
					description: typeof t.description === 'string' ? t.description : undefined,
					inputSchema: jsonSchema(schema),
				};
			}
		}
	}
	const toolsArg = Object.keys(aiSdkTools).length > 0 ? aiSdkTools : undefined;
	let toolChoiceArg: unknown;
	if (body.tool_choice && typeof body.tool_choice === 'object') {
		const tc = body.tool_choice as Record<string, any>;
		if (tc.type === 'auto') toolChoiceArg = 'auto';
		else if (tc.type === 'any') toolChoiceArg = 'required';
		else if (tc.type === 'none') toolChoiceArg = 'none';
		else if (tc.type === 'tool' && tc.name) toolChoiceArg = { type: 'tool', toolName: String(tc.name) };
	}
	const providerOptions = body.thinking && typeof body.thinking === 'object'
		? { anthropic: { thinking: body.thinking as any } }
		: undefined;

	const result = streamText({
		model,
		messages: messages as any,
		instructions: system,
		maxOutputTokens: body.max_tokens as number | undefined,
		temperature: body.temperature as number | undefined,
		topP: body.top_p as number | undefined,
		stopSequences: body.stop_sequences as string[] | undefined,
		tools: toolsArg as any,
		toolChoice: toolChoiceArg as any,
		providerOptions,
		headers: buildExtraBodyHeaders(body),
		abortSignal: anySignal(connectTimeout.controller.signal, clientSignal),
	});

	// Prefetch until first substantive part (skip ai@7 synchronous start/start-step events)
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
		throw connectTimeout.classifyError(err, clientSignal);
	}

	if (prefetchError) {
		// Failure usage is recorded once by the failover loop's catch (single choke point).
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
	const msgId = generateMessageId();
	let contentIndex = 0;
	let streamError = false;
	let streamErrorMsg = '';
	let lastInputTokens = 0;
	let lastOutputTokens = 0;

	// Pre-computed frame parts — updated at block boundaries
	let textDeltaPfx = '';
	let textDeltaSfx = '';
	let reasoningDeltaPfx = '';
	let reasoningDeltaSfx = '';

	let aiStreamCancelled = false;
	let aiHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

	const stream = new ReadableStream({
		async start(controller) {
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
				// Send message_start
				safeEnqueue(
					encoder.encode(
						`event: message_start\ndata: ${JSON.stringify({
							type: 'message_start',
							message: {
								id: msgId,
								type: 'message',
								role: 'assistant',
								content: [],
								model: rawModelId,
								stop_reason: null,
								stop_sequence: null,
								usage: { input_tokens: 0, output_tokens: 0 },
							},
						})}\n\n`,
					),
				);

				for await (const part of parts) {
					if (aiStreamCancelled) break;
					lastActivity = Date.now();
					switch (part.type) {
					case 'text-start':
						textDeltaPfx = `event: content_block_delta\ndata: {"type":"content_block_delta","index":${contentIndex},"delta":{"type":"text_delta","text":"`;
						textDeltaSfx = `"}}\n\n`;
						safeEnqueue(
							encoder.encode(
								`event: content_block_start\ndata: ${JSON.stringify({
									type: 'content_block_start',
									index: contentIndex,
									content_block: { type: 'text', text: '' },
								})}\n\n`,
							),
						);
						break;

					case 'text-delta':
						safeEnqueue(encoder.encode(textDeltaPfx + escJson(part.text) + textDeltaSfx));
						break;

						case 'text-end':
							safeEnqueue(
								encoder.encode(
									`event: content_block_stop\ndata: ${JSON.stringify({
										type: 'content_block_stop',
										index: contentIndex,
									})}\n\n`,
								),
							);
							contentIndex++;
							break;

						case 'finish': {
							const stopReason = mapStopReason(part.finishReason);
							lastInputTokens = part.totalUsage?.inputTokens || 0;
							lastOutputTokens = part.totalUsage?.outputTokens || 0;
							safeEnqueue(
								encoder.encode(
									`event: message_delta\ndata: ${JSON.stringify({
										type: 'message_delta',
										delta: {
											stop_reason: stopReason,
											stop_sequence: null,
										},
										usage: { output_tokens: lastOutputTokens },
									})}\n\n`,
								),
							);
							safeEnqueue(
								encoder.encode(
									`event: message_stop\ndata: ${JSON.stringify({
										type: 'message_stop',
									})}\n\n`,
								),
							);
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
								`event: error\ndata: ${JSON.stringify({
									type: 'error',
									error: { message: streamErrorMsg, type: 'api_error' },
								})}\n\n`,
							),
						);
						break;
					}

				case 'reasoning-start':
					reasoningDeltaPfx = `event: content_block_delta\ndata: {"type":"content_block_delta","index":${contentIndex},"delta":{"type":"thinking_delta","thinking":"`;
					reasoningDeltaSfx = `"}}\n\n`;
					safeEnqueue(
						encoder.encode(
							`event: content_block_start\ndata: ${JSON.stringify({
								type: 'content_block_start',
								index: contentIndex,
								content_block: { type: 'thinking', thinking: '' },
							})}\n\n`,
						),
					);
					break;

				case 'reasoning-delta':
					safeEnqueue(encoder.encode(reasoningDeltaPfx + escJson(part.text) + reasoningDeltaSfx));
					break;

					case 'reasoning-end':
						safeEnqueue(
							encoder.encode(
								`event: content_block_stop\ndata: ${JSON.stringify({
									type: 'content_block_stop',
									index: contentIndex,
								})}\n\n`,
							),
						);
						contentIndex++;
						break;

					case 'tool-call':
						safeEnqueue(
							encoder.encode(
								`event: content_block_start\ndata: ${JSON.stringify({
									type: 'content_block_start',
									index: contentIndex,
									content_block: {
										type: 'tool_use',
										id: part.toolCallId,
										name: part.toolName,
										input: {},
									},
								})}\n\n`,
							),
						);
						safeEnqueue(
							encoder.encode(
								`event: content_block_delta\ndata: ${JSON.stringify({
									type: 'content_block_delta',
									index: contentIndex,
									delta: {
										type: 'input_json_delta',
										partial_json: JSON.stringify(part.input),
									},
								})}\n\n`,
							),
						);
						safeEnqueue(
							encoder.encode(
								`event: content_block_stop\ndata: ${JSON.stringify({
									type: 'content_block_stop',
									index: contentIndex,
								})}\n\n`,
							),
						);
						contentIndex++;
						break;
					}
				}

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
						rawModelId,
						ip,
						{ prompt: lastInputTokens, completion: lastOutputTokens },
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
				const errMsg = err instanceof Error
					? err.message
					: typeof err === 'string'
						? err
						: JSON.stringify(err);
				if (execCtx) {
					execCtx.waitUntil(
						recordUsage(env, provider.provider.id, rawModelId, ip,
							{ prompt: 0, completion: 0 }, false,
							Date.now() - startMs, requestId, true,
							{ errorType: 'stream_error', errorMessage: errMsg.slice(0, 300) },
							0, 0, clientKeyName,
						),
					);
				}
				safeEnqueue(
					encoder.encode(
						`event: error\ndata: ${JSON.stringify({
							type: 'error',
							error: { message: errMsg, type: 'api_error' },
						})}\n\n`,
					),
				);
			}
		} finally {
			if (aiHeartbeatTimer) {
				clearInterval(aiHeartbeatTimer);
				aiHeartbeatTimer = null;
			}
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
			'anthropic-version': '2023-06-01',
		},
	});
}

// ---- Non-streaming handler ----

async function handleAnthropicNonStream(
	body: Record<string, unknown>,
	requestId: string,
	provider: ProviderMatch,
	env: Env,
	ip: string,
	execCtx: ExecutionContext | undefined,
	startMs: number,
	rawModelId: string,
	clientSignal: AbortSignal,
	clientKeyName: string,
	isLastAttempt: boolean,
): Promise<Response> {
	const model = createModelFromProvider(provider.provider, provider.matchedModel);
	const { messages, system } = anthropicToAISDK(body);

	const timeouts = getUpstreamTimeouts(env);
	const responseTimeout = createUpstreamTimeout(timeouts.nonStreamTimeoutMs, 'response');
	const aiSdkTools: Record<string, { description?: string; inputSchema: ReturnType<typeof jsonSchema> }> = {};
	if (Array.isArray(body.tools)) {
		for (const t of body.tools as Array<any>) {
			if (t?.name) {
				const schema = t.input_schema && typeof t.input_schema === 'object'
					? t.input_schema
					: { type: 'object', properties: {} };
				aiSdkTools[String(t.name)] = {
					description: typeof t.description === 'string' ? t.description : undefined,
					inputSchema: jsonSchema(schema),
				};
			}
		}
	}
	const toolsArg = Object.keys(aiSdkTools).length > 0 ? aiSdkTools : undefined;
	let toolChoiceArg: unknown;
	if (body.tool_choice && typeof body.tool_choice === 'object') {
		const tc = body.tool_choice as Record<string, any>;
		if (tc.type === 'auto') toolChoiceArg = 'auto';
		else if (tc.type === 'any') toolChoiceArg = 'required';
		else if (tc.type === 'none') toolChoiceArg = 'none';
		else if (tc.type === 'tool' && tc.name) toolChoiceArg = { type: 'tool', toolName: String(tc.name) };
	}
	const providerOptions = body.thinking && typeof body.thinking === 'object'
		? { anthropic: { thinking: body.thinking as any } }
		: undefined;

	const result = await generateText({
		model,
		messages: messages as any,
		instructions: system,
		maxOutputTokens: body.max_tokens as number | undefined,
		temperature: body.temperature as number | undefined,
		topP: body.top_p as number | undefined,
		stopSequences: body.stop_sequences as string[] | undefined,
		tools: toolsArg as any,
		toolChoice: toolChoiceArg as any,
		providerOptions,
		headers: buildExtraBodyHeaders(body),
		abortSignal: anySignal(responseTimeout.controller.signal, clientSignal),
	}).catch((err) => {
		const classified = responseTimeout.classifyError(err, clientSignal);
		const msg = classified instanceof Error ? classified.message : String(classified);
		if (/empty assistant|no content generated/i.test(msg)) {
			return null;
		}
		throw classified;
	}).finally(() => responseTimeout.clear());

	if (!result) {
		return new Response(JSON.stringify({
			id: generateMessageId(),
			type: 'message',
			role: 'assistant',
			content: [{ type: 'text', text: '' }],
			model: rawModelId,
			stop_reason: 'end_turn',
			stop_sequence: null,
			usage: { input_tokens: 0, output_tokens: 0 },
		}), {
			status: 200,
			headers: { 'Content-Type': 'application/json', 'x-request-id': requestId, 'anthropic-version': '2023-06-01' },
		});
	}

	const stopReason = mapStopReason(result.finishReason);
	const msgId = generateMessageId();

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
				rawModelId,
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

	// Build content blocks: thinking (if any) + text + tool_use (if any)
	const content: Array<Record<string, unknown>> = [];
	if (result.reasoningText) {
		content.push({ type: 'thinking', thinking: result.reasoningText });
	}
	content.push({ type: 'text', text: result.text });
	const toolCalls = result.toolCalls;
	if (toolCalls?.length) {
		for (const tc of toolCalls) {
			content.push({
				type: 'tool_use',
				id: tc.toolCallId,
				name: tc.toolName,
				input: tc.input,
			});
		}
	}

	// Map stop reason for tool calls
	const finalStopReason = toolCalls?.length ? 'tool_use' : stopReason;

	return new Response(
		JSON.stringify({
			id: msgId,
			type: 'message',
			role: 'assistant',
			content,
			model: rawModelId,
			stop_reason: finalStopReason,
			stop_sequence: null,
			usage: {
				input_tokens: result.usage?.inputTokens || 0,
				output_tokens: result.usage?.outputTokens || 0,
			},
		}),
		{
			status: 200,
			headers: {
				'Content-Type': 'application/json',
				'x-request-id': requestId,
				'anthropic-version': '2023-06-01',
			},
		},
	);
}

// ---- Model listing (Anthropic has no standard endpoint, return OpenAI format) ----

/**
 * GET /anthropic/v1/models
 * Anthropic API doesn't have a standard model list endpoint, but clients
 * (e.g. Cherry Studio) may still try to fetch models. Return OpenAI format.
 */
anthropicMessagesRoutes.get('/v1/models', async (c: Context<{ Bindings: Env }>) => {
	const models = await getPublicModels(c.env);
	const clean = models.map(({ _providerId, ...rest }) => rest);
	return c.json({ object: 'list', data: clean });
});

// ---- Route ----

/**
 * POST /anthropic/v1/messages
 * Full Anthropic Messages API endpoint.
 */
anthropicMessagesRoutes.post('/v1/messages', async (c: Context<{ Bindings: Env }>) => {
	const contentLength = parseInt(c.req.header('Content-Length') || '0', 10);
	if (contentLength > MAX_BODY_SIZE) {
		return c.json(
			{ type: 'error', error: { message: `Request body too large`, type: 'invalid_request_error' } },
			413,
		);
	}

	const body = await c.req.json().catch(() => null);
	if (!body?.model) {
		return c.json(
			{ type: 'error', error: { message: 'model is required', type: 'invalid_request_error' } },
			400,
		);
	}

	const rawModelId = String(body.model).trim();
	const isStream = !!body.stream;

	const candidates: ProviderMatch[] = await findProviderForModel(c.env, rawModelId);
	if (!candidates.length) {
		return c.json(
			{
				type: 'error',
				error: { message: `No enabled provider for model: ${rawModelId}`, type: 'invalid_request_error' },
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

	// Try each candidate in weight order; fall back on failure (if failover enabled).
	// Each candidate gets up to MAX_RETRIES attempts (with exponential backoff) for transient errors.
	const MAX_RETRIES = 2;
	const BASE_RETRY_DELAY_MS = 100;

	const failoverEnabled = await getFailoverEnabled(c.env);
	const tryCandidates = failoverEnabled ? candidates : [candidates[0]];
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
				const useDirect = type === 'openai' || type === 'google_ai_studio' || type === 'vertex_ai';

				const targetModel = candidate.matchedModel || rawModelId;
				let normModelId = targetModel;
				let directProvider: ProviderMatch = { ...candidate, matchedModel: targetModel };
				let skipVersioning = false;

				if (type === 'google_ai_studio') {
					skipVersioning = true;
					normModelId = targetModel.replace(/^(google\/|models\/)+/, '');
					directProvider = {
						...candidate,
						matchedModel: normModelId,
						provider: { ...candidate.provider, config: { ...candidate.provider.config, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' } },
					};
				} else if (type === 'vertex_ai') {
					skipVersioning = true;
					const cleanedModel = targetModel.replace(/^(google\/|models\/)+/, '');
					normModelId = targetModel.startsWith('google/') ? targetModel : 'google/' + cleanedModel;
					const cfg = candidate.provider.config;
					const loc = cfg.location || 'global';
					const vConfig: Record<string, string> = { ...cfg, baseUrl: `https://aiplatform.googleapis.com/v1/projects/${cfg.projectId}/locations/${loc}/endpoints/openapi` };
					if (!isVertexApiKeyMode(cfg)) {
						vConfig.apiKey = await getVertexAccessToken(cfg);
					}
					directProvider = { ...candidate, matchedModel: cleanedModel, provider: { ...candidate.provider, config: vConfig } };
				}

				const response = isStream
					? await (useDirect
						? handleAnthropicDirectStream(body, requestId, directProvider, c.env, ip, execCtx, startMs, normModelId, skipVersioning, clientSignal, clientKeyName, isLastAttempt)
						: handleAnthropicStream(body, requestId, directProvider, c.env, ip, execCtx, startMs, normModelId, clientSignal, clientKeyName, isLastAttempt))
					: await (useDirect
						? handleAnthropicDirectNonStream(body, requestId, directProvider, c.env, ip, execCtx, startMs, normModelId, skipVersioning, clientSignal, clientKeyName, isLastAttempt)
						: handleAnthropicNonStream(body, requestId, directProvider, c.env, ip, execCtx, startMs, normModelId, clientSignal, clientKeyName, isLastAttempt));

				if (response.status >= 400) {
					// 400/401/403: deterministic client/request error — return immediately;
					// not a provider-health problem, so don't count toward the circuit.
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
						execCtx.waitUntil(recordUsage(c.env, candidate.provider.id, rawModelId, ip,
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
				if (isClientAbortError(err) || clientSignal.aborted) {
					return new Response(null, { status: 499 });
				}
				const timedOut = isTimeoutError(err);
				const errMsg = err instanceof Error
					? err.message
					: typeof err === 'string'
						? err
						: JSON.stringify(err);
				const errStatus = typeof (err as any)?.statusCode === 'number' ? (err as any).statusCode : undefined;
				if (errStatus !== undefined && FATAL_4XX.has(errStatus)) {
					if (execCtx) {
						execCtx.waitUntil(recordUsage(c.env, candidate.provider.id, rawModelId, ip,
							{ prompt: 0, completion: 0 }, false, Date.now() - startMs, requestId, isStream,
							{ errorType: 'upstream_error', errorMessage: errMsg.slice(0, 300) },
							0, 0, clientKeyName));
					}
					fatalResponse = new Response(toJsonErrorBody(errMsg, `Upstream ${errStatus}`, 'anthropic', errStatus), {
						status: errStatus,
						headers: buildErrorHeaders({ 'Content-Type': 'application/json', 'x-request-id': requestId, 'anthropic-version': '2023-06-01' }, errStatus),
					});
					break;
				}
				lastError = `Provider ${candidate.provider.id}: ${errMsg}`;
				lastErrorStatus = timedOut ? 504 : (errStatus ?? 503);
				lastErrorWasTimeout = timedOut;
				recordCBFailure(candidate.provider.id);
				// Skip same-provider retries on timeout; retry on transient network/prefetch errors.
				const willRetry = !timedOut && attempt < MAX_RETRIES;
				if (willRetry) {
					const delay = BASE_RETRY_DELAY_MS * Math.pow(2, attempt) + Math.random() * 100;
					console.error(`${lastError} — retrying in ${Math.round(delay)}ms (attempt ${attempt + 1}/${MAX_RETRIES + 1})`);
					await new Promise((r) => setTimeout(r, delay));
					continue;
				}
				console.error(lastError);
				if (execCtx && isLastCandidate && !willRetry) {
					execCtx.waitUntil(recordUsage(c.env, candidate.provider.id, rawModelId, ip,
						{ prompt: 0, completion: 0 }, false, Date.now() - startMs, requestId, isStream,
						{ errorType: timedOut ? 'timeout_error' : 'failover_error', errorMessage: errMsg.slice(0, 300) },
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
			type: 'error',
			error: {
				message: `All providers failed. Last error: ${lastError}`,
				type: errorTypeForStatus(finalStatus, lastErrorWasTimeout, 'anthropic'),
			},
		},
		finalStatus as any,
		finalHeaders,
	);
});
