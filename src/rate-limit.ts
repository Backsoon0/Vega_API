// src/rate-limit.ts
// DB-backed rate limiter for admin login (D1 + Neon Postgres compatible)
// 5 attempts per 5-minute window → 15-minute ban
// Uses atomic ON CONFLICT DO UPDATE to avoid TOCTOU races on concurrent login bursts.

import type { Context, Next } from 'hono';
import type { Env } from './types.js';
import { getClientIp } from './request-util.js';

const MAX_ATTEMPTS = 5;
const WINDOW_SECONDS = 300;       // 5 minutes
const BAN_DURATION_SECONDS = 900;  // 15 minutes

interface RateEntry {
	attempts: number;
	reset_at: number;
	banned_until: number;
}

/** Hono `Variables` carried on the request context during login rate limiting. */
export interface RateLimitVars {
	rateEntry: RateEntry;
	rateKey: string;
}

export async function rateLimitLogin(c: Context<{ Bindings: Env; Variables: RateLimitVars }>, next: Next) {
	const ip = getClientIp(c);
	const key = `login:${ip}`;
	const now = Math.floor(Date.now() / 1000);

	const row = await c.env.DB
		.prepare('SELECT attempts, reset_at, banned_until FROM rate_limits WHERE key = ?')
		.bind(key)
		.first<{ attempts: number; reset_at: number; banned_until: number }>();

	let entry: RateEntry = row
		? { attempts: Number(row.attempts) || 0, reset_at: Number(row.reset_at) || 0, banned_until: Number(row.banned_until) || 0 }
		: { attempts: 0, reset_at: now + WINDOW_SECONDS, banned_until: 0 };

	// Check if currently banned
	if (entry.banned_until && now < entry.banned_until) {
		const remaining = Math.ceil((entry.banned_until - now) / 60);
		return c.json(
			{
				error: `Too many attempts. Try again in ${remaining} minute(s).`,
				banned: true,
				remainingSeconds: entry.banned_until - now,
			},
			429,
		);
	}

	// Reset window if expired
	if (now > entry.reset_at) {
		entry = { attempts: 0, reset_at: now + WINDOW_SECONDS, banned_until: 0 };
	}

	c.set('rateEntry', entry);
	c.set('rateKey', key);

	await next();
}

export async function recordLoginFailure(c: Context<{ Bindings: Env; Variables: RateLimitVars }>) {
	const key = (c.get('rateKey') as string) || `login:${getClientIp(c)}`;
	const now = Math.floor(Date.now() / 1000);
	const nextResetAt = now + WINDOW_SECONDS;
	const nextBannedUntil = now + BAN_DURATION_SECONDS;

	// Atomic upsert: resets attempts if window expired, otherwise increments in DB
	// so concurrent brute-force requests cannot overwrite each other's counter.
	await c.env.DB
		.prepare(
			`INSERT INTO rate_limits (key, attempts, reset_at, banned_until)
			 VALUES (?, 1, ?, 0)
			 ON CONFLICT(key) DO UPDATE SET
			   attempts = CASE WHEN rate_limits.reset_at < ? THEN 1 ELSE rate_limits.attempts + 1 END,
			   reset_at = CASE WHEN rate_limits.reset_at < ? THEN ? ELSE rate_limits.reset_at END,
			   banned_until = CASE
			     WHEN (CASE WHEN rate_limits.reset_at < ? THEN 1 ELSE rate_limits.attempts + 1 END) >= ?
			     THEN ?
			     ELSE CASE WHEN rate_limits.reset_at < ? THEN 0 ELSE rate_limits.banned_until END
			   END`,
		)
		.bind(
			key,
			nextResetAt,
			now,
			now,
			nextResetAt,
			now,
			MAX_ATTEMPTS,
			nextBannedUntil,
			now,
		)
		.run();

	// Read back authoritative counter from DB
	const updated = await c.env.DB
		.prepare('SELECT attempts, reset_at, banned_until FROM rate_limits WHERE key = ?')
		.bind(key)
		.first<{ attempts: number; reset_at: number; banned_until: number }>();

	const attempts = Number(updated?.attempts) || 1;
	const bannedUntil = Number(updated?.banned_until) || 0;

	// Probabilistic cleanup of expired rows so rate_limits cannot grow unbounded
	if (Math.random() < 0.05) {
		await c.env.DB
			.prepare('DELETE FROM rate_limits WHERE reset_at < ? AND banned_until < ?')
			.bind(now, now)
			.run()
			.catch(() => {});
	}

	if (bannedUntil && now < bannedUntil) {
		const remainingSeconds = Math.max(0, bannedUntil - now);
		const remainingMinutes = Math.max(1, Math.ceil(remainingSeconds / 60));
		return c.json(
			{
				error: `Too many attempts. Try again in ${remainingMinutes} minute(s).`,
				banned: true,
				remainingSeconds,
			},
			429,
		);
	}

	const remaining = Math.max(0, MAX_ATTEMPTS - attempts);
	return c.json(
		{ error: `Invalid password. ${remaining} attempt(s) remaining.`, remaining },
		401,
	);
}

export async function resetLoginRate(c: Context<{ Bindings: Env; Variables: RateLimitVars }>) {
	const key = c.get('rateKey') as string;
	if (key) {
		await c.env.DB
			.prepare('DELETE FROM rate_limits WHERE key = ?')
			.bind(key)
			.run();
	}
}

export function getRateLimitConfig() {
	return {
		maxAttempts: MAX_ATTEMPTS,
		banDurationSeconds: BAN_DURATION_SECONDS,
		windowSeconds: WINDOW_SECONDS,
	};
}
