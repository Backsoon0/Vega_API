// Tests for:
//   1. Platform-aware & env-configurable upstream timeouts (`src/upstream-timeout.ts`)
//   2. Explicit timeout error classification & skipping same-provider retry on timeout (`POST /v1/chat/completions`)
//   3. Gemini thinking chain request normalization & response extraction (`src/google-thinking.ts` + `/v1/chat/completions`)

import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
	fetchMock,
} from "cloudflare:test";
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import worker from "../src";
import { invalidateCaches } from "../src/router";
import { saveProvider } from "../src/config";
import {
	getUpstreamTimeouts,
	createUpstreamTimeout,
	readWithIdleTimeout,
	UpstreamTimeoutError,
	ClientAbortError,
	isTimeoutError,
	isClientAbortError,
} from "../src/upstream-timeout";
import {
	isGeminiThinkingModel,
	isGemini3OrNewer,
	normalizeGoogleOpenAIThinking,
	buildGoogleAISDKThinkingConfig,
	ThoughtTagStreamParser,
	extractThoughtTags,
	normalizeStreamDeltaReasoning,
	normalizeMessageReasoning,
} from "../src/google-thinking";

async function setupTables() {
	const migrations = [
		"CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
		"CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, type TEXT NOT NULL CHECK(type IN ('vertex_ai', 'google_ai_studio', 'openai', 'anthropic')), name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, config TEXT NOT NULL DEFAULT '{}', models TEXT NOT NULL DEFAULT '[]', weight INTEGER NOT NULL DEFAULT 1, hidden_models TEXT NOT NULL DEFAULT '[]')",
		"CREATE TABLE IF NOT EXISTS model_aliases (id INTEGER PRIMARY KEY AUTOINCREMENT, alias TEXT NOT NULL UNIQUE, target TEXT NOT NULL, provider_id TEXT, enabled INTEGER NOT NULL DEFAULT 1, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))",
		"CREATE TABLE IF NOT EXISTS usage_daily (id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, provider_id TEXT NOT NULL, model TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0, UNIQUE(date, provider_id, model))",
		"CREATE TABLE IF NOT EXISTS usage_hourly (bucket TEXT PRIMARY KEY, calls INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0)",
		"CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL DEFAULT 0, banned_until INTEGER NOT NULL DEFAULT 0)",
		"CREATE TABLE IF NOT EXISTS call_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, ip TEXT NOT NULL, provider_id TEXT NOT NULL, model TEXT NOT NULL, prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0, success INTEGER NOT NULL DEFAULT 1, request_id TEXT NOT NULL DEFAULT '', is_stream INTEGER NOT NULL DEFAULT 0, extra TEXT NOT NULL DEFAULT '{}', cache_read_input_tokens INTEGER NOT NULL DEFAULT 0, cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0, api_key_name TEXT NOT NULL DEFAULT '')",
		"CREATE TABLE IF NOT EXISTS api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, encrypted_key TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, quota_calls INTEGER, quota_tokens INTEGER, quota_period TEXT NOT NULL DEFAULT 'day')",
		"CREATE TABLE IF NOT EXISTS key_usage_daily (key_name TEXT NOT NULL, date TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0, UNIQUE(key_name, date))",
	];
	for (const stmt of migrations) {
		await env.DB.exec(stmt);
	}
}

