// src/config.ts
// D1-based configuration CRUD for providers, admin password, client API key

import type { Env, Provider, ProviderRow, ApiKeyInfo, ApiKeyQuota } from './types.js';
import { encrypt, decrypt, hashKey } from './crypto.js';

// ---- Config table helpers ----

export async function getConfig(env: Env, key: string): Promise<string | null> {
  const row = await env.DB
    .prepare('SELECT value FROM config WHERE key = ?')
    .bind(key)
    .first<{ value: string }>();
  return row?.value ?? null;
}

// ---- Hot-key TTL cache (per isolate) ----
//
// Read-through cache for config keys read on EVERY client request
// (client_api_key, failover_enabled). D1 reads are I/O (free-tier CPU doesn't
// count them), but they still cost latency, D1 daily row-read quota, and an
// AES-GCM decrypt per call for encrypted values.
//
// Semantics: writes through setConfig/deleteConfig invalidate the affected key
// on THIS isolate immediately; other isolates converge within the TTL (the same
// stale window the router's providers cache already accepts). `config_version`
// is deliberately NOT cached here — it is the cross-isolate invalidation signal
// for the router caches and must stay fresh.

interface ConfigCacheEntry {
  value: string | null;
  expiresAt: number;
}

const configCache = new Map<string, ConfigCacheEntry>();
/** bumped on every write, so a read that raced a write never caches stale data */
let configWriteGen = 0;
/** in-flight reads, so concurrent cold requests don't stampede D1 */
const configCachePromises = new Map<string, Promise<string | null>>();

/** Test/admin hook: drop every cached config value (mirrors invalidateCaches). */
export function invalidateConfigCache(): void {
  configCache.clear();
  configWriteGen++;
  configCachePromises.clear();
}

async function getConfigCached(env: Env, key: string, ttlMs: number): Promise<string | null> {
  const now = Date.now();
  const hit = configCache.get(key);
  if (hit && now < hit.expiresAt) return hit.value;

  let read = configCachePromises.get(key);
  if (!read) {
    read = getConfig(env, key).finally(() => configCachePromises.delete(key));
    configCachePromises.set(key, read);
  }
  const genBeforeRead = configWriteGen;
  const value = await read;
  // Cache only if no write invalidated this key while we were reading. The
  // check + set below is synchronous, so no write can slip in between.
  if (genBeforeRead === configWriteGen) {
    configCache.set(key, { value, expiresAt: Date.now() + ttlMs });
  }
  return value;
}

async function setConfig(env: Env, key: string, value: string): Promise<void> {
  await env.DB
    .prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)')
    .bind(key, value)
    .run();
  configCache.delete(key);
  configWriteGen++;
}

async function deleteConfig(env: Env, key: string): Promise<void> {
  await env.DB
    .prepare('DELETE FROM config WHERE key = ?')
    .bind(key)
    .run();
  configCache.delete(key);
  configWriteGen++;
}

// ---- Config version (for cache invalidation) ----

export async function getConfigVersion(env: Env): Promise<number> {
  const raw = await getConfig(env, 'config_version');
  return raw ? parseInt(raw, 10) : 0;
}

async function bumpConfigVersion(env: Env): Promise<void> {
  const current = await getConfigVersion(env);
  await setConfig(env, 'config_version', String(current + 1));
}

// ---- Providers ----

/** Parse a JSON string array field safely, returning [] on malformed input. */
function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function rowToProvider(row: ProviderRow, decryptedConfig: Record<string, string>): Provider {
  let hiddenModels: string[] = [];
  try {
    hiddenModels = JSON.parse(row.hidden_models || '[]');
    if (!Array.isArray(hiddenModels)) hiddenModels = [];
  } catch {
    hiddenModels = [];
  }
  return {
    id: row.id,
    type: row.type as Provider['type'],
    name: row.name,
    enabled: row.enabled === 1,
    config: decryptedConfig,
    models: JSON.parse(row.models || '[]'),
    weight: row.weight,
    hiddenModels,
  };
}

/** Mask encrypted values in config object — replaces "enc:..." with "***encrypted***". */
function maskSensitiveConfig(config: Record<string, string>): Record<string, string> {
  const masked: Record<string, string> = { ...config };
  for (const [key, val] of Object.entries(masked)) {
    if (typeof val === 'string' && val.startsWith('enc:')) {
      masked[key] = '***encrypted***';
    }
  }
  return masked;
}

