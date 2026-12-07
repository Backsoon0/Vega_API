import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
	fetchMock,
} from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import worker from "../src";
import { saveProvider, invalidateConfigCache } from "../src/config";
import { invalidateCaches } from "../src/router";
import { invalidateAliasCache } from "../src/aliases";
import { invalidateAuthCache } from "../src/middleware/auth";
import { extractCacheTokens, pruneCallLogs } from "../src/usage";
import { normalizeGoogleOpenAIThinking } from "../src/google-thinking";
import { readWithIdleTimeout, UpstreamTimeoutError } from "../src/upstream-timeout";
import {
	isProviderAllowed,
	recordFailure,
	recordSuccess,
	updateConfig,
} from "../src/circuit-breaker";
import { initSchema } from "../src/db";

async function setupTables() {
	await env.DB.exec("DELETE FROM config").catch(() => {});
	await initSchema(env);
	await env.DB.exec("DELETE FROM providers");
	await env.DB.exec("DELETE FROM call_logs");
	await env.DB.exec("DELETE FROM usage_daily");
	await env.DB.exec("DELETE FROM usage_hourly");
	await env.DB.exec("DELETE FROM api_keys");
	await env.DB.exec("DELETE FROM key_usage_daily");
	await env.DB.exec("DELETE FROM model_aliases");
}

async function req(path, init = {}) {
	const ctx = createExecutionContext();
	const resp = await worker.fetch(new Request(`http://example.com${path}`, init), env, ctx);
	await waitOnExecutionContext(ctx);
	return resp;
}

beforeEach(async () => {
	await setupTables();
	invalidateCaches();
	invalidateAliasCache();
	invalidateAuthCache();
	invalidateConfigCache();
	recordSuccess("cb-probe-test");
});

afterEach(() => {
	fetchMock.deactivate();
});

describe("P2: /v1/chat/completions direct SSE protocol correctness", () => {
	it("preserves delta.content co-located on finish_reason chunk and merges trailing usage without duplication", async () => {
		await saveProvider(env, {
			id: "oai-stream",
			type: "openai",
			name: "OpenAI Stream",
			enabled: true,
			config: { apiKey: "sk-test", baseUrl: "https://stream.example.com/v1" },
			models: ["gpt-4o-mini"],
			weight: 1,
		});
		invalidateCaches();

		const ssePayload = [
			`data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}],"usage":null}`,
			``,
			// Spaced JSON finish_reason + co-located delta.content!
			`data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":" world"},"finish_reason": "stop"}]}`,
			``,
			// Trailing usage-only chunk (OpenAI include_usage order)
			`data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}`,
			``,
			`data: [DONE]`,
			``,
		].join("\n");

		fetchMock.activate();
		fetchMock.disableNetConnect();
		fetchMock.get("https://stream.example.com").intercept({ path: "/v1/models", method: "GET" }).reply(200, JSON.stringify({ data: [{ id: "gpt-4o-mini" }] }), { headers: { "content-type": "application/json" } });
		fetchMock.get("https://stream.example.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, ssePayload, {
			headers: { "content-type": "text/event-stream" },
		});

		const resp = await req("/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "gpt-4o-mini",
				stream: true,
				messages: [{ role: "user", content: "hi" }],
			}),
		});
		expect(resp.status).toBe(200);
		const text = await resp.text();
		const events = text
			.split("\n")
			.filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
			.map((l) => JSON.parse(l.slice(6)));

		const combined = events.map((e) => e.choices?.[0]?.delta?.content || "").join("");
		expect(combined).toBe("Hello world");

		// Exactly one chunk carries usage (merged into the finish chunk, no duplicate usage-only chunk)
		const usageChunks = events.filter((e) => e.usage && e.usage.total_tokens === 15);
		expect(usageChunks.length).toBe(1);
		expect(usageChunks[0].choices[0].finish_reason).toBe("stop");
	});
});

