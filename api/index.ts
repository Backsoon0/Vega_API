// api/index.ts
// Vercel Serverless entry — runs the shared Hono app (src/app.ts) on Vercel's
// Node runtime, backed by Neon (Postgres) instead of Cloudflare D1.
//
// Environment variables (Vercel → Project → Settings → Environment Variables):
//   DATABASE  — engine selector: "postgres"/"neon"/"pg" → Neon, "d1"/"sqlite" → D1.
//   PGURL     — full Postgres connection string (Waline-style). Overrides the libpq vars.
//   PGHOST / PGDATABASE / PGUSER / PGPASSWORD / PGPORT — libpq-style split connection.
// Aliases (also accepted, commonly injected by Neon/Vercel integrations):
//   DATABASE_URL / POSTGRES_URL — connection string (equivalent to PGURL).
//   DATABASE_PROVIDER           — engine selector (equivalent to DATABASE).
// Other required vars:
//   ENCRYPTION_KEY        — required. Same AES-256-GCM key used on Cloudflare.
//   OPENAI_API_KEY        — optional. Fallback client key.
//   VEGA_GOOGLE_TOOL_MODE — optional. "ai-sdk" (default) | "direct".
//   DEPLOYMENT_PLATFORM   — optional. "vercel" | "cloudflare" (auto-detected via VERCEL).
//
// The Cloudflare Worker deployment is unaffected: this file is only compiled by
// Vercel (`main` in wrangler.jsonc still points to src/index.ts).

import type { Env } from '../src/types.js';
import { app, prepareRuntime } from '../src/app.js';
import { NeonDBClient } from './neon.js';

// ---- Resolve the Postgres/Neon connection string (Waline-style names) ----

/** Resolve a Postgres connection URL from Waline-style env vars (PGURL or libpq PG*). */
function resolveDatabaseUrl(processEnv: Record<string, string | undefined>): string {
	// 1. Full connection string (Waline `PGURL`, or common aliases).
	const full = processEnv.PGURL || processEnv.DATABASE_URL || processEnv.POSTGRES_URL || '';
	if (full) return full;

	// 2. libpq-style split connection vars (Waline also supports these).
	const host = processEnv.PGHOST;
	const database = processEnv.PGDATABASE;
	if (host && database) {
		const port = processEnv.PGPORT || '5432';
		const user = processEnv.PGUSER ? encodeURIComponent(processEnv.PGUSER) : '';
		const pass = processEnv.PGPASSWORD ? `:${encodeURIComponent(processEnv.PGPASSWORD)}` : '';
		const auth = user ? `${user}${pass}@` : '';
		return `postgresql://${auth}${host}:${port}/${encodeURIComponent(database)}`;
	}

	return '';
}

// ---- Build the runtime `env` from Vercel environment variables ----

function buildEnv(processEnv: Record<string, string | undefined>): Env {
	const DATABASE_URL = resolveDatabaseUrl(processEnv);
	if (!DATABASE_URL) {
		throw new Error(
			'No Neon/Postgres connection string configured on Vercel. Set `PGURL` (or `DATABASE_URL` / `POSTGRES_URL`)' +
				' — e.g. from the Vercel Neon integration — or the libpq vars `PGHOST`/`PGDATABASE`/`PGUSER`/`PGPASSWORD`.',
		);
	}

	return {
		DB: new NeonDBClient(DATABASE_URL),
		// Vercel serves the SvelteKit SPA statically (via public/), so ASSETS is an inert stub here.
		ASSETS: { fetch: async () => new Response('Not Found', { status: 404 }) },
		ENCRYPTION_KEY: processEnv.ENCRYPTION_KEY || undefined,
		OPENAI_API_KEY: processEnv.OPENAI_API_KEY || undefined,
		VEGA_GOOGLE_TOOL_MODE: processEnv.VEGA_GOOGLE_TOOL_MODE || undefined,
		UPSTREAM_CONNECT_TIMEOUT_MS: processEnv.UPSTREAM_CONNECT_TIMEOUT_MS || undefined,
		UPSTREAM_IDLE_TIMEOUT_MS: processEnv.UPSTREAM_IDLE_TIMEOUT_MS || undefined,
		UPSTREAM_NONSTREAM_TIMEOUT_MS: processEnv.UPSTREAM_NONSTREAM_TIMEOUT_MS || undefined,
		// On Vercel the engine is always Neon — a NeonDBClient backs `env.DB`, so
		// force the detected engine (and the Postgres schema path) regardless of
		// any stray `DATABASE` override.
		DATABASE_PROVIDER: 'neon',
		DATABASE: 'postgres',
		DATABASE_URL,
		DEPLOYMENT_PLATFORM: 'vercel',
	};
}

