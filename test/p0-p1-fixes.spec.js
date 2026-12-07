import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
	fetchMock,
} from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import worker from "../src";
import {
	sha256,
	hashAdminPassword,
	issueAdminToken,
	encrypt,
	decrypt,
} from "../src/crypto";
import { invalidateCaches, getPublicModels, findProviderForModel } from "../src/router";
import { invalidateAliasCache } from "../src/aliases";
import { invalidateAuthCache } from "../src/middleware/auth";
import { invalidateConfigCache, saveProvider, listProviders } from "../src/config";
import { getUsageReport } from "../src/usage";

async function setupTables() {
	const stmts = [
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
	for (const s of stmts) await env.DB.exec(s);
}

async function req(path, init = {}, customEnv = env) {
	const ctx = createExecutionContext();
	const resp = await worker.fetch(new Request(`http://example.com${path}`, init), customEnv, ctx);
	await waitOnExecutionContext(ctx);
	return resp;
}

async function seedAdmin(password = "secret-admin-pass") {
	const stored = await hashAdminPassword(password);
	await env.DB.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('admin_password', ?)").bind(stored).run();
	invalidateConfigCache();
	return issueAdminToken(env, stored);
}

beforeEach(async () => {
	await setupTables();
	await env.DB.exec("DELETE FROM config");
	await env.DB.exec("DELETE FROM providers");
	await env.DB.exec("DELETE FROM model_aliases");
	await env.DB.exec("DELETE FROM usage_daily");
	await env.DB.exec("DELETE FROM usage_hourly");
	await env.DB.exec("DELETE FROM rate_limits");
	await env.DB.exec("DELETE FROM call_logs");
	await env.DB.exec("DELETE FROM api_keys");
	await env.DB.exec("DELETE FROM key_usage_daily");
	invalidateCaches();
	invalidateAliasCache();
	invalidateAuthCache();
	invalidateConfigCache();
});

afterEach(() => {
	fetchMock.deactivate();
});

describe("P0: Admin auth smooth migration & HMAC session tokens", () => {
	it("authenticates legacy unsalted SHA-256 admin password and transparently upgrades to PBKDF2", async () => {
		const legacyHash = await sha256("legacy-pass-123");
		await env.DB.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('admin_password', ?)").bind(legacyHash).run();
		invalidateConfigCache();

		// Raw DB hash must NOT be accepted directly as Bearer token
		const rawHashResp = await req("/admin/check", {
			headers: { Authorization: `Bearer ${legacyHash}` },
		});
		expect(rawHashResp.status).toBe(401);

		// Login with legacy password succeeds and issues v2 HMAC token
		const loginResp = await req("/admin/auth", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ password: "legacy-pass-123" }),
		});
		expect(loginResp.status).toBe(200);
		const loginData = await loginResp.json();
		expect(loginData.ok).toBe(true);
		expect(loginData.token.startsWith("v2.")).toBe(true);

		// Stored hash in DB was automatically upgraded to PBKDF2
		const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'admin_password'").first();
		expect(row.value.startsWith("pbkdf2:100000:")).toBe(true);

		// Issued v2 token works on /admin/check
		const checkResp = await req("/admin/check", {
			headers: { Authorization: `Bearer ${loginData.token}` },
		});
		expect(checkResp.status).toBe(200);
	});

	it("returns 400 (not 401) for wrong currentPassword on /admin/change-password and invalidates old tokens on success", async () => {
		const token1 = await seedAdmin("old-pass-123");

		const wrongResp = await req("/admin/change-password", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token1}`,
			},
			body: JSON.stringify({ currentPassword: "wrong-password", newPassword: "new-pass-456" }),
		});
		expect(wrongResp.status).toBe(400);

		const okResp = await req("/admin/change-password", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token1}`,
			},
			body: JSON.stringify({ currentPassword: "old-pass-123", newPassword: "new-pass-456" }),
		});
		expect(okResp.status).toBe(200);
		const okData = await okResp.json();
		expect(okData.token.startsWith("v2.")).toBe(true);

		// Old token is now rejected because password hash changed
		const oldCheck = await req("/admin/check", {
			headers: { Authorization: `Bearer ${token1}` },
		});
		expect(oldCheck.status).toBe(401);

		// New token works
		const newCheck = await req("/admin/check", {
			headers: { Authorization: `Bearer ${okData.token}` },
		});
		expect(newCheck.status).toBe(200);
	});
});