describe("upstream-timeout: platform defaults, env overrides & error classification", () => {
	it("returns platform-specific defaults for cloudrun, cloudflare, and vercel", () => {
		const cr = getUpstreamTimeouts({ ...env, DEPLOYMENT_PLATFORM: "cloudrun" });
		expect(cr).toEqual({
			connectTimeoutMs: 180_000,
			idleTimeoutMs: 180_000,
			nonStreamTimeoutMs: 240_000,
		});

		const cf = getUpstreamTimeouts({ ...env, DEPLOYMENT_PLATFORM: "cloudflare" });
		expect(cf).toEqual({
			connectTimeoutMs: 120_000,
			idleTimeoutMs: 120_000,
			nonStreamTimeoutMs: 180_000,
		});

		const vc = getUpstreamTimeouts({ ...env, DEPLOYMENT_PLATFORM: "vercel" });
		expect(vc).toEqual({
			connectTimeoutMs: 55_000,
			idleTimeoutMs: 55_000,
			nonStreamTimeoutMs: 55_000,
		});
	});

	it("respects env overrides and clamps out-of-range values", () => {
		const custom = getUpstreamTimeouts({
			...env,
			DEPLOYMENT_PLATFORM: "cloudrun",
			UPSTREAM_CONNECT_TIMEOUT_MS: "210000",
			UPSTREAM_IDLE_TIMEOUT_MS: "1000", // clamped to 5000
			UPSTREAM_NONSTREAM_TIMEOUT_MS: "9999999", // clamped to 600000
		});
		expect(custom).toEqual({
			connectTimeoutMs: 210_000,
			idleTimeoutMs: 5_000,
			nonStreamTimeoutMs: 600_000,
		});
	});

	it("classifies timeout aborts as UpstreamTimeoutError even when runtime throws generic AbortError", async () => {
		const handle = createUpstreamTimeout(20, "connect");
		await new Promise((r) => setTimeout(r, 40));
		const classified = handle.classifyError(new DOMException("This operation was aborted", "AbortError"));
		handle.clear();

		expect(classified).toBeInstanceOf(UpstreamTimeoutError);
		expect(isTimeoutError(classified)).toBe(true);
		expect(classified.message).toContain("Upstream connect timeout");
	});

	it("classifies client disconnects as ClientAbortError (not timeout)", () => {
		const handle = createUpstreamTimeout(60_000, "connect");
		const clientAc = new AbortController();
		clientAc.abort();
		const classified = handle.classifyError(new DOMException("This operation was aborted", "AbortError"), clientAc.signal);
		handle.clear();

		expect(classified).toBeInstanceOf(ClientAbortError);
		expect(isClientAbortError(classified)).toBe(true);
		expect(isTimeoutError(classified)).toBe(false);
	});

	it("readWithIdleTimeout rejects with UpstreamTimeoutError when stream stalls", async () => {
		const stallingStream = new ReadableStream({
			start() {
				// Never enqueues anything
			},
		});
		const reader = stallingStream.getReader();
		await expect(readWithIdleTimeout(reader, 25, "idle")).rejects.toBeInstanceOf(UpstreamTimeoutError);
		reader.releaseLock();
	});
});

