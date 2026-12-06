// Tests for proxy-safe HTTP status mapping, upstream error message extraction,
// Google array error unwrapping, HTML error page summarization, and 200-HTML rejection.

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
	toProxySafeErrorStatus,
	extractUpstreamErrorMessage,
	toJsonErrorBody,
} from "../src/upstream-errors";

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

describe("upstream-errors: unit helpers", () => {
	it("maps Cloudflare-intercepted 502/504/52x statuses to 503 while preserving 4xx/500/503", () => {
		expect(toProxySafeErrorStatus(429)).toBe(429);
		expect(toProxySafeErrorStatus(404)).toBe(404);
		expect(toProxySafeErrorStatus(400)).toBe(400);
		expect(toProxySafeErrorStatus(401)).toBe(401);
		expect(toProxySafeErrorStatus(403)).toBe(403);
		expect(toProxySafeErrorStatus(500)).toBe(500);
		expect(toProxySafeErrorStatus(503)).toBe(503);

		// Gateway & Cloudflare-reserved statuses must become 503 so Cloudflare Proxy
		// passes through our JSON body instead of replacing it with an HTML page.
		expect(toProxySafeErrorStatus(502)).toBe(503);
		expect(toProxySafeErrorStatus(504)).toBe(503);
		expect(toProxySafeErrorStatus(520)).toBe(503);
		expect(toProxySafeErrorStatus(524)).toBe(503);
		expect(toProxySafeErrorStatus(undefined, true)).toBe(503);
		expect(toProxySafeErrorStatus(undefined, false)).toBe(503);
	});

	it("extracts readable error messages from Google array JSON, OpenAI JSON, and Cloudflare HTML", () => {
		const google429 = JSON.stringify([
			{
				error: {
					code: 429,
					message: "You exceeded your current quota, please check your plan and billing details.",
				},
			},
		]);
		expect(extractUpstreamErrorMessage(google429)).toBe(
			"You exceeded your current quota, please check your plan and billing details.",
		);

		const cfHtml =
			'<!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->\n<head><title>example.com | 502: Bad gateway</title></head><body><h1>Bad gateway</h1></body></html>';
		expect(extractUpstreamErrorMessage(cfHtml)).toBe("example.com | 502: Bad gateway");
	});

	it("normalizes Google array errors and HTML pages into dialect-valid JSON objects", () => {
		const google400Array = JSON.stringify([{ error: { code: 400, message: "Invalid model parameter" } }]);
		const openaiNormalized = JSON.parse(toJsonErrorBody(google400Array, "Upstream 400", "openai", 400));
		expect(Array.isArray(openaiNormalized)).toBe(false);
		expect(openaiNormalized.error.message).toBe("Invalid model parameter");

		const anthropicNormalized = JSON.parse(toJsonErrorBody(google400Array, "Upstream 400", "anthropic", 400));
		expect(anthropicNormalized.type).toBe("error");
		expect(anthropicNormalized.error.message).toBe("Invalid model parameter");

		const html = "<!DOCTYPE html><html><head><title>403 Forbidden</title></head><body>Access denied</body></html>";
		const htmlWrapped = JSON.parse(toJsonErrorBody(html, "Upstream 403", "openai", 403));
		expect(htmlWrapped.error.message).toContain("403 Forbidden");
		expect(htmlWrapped.error.message).not.toContain("<!DOCTYPE html>");
	});
});

describe("integration: proxy-safe errors and upstream error preservation", () => {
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

	it("preserves HTTP 429 and real quota message (never collapses to Cloudflare-hijacked 502) on /v1/chat/completions", async () => {
		await saveProvider(env, {
			id: "google-quota",
			type: "google_ai_studio",
			name: "Google Quota",
			enabled: true,
			models: ["gemini-2.5-pro"],
			weight: 10,
			config: { apiKey: "AIza-test-key" },
		});
		invalidateCaches();

		const google429Body = JSON.stringify([
			{
				error: {
					code: 429,
					message: "You exceeded your current quota, please check your plan and billing details.",
				},
			},
		]);

		fetchMock
			.get("https://generativelanguage.googleapis.com")
			.intercept({ path: "/v1beta/openai/chat/completions", method: "POST" })
			.reply(429, google429Body, {
				headers: { "content-type": "application/json", "retry-after": "30" },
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

		expect(res.status).toBe(429);
		expect(res.headers.get("Retry-After")).toBe("30");
		expect(json.error.type).toBe("rate_limit_error");
		expect(json.error.message).toContain("You exceeded your current quota");
	});

	it("maps upstream 502 HTML response to proxy-safe HTTP 503 JSON with readable HTML title", async () => {
		await saveProvider(env, {
			id: "cf-upstream",
			type: "openai",
			name: "CF Upstream",
			enabled: true,
			models: ["gpt-4o"],
			weight: 10,
			config: { apiKey: "sk-test", baseUrl: "https://upstream.example.com/v1" },
		});
		invalidateCaches();

		const cf502Html =
			'<!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->\n<head><title>upstream.example.com | 502: Bad gateway</title></head><body>Bad gateway</body></html>';

		fetchMock
			.get("https://upstream.example.com")
			.intercept({ path: "/v1/chat/completions", method: "POST" })
			.reply(502, cf502Html, { headers: { "content-type": "text/html" } })
			.persist();

		const req = new Request("http://example.com/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "gpt-4o",
				stream: true,
				messages: [{ role: "user", content: "Hi" }],
			}),
		});

		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		const json = await res.json();
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(503);
		expect(json.error.type).toBe("server_error");
		expect(json.error.message).toContain("502: Bad gateway");
		expect(json.error.message).not.toContain("<!DOCTYPE html>");
	});

	it("rejects unexpected HTTP 200 text/html responses on streaming endpoints instead of leaking HTML", async () => {
		await saveProvider(env, {
			id: "html-200-upstream",
			type: "openai",
			name: "HTML 200 Upstream",
			enabled: true,
			models: ["gpt-4o"],
			weight: 10,
			config: { apiKey: "sk-test", baseUrl: "https://html200.example.com/v1" },
		});
		invalidateCaches();

		fetchMock
			.get("https://html200.example.com")
			.intercept({ path: "/v1/chat/completions", method: "POST" })
			.reply(200, "<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Challenge</body></html>", {
				headers: { "content-type": "text/html; charset=utf-8" },
			})
			.persist();

		const req = new Request("http://example.com/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "gpt-4o",
				stream: true,
				messages: [{ role: "user", content: "Hi" }],
			}),
		});

		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		const json = await res.json();
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(503);
		expect(json.error.message).toContain("unexpected HTML response");
		expect(json.error.message).toContain("Just a moment...");
	});

	it("returns JSON 404 (not SPA HTML) for unimplemented /v1beta/* and /anthropic/* routes", async () => {
		const ctx1 = createExecutionContext();
		const r1 = await worker.fetch(new Request("http://example.com/v1beta/unknown-route"), env, ctx1);
		const j1 = await r1.json();
		await waitOnExecutionContext(ctx1);
		expect(r1.status).toBe(404);
		expect(j1.error.code).toBe(404);

		const ctx2 = createExecutionContext();
		const r2 = await worker.fetch(new Request("http://example.com/anthropic/unknown-route"), env, ctx2);
		const j2 = await r2.json();
		await waitOnExecutionContext(ctx2);
		expect(r2.status).toBe(404);
		expect(j2.type).toBe("error");
		expect(j2.error.type).toBe("not_found_error");
	});
});
