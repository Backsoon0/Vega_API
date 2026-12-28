// src/routes/admin/playground.ts
// Admin playground — chat with a specific provider+model for testing
// No usage recording, no rate limiting, admin-auth only
//
// POST /admin/playground/chat
//   Body: { providerId, model, messages: [{role, content}], stream?: boolean }
//   Returns: stream=JSONLines per event | non-stream=JSON with content+usage
//   Stream format: one JSON object per line
//     {"type":"text-delta","text":"..."}
//     {"type":"reasoning-delta","text":"..."}
//     {"type":"done","usage":{"promptTokens":N,"completionTokens":N,"totalTokens":N}}
//     {"type":"error","message":"..."}

import { Hono } from 'hono';
import type { Context } from 'hono';
import { streamText, generateText } from 'ai';
import type { Env, Provider } from '../../types.js';
import { getProvider } from '../../config.js';
import { createModelFromProvider } from '../../ai-providers.js';
import { getVertexAccessToken, getVertexServiceTierHeaders, isVertexApiKeyMode } from '../../google-auth.js';
import { PROVIDER_HANDLERS, withTimeout } from '../../router.js';
import { anySignal } from '../../request-util.js';
import { getUpstreamTimeouts, createUpstreamTimeout } from '../../upstream-timeout.js';
import { normalizeOpenAIBaseUrl } from '../v1/upstream-util.js';
import {
	normalizeGoogleOpenAIThinking,
	ThoughtTagStreamParser,
	normalizeStreamDeltaReasoning,
	normalizeMessageReasoning,
} from '../../google-thinking.js';

export const adminPlaygroundRoutes = new Hono<{ Bindings: Env }>();

const encoder = new TextEncoder();

// ---- Types ----

interface ChatMessage {
	role: string;
	content: string;
}

interface PlaygroundRequest {
	providerId: string;
	model: string;
	messages: Array<{ role: string; content: unknown }>;
	stream?: boolean;
}

// ---- Helpers ----

function convertMessages(msgs: PlaygroundRequest['messages']): ChatMessage[] {
	const out: ChatMessage[] = [];
	for (const m of msgs) {
		if (!m || typeof m !== 'object') continue;
		const role = typeof m.role === 'string' ? (m.role === 'developer' ? 'system' : m.role) : 'user';
		const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
		out.push({ role, content });
	}
	return out;
}

/** Extract ALL system/developer messages and join them so Anthropic never sees stray system roles. */
function extractSystem(messages: ChatMessage[]): string | undefined {
	const parts: string[] = [];
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === 'system' || messages[i].role === 'developer') {
			parts.unshift(messages.splice(i, 1)[0].content);
		}
	}
	return parts.length > 0 ? parts.join('\n\n') : undefined;
}

function encodeLine(obj: Record<string, unknown>): Uint8Array {
	return encoder.encode(JSON.stringify(obj) + '\n');
}

function safeUpstreamErrorStatus(status: number): 400 | 403 | 404 | 429 | 502 | 503 {
	if (status === 400 || status === 403 || status === 404 || status === 429 || status === 503) {
		return status;
	}
	// Never forward upstream 401 as an admin 401 (would trigger admin auto-logout!).
	return 502;
}

// ---- Models endpoint ----
// GET /admin/playground/models/:providerId — fetch live models from a provider

adminPlaygroundRoutes.get('/playground/models/:providerId', async (c: Context<{ Bindings: Env }>) => {
	const providerId = c.req.param('providerId');
	if (!providerId) return c.json({ error: 'providerId is required' }, 400);

	const provider = await getProvider(c.env, providerId);
	if (!provider) return c.json({ error: `Provider not found: ${providerId}` }, 404);

	const handler = PROVIDER_HANDLERS[provider.type];
	if (!handler?.fetchModelList) return c.json({ models: provider.models || [] });

	try {
		const live = await withTimeout(
			handler.fetchModelList(provider.config),
			10_000,
			`Live model fetch for provider ${providerId}`,
		);
		const merged = new Set(provider.models || []);
		for (const m of live) merged.add(m.id);
		return c.json({ models: [...merged] });
	} catch (err) {
		console.error(`Live model fetch failed for ${providerId}:`, (err as Error).message);
		return c.json({ models: provider.models || [] });
	}
});