describe("google-thinking: request normalization", () => {
	it("identifies Gemini thinking models and excludes non-thinking models", () => {
		expect(isGeminiThinkingModel("gemini-2.5-pro")).toBe(true);
		expect(isGeminiThinkingModel("google/gemini-2.5-flash")).toBe(true);
		expect(isGeminiThinkingModel("gemini-3-pro-preview")).toBe(true);
		expect(isGeminiThinkingModel("gemini-3.1-pro")).toBe(true);
		expect(isGeminiThinkingModel("gemini-2.0-flash-thinking-exp")).toBe(true);

		expect(isGeminiThinkingModel("gemini-2.0-flash")).toBe(false);
		expect(isGeminiThinkingModel("gemini-1.5-pro")).toBe(false);
		expect(isGeminiThinkingModel("gemini-embedding-001")).toBe(false);
		expect(isGeminiThinkingModel("gemini-2.5-flash-image")).toBe(false);

		expect(isGemini3OrNewer("gemini-3-flash")).toBe(true);
		expect(isGemini3OrNewer("gemini-2.5-pro")).toBe(false);
	});

	it("enables extra_body.google.thinking_config.include_thoughts by default on Gemini thinking models", () => {
		const out = normalizeGoogleOpenAIThinking(
			{ model: "gemini-2.5-pro", messages: [{ role: "user", content: "hi" }] },
			"gemini-2.5-pro",
		);
		expect(out.google).toBeUndefined();
		expect(out.extra_body).toEqual({ google: { thinking_config: { include_thoughts: true } } });
		expect(out.thinking_config).toBeUndefined();
	});

	it("translates reasoning_effort into extra_body.google.thinking_config and removes conflicting reasoning_effort", () => {
		const out25 = normalizeGoogleOpenAIThinking(
			{ model: "gemini-2.5-flash", messages: [], reasoning_effort: "high" },
			"gemini-2.5-flash",
		);
		expect(out25.reasoning_effort).toBeUndefined();
		expect(out25.google).toBeUndefined();
		expect(out25.extra_body).toEqual({
			google: { thinking_config: { thinking_budget: 24576, include_thoughts: true } },
		});

		const out3 = normalizeGoogleOpenAIThinking(
			{ model: "gemini-3-pro", messages: [], reasoning_effort: "high" },
			"gemini-3-pro",
		);
		expect(out3.reasoning_effort).toBeUndefined();
		expect(out3.google).toBeUndefined();
		expect(out3.extra_body).toEqual({
			google: { thinking_config: { thinking_level: "high", include_thoughts: true } },
		});
	});

	it("normalizes extra_body.google.thinking_config, double-wrapped extra_body, and Anthropic-style thinking without leaking top-level google", () => {
		const fromAnthropic = normalizeGoogleOpenAIThinking(
			{ model: "gemini-2.5-pro", messages: [], thinking: { type: "enabled", budget_tokens: 4096 } },
			"gemini-2.5-pro",
		);
		expect(fromAnthropic.thinking).toBeUndefined();
		expect(fromAnthropic.google).toBeUndefined();
		expect(fromAnthropic.extra_body).toEqual({
			google: { thinking_config: { thinking_budget: 4096, include_thoughts: true } },
		});

		const fromDoubleExtra = normalizeGoogleOpenAIThinking(
			{
				model: "gemini-3-flash",
				messages: [],
				extra_body: { extra_body: { google: { thinking_config: { thinking_level: "medium" } } } },
			},
			"gemini-3-flash",
		);
		expect(fromDoubleExtra.google).toBeUndefined();
		expect(fromDoubleExtra.extra_body).toEqual({
			google: { thinking_config: { thinking_level: "medium", include_thoughts: true } },
		});
	});

	it("strips thinking keys on non-thinking models to avoid 400 errors", () => {
		const out = normalizeGoogleOpenAIThinking(
			{ model: "gemini-2.0-flash", messages: [], thinking: { type: "enabled", budget_tokens: 2048 } },
			"gemini-2.0-flash",
		);
		expect(out.thinking).toBeUndefined();
		expect(out.thinking_config).toBeUndefined();
		expect(out.google).toBeUndefined();
		expect(out.extra_body).toBeUndefined();
	});

	it("builds camelCase AI SDK thinkingConfig for Gemini models", () => {
		expect(buildGoogleAISDKThinkingConfig({ reasoning_effort: "medium" }, "gemini-3-pro")).toEqual({
			thinkingLevel: "medium",
			includeThoughts: true,
		});
		expect(buildGoogleAISDKThinkingConfig({ reasoning_effort: "low" }, "gemini-2.5-flash")).toEqual({
			thinkingBudget: 1024,
			includeThoughts: true,
		});
		expect(buildGoogleAISDKThinkingConfig({}, "gemini-2.5-pro")).toEqual({
			includeThoughts: true,
		});
		expect(buildGoogleAISDKThinkingConfig({}, "gemini-2.0-flash")).toBeUndefined();
	});
});

describe("google-thinking: response parsing", () => {
	it("splits <thought>...</thought> across arbitrary chunk boundaries", () => {
		const parser = new ThoughtTagStreamParser();
		const chunks = ["<tho", "ught>\nStep 1: ", "analyze</tho", "ught>\nFinal answer."];
		let reasoning = "";
		let content = "";
		for (const c of chunks) {
			const res = parser.push(c);
			reasoning += res.reasoning;
			content += res.content;
		}
		const tail = parser.flush();
		reasoning += tail.reasoning;
		content += tail.content;

		expect(reasoning).toBe("Step 1: analyze");
		expect(content).toBe("Final answer.");
	});

	it("strips stray or split </thought> closing tags even when not inside <thought>", () => {
		const parser = new ThoughtTagStreamParser();
		// Simulates `<thought>` handled via `extra_content.google.thought: true`,
		// followed by an unflagged chunk carrying `</thought>` split across chunks.
		const a = parser.push("</tho");
		const b = parser.push("ught>\nActual answer");
		const c = parser.flush();

		expect(a.reasoning + b.reasoning + c.reasoning).toBe("");
		expect(a.content + b.content + c.content).toBe("Actual answer");

		// Also handles stray closing tag in non-streaming extractThoughtTags
		expect(extractThoughtTags("</thought>\nClean")).toEqual({ reasoning: "", content: "Clean" });
	});

	it("extracts <thought> blocks for non-streaming responses", () => {
		const res = extractThoughtTags("<thought>\nLet me think...\n</thought>\n42");
		expect(res.reasoning).toBe("Let me think...\n");
		expect(res.content).toBe("42");
	});

	it("maps extra_content.google.thought=true and delta.reasoning to reasoning", () => {
		const r1 = normalizeStreamDeltaReasoning(
			{ content: "thinking step", extra_content: { google: { thought: true } } },
			null,
		);
		expect(r1).toEqual({ reasoning: "thinking step", content: "", handled: true });

		const r2 = normalizeStreamDeltaReasoning({ reasoning: "alt field" }, null);
		expect(r2).toEqual({ reasoning: "alt field", content: "", handled: true });

		const m = normalizeMessageReasoning(
			{ content: "<thought>\nPlan A\n</thought>\nAnswer A" },
			true,
		);
		expect(m).toEqual({ reasoning: "Plan A\n", content: "Answer A" });
	});
});

