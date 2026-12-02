import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
} from "cloudflare:test";
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import worker from "../src";
import { invalidateCaches } from "../src/router";
import { invalidateAuthCache } from "../src/middleware/auth";
import { getCircuitStates, recordSuccess } from "../src/circuit-breaker";

async function setupTables() {
	const migrations = [
		"CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
		"CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, type TEXT NOT NULL CHECK(type IN ('vertex_ai', 'google_ai_studio', 'openai', 'anthropic')), name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, config TEXT NOT NULL DEFAULT '{}', models TEXT NOT NULL DEFAULT '[]', weight INTEGER NOT NULL DEFAULT 1, hidden_models TEXT NOT NULL DEFAULT '[]')",
		"CREATE TABLE IF NOT EXISTS model_aliases (id INTEGER PRIMARY KEY AUTOINCREMENT, alias TEXT NOT NULL UNIQUE, target TEXT NOT NULL, provider_id TEXT, enabled INTEGER NOT NULL DEFAULT 1, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))",
		"CREATE TABLE IF NOT EXISTS usage_daily (id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, provider_id TEXT NOT NULL, model TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0, UNIQUE(date, provider_id, model))",
		"CREATE INDEX IF NOT EXISTS idx_usage_date ON usage_daily(date)",
		"CREATE INDEX IF NOT EXISTS idx_usage_provider ON usage_daily(provider_id)",
		"CREATE TABLE IF NOT EXISTS usage_hourly (bucket TEXT PRIMARY KEY, calls INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0)",
		"CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL DEFAULT 0, banned_until INTEGER NOT NULL DEFAULT 0)",
		"CREATE TABLE IF NOT EXISTS call_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, ip TEXT NOT NULL, provider_id TEXT NOT NULL, model TEXT NOT NULL, prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0, success INTEGER NOT NULL DEFAULT 1, request_id TEXT NOT NULL DEFAULT '', is_stream INTEGER NOT NULL DEFAULT 0, extra TEXT NOT NULL DEFAULT '{}', cache_read_input_tokens INTEGER NOT NULL DEFAULT 0, cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0, api_key_name TEXT NOT NULL DEFAULT '')",
		"CREATE INDEX IF NOT EXISTS idx_logs_timestamp ON call_logs(timestamp)",
		"CREATE INDEX IF NOT EXISTS idx_logs_provider ON call_logs(provider_id)",
		"CREATE INDEX IF NOT EXISTS idx_call_logs_request_id ON call_logs(request_id)",
		"CREATE TABLE IF NOT EXISTS api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, encrypted_key TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, quota_calls INTEGER, quota_tokens INTEGER, quota_period TEXT NOT NULL DEFAULT 'day')",
		"CREATE TABLE IF NOT EXISTS key_usage_daily (key_name TEXT NOT NULL, date TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0, UNIQUE(key_name, date))",
	];
	for (const stmt of migrations) {
		await env.DB.exec(stmt);
	}
}

