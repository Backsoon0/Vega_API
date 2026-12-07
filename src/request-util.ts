// src/request-util.ts
// Portable request helpers shared by Cloudflare Workers, Vercel, and Cloud Run.

import type { Context } from 'hono';
import { detectPlatform } from './runtime.js';
import type { Env } from './types.js';

/**
 * Combine two AbortSignals — the result aborts when either input fires.
 * Uses AbortSignal.any when available (Workers compat date ≥ 2024).
 */
export function anySignal(a: AbortSignal, b?: AbortSignal): AbortSignal {
	if (!b) return a;
	return AbortSignal.any([a, b]);
}

/**
 * Resolve the client IP safely per deployment platform to prevent rate-limit
 * bypass via client-spoofed proxy headers:
 *   - Cloudflare Workers: `CF-Connecting-IP` (set/overwritten by CF edge)
 *   - Vercel: `x-vercel-forwarded-for` (rightmost) / `x-real-ip` / `x-forwarded-for` (rightmost)
 *   - Cloud Run: GCP Load Balancer appends the verified client IP to `x-forwarded-for`
 *     (rightmost entry), never trusting an unverified `CF-Connecting-IP` header.
 * Falls back to "unknown".
 */
export function getClientIp(c: Context<{ Bindings: Env }> | Context<any>): string {
	const platform = c.env ? detectPlatform(c.env as Env) : 'cloudflare';

	if (platform === 'cloudflare') {
		const cfIp = c.req.header('CF-Connecting-IP')?.trim();
		if (cfIp) return cfIp;
	}

	if (platform === 'vercel') {
		const vercelFwd = c.req.header('x-vercel-forwarded-for');
		if (vercelFwd) {
			const parts = vercelFwd.split(',').map((s) => s.trim()).filter(Boolean);
			if (parts.length > 0) return parts[parts.length - 1];
		}
		const realIp = c.req.header('x-real-ip')?.trim();
		if (realIp) return realIp;
	}

	// On Cloud Run (and as fallback on Vercel/Workers), the load balancer appends
	// the real client IP at the end of X-Forwarded-For, while the leftmost value
	// is client-spoofable.
	const fwd = c.req.header('x-forwarded-for');
	if (fwd) {
		const parts = fwd.split(',').map((s) => s.trim()).filter(Boolean);
		if (parts.length > 0) return parts[parts.length - 1];
	}

	const realIp = c.req.header('x-real-ip')?.trim();
	if (realIp) return realIp;

	return 'unknown';
}