describe("integration: /v1/chat/completions Gemini thoughts & timeout handling", () => {
	beforeAll(async () => {
		await setupTables();
	});

	beforeEach(async () => {
		await env.DB.exec("DELETE FROM providers");
		await env.DB.exec("DELETE FROM call_logs");
		await env.DB.exec("DELETE FROM config WHERE key IN ('client_api_key', 'failover_enabled')");
		await env.DB.exec("DELETE FROM api_keys");
		invalidateCaches();
		fetchMock.activate();
		fetchMock.disableNetConnect();
	});

	afterEach(async () => {
		try {
			fetchMock.deactivate();
		} catch { /* ignore */ }
		await env.DB.exec("DELETE FROM providers");
		await env.DB.exec("DELETE FROM call_logs");
		invalidateCaches();
	});

	it("converts Google OpenAI-compat <thought> and extra_content.google.thought into SSE reasoning_content", async () => {
		await saveProvider(env, {
			id: "google-test",
			type: "google_ai_studio",
			name: "Google Test",
			enabled: true,
			models: ["gemini-2.5-pro"],
			weight: 10,
			config: { apiKey: "AIza-test-key" },
		});
		invalidateCaches();

		let capturedBody = null;
		const sseBody = [
			`data: ${JSON.stringify({ id: "g1", choices: [{ index: 0, delta: { role: "assistant", content: "First thought", extra_content: { google: { thought: true } } } }] })}`,
			`data: ${JSON.stringify({ id: "g1", choices: [{ index: 0, delta: { content: "<thought>\nSecond thought</thought>\nHello world" } }] })}`,
			`data: ${JSON.stringify({ id: "g1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 20 } })}`,
			"data: [DONE]",
			"",
		].join("\n\n");

		fetchMock
			.get("https://generativelanguage.googleapis.com")
			.intercept({ path: "/v1beta/openai/chat/completions", method: "POST" })
			.reply((opts) => {
				capturedBody = JSON.parse(String(opts.body));
				return {
					statusCode: 200,
					data: sseBody,
					responseOptions: { headers: { "content-type": "text/event-stream" } },
				};
			});

		const req = new Request("http://example.com/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "gemini-2.5-pro",
				stream: true,
				reasoning_effort: "high",
				messages: [{ role: "user", content: "Hi" }],
			}),
		});

		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		const text = await res.text();
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(200);
		// Request sent proper wire format (`extra_body.google.thinking_config`) without top-level `google` or conflicting `reasoning_effort`
		expect(capturedBody.reasoning_effort).toBeUndefined();
		expect(capturedBody.google).toBeUndefined();
		expect(capturedBody.extra_body).toEqual({
			google: { thinking_config: { thinking_budget: 24576, include_thoughts: true } },
		});

		// Response emitted clean reasoning_content chunks and separate content chunk
		const events = text
			.split("\n")
			.filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
			.map((l) => JSON.parse(l.slice(6)));

		const reasoning = events.map((e) => e.choices?.[0]?.delta?.reasoning_content || "").join("");
		const content = events.map((e) => e.choices?.[0]?.delta?.content || "").join("");
		expect(reasoning).toBe("First thoughtSecond thought");
		expect(content).toBe("Hello world");
	});

	it("parses Google Unicode-escaped \\u003cthought\\u003e chunks (including repeated blocks) without leaking tags", async () => {
		await saveProvider(env, {
			id: "google-escaped",
			type: "google_ai_studio",
			name: "Google Escaped",
			enabled: true,
			models: ["gemini-2.5-pro"],
			weight: 10,
			config: { apiKey: "AIza-test-key" },
		});
		invalidateCaches();

		// Google's JSON serializer escapes `<` / `>` as `\u003c` / `\u003e` on the wire
		// and may emit multiple `<thought>...</thought>` blocks across SSE chunks.
		const sseBody = [
			`data: {"id":"g2","choices":[{"index":0,"delta":{"role":"assistant","content":"\\u003cthought\\u003e\\nStep 1","extra_content":{"google":{"thought":true}}}}]}`,
			`data: {"id":"g2","choices":[{"index":0,"delta":{"content":"\\u003c/thought\\u003e"}}]}`,
			`data: {"id":"g2","choices":[{"index":0,"delta":{"content":"\\u003cthought\\u003e\\nStep 2\\u003c/thought\\u003e"}}]}`,
			`data: {"id":"g2","choices":[{"index":0,"delta":{"content":"\\u003c/thought\\u003e\\nFinal answer"}}]}`,
			`data: {"id":"g2","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":10}}`,
			"data: [DONE]",
			"",
		].join("\n\n");

		fetchMock
			.get("https://generativelanguage.googleapis.com")
			.intercept({ path: "/v1beta/openai/chat/completions", method: "POST" })
			.reply(200, sseBody, { headers: { "content-type": "text/event-stream" } });

		const req = new Request("http://example.com/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "gemini-2.5-pro",
				stream: true,
				messages: [{ role: "user", content: "Hi" }],
			}),
		});

		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		const text = await res.text();
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(200);
		expect(text).not.toContain("<thought>");
		expect(text).not.toContain("</thought>");
		expect(text).not.toContain("\\u003c");

		const events = text
			.split("\n")
			.filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
			.map((l) => JSON.parse(l.slice(6)));

		const reasoning = events.map((e) => e.choices?.[0]?.delta?.reasoning_content || "").join("");
		const content = events.map((e) => e.choices?.[0]?.delta?.content || "").join("");
		expect(reasoning).toBe("Step 1Step 2");
		expect(content).toBe("Final answer");
	});

	it("returns 503 (proxy-safe) with timeout_error and skips same-provider retry when upstream times out", async () => {
		await saveProvider(env, {
			id: "slow-google",
			type: "google_ai_studio",
			name: "Slow Google",
			enabled: true,
			models: ["gemini-2.5-pro"],
			weight: 10,
			config: { apiKey: "AIza-test-key" },
		});
		invalidateCaches();

		let callCount = 0;
		fetchMock
			.get("https://generativelanguage.googleapis.com")
			.intercept({ path: "/v1beta/openai/chat/completions", method: "POST" })
			.reply(() => {
				callCount++;
				throw new UpstreamTimeoutError("connect", 180_000);
			})
			.persist();

		const req = new Request("http://example.com/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "gemini-2.5-pro",
				stream: true,
				messages: [{ role: "user", content: "Hi" }],
			}),
		});

		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		const json = await res.json();
		await waitOnExecutionContext(ctx);

		// Uses 503 instead of 504 so reverse proxies like Cloudflare Orange Cloud
		// do not overwrite the JSON error body with an HTML Gateway Timeout page.
		expect(res.status).toBe(503);
		expect(json.error.type).toBe("timeout_error");
		expect(json.error.message).toContain("Upstream connect timeout after 180s");
		// Crucial: must NOT retry the same provider after a timeout
		expect(callCount).toBe(1);

		const logRow = await env.DB.prepare("SELECT extra FROM call_logs ORDER BY id DESC LIMIT 1").first();
		const extra = JSON.parse(logRow.extra);
		expect(extra.errorType).toBe("timeout_error");
		expect(extra.errorMessage).toContain("Upstream connect timeout after 180s");
	});
});