async function callWorker(path, init = {}) {
	const request = new Request(`http://example.com${path}`, init);
	const ctx = createExecutionContext();
	const response = await worker.fetch(request, env, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

describe("Embeddings and Rerank endpoints", () => {
	beforeAll(async () => {
		await setupTables();
	});

	beforeEach(async () => {
		await env.DB.exec("DELETE FROM providers");
		await env.DB.exec("DELETE FROM model_aliases");
		await env.DB.exec("DELETE FROM call_logs");
		await env.DB.exec("DELETE FROM usage_daily");
		await env.DB.exec("DELETE FROM config WHERE key = 'failover_enabled'");
		invalidateCaches();
		invalidateAuthCache();
		for (const id of getCircuitStates().keys()) recordSuccess(id);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("advertises embedding and rerank routes on /health", async () => {
		const resp = await callWorker("/health");
		expect(resp.status).toBe(200);
		const data = await resp.json();
		expect(data.routes).toContain("/v1/embeddings");
		expect(data.routes).toContain("/v1/rerank");
		expect(data.routes).toContain("/v1beta/models/:model:embedContent");
		expect(data.routes).toContain("/v1beta/models/:model:batchEmbedContents");
	});

	describe("POST /v1/embeddings", () => {
		it("validates model, input, and dimensions", async () => {
			let resp = await callWorker("/v1/embeddings", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ input: "hello" }),
			});
			expect(resp.status).toBe(400);
			expect((await resp.json()).error.message).toContain("model");

			resp = await callWorker("/v1/embeddings", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: "text-embedding-3-small", input: "" }),
			});
			expect(resp.status).toBe(400);
			expect((await resp.json()).error.message).toContain("input");

			resp = await callWorker("/v1/embeddings", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: "text-embedding-3-small", input: "hello", dimensions: -5 }),
			});
			expect(resp.status).toBe(400);
			expect((await resp.json()).error.message).toContain("dimensions");
		});

		it("skips non-embedding providers (anthropic) without touching circuit breaker", async () => {
			await env.DB.prepare(
				"INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-anth', 'anthropic', 'Anthropic', 1, '{}', '[\"claude-embed\"]', 5, '[]')",
			).run();
			invalidateCaches();

			const resp = await callWorker("/v1/embeddings", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: "claude-embed", input: "hello" }),
			});
			expect(resp.status).toBe(400);
			const data = await resp.json();
			expect(data.error.message).toContain("No embedding-capable provider");
			expect(data.error.message).toContain("anthropic");
		});

		it("passes embeddings through to OpenAI-compatible providers with alias resolution", async () => {
			await env.DB.prepare(
				"INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-openai', 'openai', 'OpenAI', 1, ?, '[\"text-embedding-3-small\"]', 5, '[]')",
			)
				.bind(JSON.stringify({ apiKey: "sk-embed-test", baseUrl: "https://api.example.com/v1" }))
				.run();
			await env.DB.prepare(
				"INSERT INTO model_aliases (alias, target, enabled) VALUES ('embed-alias', 'text-embedding-3-small', 1)",
			).run();
			invalidateCaches();

			const fetchMock = vi.fn(async (input) => {
				const url = typeof input === "string" ? input : input.url;
				if (url.endsWith("/embeddings")) {
					return new Response(
						JSON.stringify({
							object: "list",
							data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }],
							model: "text-embedding-3-small",
							usage: { prompt_tokens: 7, total_tokens: 7 },
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ data: [] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			vi.stubGlobal("fetch", fetchMock);

			const resp = await callWorker("/v1/embeddings", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: "embed-alias", input: "hello world", dimensions: 3, stream: true }),
			});
			expect(resp.status).toBe(200);
			const data = await resp.json();
			expect(data.data[0].embedding).toEqual([0.1, 0.2, 0.3]);

			const upstreamCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith("/embeddings"));
			expect(upstreamCall).toBeDefined();
			const sent = JSON.parse(upstreamCall[1].body);
			expect(sent.model).toBe("text-embedding-3-small");
			expect(sent.dimensions).toBe(3);
			expect(sent.stream).toBeUndefined();

			const log = await env.DB.prepare(
				"SELECT model, prompt_tokens, completion_tokens, success, extra FROM call_logs ORDER BY id DESC LIMIT 1",
			).first();
			expect(log.model).toBe("text-embedding-3-small");
			expect(log.prompt_tokens).toBe(7);
			expect(log.completion_tokens).toBe(0);
			expect(log.success).toBe(1);
			expect(JSON.parse(log.extra).endpoint).toBe("embeddings");
		});

		it("translates batch Google AI Studio embeddings and supports base64 encoding_format", async () => {
			await env.DB.prepare(
				"INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-google', 'google_ai_studio', 'Google', 1, ?, '[\"text-embedding-004\"]', 5, '[]')",
			)
				.bind(JSON.stringify({ apiKey: "goog-key" }))
				.run();
			invalidateCaches();

			const fetchMock = vi.fn(async (input) => {
				const url = typeof input === "string" ? input : input.url;
				if (url.includes(":batchEmbedContents")) {
					return new Response(
						JSON.stringify({
							embeddings: [{ values: [1.0, 2.0] }, { values: [3.0, 4.0] }],
							usageMetadata: { promptTokenCount: 12 },
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ data: [] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			vi.stubGlobal("fetch", fetchMock);

			const resp = await callWorker("/v1/embeddings", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: "text-embedding-004",
					input: ["first", "second"],
					dimensions: 2,
					encoding_format: "base64",
				}),
			});
			expect(resp.status).toBe(200);
			const data = await resp.json();
			expect(data.object).toBe("list");
			expect(data.data).toHaveLength(2);
			expect(typeof data.data[0].embedding).toBe("string");
			expect(data.usage.prompt_tokens).toBe(12);

			// Verify IEEE-754 float32 base64 round-trip
			const raw = atob(data.data[0].embedding);
			const bytes = new Uint8Array(raw.length);
			for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
			expect(Array.from(new Float32Array(bytes.buffer))).toEqual([1.0, 2.0]);

			const batchCall = fetchMock.mock.calls.find(([u]) => String(u).includes(":batchEmbedContents"));
			expect(batchCall).toBeDefined();
			const sent = JSON.parse(batchCall[1].body);
			expect(sent.requests).toHaveLength(2);
			expect(sent.requests[0].outputDimensionality).toBe(2);
		});

		it("translates Vertex AI embeddings with global -> us-central1 404 fallback", async () => {
			await env.DB.prepare(
				"INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-vertex', 'vertex_ai', 'Vertex', 1, ?, '[\"text-embedding-005\"]', 5, '[]')",
			)
				.bind(JSON.stringify({ projectId: "my-proj", location: "global", apiKey: "vx-key" }))
				.run();
			invalidateCaches();

			const fetchMock = vi.fn(async (input) => {
				const url = typeof input === "string" ? input : input.url;
				if (url.includes("/locations/global/") && url.includes(":predict")) {
					return new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404 });
				}
				if (url.includes("/locations/us-central1/") && url.includes(":predict")) {
					return new Response(
						JSON.stringify({
							predictions: [
								{ embeddings: { values: [0.5, -0.5], statistics: { token_count: 6 } } },
							],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ publisherModels: [] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			vi.stubGlobal("fetch", fetchMock);

			const resp = await callWorker("/v1/embeddings", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: "text-embedding-005", input: "vertex test" }),
			});
			expect(resp.status).toBe(200);
			const data = await resp.json();
			expect(data.data[0].embedding).toEqual([0.5, -0.5]);
			expect(data.usage.prompt_tokens).toBe(6);
		});
	});

	describe("POST /v1beta/models/:model:embedContent & :batchEmbedContents", () => {
		it("handles :embedContent through google_ai_studio", async () => {
			await env.DB.prepare(
				"INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-goog-beta', 'google_ai_studio', 'Google', 1, ?, '[\"text-embedding-004\"]', 5, '[]')",
			)
				.bind(JSON.stringify({ apiKey: "goog-key" }))
				.run();
			invalidateCaches();

			const fetchMock = vi.fn(async (input) => {
				const url = typeof input === "string" ? input : input.url;
				if (url.includes(":embedContent")) {
					return new Response(
						JSON.stringify({ embedding: { values: [0.25, 0.75] } }),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ data: [] }), { status: 200 });
			});
			vi.stubGlobal("fetch", fetchMock);

			const resp = await callWorker("/v1beta/models/text-embedding-004:embedContent", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					content: { parts: [{ text: "hello gemini" }] },
					taskType: "RETRIEVAL_QUERY",
					outputDimensionality: 2,
				}),
			});
			expect(resp.status).toBe(200);
			const data = await resp.json();
			expect(data.embedding.values).toEqual([0.25, 0.75]);
		});

		it("translates :batchEmbedContents through an OpenAI-compatible provider", async () => {
			await env.DB.prepare(
				"INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-oai-beta', 'openai', 'OpenAI', 1, ?, '[\"bge-m3\"]', 5, '[]')",
			)
				.bind(JSON.stringify({ apiKey: "sk-test", baseUrl: "https://api.example.com/v1" }))
				.run();
			invalidateCaches();

			const fetchMock = vi.fn(async (input) => {
				const url = typeof input === "string" ? input : input.url;
				if (url.endsWith("/embeddings")) {
					return new Response(
						JSON.stringify({
							object: "list",
							data: [
								{ object: "embedding", index: 1, embedding: [0.9, 0.8] },
								{ object: "embedding", index: 0, embedding: [0.1, 0.2] },
							],
							usage: { prompt_tokens: 9, total_tokens: 9 },
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ data: [] }), { status: 200 });
			});
			vi.stubGlobal("fetch", fetchMock);

			const resp = await callWorker("/v1beta/models/bge-m3:batchEmbedContents", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					requests: [
						{ content: { parts: [{ text: "doc 1" }] } },
						{ content: { parts: [{ text: "doc 2" }] } },
					],
				}),
			});
			expect(resp.status).toBe(200);
			const data = await resp.json();
			expect(data.embeddings).toEqual([{ values: [0.1, 0.2] }, { values: [0.9, 0.8] }]);
		});
	});

	describe("POST /v1/rerank", () => {
		it("validates model, query, documents, and top_n", async () => {
			let resp = await callWorker("/v1/rerank", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ query: "q", documents: ["d1"] }),
			});
			expect(resp.status).toBe(400);
			expect((await resp.json()).error.message).toContain("model");

			resp = await callWorker("/v1/rerank", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: "bge-reranker", query: "", documents: ["d1"] }),
			});
			expect(resp.status).toBe(400);
			expect((await resp.json()).error.message).toContain("query");

			resp = await callWorker("/v1/rerank", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: "bge-reranker", query: "q", documents: [] }),
			});
			expect(resp.status).toBe(400);
			expect((await resp.json()).error.message).toContain("documents");

			resp = await callWorker("/v1/rerank", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: "bge-reranker", query: "q", documents: ["d1"], top_n: 0 }),
			});
			expect(resp.status).toBe(400);
			expect((await resp.json()).error.message).toContain("top_n");
		});

		it("rejects rerank when only non-rerank providers match", async () => {
			await env.DB.prepare(
				"INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-goog-rr', 'google_ai_studio', 'Google', 1, '{}', '[\"gemini-no-rerank\"]', 5, '[]')",
			).run();
			invalidateCaches();

			const resp = await callWorker("/v1/rerank", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: "gemini-no-rerank", query: "q", documents: ["d1"] }),
			});
			expect(resp.status).toBe(400);
			const data = await resp.json();
			expect(data.error.message).toContain("No rerank-capable provider");
			expect(data.error.message).toContain("google_ai_studio");
		});

		it("passes rerank through to versioned upstream (e.g. Cohere /v2) and extracts meta.tokens", async () => {
			await env.DB.prepare(
				"INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-cohere', 'openai', 'Cohere', 1, ?, '[\"rerank-v3.5\"]', 5, '[]')",
			)
				.bind(JSON.stringify({ apiKey: "cohere-key", baseUrl: "https://api.cohere.com/v2" }))
				.run();
			invalidateCaches();

			const fetchMock = vi.fn(async (input) => {
				const url = typeof input === "string" ? input : input.url;
				if (url === "https://api.cohere.com/v2/rerank") {
					return new Response(
						JSON.stringify({
							id: "rr-1",
							results: [
								{ index: 1, relevance_score: 0.98, document: { text: "Paris" } },
								{ index: 0, relevance_score: 0.12, document: { text: "Carson City" } },
							],
							meta: { tokens: { input_tokens: 21, output_tokens: 0 } },
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ data: [] }), { status: 200 });
			});
			vi.stubGlobal("fetch", fetchMock);

			const resp = await callWorker("/v1/rerank", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: "rerank-v3.5",
					query: "capital of France",
					documents: ["Carson City", "Paris"],
					top_n: 2,
					return_documents: true,
				}),
			});
			expect(resp.status).toBe(200);
			const data = await resp.json();
			expect(data.results[0].index).toBe(1);
			expect(data.results[0].relevance_score).toBe(0.98);

			const log = await env.DB.prepare(
				"SELECT model, prompt_tokens, success, extra FROM call_logs ORDER BY id DESC LIMIT 1",
			).first();
			expect(log.model).toBe("rerank-v3.5");
			expect(log.prompt_tokens).toBe(21);
			expect(log.success).toBe(1);
			expect(JSON.parse(log.extra).endpoint).toBe("rerank");
		});

		it("supports /v1/reranks alias and fails over on 5xx", async () => {
			await env.DB.prepare(
				"INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-rr-1', 'openai', 'Primary', 1, ?, '[\"bge-reranker-v2-m3\"]', 10, '[]')",
			)
				.bind(JSON.stringify({ apiKey: "k1", baseUrl: "https://primary.example.com" }))
				.run();
			await env.DB.prepare(
				"INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-rr-2', 'openai', 'Backup', 1, ?, '[\"bge-reranker-v2-m3\"]', 5, '[]')",
			)
				.bind(JSON.stringify({ apiKey: "k2", baseUrl: "https://backup.example.com/v1" }))
				.run();
			invalidateCaches();

			const fetchMock = vi.fn(async (input) => {
				const url = typeof input === "string" ? input : input.url;
				if (url === "https://primary.example.com/v1/rerank") {
					return new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: 503 });
				}
				if (url === "https://backup.example.com/v1/rerank") {
					return new Response(
						JSON.stringify({
							results: [{ index: 0, relevance_score: 0.91 }],
							usage: { total_tokens: 15 },
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ data: [] }), { status: 200 });
			});
			vi.stubGlobal("fetch", fetchMock);

			const resp = await callWorker("/v1/reranks", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: "bge-reranker-v2-m3",
					query: "test",
					documents: ["doc a"],
				}),
			});
			expect(resp.status).toBe(200);
			const data = await resp.json();
			expect(data.results[0].relevance_score).toBe(0.91);

			const log = await env.DB.prepare(
				"SELECT provider_id, prompt_tokens, success FROM call_logs ORDER BY id DESC LIMIT 1",
			).first();
			expect(log.provider_id).toBe("p-rr-2");
			expect(log.prompt_tokens).toBe(15);
			expect(log.success).toBe(1);
		});
	});
});