describe("P2: /v1beta Gemini incremental streaming & fragmented tool_calls", () => {
	it("emits incremental delta text (not O(N^2) cumulative) and reassembles fragmented tool_calls", async () => {
		await saveProvider(env, {
			id: "oai-gem",
			type: "openai",
			name: "OpenAI for Gemini",
			enabled: true,
			config: { apiKey: "sk-test", baseUrl: "https://gem.example.com/v1" },
			models: ["gemini-proxy"],
			weight: 1,
		});
		invalidateCaches();

		const ssePayload = [
			`data: {"id":"1","choices":[{"index":0,"delta":{"content":"Part1 "},"finish_reason":null}]}`,
			``,
			`data: {"id":"1","choices":[{"index":0,"delta":{"content":"Part2"},"finish_reason":null}]}`,
			``,
			`data: {"id":"1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\\"city\\":"}}]},"finish_reason":null}]}`,
			``,
			`data: {"id":"1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Tokyo\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":8,"completion_tokens":4,"total_tokens":12}}`,
			``,
			`data: [DONE]`,
			``,
		].join("\n");

		fetchMock.activate();
		fetchMock.disableNetConnect();
		fetchMock.get("https://gem.example.com").intercept({ path: "/v1/models", method: "GET" }).reply(200, JSON.stringify({ data: [{ id: "gemini-proxy" }] }), { headers: { "content-type": "application/json" } });
		fetchMock.get("https://gem.example.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, ssePayload, {
			headers: { "content-type": "text/event-stream" },
		});

		const resp = await req("/v1beta/models/gemini-proxy:streamGenerateContent?alt=sse", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				contents: [{ role: "user", parts: [{ text: "weather" }] }],
			}),
		});
		expect(resp.status).toBe(200);
		const text = await resp.text();
		const chunks = text
			.split("\n")
			.filter((l) => l.startsWith("data: "))
			.map((l) => JSON.parse(l.slice(6)));

		// Concatenate all text parts across chunks — must equal "Part1 Part2" (NOT "Part1 Part1 Part2Part1 Part2"!)
		const allText = chunks
			.flatMap((c) => c.candidates?.[0]?.content?.parts || [])
			.map((p) => p.text || "")
			.join("");
		expect(allText).toBe("Part1 Part2");

		// Reassembled tool call emitted once with parsed args object
		const fnCalls = chunks
			.flatMap((c) => c.candidates?.[0]?.content?.parts || [])
			.filter((p) => p.functionCall)
			.map((p) => p.functionCall);
		expect(fnCalls).toEqual([{ name: "get_weather", args: { city: "Tokyo" } }]);
	});
});

describe("P2: /anthropic/v1/messages direct tool_result & tool_use support", () => {
	it("forwards tool_result.content + tools to OpenAI upstream and returns tool_use blocks in non-stream mode", async () => {
		await saveProvider(env, {
			id: "oai-anth",
			type: "openai",
			name: "OpenAI for Anthropic",
			enabled: true,
			config: { apiKey: "sk-test", baseUrl: "https://anth.example.com/v1" },
			models: ["claude-proxy"],
			weight: 1,
		});
		invalidateCaches();

		let capturedBody = null;
		fetchMock.activate();
		fetchMock.disableNetConnect();
		fetchMock.get("https://anth.example.com").intercept({ path: "/v1/models", method: "GET" }).reply(200, JSON.stringify({ data: [{ id: "claude-proxy" }] }), { headers: { "content-type": "application/json" } });
		fetchMock.get("https://anth.example.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, (opts) => {
			capturedBody = JSON.parse(opts.body);
			return JSON.stringify({
				id: "chatcmpl-1",
				choices: [{
					index: 0,
					finish_reason: "tool_calls",
					message: {
						role: "assistant",
						content: null,
						tool_calls: [{
							id: "call_abc",
							type: "function",
							function: { name: "search", arguments: '{"q":"vega"}' },
						}],
					},
				}],
				usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
			});
		}, { headers: { "content-type": "application/json" } });

		const resp = await req("/anthropic/v1/messages", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "claude-proxy",
				max_tokens: 256,
				stream: false,
				tools: [{
					name: "search",
					description: "Web search",
					input_schema: { type: "object", properties: { q: { type: "string" } } },
				}],
				messages: [
					{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_prev", content: "sunny 25C" }] },
				],
			}),
		});

		expect(resp.status).toBe(200);
		expect(capturedBody.tools).toHaveLength(1);
		expect(capturedBody.messages).toEqual([
			{ role: "tool", tool_call_id: "call_prev", content: "sunny 25C" },
		]);

		const body = await resp.json();
		expect(body.stop_reason).toBe("tool_use");
		expect(body.content).toContainEqual({
			type: "tool_use",
			id: "call_abc",
			name: "search",
			input: { q: "vega" },
		});
	});
});

