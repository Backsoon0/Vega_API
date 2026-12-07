// cloudrun/server.ts
// Google Cloud Run (Node.js) HTTP server entry — runs the shared Hono app
// (src/app.ts) backed by Neon Postgres (api/neon.ts) and serves the static
// SvelteKit admin UI from admin-ui/build/.

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Env } from '../src/types.js';
import { app, prepareRuntime } from '../src/app.js';
import { NeonDBClient } from '../api/neon.js';
import {
	PayloadTooLargeError,
	executionCtxShim,
	resolveDatabaseUrl,
	toWebRequest,
	writeResponseToNode,
} from '../api/index.js';

const MIME_TYPES: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'application/javascript; charset=utf-8',
	'.mjs': 'application/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.gif': 'image/gif',
	'.ico': 'image/x-icon',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.ttf': 'font/ttf',
	'.txt': 'text/plain; charset=utf-8',
	'.map': 'application/json; charset=utf-8',
};

function mimeTypeFor(filePath: string): string {
	return MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function cacheControlFor(filePath: string, staticRoot: string): string {
	const rel = path.relative(staticRoot, filePath).split(path.sep).join('/');
	if (rel === 'index.html') return 'no-cache';
	if (rel.startsWith('_app/immutable/')) return 'public, max-age=31536000, immutable';
	return 'public, max-age=3600';
}

interface CachedAsset {
	body: Uint8Array;
	contentType: string;
	cacheControl: string;
	etag: string;
	mtimeMs: number;
	size: number;
}

const MAX_CACHED_ASSET_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_ASSETS = 128;

async function statRegularFile(filePath: string): Promise<{ size: number; mtimeMs: number } | null> {
	try {
		const s = await fs.stat(filePath);
		return s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : null;
	} catch {
		return null;
	}
}

/**
 * Create a Cloudflare-ASSETS-compatible static file fetcher backed by disk
 * (`admin-ui/build` by default) with SPA fallback to `index.html`, ETag/304
 * support, and bounded in-memory caching for immutable/static assets.
 */
export function createStaticAssetsFetcher(staticDir: string): Env['ASSETS'] {
	const staticRoot = path.resolve(staticDir);
	const indexPath = path.join(staticRoot, 'index.html');
	const cache = new Map<string, CachedAsset>();

	return {
		async fetch(request: Request): Promise<Response> {
			const method = request.method.toUpperCase();
			if (method !== 'GET' && method !== 'HEAD') {
				return new Response('Method Not Allowed', { status: 405 });
			}

			let pathname: string;
			try {
				pathname = decodeURIComponent(new URL(request.url).pathname);
			} catch {
				return new Response('Bad Request', { status: 400 });
			}
			if (pathname.includes('\0')) {
				return new Response('Bad Request', { status: 400 });
			}

			const relPath = pathname.replace(/^\/+/, '');
			const candidate = path.resolve(staticRoot, relPath);
			if (candidate !== staticRoot && !candidate.startsWith(staticRoot + path.sep)) {
				return new Response('Forbidden', { status: 403 });
			}

			let target: string | null = null;
			let stat: { size: number; mtimeMs: number } | null = null;
			if (relPath && (stat = await statRegularFile(candidate))) {
				target = candidate;
			} else if (!relPath || !path.extname(relPath)) {
				// Directory index or SPA client route → serve index.html
				const dirIndex = path.join(candidate, 'index.html');
				if (relPath && dirIndex.startsWith(staticRoot + path.sep) && (stat = await statRegularFile(dirIndex))) {
					target = dirIndex;
				} else if ((stat = await statRegularFile(indexPath))) {
					target = indexPath;
				}
			}

			if (!target || !stat) {
				return new Response('Not Found', { status: 404 });
			}

			const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
			const contentType = mimeTypeFor(target);
			const cacheControl = cacheControlFor(target, staticRoot);
			const headers = new Headers({
				'content-type': contentType,
				'cache-control': cacheControl,
				'etag': etag,
				'content-length': String(stat.size),
			});

			const ifNoneMatch = request.headers.get('if-none-match');
			if (ifNoneMatch && ifNoneMatch.trim() === etag) {
				return new Response(null, { status: 304, headers });
			}
			if (method === 'HEAD') {
				return new Response(null, { status: 200, headers });
			}

			const cached = cache.get(target);
			if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
				return new Response(cached.body, { status: 200, headers });
			}

			const body = await fs.readFile(target);
			if (stat.size <= MAX_CACHED_ASSET_BYTES) {
				if (cache.size >= MAX_CACHED_ASSETS) {
					const oldestKey = cache.keys().next().value;
					if (oldestKey !== undefined) cache.delete(oldestKey);
				}
				cache.set(target, { body, contentType, cacheControl, etag, mtimeMs: stat.mtimeMs, size: stat.size });
			}
			return new Response(body, { status: 200, headers });
		},
	};
}