describe("P0: Client auth fail-closed, quota=0, and header extraction", () => {
	it("fails closed with 503 when DB throws during client key check", async () => {
		const brokenEnv = {
			...env,
			DB: {
				prepare() {
					return {
						bind() { return this; },
						async first() { throw new Error("D1 unavailable"); },
						async all() { throw new Error("D1 unavailable"); },
						async run() { throw new Error("D1 unavailable"); },
					};
				},
				async exec() { throw new Error("D1 unavailable"); },
				async batch() { throw new Error("D1 unavailable"); },
			},
		};
		const resp = await req("/v1/models", {}, brokenEnv);
		expect(resp.status).toBe(503);
	});

	it("enforces quotaCalls=0 instead of treating 0 as unlimited", async () => {
		const token = await seedAdmin();
		const createResp = await req("/admin/api-keys", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
			},
			body: JSON.stringify({
				name: "zero-quota-key",
				key: "sk-zero-quota-12345",
				quota: { quotaCalls: 0, quotaPeriod: "day" },
			}),
		});
		expect(createResp.status).toBe(200);
		const created = await createResp.json();
		expect(created.key.quotaCalls).toBe(0);

		const blocked = await req("/v1/models", {
			headers: { Authorization: "Bearer sk-zero-quota-12345" },
		});
		expect(blocked.status).toBe(429);
		const body = await blocked.json();
		expect(body.error.type).toBe("insufficient_quota");
	});

	it("accepts env.OPENAI_API_KEY via x-api-key header", async () => {
		const customEnv = { ...env, OPENAI_API_KEY: "sk-env-secret-key-999" };
		const okResp = await req("/v1/models", {
			headers: { "x-api-key": "sk-env-secret-key-999" },
		}, customEnv);
		expect(okResp.status).toBe(200);

		const badResp = await req("/v1/models", {
			headers: { "x-api-key": "sk-wrong-key" },
		}, customEnv);
		expect(badResp.status).toBe(401);
	});
});

describe("P1: Admin API keys routes & validation", () => {
	it("DELETE /admin/api-keys/legacy works (not shadowed by /:id) and duplicate key returns 409", async () => {
		const token = await seedAdmin();
		const enc = await encrypt(env, "sk-legacy-key-12345");
		await env.DB.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('client_api_key', ?)").bind(enc).run();
		invalidateConfigCache();

		const delLegacy = await req("/admin/api-keys/legacy", {
			method: "DELETE",
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(delLegacy.status).toBe(200);

		const k1 = await req("/admin/api-keys", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
			},
			body: JSON.stringify({ name: "first", key: "sk-duplicate-12345" }),
		});
		expect(k1.status).toBe(200);

		const k2 = await req("/admin/api-keys", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
			},
			body: JSON.stringify({ name: "second", key: "sk-duplicate-12345" }),
		});
		expect(k2.status).toBe(409);
	});
});

