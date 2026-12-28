// src/routes/v1beta/chat.ts
// Google Gemini-native API — generateContent + streamGenerateContent
// Uses AI SDK @ai-sdk/google provider, outputs native Gemini API format
//
// POST /v1beta/models/:model:generateContent       — non-streaming
// POST /v1beta/models/:model:streamGenerateContent  — streaming (SSE)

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
	toProxySafeErrorStatus,
	extractUpstreamErrorMessage,
	formatDialectErrorBody,
	isHtmlResponse,
} from '../../upstream-errors.js';
import { shouldUseAISDKForGoogleTools } from '../../google-tool-mode.js';
import { getClientIp } from '../../request-util.js';
import { handleV1BetaEmbed } from './embeddings.js';
import { normalizeOpenAIBaseUrl } from '../v1/upstream-util.js';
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

export const v1betaChatRoutes = new Hono<{ Bindings: Env }>();

const MAX_BODY_SIZE = 5_242_880; // 5 MB

// 4xx codes that indicate a client-side problem — switching providers won't help.
// Module-scope so both the route loop and the handler functions can reference it.
const FATAL_4XX = new Set([400, 401, 403]);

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

/** Safely decode a URI component (malformed % sequences must not throw → 500). */
function safeDecodeURIComponent(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}

/**
 * OpenAI tool-call arguments arrive as a JSON *string*; Gemini's functionCall.args
 * must be an *object*. Parse when possible, keep the raw value as a fallback.
 */
function parseFunctionArgs(args: unknown): unknown {
	if (typeof args !== 'string') return args;
	try {
		return JSON.parse(args);
	} catch {
		return args;
	}
}

/** Convert Gemini generateContent request body to OpenAI-compatible format. */
function geminiToOpenAI(body: Record<string, unknown>): Record<string, unknown> {
	const messages: Array<Record<string, unknown>> = [];
	const si = body.systemInstruction as { parts?: Array<{ text: string }> } | undefined;
	if (si?.parts?.length) {
		const text = si.parts.map((p) => p.text || '').join('\n');
		if (text) messages.push({ role: 'system', content: text });
	}

	// Match functionResponse → functionCall by name (Gemini has no call ids).
	let callSeq = 0;
	const pendingByName = new Map<string, string[]>();

	for (const c of (body.contents as Array<Record<string, unknown>>) || []) {
		const role = c.role === 'model' ? 'assistant' : String(c.role || 'user');
		const parts = (c.parts as Array<Record<string, unknown>>) || [];
		const textParts: string[] = [];
		const multimodalParts: Array<Record<string, unknown>> = [];
		let hasMedia = false;
		const toolCalls: Array<Record<string, unknown>> = [];
		const toolResults: Array<Record<string, unknown>> = [];
		for (const p of parts as Array<any>) {
			if (p.thought) continue;
			if (p.functionCall) {
				const id = `call_${++callSeq}`;
				const name = p.functionCall.name;
				const q = pendingByName.get(name) || [];
				q.push(id);
				pendingByName.set(name, q);
				toolCalls.push({
					id,
					type: 'function',
					function: { name, arguments: JSON.stringify(p.functionCall.args ?? {}) },
				});
			} else if (p.functionResponse) {
				const name = p.functionResponse.name;
				const q = pendingByName.get(name);
				const id = (q && q.length ? q.shift() : undefined) || `call_${++callSeq}`;
				const resp = p.functionResponse.response;
				toolResults.push({
					role: 'tool',
					tool_call_id: id,
					content: typeof resp === 'string' ? resp : JSON.stringify(resp ?? {}),
				});
			} else if (p.inlineData?.data) {
				hasMedia = true;
				const mime = p.inlineData.mimeType || 'image/png';
				multimodalParts.push({
					type: 'image_url',
					image_url: { url: `data:${mime};base64,${p.inlineData.data}` },
				});
			} else if (typeof p.text === 'string' && p.text.length > 0) {
				textParts.push(p.text);
				multimodalParts.push({ type: 'text', text: p.text });
			}
		}
		if (hasMedia || textParts.length > 0 || toolCalls.length > 0) {
			const content = hasMedia ? multimodalParts : (textParts.join('\n') || null);
			const msg: Record<string, unknown> = { role, content };
			if (toolCalls.length > 0) msg.tool_calls = toolCalls;
			messages.push(msg);
		}
		for (const tr of toolResults) messages.push(tr);
	}

	const gc = body.generationConfig as Record<string, unknown> | undefined;
	const openaiReq: Record<string, unknown> = {
		messages,
		max_tokens: gc?.maxOutputTokens,
		temperature: gc?.temperature,
		top_p: gc?.topP,
		stop: gc?.stopSequences,
	};
	if (gc?.thinkingConfig && typeof gc.thinkingConfig === 'object') {
		openaiReq.thinking_config = gc.thinkingConfig;
	}
	// Forward native Gemini functionDeclarations → OpenAI tools
	if (Array.isArray(body.tools)) {
		const openaiTools: Array<Record<string, unknown>> = [];
		for (const block of body.tools as Array<any>) {
			for (const fd of (block?.functionDeclarations as Array<any>) || []) {
				if (fd?.name) {
					openaiTools.push({
						type: 'function',
						function: {
							name: fd.name,
							description: fd.description,
							parameters: fd.parameters || { type: 'object', properties: {} },
						},
					});
				}
			}
		}
		if (openaiTools.length > 0) openaiReq.tools = openaiTools;
	}
	return openaiReq;
}