// A minimal execution-context shim — Vercel has no waitUntil, so usage recording
// is fire-and-forget (it still executes, but isn't awaited past the response).
const executionCtxShim = {
	waitUntil: (promise: Promise<unknown>) => {
		Promise.resolve(promise).catch((err) => console.error('waitUntil error:', err));
	},
	passThroughOnException: () => undefined,
};

let env: Env | null = null;
function getEnv(): Env {
	if (!env) env = buildEnv(process.env as Record<string, string | undefined>);
	return env;
}

// ---- Vercel request/response bridging (Node `(req, res)` ↔ web Request/Response) ----

/** True when the first arg is already a web `Request` (Vercel web-handler mode). */
function isWebRequest(req: any): req is Request {
	return !!req && typeof req.url === 'string' && typeof req.method === 'string' && req.headers && typeof req.headers.get === 'function';
}

/** Maximum Node request body size (matches route MAX_BODY_SIZE = 5 MB). */
const MAX_NODE_BODY_BYTES = 5_242_880;

export class PayloadTooLargeError extends Error {
	readonly status = 413;
	constructor(bytes: number) {
		super(`Request body too large: ${bytes} bytes (max ${MAX_NODE_BODY_BYTES})`);
		this.name = 'PayloadTooLargeError';
	}
}

