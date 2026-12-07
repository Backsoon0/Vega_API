// src/routes/admin/auth.ts
// Admin auth routes: login (PBKDF2 + legacy SHA-256 auto-upgrade), setup, check,
// change-password, fail2ban-config, settings

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env } from '../../types.js';
import { hashAdminPassword, verifyAdminPassword, issueAdminToken } from '../../crypto.js';
import {
	getAdminPasswordHash,
	setAdminPassword,
	getFailoverEnabled,
	setFailoverEnabled,
	getCircuitBreakerConfig,
	setCircuitBreakerConfig,
	getLogRetentionLimit,
	setLogRetentionLimit,
} from '../../config.js';
import { updateConfig as updateCBConfig } from '../../circuit-breaker.js';
import { pruneCallLogs } from '../../usage.js';
import { rateLimitLogin, recordLoginFailure, resetLoginRate, getRateLimitConfig, type RateLimitVars } from '../../rate-limit.js';
import { requireAdminAuth } from '../../middleware/auth.js';
import { getRuntimeStatus } from '../../runtime.js';

export const adminAuthRoutes = new Hono<{ Bindings: Env; Variables: RateLimitVars }>();

async function parseJsonObject(c: Context<any>): Promise<Record<string, unknown> | null> {
	const body = await c.req.json().catch(() => null);
	if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
	return body as Record<string, unknown>;
}

// POST /admin/auth — Login (rate-limited, smooth migration from legacy SHA-256 → PBKDF2)
adminAuthRoutes.post('/auth', rateLimitLogin, async (c: Context<{ Bindings: Env; Variables: RateLimitVars }>) => {
	const body = await parseJsonObject(c);
	if (!body) return c.json({ error: 'Invalid JSON' }, 400);
	const password = typeof body.password === 'string' ? body.password : '';
	if (!password) return c.json({ error: 'Password is required' }, 400);

	const storedHash = await getAdminPasswordHash(c.env);

	// First login sets the password
	if (!storedHash) {
		if (password.length < 6) {
			return c.json({ error: 'Password must be at least 6 characters' }, 400);
		}
		const hash = await hashAdminPassword(password);
		await setAdminPassword(c.env, hash);
		const token = await issueAdminToken(c.env, hash);
		return c.json({ ok: true, token, message: 'Password set successfully' });
	}

	const check = await verifyAdminPassword(password, storedHash);
	if (!check.valid) {
		return recordLoginFailure(c);
	}

	let activeHash = storedHash;
	if (check.needsUpgrade) {
		// Smooth migration: transparently upgrade legacy unsalted SHA-256 → PBKDF2.
		activeHash = await hashAdminPassword(password);
		await setAdminPassword(c.env, activeHash);
	}

	await resetLoginRate(c);
	const token = await issueAdminToken(c.env, activeHash);
	return c.json({ ok: true, token });
});

// POST /admin/setup — Initial password setup (no auth required)
adminAuthRoutes.post('/setup', async (c: Context<{ Bindings: Env; Variables: RateLimitVars }>) => {
	const storedHash = await getAdminPasswordHash(c.env);
	if (storedHash) return c.json({ error: 'Password already set' }, 400);

	const body = await parseJsonObject(c);
	if (!body) return c.json({ error: 'Invalid JSON' }, 400);
	const password = typeof body.password === 'string' ? body.password : '';
	if (password.length < 6) {
		return c.json({ error: 'Password must be at least 6 characters' }, 400);
	}

	const hash = await hashAdminPassword(password);
	await setAdminPassword(c.env, hash);
	const token = await issueAdminToken(c.env, hash);
	return c.json({ ok: true, token, message: 'Admin password set' });
});

// GET /admin/check — Auth status check
adminAuthRoutes.get('/check', async (c: Context<{ Bindings: Env; Variables: RateLimitVars }>) => {
	if (await requireAdminAuth(c)) return c.json({ authenticated: true });
	return c.json({ error: 'Unauthorized' }, 401);
});

// GET /admin/fail2ban-config — Rate limit configuration
adminAuthRoutes.get('/fail2ban-config', (c: Context<{ Bindings: Env; Variables: RateLimitVars }>) => {
	return c.json(getRateLimitConfig());
});