export async function listProviders(env: Env): Promise<Provider[]> {
  const rows = await env.DB
    .prepare('SELECT * FROM providers ORDER BY id')
    .all<ProviderRow>();
  if (!rows.results?.length) return [];

  const providers: Provider[] = [];
  for (const row of rows.results) {
    const config = JSON.parse(row.config || '{}');
    for (const [key, val] of Object.entries(config)) {
      if (typeof val === 'string' && val.startsWith('enc:')) {
        config[key] = await decrypt(env, val as string);
      }
    }
    providers.push(rowToProvider(row, config));
  }
  return providers;
}

export async function listProvidersMasked(env: Env): Promise<Provider[]> {
  const rows = await env.DB
    .prepare('SELECT * FROM providers ORDER BY id')
    .all<ProviderRow>();
  if (!rows.results?.length) return [];

  return rows.results.map(row => {
    const config = JSON.parse(row.config || '{}');
    return rowToProvider(row, maskSensitiveConfig(config));
  });
}

export async function getProvider(env: Env, id: string): Promise<Provider | null> {
  const row = await env.DB
    .prepare('SELECT * FROM providers WHERE id = ?')
    .bind(id)
    .first<ProviderRow>();
  if (!row) return null;

  const config: Record<string, string> = JSON.parse(row.config || '{}');
  for (const [key, val] of Object.entries(config)) {
    if (typeof val === 'string' && val.startsWith('enc:')) {
      config[key] = await decrypt(env, val as string);
    }
  }
  return rowToProvider(row, config);
}

/** Get a single provider with sensitive fields masked (for admin API). */
export async function getProviderMasked(env: Env, id: string): Promise<Provider | null> {
  const row = await env.DB
    .prepare('SELECT * FROM providers WHERE id = ?')
    .bind(id)
    .first<ProviderRow>();
  if (!row) return null;

  const config = JSON.parse(row.config || '{}');
  return rowToProvider(row, maskSensitiveConfig(config));
}

async function getProviderRaw(env: Env, id: string): Promise<ProviderRow | null> {
  return env.DB
    .prepare('SELECT * FROM providers WHERE id = ?')
    .bind(id)
    .first<ProviderRow>();
}