describe("P0/P1: Providers SSRF protection, duplicate 409, and config cleanup", () => {
	it("rejects duplicate POST IDs with 409 and rejects SSRF baseUrl / invalid Vertex location", async () => {
		const token = await seedAdmin();
		const headers = {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
		};

		// SSRF loopback / metadata URLs rejected
		for (const badUrl of [
			"http://169.254.169.254/latest/meta-data",
			"http://127.0.0.1:8080/v1",
			"http://localhost/v1",
			"ftp://api.openai.com/v1",
		]) {
			const resp = await req("/admin/providers", {
				method: "POST",
				headers,
				body: JSON.stringify({
					id: "ssrf-test",
					type: "openai",
					name: "Bad",
					config: { apiKey: "sk-test", baseUrl: badUrl },
				}),
			});
			expect(resp.status).toBe(400);
		}

		// Malicious Vertex location rejected
		const badVertex = await req("/admin/providers", {
			method: "POST",
			headers,
			body: JSON.stringify({
				id: "bad-vertex",
				type: "vertex_ai",
				name: "Bad Vertex",
				config: { projectId: "my-proj", location: "us-central1.evil.com#", apiKey: "vk-test" },
			}),
		});
		expect(badVertex.status).toBe(400);

		// Valid creation succeeds, duplicate POST returns 409
		const created = await req("/admin/providers", {
			method: "POST",
			headers,
			body: JSON.stringify({
				id: "oai-1",
				type: "openai",
				name: "OpenAI",
				config: { apiKey: "sk-real", baseUrl: "https://api.example.com/v1" },
			}),
		});
		expect(created.status).toBe(201);

		const dup = await req("/admin/providers", {
			method: "POST",
			headers,
			body: JSON.stringify({
				id: "oai-1",
				type: "openai",
				name: "OpenAI Duplicate",
				config: { apiKey: "sk-real-2" },
			}),
		});
		expect(dup.status).toBe(409);

		// Clearing OpenAI baseUrl via PUT with baseUrl: "" removes baseUrl
		const cleared = await req("/admin/providers/oai-1", {
			method: "PUT",
			headers,
			body: JSON.stringify({
				type: "openai",
				name: "OpenAI",
				config: { apiKey: "", baseUrl: "" },
			}),
		});
		expect(cleared.status).toBe(200);
		const providers = await listProviders(env);
		const oai = providers.find((p) => p.id === "oai-1");
		expect(oai.config.baseUrl).toBeUndefined();
		expect(oai.config.apiKey).toBe("sk-real");
	});

	it("clears Vertex apiKey when switching to service_account mode", async () => {
		await saveProvider(env, {
			id: "v-switch",
			type: "vertex_ai",
			name: "Vertex",
			enabled: true,
			config: { projectId: "proj-1", location: "global", apiKey: "vk-123" },
			models: ["gemini-2.5-flash"],
			weight: 1,
		});

		await saveProvider(env, {
			id: "v-switch",
			type: "vertex_ai",
			name: "Vertex",
			enabled: true,
			config: {
				projectId: "proj-1",
				location: "global",
				serviceAccountEmail: "sa@proj-1.iam.gserviceaccount.com",
				privateKey: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
			},
			models: ["gemini-2.5-flash"],
			weight: 1,
		});

		const providers = await listProviders(env);
		const v = providers.find((p) => p.id === "v-switch");
		expect(v.config.apiKey).toBeUndefined();
		expect(v.config.serviceAccountEmail).toBe("sa@proj-1.iam.gserviceaccount.com");
	});

	it("decrypt throws on corrupted ciphertext instead of returning enc:...", async () => {
		await expect(decrypt(env, "enc:not-valid-base64!!!")).rejects.toThrow();
	});
});