/** Read a Node `IncomingMessage` body into a Buffer with a hard byte cap to prevent OOM DoS. */
function readNodeBody(req: any, maxBytes = MAX_NODE_BODY_BYTES): Promise<Uint8Array> {
	return new Promise((resolve, reject) => {
		const chunks: Uint8Array[] = [];
		let total = 0;
		let settled = false;
		const fail = (err: Error) => {
			if (settled) return;
			settled = true;
			reject(err);
		};
		req.on('data', (chunk: Uint8Array) => {
			if (settled) return;
			total += chunk.byteLength;
			if (total > maxBytes) {
				req.pause?.();
				req.destroy?.();
				fail(new PayloadTooLargeError(total));
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => {
			if (settled) return;
			settled = true;
			resolve(Buffer.concat(chunks));
		});
		req.on('aborted', () => fail(new Error('Client aborted request')));
		req.on('error', (err: Error) => fail(err));
	});
}

/** Build a web `Request` from a Vercel/Node request (web Request or IncomingMessage). */
async function toWebRequest(req: any, res?: any): Promise<Request> {
	if (isWebRequest(req)) return req as Request;

	// Node IncomingMessage path.
	const headers = new Headers();
	const rawHeaders = (req.headers as Record<string, string | string[] | undefined>) || {};
	for (const [k, v] of Object.entries(rawHeaders)) {
		if (v != null) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
	}
	const host = (headers.get('host') || 'localhost').split(',')[0].trim() || 'localhost';
	const rawProto = (headers.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
	const proto =
		rawProto === 'http' || rawProto === 'https'
			? rawProto
			: host.startsWith('localhost') || host.startsWith('127.0.0.1')
				? 'http'
				: 'https';
	const url = `${proto}://${host}${req.url || '/'}`;
	const method = String(req.method || 'GET').toUpperCase();

	const abortController = new AbortController();
	const onClientDisconnect = () => {
		if (!res || !res.writableEnded) {
			abortController.abort();
		}
	};
	if (typeof req.on === 'function') req.on('aborted', onClientDisconnect);
	if (res && typeof res.on === 'function') res.on('close', onClientDisconnect);

	const init: Record<string, unknown> = { method, headers, signal: abortController.signal };
	if (method !== 'GET' && method !== 'HEAD' && typeof req.on === 'function') {
		// Buffer/Uint8Array body — no `duplex` needed (that's only for stream bodies).
		init.body = await readNodeBody(req);
	}
	return new Request(url, init as RequestInit);
}

/** Write a web `Response` to a Node `ServerResponse` (streaming-safe with backpressure). */
async function writeResponseToNode(res: any, response: Response): Promise<void> {
	res.statusCode = response.status;
	for (const [k, v] of response.headers) res.setHeader(k, v);
	if (typeof res.flushHeaders === 'function') res.flushHeaders();
	if (response.body) {
		const reader = response.body.getReader();
		const onClose = () => {
			reader.cancel().catch(() => undefined);
		};
		if (typeof res.on === 'function') res.on('close', onClose);
		try {
			for (;;) {
				if (res.writableEnded || res.destroyed) {
					await reader.cancel().catch(() => undefined);
					break;
				}
				const { done, value } = await reader.read();
				if (done) break;
				if (res.writableEnded || res.destroyed) {
					await reader.cancel().catch(() => undefined);
					break;
				}
				const canContinue = res.write(value);
				if (canContinue === false && typeof res.once === 'function') {
					await new Promise<void>((resolve) => {
						const doneWaiting = () => {
							res.off?.('drain', doneWaiting);
							res.off?.('close', doneWaiting);
							res.off?.('error', doneWaiting);
							resolve();
						};
						res.once('drain', doneWaiting);
						res.once('close', doneWaiting);
						res.once('error', doneWaiting);
					});
				}
			}
		} finally {
			if (typeof res.off === 'function') res.off('close', onClose);
			else if (typeof res.removeListener === 'function') res.removeListener('close', onClose);
		}
	}
	if (!res.writableEnded) res.end();
}

/**
 * Vercel Node handler. Vercel may call it with either a web `Request` (return a
 * `Response`) or the classic Node `(req, res)` pair (write to `res`). Both are
 * supported, so the Hono app always receives a standard web `Request`.
 */
export default async function handler(req: any, res?: any): Promise<Response | void> {
	try {
		const runtimeEnv = getEnv();
		// One-time per-cold-start init: schema + circuit-breaker config.
		await prepareRuntime(runtimeEnv);
		const request = await toWebRequest(req, res);
		const response = await app.fetch(request, runtimeEnv, executionCtxShim as never);

		if (res && typeof res.statusCode === 'number') {
			await writeResponseToNode(res, response);
			return;
		}
		return response;
	} catch (err) {
		const status = err instanceof PayloadTooLargeError ? 413 : 500;
		console.error('Vercel handler error:', err);
		const message = status === 413 ? (err as Error).message : 'Internal server error';
		const body = JSON.stringify({ error: { message, type: status === 413 ? 'invalid_request_error' : 'server_error' } }, null, 2);
		if (res && typeof res.statusCode === 'number') {
			if (!res.headersSent) {
				res.statusCode = status;
				res.setHeader('content-type', 'application/json');
			}
			if (!res.writableEnded) res.end(res.headersSent && res.statusCode === 200 ? undefined : body);
			return;
		}
		return new Response(body, { status, headers: { 'content-type': 'application/json' } });
	}
}

// Re-export so tools, Cloud Run, and tests can reuse helpers without side effects.
export { buildEnv, getEnv, resolveDatabaseUrl, toWebRequest, writeResponseToNode, executionCtxShim };