export async function saveProvider(
  env: Env,
  provider: Partial<Provider> & { id: string }
): Promise<Provider> {
  const { id, type, name, enabled, config = {}, models, weight, hiddenModels } = provider;

  if (!id) {
    throw new Error('Provider must have id');
  }

  const existing = await getProviderRaw(env, id);
  const existingConfig: Record<string, string> = existing
    ? JSON.parse(existing.config || '{}')
    : {};
  const existingModels: string[] = existing
    ? JSON.parse(existing.models || '[]')
    : [];
  const existingHidden: string[] = existing ? safeParseStringArray(existing.hidden_models) : [];

  // Resolve final values: use existing row values as defaults for omitted fields
  const finalType = type ?? (existing ? existing.type : undefined);
  const finalName = name ?? (existing ? existing.name : undefined);
  if (!finalType || !finalName) {
    throw new Error('Provider must have id, type, and name');
  }

  const VALID_TYPES = ['vertex_ai', 'google_ai_studio', 'openai', 'anthropic'];
  if (!VALID_TYPES.includes(finalType)) {
    throw new Error(`Invalid provider type: ${finalType}`);
  }

  // Merge config: start with existing non-sensitive fields, overlay new values.
  // Sensitive fields (apiKey/privateKey) are handled separately below.
  const encryptedConfig: Record<string, string> = { ...existingConfig, ...config };
  const sensitiveKeys = ['apiKey', 'privateKey'];

  for (const key of sensitiveKeys) {
    const newVal = config[key];
    if (newVal === undefined) {
      // Field not provided in update — keep existing encrypted value (already in encryptedConfig from spread)
      continue;
    }
    if (!newVal || newVal === '***encrypted***' || newVal.trim() === '') {
      if (existingConfig[key]) {
        encryptedConfig[key] = existingConfig[key];
      } else {
        delete encryptedConfig[key];
      }
    } else if (!newVal.startsWith('enc:')) {
      encryptedConfig[key] = await encrypt(env, newVal);
    }
  }

  // Resolve enabled/weight/models with existing-row fallbacks
  const enabledInt = enabled === undefined
    ? (existing ? existing.enabled : 1)
    : (enabled !== false ? 1 : 0);
  const finalWeight = weight === undefined
    ? (existing ? existing.weight : 1)
    : weight;
  const finalModels = models === undefined
    ? existingModels
    : models;
  const finalHiddenModels = hiddenModels === undefined
    ? existingHidden
    : (Array.isArray(hiddenModels) ? hiddenModels : []);

  await env.DB
    .prepare(
      `INSERT OR REPLACE INTO providers (id, type, name, enabled, config, models, weight, hidden_models)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, finalType, finalName, enabledInt, JSON.stringify(encryptedConfig), JSON.stringify(finalModels), finalWeight, JSON.stringify(finalHiddenModels))
    .run();

  await bumpConfigVersion(env);
  return {
    id, type: finalType as Provider['type'], name: finalName,
    enabled: enabledInt === 1, config: maskSensitiveConfig(encryptedConfig), models: finalModels, weight: finalWeight,
    hiddenModels: finalHiddenModels,
  };
}

export async function deleteProvider(env: Env, id: string): Promise<void> {
  await env.DB
    .prepare('DELETE FROM providers WHERE id = ?')
    .bind(id)
    .run();
  await bumpConfigVersion(env);
}

// ---- Admin password ----

export async function getAdminPasswordHash(env: Env): Promise<string | null> {
  return getConfig(env, 'admin_password');
}

export async function setAdminPassword(env: Env, hash: string): Promise<void> {
  await setConfig(env, 'admin_password', hash);
}

// ---- Client API Key ----

/** TTL for hot config keys — same staleness window the auth key cache accepts. */
const HOT_KEY_TTL_MS = 60_000;

/**
 * Client API key (legacy single key). Read on EVERY request by the auth
 * middleware, so the D1 read AND the AES-GCM decrypt are cached per isolate.
 * Writes via setClientApiKey invalidate immediately (same isolate).
 */
export async function getClientApiKey(env: Env): Promise<string | null> {
  const cached = configCache.get('__decrypted_client_api_key__');
  if (cached && Date.now() < cached.expiresAt) return cached.value;

  const raw = await getConfigCached(env, 'client_api_key', HOT_KEY_TTL_MS);
  if (!raw) return null;
  const decrypted = await decrypt(env, raw);
  configCache.set('__decrypted_client_api_key__', { value: decrypted, expiresAt: Date.now() + HOT_KEY_TTL_MS });
  return decrypted;
}

export async function setClientApiKey(env: Env, key: string | null): Promise<void> {
	configCache.delete('__decrypted_client_api_key__');
	if (!key) {
		await deleteConfig(env, 'client_api_key');
	} else {
		const encrypted = await encrypt(env, key);
		await setConfig(env, 'client_api_key', encrypted);
	}
}

// ---- API Keys (multi-key) ----

/** ISO date (`YYYY-MM-DD`, UTC) where the current quota period starts. */
function quotaPeriodStart(period: 'day' | 'month'): string {
	const now = new Date();
	if (period === 'month') {
		return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
	}
	return now.toISOString().slice(0, 10);
}

/**
 * Current-period usage for one key name, from `key_usage_daily`.
 * Same lookup the auth middleware uses for quota enforcement, so counts agree.
 */
export async function getKeyUsageByName(
	env: Env,
	name: string,
	period: 'day' | 'month',
): Promise<{ calls: number; tokens: number }> {
	try {
		const from = quotaPeriodStart(period);
		const row = await env.DB
			.prepare(
				'SELECT SUM(calls) as calls, SUM(prompt_tokens) as prompt_tokens, SUM(completion_tokens) as completion_tokens FROM key_usage_daily WHERE key_name = ? AND date >= ?',
			)
			.bind(name, from)
			.first<{ calls: number | null; prompt_tokens: number | null; completion_tokens: number | null }>();
		const calls = Number(row?.calls) || 0;
		const tokens = (Number(row?.prompt_tokens) || 0) + (Number(row?.completion_tokens) || 0);
		return { calls, tokens };
	} catch {
		return { calls: 0, tokens: 0 };
	}
}

function normalizePeriod(p: string | null | undefined): 'day' | 'month' {
	return p === 'month' ? 'month' : 'day';
}

async function rowToApiKeyInfo(
	env: Env,
	row: { id: number; name: string; created_at: string; last_used_at: string | null; quota_calls: number | null; quota_tokens: number | null; quota_period: string | null },
): Promise<ApiKeyInfo> {
	const period = normalizePeriod(row.quota_period);
	const usage = await getKeyUsageByName(env, row.name, period);
	return {
		id: row.id,
		name: row.name,
		createdAt: row.created_at,
		lastUsedAt: row.last_used_at,
		quotaCalls: row.quota_calls ?? null,
		quotaTokens: row.quota_tokens ?? null,
		quotaPeriod: period,
		usageCalls: usage.calls,
		usageTokens: usage.tokens,
	};
}

const API_KEY_INFO_COLS =
	'id, name, created_at, last_used_at, quota_calls, quota_tokens, quota_period';

type ApiKeyRow = {
	id: number;
	name: string;
	created_at: string;
	last_used_at: string | null;
	quota_calls: number | null;
	quota_tokens: number | null;
	quota_period: string | null;
};

export async function listApiKeys(env: Env): Promise<ApiKeyInfo[]> {
	const rows = await env.DB
		.prepare(`SELECT ${API_KEY_INFO_COLS} FROM api_keys ORDER BY id`)
		.all<ApiKeyRow>();
	const out: ApiKeyInfo[] = [];
	for (const r of rows.results || []) {
		out.push(await rowToApiKeyInfo(env, r));
	}
	return out;
}

export async function createApiKey(
	env: Env,
	name: string,
	key: string,
	quota?: Partial<ApiKeyQuota>,
): Promise<ApiKeyInfo> {
	const hash = await hashKey(key);
	const encrypted = await encrypt(env, key);
	const now = new Date().toISOString();
	await env.DB
		.prepare(
			'INSERT INTO api_keys (name, key_hash, encrypted_key, created_at, quota_calls, quota_tokens, quota_period) VALUES (?, ?, ?, ?, ?, ?, ?)',
		)
		.bind(
			name,
			hash,
			encrypted,
			now,
			quota?.quotaCalls ?? null,
			quota?.quotaTokens ?? null,
			quota?.quotaPeriod || 'day',
		)
		.run();
	const row = await env.DB
		.prepare(`SELECT ${API_KEY_INFO_COLS} FROM api_keys WHERE key_hash = ?`)
		.bind(hash)
		.first<ApiKeyRow>();
	if (!row) throw new Error('Failed to read back created API key');
	return await rowToApiKeyInfo(env, row);
}

export async function deleteApiKey(env: Env, id: number): Promise<boolean> {
	const result = await env.DB
		.prepare('DELETE FROM api_keys WHERE id = ?')
		.bind(id)
		.run();
	return result.meta.changes > 0;
}

export async function renameApiKey(env: Env, id: number, name: string): Promise<boolean> {
	const result = await env.DB
		.prepare('UPDATE api_keys SET name = ? WHERE id = ?')
		.bind(name, id)
		.run();
	return result.meta.changes > 0;
}

/**
 * Update the quota of a named key. `undefined` fields are written as NULL
 * (unlimited) — the admin panel always sends the full {quotaCalls, quotaTokens,
 * quotaPeriod} triple. Throws nothing; returns false when the key doesn't exist.
 */
export async function updateApiKeyQuota(
	env: Env,
	id: number,
	quota: Partial<ApiKeyQuota>,
): Promise<boolean> {
	const result = await env.DB
		.prepare('UPDATE api_keys SET quota_calls = ?, quota_tokens = ?, quota_period = ? WHERE id = ?')
		.bind(
			quota.quotaCalls === undefined ? null : quota.quotaCalls,
			quota.quotaTokens === undefined ? null : quota.quotaTokens,
			quota.quotaPeriod || 'day',
			id,
		)
		.run();
	return result.meta.changes > 0;
}

/**
 * Migrate the legacy single key (config.client_api_key) into the api_keys table with a name.
 * Returns the new key info or null if no legacy key exists.
 */
export async function migrateLegacyApiKey(env: Env, name: string): Promise<ApiKeyInfo | null> {
	const legacyKey = await getClientApiKey(env);
	if (!legacyKey) return null;

	const hash = await hashKey(legacyKey);
	const encrypted = await encrypt(env, legacyKey);
	const now = new Date().toISOString();

	// Check if this key already exists in api_keys (by hash)
	const existing = await env.DB
		.prepare('SELECT id FROM api_keys WHERE key_hash = ?')
		.bind(hash)
		.first<{ id: number }>();
	if (existing) {
		// Key already migrated — just update the name and delete legacy
		await renameApiKey(env, existing.id, name);
		await setClientApiKey(env, null);
		return {
			id: existing.id,
			name,
			createdAt: now,
			lastUsedAt: null,
			quotaCalls: null,
			quotaTokens: null,
			quotaPeriod: 'day',
			usageCalls: 0,
			usageTokens: 0,
		};
	}

	await env.DB
		.prepare('INSERT INTO api_keys (name, key_hash, encrypted_key, created_at) VALUES (?, ?, ?, ?)')
		.bind(name, hash, encrypted, now)
		.run();

	// Delete the legacy key from config
	await setClientApiKey(env, null);

	const row = await env.DB
		.prepare(`SELECT ${API_KEY_INFO_COLS} FROM api_keys WHERE key_hash = ?`)
		.bind(hash)
		.first<ApiKeyRow>();
	if (!row) return null;
	return await rowToApiKeyInfo(env, row);
}

export async function updateApiKeyLastUsed(env: Env, keyHash: string): Promise<void> {
  const now = new Date().toISOString();
  await env.DB
    .prepare('UPDATE api_keys SET last_used_at = ? WHERE key_hash = ?')
    .bind(now, keyHash)
    .run();
}

/** Check if the api_keys table has any rows. Used by auth middleware to decide
 * whether to deny access when no key matched and no legacy key is configured.
 * Returns false on error (e.g., table not yet created) to avoid blocking auth. */
export async function hasAnyApiKeys(env: Env): Promise<boolean> {
  try {
    const row = await env.DB
      .prepare('SELECT 1 as c FROM api_keys LIMIT 1')
      .first<{ c: number }>();
    return !!row;
  } catch {
    return false;
  }
}

/**
 * Look up an API key by its hash, including quota config. Returns null when the
 * hash doesn't match. Also updates last_used_at on successful lookup.
 */
export async function findApiKeyNameByHash(
	env: Env,
	keyHash: string,
): Promise<{ id: number; name: string; quotaCalls: number | null; quotaTokens: number | null; quotaPeriod: 'day' | 'month' } | null> {
	const row = await env.DB
		.prepare('SELECT id, name, quota_calls, quota_tokens, quota_period FROM api_keys WHERE key_hash = ?')
		.bind(keyHash)
		.first<{ id: number; name: string; quota_calls: number | null; quota_tokens: number | null; quota_period: string | null }>();
	if (!row) return null;
	await updateApiKeyLastUsed(env, keyHash);
	return {
		id: row.id,
		name: row.name,
		quotaCalls: row.quota_calls ?? null,
		quotaTokens: row.quota_tokens ?? null,
		quotaPeriod: normalizePeriod(row.quota_period),
	};
}

// ---- Failover config ----

export async function getFailoverEnabled(env: Env): Promise<boolean> {
	const raw = await getConfigCached(env, 'failover_enabled', HOT_KEY_TTL_MS);
	if (raw === null) return true; // enabled by default
	return raw !== '0';
}

export async function setFailoverEnabled(env: Env, enabled: boolean): Promise<void> {
	await setConfig(env, 'failover_enabled', enabled ? '1' : '0');
}

// ---- Circuit breaker config ----

export async function getCircuitBreakerConfig(env: Env): Promise<{ threshold: number; cooldownMs: number }> {
	const thresholdRaw = await getConfig(env, 'circuit_breaker_threshold');
	const cooldownRaw = await getConfig(env, 'circuit_breaker_cooldown_seconds');
	return {
		threshold: thresholdRaw ? Math.max(1, parseInt(thresholdRaw, 10) || 5) : 5,
		cooldownMs: cooldownRaw ? Math.max(5000, (parseInt(cooldownRaw, 10) || 30) * 1000) : 30_000,
	};
}

export async function setCircuitBreakerConfig(env: Env, threshold: number, cooldownSeconds: number): Promise<void> {
	await setConfig(env, 'circuit_breaker_threshold', String(Math.max(1, threshold)));
	await setConfig(env, 'circuit_breaker_cooldown_seconds', String(Math.max(5, cooldownSeconds)));
}

// ---- Call log retention ----

const LOG_RETENTION_DEFAULT = 10_000;
const LOG_RETENTION_MIN = 100;
const LOG_RETENTION_MAX = 1_000_000;

export async function getLogRetentionLimit(env: Env): Promise<number> {
	const raw = await getConfig(env, 'log_retention_limit');
	if (raw === null) return LOG_RETENTION_DEFAULT;
	const parsed = parseInt(raw, 10);
	if (!Number.isFinite(parsed)) return LOG_RETENTION_DEFAULT;
	return Math.min(LOG_RETENTION_MAX, Math.max(LOG_RETENTION_MIN, parsed));
}

/** Persist the retention limit (clamped to [LOG_RETENTION_MIN, LOG_RETENTION_MAX]).
 *  Returns the clamped value actually stored — callers should prune with this. */
export async function setLogRetentionLimit(env: Env, limit: number): Promise<number> {
	const clamped = Number.isFinite(limit)
		? Math.min(LOG_RETENTION_MAX, Math.max(LOG_RETENTION_MIN, Math.floor(limit)))
		: LOG_RETENTION_DEFAULT;
	await setConfig(env, 'log_retention_limit', String(clamped));
	return clamped;
}