// POST /admin/change-password — Change admin password (requires auth, rate-limited)
adminAuthRoutes.post('/change-password', rateLimitLogin, async (c: Context<{ Bindings: Env; Variables: RateLimitVars }>) => {
	const body = await parseJsonObject(c);
	if (!body) return c.json({ error: 'Invalid JSON' }, 400);
	const current = typeof body.currentPassword === 'string' ? body.currentPassword : '';
	const newPass = typeof body.newPassword === 'string' ? body.newPassword : '';
	if (!current || !newPass) {
		return c.json({ error: 'currentPassword and newPassword are required' }, 400);
	}
	if (newPass.length < 6) {
		return c.json({ error: 'New password must be at least 6 characters' }, 400);
	}
	const storedHash = await getAdminPasswordHash(c.env);
	const check = storedHash ? await verifyAdminPassword(current, storedHash) : { valid: false, needsUpgrade: false };
	if (!check.valid) {
		// Return 400 (NOT 401!) so the admin UI does not treat a mistyped current
		// password as an expired session and log the user out.
		return c.json({ error: '当前密码不正确' }, 400);
	}
	const newHash = await hashAdminPassword(newPass);
	await setAdminPassword(c.env, newHash);
	await resetLoginRate(c);
	const token = await issueAdminToken(c.env, newHash);
	return c.json({ ok: true, token, message: 'Password changed' });
});

// GET /admin/settings — Get all settings
adminAuthRoutes.get('/settings', async (c: Context<{ Bindings: Env; Variables: RateLimitVars }>) => {
	const failoverEnabled = await getFailoverEnabled(c.env);
	const cbConfig = await getCircuitBreakerConfig(c.env);
	const logRetentionLimit = await getLogRetentionLimit(c.env);
	const runtime = getRuntimeStatus(c.env);
	return c.json({
		failoverEnabled,
		circuitBreakerThreshold: cbConfig.threshold,
		circuitBreakerCooldownSeconds: Math.round(cbConfig.cooldownMs / 1000),
		logRetentionLimit,
		// Runtime/deployment info for the control panel display
		platform: runtime.platform,
		database: runtime.database,
		databaseHost: runtime.databaseHost,
		deploymentModel: runtime.deploymentModel,
		nodeVersion: runtime.nodeVersion ?? null,
	});
});

// PUT /admin/settings — Update settings
adminAuthRoutes.put('/settings', async (c: Context<{ Bindings: Env; Variables: RateLimitVars }>) => {
	const body = await parseJsonObject(c);
	if (!body) return c.json({ error: 'Invalid JSON' }, 400);

	if (typeof body.failoverEnabled === 'boolean') {
		await setFailoverEnabled(c.env, body.failoverEnabled);
	}
	if (
		(typeof body.circuitBreakerThreshold === 'number' && Number.isFinite(body.circuitBreakerThreshold)) ||
		(typeof body.circuitBreakerCooldownSeconds === 'number' && Number.isFinite(body.circuitBreakerCooldownSeconds))
	) {
		const current = await getCircuitBreakerConfig(c.env);
		const rawThreshold =
			typeof body.circuitBreakerThreshold === 'number' && Number.isFinite(body.circuitBreakerThreshold)
				? body.circuitBreakerThreshold
				: current.threshold;
		const rawCooldown =
			typeof body.circuitBreakerCooldownSeconds === 'number' && Number.isFinite(body.circuitBreakerCooldownSeconds)
				? body.circuitBreakerCooldownSeconds
				: Math.round(current.cooldownMs / 1000);
		const saved = await setCircuitBreakerConfig(c.env, rawThreshold, rawCooldown);
		// Sync in-memory copy immediately with the clamped integer values
		updateCBConfig({ threshold: saved.threshold, cooldownMs: saved.cooldownSeconds * 1000 });
	}
	if (typeof body.logRetentionLimit === 'number' && Number.isFinite(body.logRetentionLimit)) {
		const limit = await setLogRetentionLimit(c.env, body.logRetentionLimit);
		// Apply the new limit immediately instead of waiting for the probabilistic cleanup
		await pruneCallLogs(c.env, limit);
	}
	return c.json({ ok: true, message: '设置已保存' });
});
