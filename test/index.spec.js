import {
  env,
  createExecutionContext,
  waitOnExecutionContext,
  SELF,
} from "cloudflare:test";
import { describe, it, expect, beforeAll, vi } from "vitest";
import worker from "../src";
import { hashKey } from "../src/crypto.js";
import { saveProvider, getProvider } from "../src/config.js";

// Direct DB inserts bypass the admin mutation path — the router's in-memory
// caches (60s providers / 15min models TTL) only reload when `config_version`
// CHANGES. Note the vitest workers pool isolates D1 storage PER TEST while
// module state (the router cache) is shared across tests in a file, so each
// test must force a DISTINCT version value or a later test can hit a stale
// cache warmed by an earlier one.
async function setConfigVersion(value) {
  await env.DB.prepare(
    "INSERT INTO config (key, value) VALUES ('config_version', ?) ON CONFLICT(key) DO UPDATE SET value = ?"
  )
    .bind(value, value)
    .run();
}

describe("Vega API", () => {
  // Apply D1 migrations before tests run
  // D1 exec() in the test emulation works with properly semicolon-terminated single-line SQL.
  beforeAll(async () => {
    const migrations = [
      "CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, type TEXT NOT NULL CHECK(type IN ('vertex_ai', 'google_ai_studio', 'openai', 'anthropic')), name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, config TEXT NOT NULL DEFAULT '{}', models TEXT NOT NULL DEFAULT '[]', weight INTEGER NOT NULL DEFAULT 1, hidden_models TEXT NOT NULL DEFAULT '[]')",
      "CREATE TABLE IF NOT EXISTS model_aliases (id INTEGER PRIMARY KEY AUTOINCREMENT, alias TEXT NOT NULL UNIQUE, target TEXT NOT NULL, provider_id TEXT, enabled INTEGER NOT NULL DEFAULT 1, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))",
      "CREATE TABLE IF NOT EXISTS usage_daily (id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, provider_id TEXT NOT NULL, model TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0, UNIQUE(date, provider_id, model))",
      "CREATE INDEX IF NOT EXISTS idx_usage_date ON usage_daily(date)",
      "CREATE INDEX IF NOT EXISTS idx_usage_provider ON usage_daily(provider_id)",
      "CREATE TABLE IF NOT EXISTS usage_hourly (bucket TEXT PRIMARY KEY, calls INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0)",
      "CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL DEFAULT 0, banned_until INTEGER NOT NULL DEFAULT 0)",
      // call_logs must mirror the full production schema (migrations 0005 + 0008):
      // recordUsage INSERTs cache_read_input_tokens / cache_creation_input_tokens /
      // api_key_name, and the runtime self-heal only runs once per isolate while
      // the vitest workers pool resets D1 storage per test.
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
  });

  // ---- Root (served by static assets via ASSETS binding) ----
  it("serves SPA index.html at / via static assets", async () => {
    const request = new Request("http://example.com/");
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("Vega API");
  });

  it("returns health check at /health", async () => {
    const request = new Request("http://example.com/health");
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.ok).toBe(true);
    expect(data.routes).toBeDefined();
  });

  // ---- CORS ----
  it("handles CORS preflight", async () => {
    const request = new Request("http://example.com/v1/models", {
      method: "OPTIONS",
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeDefined();
  });

  // ---- /v1/models ----
  it("returns model list at /v1/models", async () => {
    const request = new Request("http://example.com/v1/models");
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.object).toBe("list");
    expect(Array.isArray(data.data)).toBe(true);
  });

  it("returns 404 for unknown model", async () => {
    const request = new Request("http://example.com/v1/models/nonexistent-model");
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(404);
  });

  // ---- /v1/chat/completions ----
  it("requires model in chat completions", async () => {
    const request = new Request("http://example.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "Hello" }],
      }),
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(400);
    const data = await response.json();
    expect(data.error.message).toContain("model");
  });

  // ---- 404 ----
  it("returns 404 for unknown POST routes", async () => {
    const request = new Request("http://example.com/unknown", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ test: true }),
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(404);
  });

  // ---- Admin routes ----
  it("rejects unauthenticated admin access", async () => {
    const request = new Request("http://example.com/admin/providers");
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(401);
  });

  it("handles admin setup with password", async () => {
    const request = new Request("http://example.com/admin/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test123456" }),
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    // May succeed (first setup) or fail (already set)
    expect([200, 400]).toContain(response.status);
  });

  // ---- /v1/images/generations ----
  // NOTE: keep before the per-key quota test — these rely on public mode.
  it("requires model and prompt in image generation", async () => {
    // Missing model
    let request = new Request("http://example.com/v1/images/generations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "a cat" }),
    });
    let ctx = createExecutionContext();
    let response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toContain("model");

    // Missing prompt
    request = new Request("http://example.com/v1/images/generations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-image-1" }),
    });
    ctx = createExecutionContext();
    response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toContain("prompt");
  });

  it("rejects image generation when only non-image providers match", async () => {
    await env.DB.prepare(
      "INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-anthropic-img-test', 'anthropic', 'Anthropic Img Test', 1, '{}', '[\"claude-no-image\"]', 5, '[]')"
    ).run();
    // Direct DB inserts bypass the admin mutation path — force a distinct
    // config_version so the router caches reload (see setConfigVersion).
    await setConfigVersion("9101");

    const request = new Request("http://example.com/v1/images/generations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "claude-no-image", prompt: "a cat" }),
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(400);
    const data = await response.json();
    expect(data.error.message).toContain("No image-capable provider");
    expect(data.error.message).toContain("anthropic");
  });

  it("passes image generation through to OpenAI-compatible providers", async () => {
    await env.DB.prepare(
      "INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-openai-img-test', 'openai', 'OpenAI Img Test', 1, ?, '[\"gpt-image-1\"]', 5, '[]')"
    )
      .bind(JSON.stringify({ apiKey: "sk-test-image", baseUrl: "https://api.example.com/v1" }))
      .run();
    await setConfigVersion("9102");

    // Stub fetch: /images/generations → mock image response; everything else
    // (e.g. the provider model-list fetch) → empty list, no real network.
    const fetchMock = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.includes("/images/generations")) {
        return new Response(
          JSON.stringify({
            id: "img-upstream",
            object: "list",
            created: 111,
            data: [{ b64_json: "AAAA" }],
            usage: {
              total_tokens: 30,
              input_tokens: 10,
              output_tokens: 20,
              input_tokens_details: { text_tokens: 10, image_tokens: 0 },
            },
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
    try {
      const request = new Request("http://example.com/v1/images/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gpt-image-1", prompt: "a cat", n: 1 }),
      });
      const ctx = createExecutionContext();
      const response = await worker.fetch(request, env, ctx);
      await waitOnExecutionContext(ctx);
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.data[0].b64_json).toBe("AAAA");
      expect(data.usage.input_tokens).toBe(10);

      // Upstream received the request verbatim (no stream flag injected)
      const upstreamCall = fetchMock.mock.calls.find(([u]) => String(u).includes("/images/generations"));
      expect(upstreamCall).toBeDefined();
      const sentBody = JSON.parse(upstreamCall[1].body);
      expect(sentBody.model).toBe("gpt-image-1");
      expect(sentBody.prompt).toBe("a cat");
      expect(sentBody.stream).toBeUndefined();

      // Usage recorded with image tokens
      const row = await env.DB.prepare(
        "SELECT prompt_tokens, completion_tokens, success FROM call_logs WHERE model = 'gpt-image-1' ORDER BY id DESC LIMIT 1"
      ).first();
      expect(row.prompt_tokens).toBe(10);
      expect(row.completion_tokens).toBe(20);
      expect(row.success).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // ---- Vertex AI Flex PayGo (serviceTier) ----
  it("persists and validates Vertex AI serviceTier config (default off)", async () => {
    // Default off when omitted
    const created = await saveProvider(env, {
      id: "p-vertex-tier-cfg",
      type: "vertex_ai",
      name: "Vertex Tier Test",
      config: { projectId: "demo-proj", location: "global", apiKey: "vk-test-123" },
      models: ["gemini-2.5-flash"],
    });
    expect(created.config.serviceTier).toBeUndefined();

    // Turn on flex
    const flexOn = await saveProvider(env, {
      id: "p-vertex-tier-cfg",
      config: { projectId: "demo-proj", location: "global", serviceTier: "flex" },
    });
    expect(flexOn.config.serviceTier).toBe("flex");

    // Partial update without serviceTier preserves flex
    const partial = await saveProvider(env, {
      id: "p-vertex-tier-cfg",
      weight: 3,
    });
    expect(partial.config.serviceTier).toBe("flex");

    // Turn off flex by passing empty string
    const flexOff = await saveProvider(env, {
      id: "p-vertex-tier-cfg",
      config: { projectId: "demo-proj", location: "global", serviceTier: "" },
    });
    expect(flexOff.config.serviceTier).toBeUndefined();
    const stored = await getProvider(env, "p-vertex-tier-cfg");
    expect(stored.config.serviceTier).toBeUndefined();

    // Reject unknown serviceTier
    await expect(
      saveProvider(env, {
        id: "p-vertex-tier-cfg",
        config: { projectId: "demo-proj", location: "global", serviceTier: "turbo" },
      })
    ).rejects.toThrow("serviceTier");
  });

  it("sends Vertex AI Flex headers only for supported models when serviceTier is 'flex'", async () => {
    await env.DB.prepare(
      "INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-vertex-std', 'vertex_ai', 'Vertex Std', 1, ?, '[\"gemini-std-model\"]', 5, '[]')"
    )
      .bind(JSON.stringify({ projectId: "demo-proj", location: "global", apiKey: "vk-std-key" }))
      .run();
    await env.DB.prepare(
      "INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-vertex-flex', 'vertex_ai', 'Vertex Flex', 1, ?, '[\"gemini-3.5-flash\", \"gemini-3.1-flash-image\", \"gemini-4-neon\"]', 5, '[]')"
    )
      .bind(JSON.stringify({ projectId: "demo-proj", location: "global", apiKey: "vk-flex-key", serviceTier: "flex" }))
      .run();
    await setConfigVersion("9103");

    const captured = [];
    const fetchMock = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.includes("/chat/completions")) {
        captured.push({ url, headers: new Headers(init?.headers) });
        return new Response(
          JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion",
            created: 111,
            model: "google/gemini-3.5-flash",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(":generateContent")) {
        captured.push({ url, headers: new Headers(init?.headers) });
        return new Response(
          JSON.stringify({
            candidates: [{ content: { role: "model", parts: [{ inlineData: { mimeType: "image/png", data: "BBBB" } }] } }],
            usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 6 },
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
    try {
      // 1. Standard provider (default off) → no Flex headers
      let req = new Request("http://example.com/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gemini-std-model", messages: [{ role: "user", content: "hi" }] }),
      });
      let ctx = createExecutionContext();
      let res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      expect(captured).toHaveLength(1);
      expect(captured[0].headers.get("X-Vertex-AI-LLM-Request-Type")).toBeNull();
      expect(captured[0].headers.get("X-Vertex-AI-LLM-Shared-Request-Type")).toBeNull();

      // 2. Flex provider via /v1/chat/completions (supported model) → sends both Flex headers
      req = new Request("http://example.com/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gemini-3.5-flash", messages: [{ role: "user", content: "hi" }] }),
      });
      ctx = createExecutionContext();
      res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      expect(captured).toHaveLength(2);
      expect(captured[1].headers.get("X-Vertex-AI-LLM-Request-Type")).toBe("shared");
      expect(captured[1].headers.get("X-Vertex-AI-LLM-Shared-Request-Type")).toBe("flex");

      // 3. Flex provider via /v1beta generateContent (supported model) → sends both Flex headers
      req = new Request("http://example.com/v1beta/models/gemini-3.5-flash:generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      });
      ctx = createExecutionContext();
      res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      expect(captured).toHaveLength(3);
      expect(captured[2].headers.get("X-Vertex-AI-LLM-Request-Type")).toBe("shared");
      expect(captured[2].headers.get("X-Vertex-AI-LLM-Shared-Request-Type")).toBe("flex");

      // 4. Flex provider via /anthropic/v1/messages (supported model) → sends both Flex headers
      req = new Request("http://example.com/anthropic/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "gemini-3.5-flash", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
      });
      ctx = createExecutionContext();
      res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      expect(captured).toHaveLength(4);
      expect(captured[3].headers.get("X-Vertex-AI-LLM-Request-Type")).toBe("shared");
      expect(captured[3].headers.get("X-Vertex-AI-LLM-Shared-Request-Type")).toBe("flex");

      // 5. Flex provider via /v1/images/generations (supported image model) → sends both Flex headers
      req = new Request("http://example.com/v1/images/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gemini-3.1-flash-image", prompt: "a dog" }),
      });
      ctx = createExecutionContext();
      res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      expect(captured).toHaveLength(5);
      expect(captured[4].headers.get("X-Vertex-AI-LLM-Request-Type")).toBe("shared");
      expect(captured[4].headers.get("X-Vertex-AI-LLM-Shared-Request-Type")).toBe("flex");

      // 6. Flex provider via /v1/chat/completions (unsupported model: gemini-4-neon) → skips Flex headers
      req = new Request("http://example.com/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gemini-4-neon", messages: [{ role: "user", content: "hi" }] }),
      });
      ctx = createExecutionContext();
      res = await worker.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      expect(captured).toHaveLength(6);
      expect(captured[5].headers.get("X-Vertex-AI-LLM-Request-Type")).toBeNull();
      expect(captured[5].headers.get("X-Vertex-AI-LLM-Shared-Request-Type")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("extracts all system messages into instructions on AI SDK paths (Vertex Flex)", async () => {
    await env.DB.prepare(
      "INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-vertex-flex-sys', 'vertex_ai', 'Vertex Flex Sys', 1, ?, '[\"gemini-3.8-flash\", \"gemini-4-neon\"]', 5, '[]')"
    )
      .bind(JSON.stringify({ projectId: "demo-proj", location: "global", apiKey: "vk-flex-key", serviceTier: "flex" }))
      .run();
    await env.DB.prepare(
      "INSERT INTO providers (id, type, name, enabled, config, models, weight, hidden_models) VALUES ('p-anth-sys', 'anthropic', 'Anthropic Sys', 1, ?, '[\"claude-sys-model\"]', 5, '[]')"
    )
      .bind(JSON.stringify({ apiKey: "ak-sys-key" }))
      .run();
    await setConfigVersion("9104");

    const captured = [];
    const fetchMock = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      const headers = new Headers(init?.headers);
      let body = null;
      if (typeof init?.body === "string") {
        try { body = JSON.parse(init.body); } catch { body = init.body; }
      }
      if (url.includes("api.anthropic.com") && url.includes("/v1/messages")) {
        captured.push({ url, headers, body });
        const sse =
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude-sys-model", stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n` +
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n` +
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } })}\n\n` +
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`;
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (url.includes(":streamGenerateContent")) {
        captured.push({ url, headers, body });
        const sse =
          `data: ${JSON.stringify({
            candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
          })}\n\n`;
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (url.includes(":generateContent")) {
        captured.push({ url, headers, body });
        return new Response(
          JSON.stringify({
            candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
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
    try {
      // 1. /v1beta stream with systemInstruction + replayed functionCall (AI SDK path)
      let req = new Request("http://example.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: "Be concise." }] },
          contents: [
            { role: "user", parts: [{ text: "weather?" }] },
            { role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "NYC" } } }] },
            { role: "user", parts: [{ functionResponse: { name: "get_weather", response: { temp: 20 } } }] },
          ],
        }),
      });
      let ctx = createExecutionContext();
      let res = await worker.fetch(req, env, ctx);
      const v1betaStreamText = await res.text();
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      expect(v1betaStreamText).toContain('"text":"ok"');
      expect(captured).toHaveLength(1);
      expect(captured[0].headers.get("X-Vertex-AI-LLM-Request-Type")).toBe("shared");
      expect(captured[0].headers.get("X-Vertex-AI-LLM-Shared-Request-Type")).toBe("flex");
      expect(captured[0].body?.systemInstruction?.parts?.[0]?.text).toBe("Be concise.");

      // 2. /v1beta non-stream with system_instruction + replayed functionCall (AI SDK path)
      req = new Request("http://example.com/v1beta/models/gemini-3.8-flash:generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: "Reply briefly." }] },
          contents: [
            { role: "user", parts: [{ text: "time?" }] },
            { role: "model", parts: [{ functionCall: { name: "get_time", args: {} } }] },
            { role: "user", parts: [{ functionResponse: { name: "get_time", response: { now: "12:00" } } }] },
          ],
        }),
      });
      ctx = createExecutionContext();
      res = await worker.fetch(req, env, ctx);
      const v1betaJson = await res.json();
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      expect(v1betaJson.candidates?.[0]?.content?.parts?.[0]?.text).toBe("ok");
      expect(captured).toHaveLength(2);
      expect(captured[1].body?.systemInstruction?.parts?.[0]?.text).toBe("Reply briefly.");

      // 3. /v1 stream with multiple system/developer messages + replayed tool_calls (AI SDK path)
      req = new Request("http://example.com/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-3.8-flash",
          stream: true,
          messages: [
            { role: "system", content: "Rule one." },
            { role: "developer", content: "Rule two." },
            { role: "user", content: "weather?" },
            {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"NYC\"}" } }],
            },
            { role: "tool", tool_call_id: "call_1", content: "{\"temp\":20}" },
          ],
        }),
      });
      ctx = createExecutionContext();
      res = await worker.fetch(req, env, ctx);
      const v1StreamText = await res.text();
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      expect(v1StreamText).toContain('"content":"ok"');
      expect(captured).toHaveLength(3);
      expect(captured[2].headers.get("X-Vertex-AI-LLM-Request-Type")).toBe("shared");
      expect(captured[2].headers.get("X-Vertex-AI-LLM-Shared-Request-Type")).toBe("flex");
      const v1SysText = captured[2].body?.systemInstruction?.parts?.map((p) => p.text).join("\n");
      expect(v1SysText).toContain("Rule one.");
      expect(v1SysText).toContain("Rule two.");

      // 4. /anthropic stream with top-level system + stray system message in messages (AI SDK path)
      req = new Request("http://example.com/anthropic/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: "claude-sys-model",
          stream: true,
          max_tokens: 64,
          system: "Top rule.",
          messages: [
            { role: "system", content: "Inline rule." },
            { role: "user", content: "hi" },
          ],
        }),
      });
      ctx = createExecutionContext();
      res = await worker.fetch(req, env, ctx);
      const anthStreamText = await res.text();
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      expect(anthStreamText).toContain('"text":"ok"');
      expect(captured).toHaveLength(4);
      const anthSys = captured[3].body?.system;
      const anthSysText = typeof anthSys === "string"
        ? anthSys
        : Array.isArray(anthSys)
          ? anthSys.map((b) => b.text || "").join("\n")
          : "";
      expect(anthSysText).toContain("Top rule.");
      expect(anthSysText).toContain("Inline rule.");
      expect((captured[3].body?.messages || []).some((m) => m.role === "system")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // ---- Per-key quota ----
  // NOTE: this test must stay last — inserting an api_keys row turns off public
  // mode, so the earlier unauthenticated tests must already have run.
  it("allows requests under the quota and blocks with 429 once exceeded", async () => {
    const keyValue = "sk-quota-test-key-123456789";
    const hash = await hashKey(keyValue);
    await env.DB.prepare(
      "INSERT INTO api_keys (name, key_hash, encrypted_key, created_at, quota_calls) VALUES ('quota-key', ?, 'x', ?, 2)"
    )
      .bind(hash, new Date().toISOString())
      .run();

    // 1. Under quota → allowed
    let request = new Request("http://example.com/v1/models", {
      headers: { Authorization: `Bearer ${keyValue}` },
    });
    let ctx = createExecutionContext();
    let response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);

    // 2. Simulate 2 calls already recorded today → quota reached
    const today = new Date().toISOString().slice(0, 10);
    await env.DB.prepare(
      "INSERT INTO key_usage_daily (key_name, date, calls, prompt_tokens, completion_tokens) VALUES ('quota-key', ?, 2, 100, 50)"
    )
      .bind(today)
      .run();

    request = new Request("http://example.com/v1/models", {
      headers: { Authorization: `Bearer ${keyValue}` },
    });
    ctx = createExecutionContext();
    response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(429);
    const data = await response.json();
    expect(data.error.type).toBe("insufficient_quota");
    expect(response.headers.get("Retry-After")).toBe("86400");

    // 3. A different key (no quota) is unaffected
    const otherValue = "sk-quota-other-key-123456789";
    const otherHash = await hashKey(otherValue);
    await env.DB.prepare(
      "INSERT INTO api_keys (name, key_hash, encrypted_key, created_at) VALUES ('other-key', ?, 'x', ?)"
    )
      .bind(otherHash, new Date().toISOString())
      .run();
    request = new Request("http://example.com/v1/models", {
      headers: { Authorization: `Bearer ${otherValue}` },
    });
    ctx = createExecutionContext();
    response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
  });
});