describe("P0: Model aliases, providerId lock, and hidden models", () => {
	it("respects alias providerId lock and replaces upstream model in /v1/chat/completions", async () => {
		await saveProvider(env, {
			id: "prov-high",
			type: "openai",
			name: "High Weight",
			enabled: true,
			config: { apiKey: "sk-high", baseUrl: "https://high.example.com/v1" },
			models: ["gpt-4o-mini"],
			weight: 10,
		});
		await saveProvider(env, {
			id: "prov-locked",
			type: "openai",
			name: "Locked Target",
			enabled: true,
			config: { apiKey: "sk-locked", baseUrl: "https://locked.example.com/v1" },
			models: ["gpt-4o-mini"],
			weight: 1,
		});

		await env.DB.prepare(
			"INSERT INTO model_aliases (alias, target, provider_id, enabled) VALUES ('fast', 'gpt-4o-mini', 'prov-locked', 1)",
		).run();
		invalidateAliasCache();
		invalidateCaches();

		fetchMock.activate();
		fetchMock.disableNetConnect();
		fetchMock.get("https://high.example.com").intercept({ path: "/v1/models", method: "GET" }).reply(200, JSON.stringify({ data: [{ id: "gpt-4o-mini" }] }), { headers: { "content-type": "application/json" } });
		fetchMock.get("https://locked.example.com").intercept({ path: "/v1/models", method: "GET" }).reply(200, JSON.stringify({ data: [{ id: "gpt-4o-mini" }] }), { headers: { "content-type": "application/json" } });

		const candidates = await findProviderForModel(env, "fast");
		expect(candidates.length).toBe(1);
		expect(candidates[0].provider.id).toBe("prov-locked");
		expect(candidates[0].matchedModel).toBe("gpt-4o-mini");

		// Verify /v1/chat/completions sends targetModel ('gpt-4o-mini') upstream, not alias 'fast'
		let upstreamBody = null;
		fetchMock
			.get("https://locked.example.com")
			.intercept({ path: "/v1/chat/completions", method: "POST" })
			.reply(200, (opts) => {
				upstreamBody = JSON.parse(opts.body);
				return JSON.stringify({
					id: "chatcmpl-test",
					object: "chat.completion",
					created: 1700000000,
					model: "gpt-4o-mini",
					choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
				});
			}, { headers: { "content-type": "application/json" } });

		const resp = await req("/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "fast",
				stream: false,
				messages: [{ role: "user", content: "hi" }],
			}),
		});
		expect(resp.status).toBe(200);
		expect(upstreamBody).not.toBeNull();
		expect(upstreamBody.model).toBe("gpt-4o-mini");
	});

	it("only hides a model in getPublicModels when every enabled provider serving it hides it", async () => {
		await saveProvider(env, {
			id: "p-visible",
			type: "openai",
			name: "Visible",
			enabled: true,
			config: { apiKey: "sk-1", baseUrl: "https://v1.example.com/v1" },
			models: ["shared-model", "only-hidden"],
			hiddenModels: ["only-hidden"],
			weight: 1,
		});
		await saveProvider(env, {
			id: "p-hiding-disabled",
			type: "openai",
			name: "Disabled Hider",
			enabled: false,
			config: { apiKey: "sk-2", baseUrl: "https://v2.example.com/v1" },
			models: ["shared-model"],
			hiddenModels: ["shared-model"],
			weight: 1,
		});
		invalidateCaches();

		fetchMock.activate();
		fetchMock.disableNetConnect();
		fetchMock.get("https://v1.example.com").intercept({ path: "/v1/models", method: "GET" }).reply(500, "");

		const publicModels = await getPublicModels(env);
		const ids = publicModels.map((m) => m.id);
		expect(ids).toContain("shared-model");
		expect(ids).not.toContain("only-hidden");
	});
});

describe("P1: Usage report negative timezone offset accuracy", () => {
	it("does not over-count first day when tzOffsetMinutes is negative (UTC-5)", async () => {
		const tzOffsetMinutes = -300; // UTC-5
		const nowLocalMs = Date.now() + tzOffsetMinutes * 60_000;
		const fromLocalDate = new Date(
			Math.floor(nowLocalMs / 86_400_000) * 86_400_000 - 7 * 86_400_000,
		).toISOString().slice(0, 10);
		// 02:00 UTC on fromLocalDate corresponds to 21:00 of the PREVIOUS local day (outside the 7-day window!)
		const outsideBucket = `${fromLocalDate}T02`;
		// 10:00 UTC on fromLocalDate corresponds to 05:00 of fromLocalDate (inside the window!)
		const insideBucket = `${fromLocalDate}T10`;

		await env.DB.prepare(
			"INSERT INTO usage_daily (date, provider_id, model, calls, prompt_tokens, completion_tokens) VALUES (?, 'p1', 'gpt-4o', 15, 150, 50)",
		).bind(fromLocalDate).run();
		await env.DB.prepare(
			"INSERT INTO usage_hourly (bucket, calls, prompt_tokens, completion_tokens) VALUES (?, 10, 100, 20)",
		).bind(outsideBucket).run();
		await env.DB.prepare(
			"INSERT INTO usage_hourly (bucket, calls, prompt_tokens, completion_tokens) VALUES (?, 5, 50, 30)",
		).bind(insideBucket).run();

		const report = await getUsageReport(env, { days: 7, tzOffsetMinutes });
		expect(report.series[0].date).toBe(fromLocalDate);
		// Should be 5 (insideBucket), NOT 15 (which happened when outsideBucket wasn't subtracted from usage_daily)
		expect(report.series[0].calls).toBe(5);
	});
});