/** Build the runtime `Env` from Cloud Run environment variables. */
export function buildCloudRunEnv(
	processEnv: Record<string, string | undefined>,
	staticDir = processEnv.STATIC_DIR || path.resolve(process.cwd(), 'admin-ui/build'),
): Env {
	const DATABASE_URL = resolveDatabaseUrl(processEnv);
	if (!DATABASE_URL) {
		throw new Error(
			'No Postgres/Neon connection string configured. Set `PGURL` (or `DATABASE_URL` / `POSTGRES_URL`) ' +
				'or libpq vars `PGHOST`/`PGDATABASE`/`PGUSER`/`PGPASSWORD`.',
		);
	}

	return {
		DB: new NeonDBClient(DATABASE_URL),
		ASSETS: createStaticAssetsFetcher(staticDir),
		ENCRYPTION_KEY: processEnv.ENCRYPTION_KEY || undefined,
		OPENAI_API_KEY: processEnv.OPENAI_API_KEY || undefined,
		VEGA_GOOGLE_TOOL_MODE: processEnv.VEGA_GOOGLE_TOOL_MODE || undefined,
		UPSTREAM_CONNECT_TIMEOUT_MS: processEnv.UPSTREAM_CONNECT_TIMEOUT_MS || undefined,
		UPSTREAM_IDLE_TIMEOUT_MS: processEnv.UPSTREAM_IDLE_TIMEOUT_MS || undefined,
		UPSTREAM_NONSTREAM_TIMEOUT_MS: processEnv.UPSTREAM_NONSTREAM_TIMEOUT_MS || undefined,
		DATABASE_PROVIDER: 'neon',
		DATABASE: 'postgres',
		DATABASE_URL,
		DEPLOYMENT_PLATFORM: processEnv.DEPLOYMENT_PLATFORM || 'cloudrun',
	};
}

function resolvePort(rawPort: string | undefined): number {
	const port = Number(rawPort || '8080');
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`Invalid PORT value: ${rawPort}`);
	}
	return port;
}

/** Start the Cloud Run HTTP server on `0.0.0.0:$PORT`. */
export function startServer(): http.Server {
	const processEnv = process.env as Record<string, string | undefined>;
	const runtimeEnv = buildCloudRunEnv(processEnv);
	const port = resolvePort(processEnv.PORT);

	const server = http.createServer(async (req, res) => {
		try {
			await prepareRuntime(runtimeEnv);
			const request = await toWebRequest(req, res);
			const response = await app.fetch(request, runtimeEnv, executionCtxShim as never);
			await writeResponseToNode(res, response);
		} catch (err) {
			const status = err instanceof PayloadTooLargeError ? 413 : 500;
			console.error('Cloud Run handler error:', err);
			if (!res.headersSent) {
				const message = status === 413 ? (err as Error).message : 'Internal server error';
				const body = JSON.stringify({ error: { message, type: status === 413 ? 'invalid_request_error' : 'server_error' } });
				res.statusCode = status;
				res.setHeader('content-type', 'application/json');
				if (!res.writableEnded) res.end(body);
			} else if (!res.writableEnded) {
				// Headers already sent (e.g. mid-SSE stream): never inject raw JSON into stream
				res.end();
			}
		}
	});

	// Cloud Run allows long-running SSE requests (up to service --timeout).
	server.requestTimeout = 0;
	server.headersTimeout = 60_000;

	server.listen(port, '0.0.0.0', () => {
		console.log(`Vega API listening on http://0.0.0.0:${port}`);
		// Warm up DB schema & circuit-breaker config asynchronously without delaying port readiness.
		prepareRuntime(runtimeEnv).catch((err) => {
			console.error('Warmup prepareRuntime error:', err);
		});
	});

	let shuttingDown = false;
	const shutdown = (signal: string) => {
		if (shuttingDown) return;
		shuttingDown = true;
		console.log(`Received ${signal}, shutting down gracefully...`);
		// Force exit after 10s so long-lived SSE streams don't block Cloud Run SIGKILL window.
		const forceTimer = setTimeout(() => process.exit(0), 10_000);
		forceTimer.unref?.();
		server.close(() => {
			clearTimeout(forceTimer);
			process.exit(0);
		});
		server.closeIdleConnections?.();
	};
	process.on('SIGTERM', () => shutdown('SIGTERM'));
	process.on('SIGINT', () => shutdown('SIGINT'));

	return server;
}

function isMainModule(): boolean {
	if (typeof process === 'undefined' || !process.argv[1]) return false;
	return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMainModule() && process.env.CLOUDRUN_NO_AUTOSTART !== '1') {
	startServer();
}