describe("P2: Cache metadata, thinking cleanup, timeout safety, CB half-open gate, and pruneCallLogs", () => {
	it("extracts Vertex AI cache tokens from providerMetadata.vertex and googleVertex", () => {
		expect(
			extractCacheTokens({ vertex: { usageMetadata: { cachedContentTokenCount: 1234 } } }),
		).toEqual({ cacheReadInputTokens: 1234, cacheCreationInputTokens: 0 });
		expect(
			extractCacheTokens({ googleVertex: { usageMetadata: { cachedContentTokenCount: 567 } } }),
		).toEqual({ cacheReadInputTokens: 567, cacheCreationInputTokens: 0 });
	});

	it("strips unrecognized reasoning_effort when injecting Google thinking_config", () => {
		const out = normalizeGoogleOpenAIThinking(
			{ model: "gemini-2.5-flash", reasoning_effort: "xhigh", messages: [] },
			"gemini-2.5-flash",
		);
		expect(out.reasoning_effort).toBeUndefined();
		expect(out.extra_body.google.thinking_config.include_thoughts).toBe(true);
	});

	it("readWithIdleTimeout cancels reader cleanly on timeout so releaseLock does not throw", async () => {
		const stalled = new ReadableStream({
			start() {
				// never enqueues
			},
		});
		const reader = stalled.getReader();
		await expect(readWithIdleTimeout(reader, 25, "idle")).rejects.toThrow(UpstreamTimeoutError);
		expect(() => reader.releaseLock()).not.toThrow();
	});

	it("circuit breaker enforces single-probe gate in half-open state", () => {
		updateConfig({ threshold: 1, cooldownMs: 5_000 });
		recordFailure("cb-probe-test");
		expect(isProviderAllowed("cb-probe-test")).toBe(false);

		// Simulate cooldown elapsed by backdating openedAt via updateConfig/time check:
		// Use Date.now spy or direct cooldown check
		const origNow = Date.now;
		try {
			Date.now = () => origNow() + 6_000;
			// First probe allowed (transitions open → half-open with probeInFlight)
			expect(isProviderAllowed("cb-probe-test")).toBe(true);
			// Second concurrent request blocked while first probe is in flight!
			expect(isProviderAllowed("cb-probe-test")).toBe(false);
		} finally {
			Date.now = origNow;
			recordSuccess("cb-probe-test");
			updateConfig({ threshold: 5, cooldownMs: 30_000 });
		}
	});

	it("pruneCallLogs keeps exact maxRows newest entries via PK cutoff", async () => {
		for (let i = 1; i <= 5; i++) {
			await env.DB.prepare(
				"INSERT INTO call_logs (timestamp, ip, provider_id, model, duration_ms, success) VALUES (?, '1.1.1.1', 'p1', ?, 10, 1)",
			).bind(new Date(Date.now() + i * 1000).toISOString(), `m-${i}`).run();
		}
		await pruneCallLogs(env, 2);
		const rows = await env.DB.prepare("SELECT model FROM call_logs ORDER BY id ASC").all();
		expect(rows.results.map((r) => r.model)).toEqual(["m-4", "m-5"]);
	});

	it("initSchema writes schema_version sentinel for fast subsequent cold starts", async () => {
		const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'schema_version'").first();
		expect(row?.value).toBeTruthy();
	});
});