// ---- Chat route ----
adminPlaygroundRoutes.post('/playground/chat', async (c: Context<{ Bindings: Env }>) => {
	const body: PlaygroundRequest | null = await c.req.json().catch(() => null);
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return c.json({ error: 'Invalid JSON' }, 400);
	}
	if (!body.providerId || typeof body.providerId !== 'string') {
		return c.json({ error: 'providerId is required' }, 400);
	}
	if (!body.model || typeof body.model !== 'string' || !body.model.trim()) {
		return c.json({ error: 'model is required' }, 400);
	}
	if (!Array.isArray(body.messages) || !body.messages.length) {
		return c.json({ error: 'messages array is required' }, 400);
	}

	const provider = await getProvider(c.env, body.providerId);
	if (!provider) return c.json({ error: `Provider not found: ${body.providerId}` }, 404);
	if (!provider.enabled) return c.json({ error: 'Provider is disabled' }, 400);

	const modelId = body.model.trim();
	const messages = convertMessages(body.messages);
	if (!messages.length) return c.json({ error: 'messages array contains no valid messages' }, 400);
	const system = extractSystem(messages);
	const isStream = body.stream !== false;

	try {
		// Anthropic uses AI SDK; OpenAI/Google/Vertex use direct fetch
		if (provider.type === 'anthropic') {
			return isStream
				? await handleAnthropicStream(c, provider, modelId, messages, system)
				: await handleAnthropicNonStream(c, provider, modelId, messages, system);
		}

		return isStream
			? await handleDirectStream(c, provider, modelId, messages, system)
			: await handleDirectNonStream(c, provider, modelId, messages, system);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return c.json({ error: msg }, 502);
	}
});

// ---- Direct fetch handlers (OpenAI / Google AI Studio / Vertex AI) ----

async function buildDirectRequest(
	provider: Provider,
	inModelId: string,
	messages: ChatMessage[],
	system: string | undefined,
): Promise<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> {
	let modelId = inModelId;
	let baseUrl: string;
	const headers: Record<string, string> = { 'Content-Type': 'application/json' };

	switch (provider.type) {
		case 'google_ai_studio':
			if (!provider.config.apiKey) throw new Error('Google AI Studio apiKey is not configured');
			baseUrl = 'https://generativelanguage.googleapis.com/v1beta/openai';
			modelId = inModelId.replace(/^(google\/|models\/)+/, '');
			headers['Authorization'] = `Bearer ${provider.config.apiKey}`;
			headers['x-goog-api-key'] = provider.config.apiKey;
			break;
		case 'vertex_ai': {
			const cfg = provider.config;
			if (!cfg.projectId) throw new Error('Vertex AI projectId is not configured');
			const loc = cfg.location || 'global';
			baseUrl = `https://aiplatform.googleapis.com/v1/projects/${cfg.projectId}/locations/${loc}/endpoints/openapi`;
			modelId = inModelId.startsWith('google/') || inModelId.startsWith('publishers/')
				? inModelId
				: 'google/' + inModelId;
			headers['x-goog-user-project'] = cfg.projectId;
			Object.assign(headers, getVertexServiceTierHeaders(cfg, inModelId));
			if (isVertexApiKeyMode(cfg)) {
				headers['x-goog-api-key'] = cfg.apiKey;
			} else {
				const token = await getVertexAccessToken(cfg);
				headers['Authorization'] = `Bearer ${token}`;
			}
			break;
		}
		default: {
			if (!provider.config.apiKey) throw new Error('OpenAI apiKey is not configured');
			baseUrl = normalizeOpenAIBaseUrl(provider.config.baseUrl);
			headers['Authorization'] = `Bearer ${provider.config.apiKey}`;
			break;
		}
	}

	const openaiMessages = messages.map((m) => ({ role: m.role, content: m.content }));
	if (system) openaiMessages.unshift({ role: 'system', content: system });

	const isGoogleCompat = provider.type === 'google_ai_studio' || provider.type === 'vertex_ai';
	const rawBody: Record<string, unknown> = { model: modelId, messages: openaiMessages };
	const body = isGoogleCompat ? normalizeGoogleOpenAIThinking(rawBody, inModelId) : rawBody;

	return {
		url: `${baseUrl}/chat/completions`,
		headers,
		body,
	};
}