/**
 * Convert Gemini generateContent request to AI SDK model-message format.
 *
 * Handles native Gemini functionCall / functionResponse parts so tools round-trip
 * through the AI SDK Google provider (which injects the Gemini-3
 * `skip_thought_signature_validator` sentinel for replayed function calls).
 * Thought parts (`thought: true`) are dropped — they can't be re-signed in this
 * path. functionCall/functionResponse are matched by name, since native Gemini
 * has no call ids.
 */
function geminiToAISDK(body: Record<string, unknown>): {
	messages: Array<{ role: string; content: any }>;
	system?: string;
} {
	const contents = (body.contents as Array<Record<string, unknown>>) || [];
	const systemInstruction = (body.systemInstruction ?? body.system_instruction) as
		| { parts?: Array<{ text?: string }> }
		| undefined;

	const messages: Array<{ role: string; content: any }> = [];
	const systemParts: string[] = [];
	if (systemInstruction?.parts) {
		const text = systemInstruction.parts
			.map((p) => (typeof p?.text === 'string' ? p.text : ''))
			.filter((t) => t.length > 0)
			.join('\n');
		if (text.length > 0) systemParts.push(text);
	}

	// Build a synthetic id per functionCall and match functionResponse by name
	// (Gemini uses the same name to pair a call with its result).
	let callSeq = 0;
	const pendingByName = new Map<string, string[]>();

	const toolResult = (fr: { name: string; response?: unknown }) => {
		const arr = pendingByName.get(fr.name);
		const toolCallId = (arr && arr.length ? arr.shift() : `${fr.name}_${++callSeq}`) || '';
		const resp = fr.response;
		const text = typeof resp === 'string' ? resp : JSON.stringify(resp ?? {});
		return { type: 'tool-result', toolCallId, toolName: fr.name, output: { type: 'text', value: text } };
	};

	for (const c of contents) {
		const parts = (c.parts as Array<Record<string, unknown>>) || [];
		const rawRole = String(c.role || 'user');

		if (rawRole === 'system' || rawRole === 'developer') {
			const text = parts
				.map((p) => (typeof p?.text === 'string' ? p.text : ''))
				.filter((t) => t.length > 0)
				.join('\n');
			if (text.length > 0) systemParts.push(text);
		} else if (rawRole === 'model') {
			const content: any[] = [];
			for (const p of parts) {
				if (p.thought) continue; // reasoning can't be re-signed
				const fc = p.functionCall as any;
				if (fc && fc.name) {
					const name = fc.name;
					const callId = `${name}_${++callSeq}`;
					const arr = pendingByName.get(name) || [];
					arr.push(callId);
					pendingByName.set(name, arr);
					content.push({ type: 'tool-call', toolCallId: callId, toolName: name, input: fc.args ?? {} });
				} else if (typeof p.text === 'string' && p.text.length > 0) {
					content.push({ type: 'text', text: p.text });
				}
			}
			if (content.length > 0) messages.push({ role: 'assistant', content });
		} else if (rawRole === 'function' || rawRole === 'tool') {
			const content: any[] = [];
			for (const p of parts) {
				const fr = p.functionResponse as any;
				if (fr && fr.name) content.push(toolResult(fr));
			}
			if (content.length > 0) messages.push({ role: 'tool', content });
		} else {
			// user: may carry text and/or functionResponse parts (Gemini packs the
			// tool result into a user message). Split them into separate messages.
			const textParts: any[] = [];
			const resultParts: any[] = [];
			for (const p of parts) {
				const fr = p.functionResponse as any;
				const inlineData = p.inlineData as any;
				if (fr && fr.name) resultParts.push(toolResult(fr));
				else if (inlineData?.data) {
					textParts.push({
						type: 'file',
						data: inlineData.data,
						mediaType: inlineData.mimeType || 'image/png',
					});
				} else if (typeof p.text === 'string' && p.text.length > 0) {
					textParts.push({ type: 'text', text: p.text });
				}
			}
			if (textParts.length > 0) messages.push({ role: 'user', content: textParts });
			if (resultParts.length > 0) messages.push({ role: 'tool', content: resultParts });
		}
	}

	return { messages, system: systemParts.length > 0 ? systemParts.join('\n\n') : undefined };
}