async function handleDirectStream(
	c: Context<{ Bindings: Env }>,
	provider: Provider,
	modelId: string,
	messages: ChatMessage[],
	system: string | undefined,
): Promise<Response> {
	const { url, headers, body: reqBody } = await buildDirectRequest(provider, modelId, messages, system);
	reqBody.stream = true;
	reqBody.stream_options = { include_usage: true };

	const timeouts = getUpstreamTimeouts(c.env);
	const connectTimeout = createUpstreamTimeout(timeouts.connectTimeoutMs, 'connect');
	let upstreamResponse: Response;
	try {
		upstreamResponse = await fetch(url, {
			method: 'POST',
			headers,
			body: JSON.stringify(reqBody),
			signal: anySignal(connectTimeout.controller.signal, c.req.raw.signal),
		});
	} catch (err) {
		throw connectTimeout.classifyError(err, c.req.raw.signal);
	} finally {
		connectTimeout.clear();
	}

	if (!upstreamResponse.ok) {
		const errText = await upstreamResponse.text().catch(() => '');
		return c.json(
			{ error: `Upstream error ${upstreamResponse.status}: ${errText.slice(0, 500)}` },
			safeUpstreamErrorStatus(upstreamResponse.status),
		);
	}

	if (!upstreamResponse.body) {
		return c.json({ error: 'Upstream returned an empty response body' }, 502);
	}

	const decoder = new TextDecoder();
	const isGoogleCompat = provider.type === 'google_ai_studio' || provider.type === 'vertex_ai';
	const tagParser = isGoogleCompat ? new ThoughtTagStreamParser() : null;
	const reader = upstreamResponse.body.getReader();
	let cancelled = false;

	const processLine = (
		line: string,
		controller: ReadableStreamDefaultController<Uint8Array>,
		setUsage: (u: { promptTokens: number; completionTokens: number; totalTokens: number }) => void,
	) => {
		if (!line.startsWith('data:')) return;
		const json = line.slice(line.startsWith('data: ') ? 6 : 5).trim();
		if (!json || json === '[DONE]') return;
		try {
			const parsed = JSON.parse(json);
			if (parsed?.error) {
				controller.enqueue(encodeLine({ type: 'error', message: parsed.error.message || 'Unknown error' }));
				return;
			}
			const delta = parsed?.choices?.[0]?.delta;
			if (delta && typeof delta === 'object') {
				const norm = normalizeStreamDeltaReasoning(delta, tagParser);
				if (norm.reasoning) {
					controller.enqueue(encodeLine({ type: 'reasoning-delta', text: norm.reasoning }));
				}
				if (norm.content) {
					controller.enqueue(encodeLine({ type: 'text-delta', text: norm.content }));
				}
			}
			if (parsed?.usage) {
				setUsage({
					promptTokens: parsed.usage.prompt_tokens || 0,
					completionTokens: parsed.usage.completion_tokens || 0,
					totalTokens: parsed.usage.total_tokens || 0,
				});
			}
		} catch { /* ignore parse errors */ }
	};

	const stream = new ReadableStream({
		async start(controller) {
			let buf = '';
			let lastUsage: { promptTokens: number; completionTokens: number; totalTokens: number } | null = null;
			const setUsage = (u: { promptTokens: number; completionTokens: number; totalTokens: number }) => {
				lastUsage = u;
			};

			try {
				while (!cancelled) {
					const { done, value } = await reader.read();
					if (done) break;
					buf += decoder.decode(value, { stream: true });

					let nl: number;
					while ((nl = buf.indexOf('\n')) >= 0) {
						const line = buf.slice(0, nl);
						buf = buf.slice(nl + 1);
						if (!cancelled) processLine(line, controller, setUsage);
					}
				}
				// Flush remaining UTF-8 bytes & final line without trailing newline
				buf += decoder.decode();
				if (buf.trim() && !cancelled) {
					processLine(buf, controller, setUsage);
				}
				if (tagParser && !cancelled) {
					const tail = tagParser.flush();
					if (tail.reasoning) controller.enqueue(encodeLine({ type: 'reasoning-delta', text: tail.reasoning }));
					if (tail.content) controller.enqueue(encodeLine({ type: 'text-delta', text: tail.content }));
				}
			} catch (err) {
				if (!cancelled) {
					const msg = err instanceof Error ? err.message : String(err);
					try { controller.enqueue(encodeLine({ type: 'error', message: msg })); } catch { /* closed */ }
				}
			} finally {
				await reader.cancel().catch(() => {});
				try { reader.releaseLock(); } catch { /* ignore */ }
				if (!cancelled) {
					try {
						controller.enqueue(encodeLine({
							type: 'done',
							usage: lastUsage || { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
						}));
						controller.close();
					} catch { /* already closed */ }
				}
			}
		},
		cancel() {
			cancelled = true;
			reader.cancel().catch(() => {});
		},
	});

	return new Response(stream, {
		status: 200,
		headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' },
	});
}

async function handleDirectNonStream(
	c: Context<{ Bindings: Env }>,
	provider: Provider,
	modelId: string,
	messages: ChatMessage[],
	system: string | undefined,
): Promise<Response> {
	const { url, headers, body: reqBody } = await buildDirectRequest(provider, modelId, messages, system);

	const timeouts = getUpstreamTimeouts(c.env);
	const responseTimeout = createUpstreamTimeout(timeouts.nonStreamTimeoutMs, 'response');
	let upstreamResponse: Response;
	try {
		upstreamResponse = await fetch(url, {
			method: 'POST',
			headers,
			body: JSON.stringify(reqBody),
			signal: anySignal(responseTimeout.controller.signal, c.req.raw.signal),
		});
	} catch (err) {
		throw responseTimeout.classifyError(err, c.req.raw.signal);
	} finally {
		responseTimeout.clear();
	}

	if (!upstreamResponse.ok) {
		const errText = await upstreamResponse.text().catch(() => '');
		return c.json(
			{ error: `Upstream error ${upstreamResponse.status}: ${errText.slice(0, 500)}` },
			safeUpstreamErrorStatus(upstreamResponse.status),
		);
	}

	const data: any = await upstreamResponse.json().catch(() => null);
	if (!data || typeof data !== 'object') {
		return c.json({ error: 'Upstream returned a non-JSON response' }, 502);
	}
	const choice = data.choices?.[0];
	const msg = choice?.message || {};
	const usage = data.usage || {};
	const isGoogleCompat = provider.type === 'google_ai_studio' || provider.type === 'vertex_ai';
	const normalized = normalizeMessageReasoning(msg, isGoogleCompat);

	return c.json({
		content: normalized.content,
		reasoning: normalized.reasoning,
		usage: {
			promptTokens: usage.prompt_tokens || 0,
			completionTokens: usage.completion_tokens || 0,
			totalTokens: usage.total_tokens || 0,
		},
	});
}

// ---- Anthropic AI SDK handlers ----

async function handleAnthropicStream(
	c: Context<{ Bindings: Env }>,
	provider: Provider,
	modelId: string,
	messages: ChatMessage[],
	system: string | undefined,
): Promise<Response> {
	const model = createModelFromProvider(provider, modelId);
	const abortController = new AbortController();
	let cancelled = false;

	const result = streamText({
		model,
		messages: messages as any,
		system,
		abortSignal: anySignal(abortController.signal, c.req.raw.signal),
	});

	let lastUsage: { promptTokens: number; completionTokens: number; totalTokens: number } | null = null;

	const stream = new ReadableStream({
		async start(controller) {
			try {
				for await (const part of result.fullStream) {
					if (cancelled) break;
					switch (part.type) {
						case 'text-delta':
							controller.enqueue(encodeLine({ type: 'text-delta', text: part.text }));
							break;
						case 'reasoning-delta':
							controller.enqueue(encodeLine({ type: 'reasoning-delta', text: part.text }));
							break;
						case 'finish':
							lastUsage = {
								promptTokens: part.totalUsage?.inputTokens || 0,
								completionTokens: part.totalUsage?.outputTokens || 0,
								totalTokens: part.totalUsage?.totalTokens || 0,
							};
							break;
						case 'error': {
							const msg = part.error instanceof Error ? part.error.message : String(part.error);
							controller.enqueue(encodeLine({ type: 'error', message: msg }));
							break;
						}
					}
				}
			} catch (err) {
				if (!cancelled) {
					const msg = err instanceof Error ? err.message : String(err);
					try { controller.enqueue(encodeLine({ type: 'error', message: msg })); } catch { /* closed */ }
				}
			} finally {
				if (!cancelled) {
					try {
						controller.enqueue(encodeLine({
							type: 'done',
							usage: lastUsage || { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
						}));
						controller.close();
					} catch { /* already closed */ }
				}
			}
		},
		cancel() {
			cancelled = true;
			abortController.abort();
		},
	});

	return new Response(stream, {
		status: 200,
		headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' },
	});
}

async function handleAnthropicNonStream(
	c: Context<{ Bindings: Env }>,
	provider: Provider,
	modelId: string,
	messages: ChatMessage[],
	system: string | undefined,
): Promise<Response> {
	const model = createModelFromProvider(provider, modelId);
	const timeouts = getUpstreamTimeouts(c.env);
	const responseTimeout = createUpstreamTimeout(timeouts.nonStreamTimeoutMs, 'response');

	const result = await generateText({
		model,
		messages: messages as any,
		system,
		abortSignal: anySignal(responseTimeout.controller.signal, c.req.raw.signal),
	})
		.catch((err) => {
			const classified = responseTimeout.classifyError(err, c.req.raw.signal);
			const msg = classified instanceof Error ? classified.message : String(classified);
			if (/empty assistant|no content generated/i.test(msg)) return null;
			throw classified;
		})
		.finally(() => responseTimeout.clear());

	if (!result) {
		return c.json({
			content: null,
			reasoning: null,
			usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
		});
	}

	return c.json({
		content: result.text || null,
		reasoning: result.reasoningText || null,
		usage: {
			promptTokens: result.usage?.inputTokens || 0,
			completionTokens: result.usage?.outputTokens || 0,
			totalTokens: result.usage?.totalTokens || 0,
		},
	});
}