/**
 * Convert native Gemini tool declarations to an AI SDK v7 ToolSet so the model can
 * invoke tools through the AI SDK provider.
 * Gemini: { tools: [{ functionDeclarations: [{ name, description, parameters }] }] }
 */
function geminiToolsToAISDK(tools: unknown): Record<string, { description?: string; inputSchema: ReturnType<typeof jsonSchema> }> | undefined {
	if (!Array.isArray(tools)) return undefined;
	const result: Record<string, { description?: string; inputSchema: ReturnType<typeof jsonSchema> }> = {};
	for (const block of tools) {
		for (const fd of (block?.functionDeclarations as Array<any>) || []) {
			if (fd?.name) {
				const schema = fd.parameters && typeof fd.parameters === 'object'
					? fd.parameters
					: { type: 'object', properties: {} };
				result[fd.name] = {
					description: typeof fd.description === 'string' ? fd.description : undefined,
					inputSchema: jsonSchema(schema),
				};
			}
		}
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Detect whether the native Gemini request replays a prior assistant function
 * call in its history (which carries a Gemini thought_signature requirement).
 */
function hasGeminiToolCalls(body: Record<string, unknown>): boolean {
	const contents = body.contents;
	if (!Array.isArray(contents)) return false;
	return contents.some((c: any) =>
		Array.isArray(c?.parts) && c.parts.some((p: any) => !!(p && p.functionCall)),
	);
}

/**
 * Convert AI SDK finishReason to Gemini finishReason.
 */
function mapFinishReason(reason: string): string {
	switch (reason) {
		case 'stop':
			return 'STOP';
		case 'length':
			return 'MAX_TOKENS';
		case 'content-filter':
			return 'SAFETY';
		default:
			return 'STOP';
	}
}

/**
 * Gemini streaming response helper: builds an incremental GenerateContentResponse chunk.
 */
function buildGeminiChunk(text: string, finishReason?: string, usage?: { inputTokens: number; outputTokens: number; totalTokens: number }): object {
	const candidate: Record<string, unknown> = {
		content: { role: 'model', parts: [{ text }] },
		index: 0,
		safetyRatings: [],
	};
	if (finishReason) candidate.finishReason = finishReason;

	const resp: Record<string, unknown> = { candidates: [candidate] };
	if (usage) {
		resp.usageMetadata = {
			promptTokenCount: usage.inputTokens,
			candidatesTokenCount: usage.outputTokens,
			totalTokenCount: usage.totalTokens,
		};
	}
	return resp;
}

// ---- Direct fetch handlers (openai type only) ----

async function handleGeminiDirectStream(
	body: Record<string, unknown>,
	requestId: string,
	provider: ProviderMatch,
	env: Env,
	ip: string,
	execCtx: ExecutionContext | undefined,
	startMs: number,
	rawModelId: string,
	altSse: boolean,
	skipVersioning = false,
	clientSignal: AbortSignal,
	clientKeyName: string,
	isLastAttempt: boolean,
): Promise<Response> {
	const apiKey = provider.provider.config.apiKey;
	const rawBaseUrl = provider.provider.config.baseUrl || 'https://api.openai.com/v1';
	const baseUrl = skipVersioning ? rawBaseUrl.replace(/\/+$/, '') : normalizeOpenAIBaseUrl(rawBaseUrl);

	let upstreamBody = geminiToOpenAI(body);
	upstreamBody.stream = true;
	(upstreamBody as any).model = rawModelId;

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
		return new Response(toJsonErrorBody(errText, `Upstream ${upstreamResponse.status}`, 'google', upstreamResponse.status), {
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
	const ssePfx = altSse ? 'data: ' : '';
	const sseSfx = altSse ? '\n\n' : '\n';
	const tagParser = isGoogleCompat ? new ThoughtTagStreamParser() : null;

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
			let pendingFinishReason: string | null = null;
			// Accumulate streaming OpenAI tool_call fragments by index before emitting complete Gemini functionCall parts
			const toolCallAcc = new Map<number, { name: string; args: string }>();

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
			const emitThoughtPart = (thoughtText: string) => {
				if (!thoughtText) return;
				safeEnqueue(encoder.encode(ssePfx + JSON.stringify({
					candidates: [{ content: { role: 'model', parts: [{ text: thoughtText, thought: true }] }, index: 0, safetyRatings: [] }],
				}) + sseSfx));
			};
			const flushTagParser = () => {
				if (!tagParser) return;
				const tail = tagParser.flush();
				if (tail.reasoning) emitThoughtPart(tail.reasoning);
				if (tail.content) {
					safeEnqueue(encoder.encode(ssePfx + JSON.stringify(buildGeminiChunk(tail.content)) + sseSfx));
				}
			};
			const flushToolCalls = () => {
				if (toolCallAcc.size === 0) return;
				const fnParts: Array<Record<string, unknown>> = [];
				for (const [, tc] of toolCallAcc) {
					if (tc.name) {
						fnParts.push({ functionCall: { name: tc.name, args: parseFunctionArgs(tc.args || '{}') } });
					}
				}
				toolCallAcc.clear();
				if (fnParts.length > 0) {
					safeEnqueue(encoder.encode(ssePfx + JSON.stringify({
						candidates: [{ content: { role: 'model', parts: fnParts }, index: 0, safetyRatings: [] }],
					}) + sseSfx));
				}
			};
			const emitPendingFinish = () => {
				flushTagParser();
				flushToolCalls();
				safeEnqueue(encoder.encode(ssePfx + JSON.stringify(buildGeminiChunk('', pendingFinishReason!, {
					inputTokens: lastInputTokens, outputTokens: lastOutputTokens,
					totalTokens: lastInputTokens + lastOutputTokens,
				})) + sseSfx));
				pendingFinishReason = null;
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
						if (pendingFinishReason !== null) emitPendingFinish();
						safeEnqueue(encoder.encode(ssePfx + JSON.stringify({ error: { message: streamErrorMsg, code: 429 } }) + sseSfx));
						return;
					}

					// Capture usage and cache tokens whenever present
					if (usage && typeof usage === 'object') {
						lastInputTokens = usage.prompt_tokens || 0;
						lastOutputTokens = usage.completion_tokens || 0;
						const cache = extractOpenAICacheTokens(usage);
						if (cache.cacheReadInputTokens > 0) lastCacheRead = cache.cacheReadInputTokens;
						if (cache.cacheCreationInputTokens > 0) lastCacheCreation = cache.cacheCreationInputTokens;
					}

					const isUsageOnly = !!(usage && typeof usage === 'object' && (!parsed?.choices || parsed.choices.length === 0));
					if (isUsageOnly) {
						if (pendingFinishReason !== null) emitPendingFinish();
						return;
					}

					// Flush a held finish chunk before any non-usage event
					if (pendingFinishReason !== null) {
						emitPendingFinish();
					}

					// Process delta content/reasoning/tool_calls BEFORE finish_reason so
					// trailing tokens co-located on the finish chunk are never dropped.
					if (delta && typeof delta === 'object') {
						const norm = normalizeStreamDeltaReasoning(delta, tagParser);
						if (norm.reasoning) emitThoughtPart(norm.reasoning);
						if (norm.content) {
							// Incremental delta chunk (O(N) native Gemini streaming protocol)
							safeEnqueue(encoder.encode(ssePfx + JSON.stringify(buildGeminiChunk(norm.content)) + sseSfx));
						}
					}

					if (Array.isArray(delta?.tool_calls)) {
						for (const tc of delta.tool_calls) {
							const idx = typeof tc.index === 'number' ? tc.index : 0;
							let acc = toolCallAcc.get(idx);
							if (!acc) {
								acc = { name: '', args: '' };
								toolCallAcc.set(idx, acc);
							}
							const fc = tc.function || tc;
							if (fc?.name) acc.name = fc.name;
							if (typeof fc?.arguments === 'string') acc.args += fc.arguments;
						}
					}

					if (choice?.finish_reason && choice.finish_reason !== 'null' && choice.finish_reason !== null) {
						const fr = choice.finish_reason;
						const finishReason = fr === 'stop' ? 'STOP' : fr === 'length' ? 'MAX_TOKENS'
							: fr === 'tool_calls' ? 'STOP' : fr === 'content_filter' ? 'SAFETY' : 'STOP';
						pendingFinishReason = finishReason;
						if (usage && typeof usage === 'object') emitPendingFinish();
					}
				} catch { /* skip malformed line */ }
			};

			// SSE heartbeat: send comment every 15s to keep connection alive.
			// Only in SSE mode — a bare comment line would corrupt NDJSON output.
			const HEARTBEAT_MS = 15_000;
			let lastActivity = Date.now();
			activeHeartbeatTimer = setInterval(() => {
				if (streamCancelled) return;
				if (altSse && Date.now() - lastActivity >= HEARTBEAT_MS) {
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

				// Stream ended: flush any buffered thoughts/text/tool calls and any held finish chunk.
				if (!streamCancelled && !streamError) {
					flushTagParser();
					flushToolCalls();
					if (pendingFinishReason !== null) emitPendingFinish();
				}
			} catch (err) {
				if (!streamCancelled) {
					streamError = true;
					streamErrorMsg = err instanceof Error ? err.message : String(err);
					safeEnqueue(encoder.encode(ssePfx + JSON.stringify({ error: { message: streamErrorMsg, code: 500 } }) + sseSfx));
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

	return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'x-request-id': requestId } });
}

async function handleGeminiDirectNonStream(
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

	let upstreamBody = geminiToOpenAI(body);
	(upstreamBody as any).model = rawModelId;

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
		if (execCtx && (isLastAttempt || FATAL_4XX.has(upstreamResponse.status))) execCtx.waitUntil(recordUsage(env, provider.provider.id, rawModelId, ip,
			{ prompt: 0, completion: 0 }, false, Date.now() - startMs, requestId, false,
			{ errorType: 'upstream_error', errorMessage: errText.slice(0, 300) }, 0, 0, clientKeyName));
		return new Response(toJsonErrorBody(errText, `Upstream ${upstreamResponse.status}`, 'google', upstreamResponse.status), {
			status: upstreamResponse.status, headers: buildErrorHeaders({ 'Content-Type': 'application/json', 'x-request-id': requestId }, upstreamResponse.status, upstreamResponse.headers),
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

	const fr = choice?.finish_reason || 'stop';
	const finishReason = fr === 'stop' ? 'STOP' : fr === 'length' ? 'MAX_TOKENS'
		: fr === 'tool_calls' ? 'STOP' : fr === 'content_filter' ? 'SAFETY' : 'STOP';

	const normalized = normalizeMessageReasoning(msg, isGoogleCompat);
	const parts: Array<Record<string, unknown>> = [];
	if (normalized.reasoning) parts.push({ text: normalized.reasoning, thought: true });
	parts.push({ text: normalized.content || '' });
	if (msg.tool_calls?.length) for (const tc of msg.tool_calls) parts.push({ functionCall: { name: (tc.function || tc).name, args: parseFunctionArgs((tc.function || tc).arguments) } });

	return new Response(JSON.stringify({
		candidates: [{ content: { role: 'model', parts }, finishReason, index: 0, safetyRatings: [] }],
		usageMetadata: { promptTokenCount: usage.prompt_tokens || 0, candidatesTokenCount: usage.completion_tokens || 0, totalTokenCount: usage.total_tokens || 0 },
	}), { status: 200, headers: { 'Content-Type': 'application/json', 'x-request-id': requestId } });
}

// ---- Existing AI SDK handlers (google_ai_studio / vertex_ai / anthropic) ----
async function handleGeminiStream(
	body: Record<string, unknown>,
	requestId: string,
	provider: ProviderMatch,
	env: Env,
	ip: string,
	execCtx: ExecutionContext | undefined,
	startMs: number,
	rawModelId: string,
	altSse: boolean,
	clientSignal: AbortSignal,
	clientKeyName: string,
	isLastAttempt: boolean,
): Promise<Response> {
	const model = createModelFromProvider(provider.provider, provider.matchedModel);
	const { messages, system } = geminiToAISDK(body);
	const genConfig = body.generationConfig as Record<string, unknown> | undefined;

	const timeouts = getUpstreamTimeouts(env);
	const connectTimeout = createUpstreamTimeout(timeouts.connectTimeoutMs, 'first_chunk');
	const googleThinking =
		provider.provider.type === 'google_ai_studio' || provider.provider.type === 'vertex_ai'
			? buildGoogleAISDKThinkingConfig(
					genConfig?.thinkingConfig ? { thinking_config: genConfig.thinkingConfig } : {},
					provider.matchedModel,
				)
			: undefined;

	const result = streamText({
		model,
		messages: messages as any,
		instructions: system,
		maxOutputTokens: genConfig?.maxOutputTokens as number | undefined,
		temperature: genConfig?.temperature as number | undefined,
		topP: genConfig?.topP as number | undefined,
		stopSequences: (genConfig?.stopSequences as string[]) || undefined,
		tools: geminiToolsToAISDK(body.tools) as any,
		providerOptions: googleThinking ? { google: { thinkingConfig: googleThinking } } : undefined,
		headers: undefined,
		abortSignal: anySignal(connectTimeout.controller.signal, clientSignal),
	});

	// Prefetch until the first substantive part from AI SDK fullStream so
	// connectTimeout actually covers upstream headers/first-chunk and early HTTP
	// errors trigger failover (ai@7 synchronously emits `start` before fetch).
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
		connectTimeout.clear();
	} catch (err) {
		connectTimeout.clear();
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
	let streamError = false;
	let streamErrorMsg = '';
	let lastInputTokens = 0;
	let lastOutputTokens = 0;
	let aiStreamCancelled = false;
	let aiHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

	// Pre-compute Gemini chunk JSON frame parts (incremental text deltas — O(N))
	const geminiTextPfx = `{"candidates":[{"content":{"role":"model","parts":[{"text":"`;
	const geminiTextSfx = `"}]},"index":0,"safetyRatings":[]}]}`;
	const ssePfx = altSse ? 'data: ' : '';
	const sseSfx = altSse ? '\n\n' : '\n';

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
			// SSE heartbeat: send comment every 15s to keep connection alive.
			// Only in SSE mode — a bare comment line would corrupt NDJSON output.
			const HEARTBEAT_MS = 15_000;
			let lastActivity = Date.now();
			aiHeartbeatTimer = setInterval(() => {
				if (aiStreamCancelled) return;
				if (altSse && Date.now() - lastActivity >= HEARTBEAT_MS) {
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
						if (part.text) {
							safeEnqueue(
								encoder.encode(ssePfx + geminiTextPfx + escJson(part.text) + geminiTextSfx + sseSfx),
							);
						}
						break;

					case 'reasoning-delta':
						if (part.text) {
							safeEnqueue(
								encoder.encode(ssePfx + JSON.stringify({
									candidates: [{
										content: { role: 'model', parts: [{ text: part.text, thought: true }] },
										index: 0,
										safetyRatings: [],
									}],
								}) + sseSfx),
							);
						}
						break;

						case 'finish': {
							const finishReason = mapFinishReason(part.finishReason);
							lastInputTokens = part.totalUsage?.inputTokens || 0;
							lastOutputTokens = part.totalUsage?.outputTokens || 0;
							const chunk = JSON.stringify(
								buildGeminiChunk('', finishReason, {
									inputTokens: lastInputTokens,
									outputTokens: lastOutputTokens,
									totalTokens: part.totalUsage?.totalTokens || 0,
								}),
							);
							safeEnqueue(
								encoder.encode(altSse ? `data: ${chunk}\n\n` : `${chunk}\n`),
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
						const chunk = JSON.stringify({ error: { message: streamErrorMsg, code: 500 } });
						safeEnqueue(
							encoder.encode(altSse ? `data: ${chunk}\n\n` : `${chunk}\n`),
						);
						break;
					}

					case 'tool-call': {
						const toolResp: Record<string, unknown> = {
							candidates: [{
								content: {
									role: 'model',
									parts: [{ functionCall: { name: part.toolName, args: part.input } }],
								},
								index: 0,
								safetyRatings: [],
							}],
						};
						const toolChunk = JSON.stringify(toolResp);
						safeEnqueue(
							encoder.encode(altSse ? `data: ${toolChunk}\n\n` : `${toolChunk}\n`),
						);
						break;
					}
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
					recordUsage(env, provider.provider.id, rawModelId, ip,
						{ prompt: lastInputTokens, completion: lastOutputTokens },
						!streamError, Date.now() - startMs, requestId, true,
						streamError ? { errorType: 'stream_error', errorMessage: streamErrorMsg.slice(0, 300) } : {},
						cacheRead, cacheCreation,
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
				const chunk = JSON.stringify({ error: { message: errMsg, code: 500 } });
				safeEnqueue(
					encoder.encode(altSse ? `data: ${chunk}\n\n` : `${chunk}\n`),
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
		},
	});
}

/**
 * Non-streaming handler: Gemini generateContent response format.
 */
async function handleGeminiNonStream(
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
	const { messages, system } = geminiToAISDK(body);
	const genConfig = body.generationConfig as Record<string, unknown> | undefined;

	const timeouts = getUpstreamTimeouts(env);
	const responseTimeout = createUpstreamTimeout(timeouts.nonStreamTimeoutMs, 'response');
	const googleThinking =
		provider.provider.type === 'google_ai_studio' || provider.provider.type === 'vertex_ai'
			? buildGoogleAISDKThinkingConfig(
					genConfig?.thinkingConfig ? { thinking_config: genConfig.thinkingConfig } : {},
					provider.matchedModel,
				)
			: undefined;

	const result = await generateText({
		model,
		messages: messages as any,
		instructions: system,
		maxOutputTokens: genConfig?.maxOutputTokens as number | undefined,
		temperature: genConfig?.temperature as number | undefined,
		topP: genConfig?.topP as number | undefined,
		stopSequences: (genConfig?.stopSequences as string[]) || undefined,
		tools: geminiToolsToAISDK(body.tools) as any,
		providerOptions: googleThinking ? { google: { thinkingConfig: googleThinking } } : undefined,
		headers: undefined,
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
			candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'STOP', index: 0, safetyRatings: [] }],
			usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
		}), {
			status: 200,
			headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
		});
	}

	const finishReason = mapFinishReason(result.finishReason);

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

	// Build parts with optional thought part and function calls
	const parts: Array<Record<string, unknown>> = [];
	if (result.reasoningText) {
		parts.push({ text: result.reasoningText, thought: true });
	}
	parts.push({ text: result.text });
	const toolCalls = result.toolCalls;
	if (toolCalls?.length) {
		for (const tc of toolCalls) {
			parts.push({ functionCall: { name: tc.toolName, args: tc.input } });
		}
	}

	return new Response(
		JSON.stringify({
			candidates: [
				{
					content: {
						role: 'model',
						parts,
					},
					finishReason,
					index: 0,
					safetyRatings: [],
				},
			],
			usageMetadata: {
				promptTokenCount: result.usage?.inputTokens || 0,
				candidatesTokenCount: result.usage?.outputTokens || 0,
				totalTokenCount: result.usage?.totalTokens || 0,
			},
		}),
		{
			status: 200,
			headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
		},
	);
}

// ---- Routes ----

/**
 * POST /v1beta/models/:modelAndAction
 * Hono route with wildcard to handle :modelId:generateContent and :modelId:streamGenerateContent
 * The parameter will be something like "gemini-2.5-flash:generateContent"
 */
v1betaChatRoutes.post('/models/:modelAndAction{.+}', async (c: Context<{ Bindings: Env }>) => {
	const rawParam = c.req.param('modelAndAction');
	if (!rawParam) {
		return c.json({ error: { message: 'Model and action required', code: 400 } }, 400);
	}

	// Parse modelId and action from "gemini-2.5-flash:generateContent" or "gemini-2.5-flash:streamGenerateContent"
	// When no action (colon) is present, default to generateContent.
	const colonIdx = rawParam.lastIndexOf(':');
	let modelId: string;
	let action: string;
	if (colonIdx >= 0) {
		modelId = safeDecodeURIComponent(rawParam.slice(0, colonIdx)).replace(/^models\//, '');
		action = rawParam.slice(colonIdx + 1);
	} else {
		modelId = safeDecodeURIComponent(rawParam).replace(/^models\//, '');
		action = 'generateContent';
	}

	if (action === 'embedContent' || action === 'batchEmbedContents') {
		return handleV1BetaEmbed(c, modelId, action);
	}

	if (action !== 'generateContent' && action !== 'streamGenerateContent') {
		return c.json(
			{ error: { message: `Unknown action: ${action}. Expected :generateContent, :streamGenerateContent, :embedContent, or :batchEmbedContents`, code: 400 } },
			400,
		);
	}

	const isStream = action === 'streamGenerateContent';
	const altSse = c.req.query('alt') === 'sse';  // ?alt=sse → SSE format, otherwise NDJSON

	// Request body size guard
	const contentLength = parseInt(c.req.header('Content-Length') || '0', 10);
	if (contentLength > MAX_BODY_SIZE) {
		return c.json(
			{ error: { message: `Request body too large: ${contentLength} bytes (max ${MAX_BODY_SIZE})`, code: 413 } },
			413,
		);
	}

	const body = await c.req.json().catch(() => null);
	if (!body) {
		return c.json({ error: { message: 'Invalid JSON body', code: 400 } }, 400);
	}

	const candidates: ProviderMatch[] = await findProviderForModel(c.env, modelId);
	if (!candidates.length) {
		return c.json(
			{ error: { message: `No enabled provider for model: ${modelId}`, code: 400 } },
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

	// Try each candidate in weight order (if failover enabled).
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
				// Google/Vertex tool-call history can't round-trip Gemini thought
				// signatures through the OpenAI-compat passthrough (HTTP 400). Route
				// those through the AI SDK provider (injects the sentinel) unless the
				// operator opts into the lighter direct path via VEGA_GOOGLE_TOOL_MODE.
				const googleWithTools =
					(type === 'google_ai_studio' || type === 'vertex_ai') &&
					hasGeminiToolCalls(body) &&
					shouldUseAISDKForGoogleTools(c.env);
				const useDirect =
					type === 'openai' || ((type === 'google_ai_studio' || type === 'vertex_ai') && !googleWithTools);

				const targetModel = candidate.matchedModel || modelId;
				let normModelId = targetModel;
				let directProvider: ProviderMatch = { ...candidate, matchedModel: targetModel };
				let skipVersioning = false;

				if (type === 'google_ai_studio') {
					const cleanedModel = targetModel.replace(/^(google\/|models\/)+/, '');
					normModelId = cleanedModel;
					if (useDirect) {
						skipVersioning = true;
						directProvider = {
							...candidate,
							matchedModel: cleanedModel,
							provider: { ...candidate.provider, config: { ...candidate.provider.config, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' } },
						};
					} else {
						directProvider = { ...candidate, matchedModel: cleanedModel, provider: candidate.provider };
					}
				} else if (type === 'vertex_ai') {
					const cfg = candidate.provider.config;
					const loc = cfg.location || 'global';
					const cleanedModel = targetModel.replace(/^(google\/|models\/)+/, '');
					if (useDirect) {
						skipVersioning = true;
						normModelId = targetModel.startsWith('google/') ? targetModel : 'google/' + cleanedModel;
						const vConfig: Record<string, string> = { ...cfg, baseUrl: `https://aiplatform.googleapis.com/v1/projects/${cfg.projectId}/locations/${loc}/endpoints/openapi` };
						if (!isVertexApiKeyMode(cfg)) {
							vConfig.apiKey = await getVertexAccessToken(cfg);
						}
						directProvider = { ...candidate, matchedModel: cleanedModel, provider: { ...candidate.provider, config: vConfig } };
					} else {
						// AI SDK path (native Vertex API) — drop aliases, keep original config.
						directProvider = { ...candidate, matchedModel: cleanedModel, provider: candidate.provider };
					}
				}

				const response = isStream
					? await (useDirect
						? handleGeminiDirectStream(body, requestId, directProvider, c.env, ip, execCtx, startMs, normModelId, altSse, skipVersioning, clientSignal, clientKeyName, isLastAttempt)
						: handleGeminiStream(body, requestId, directProvider, c.env, ip, execCtx, startMs, normModelId, altSse, clientSignal, clientKeyName, isLastAttempt))
					: await (useDirect
						? handleGeminiDirectNonStream(body, requestId, directProvider, c.env, ip, execCtx, startMs, normModelId, skipVersioning, clientSignal, clientKeyName, isLastAttempt)
						: handleGeminiNonStream(body, requestId, directProvider, c.env, ip, execCtx, startMs, normModelId, clientSignal, clientKeyName, isLastAttempt));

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
						execCtx.waitUntil(recordUsage(c.env, candidate.provider.id, modelId, ip,
							{ prompt: 0, completion: 0 }, false, Date.now() - startMs, requestId, isStream,
							{ errorType: 'upstream_error', errorMessage: errMsg.slice(0, 300) },
							0, 0, clientKeyName));
					}
					fatalResponse = new Response(toJsonErrorBody(errMsg, `Upstream ${errStatus}`, 'google', errStatus), {
						status: errStatus,
						headers: buildErrorHeaders({ 'Content-Type': 'application/json', 'x-request-id': requestId }, errStatus),
					});
					break;
				}
				lastError = `Provider ${candidate.provider.id}: ${errMsg}`;
				lastErrorStatus = timedOut ? 504 : (errStatus ?? 503);
				lastErrorWasTimeout = timedOut;
				recordCBFailure(candidate.provider.id);
				const willRetry = !timedOut && attempt < MAX_RETRIES;
				if (willRetry) {
					const delay = BASE_RETRY_DELAY_MS * Math.pow(2, attempt) + Math.random() * 100;
					console.error(`${lastError} — retrying in ${Math.round(delay)}ms (attempt ${attempt + 1}/${MAX_RETRIES + 1})`);
					await new Promise((r) => setTimeout(r, delay));
					continue;
				}
				console.error(lastError);
				if (execCtx && isLastCandidate && !willRetry) {
					execCtx.waitUntil(recordUsage(c.env, candidate.provider.id, modelId, ip,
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
		'Content-Type': 'application/json',
		'x-should-retry': finalStatus === 429 || finalStatus >= 500 ? 'true' : 'false',
	};
	if (lastRetryAfter) finalHeaders['Retry-After'] = lastRetryAfter;
	return new Response(
		formatDialectErrorBody(`All providers failed. Last error: ${lastError}`, finalStatus, 'google', lastErrorWasTimeout),
		{ status: finalStatus, headers: finalHeaders },
	);
});
