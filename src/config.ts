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
  configCachePromises.delete(key);
  configWriteGen++;
}

async function deleteConfig(env: Env, key: string): Promise<void> {
  await env.DB
    .prepare('DELETE FROM config WHERE key = ?')
    .bind(key)
    .run();
  configCache.delete(key);
  configCachePromises.delete(key);
  configWriteGen++;
}

// ---- Config version (for cache invalidation) ----
// Deliberately uncached across requests so cross-isolate invalidation stays immediate;
// callers within a single request pass `knownVersion` to avoid redundant reads.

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

/** Parse a JSON string-record object safely, returning {} on malformed input. */
function safeParseConfigObject(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
    return {};
  } catch {
    return {};
  }
}

/** Check if a hostname points to loopback, cloud metadata, or private/link-local IP space. */
function isBlockedUpstreamHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h === '0.0.0.0' ||
    h === '::1' ||
    h === '::' ||
    h === 'metadata.google.internal' ||
    h === 'metadata.goog' ||
    h.endsWith('.localhost') ||
    h.endsWith('.internal')
  ) {
    return true;
  }
  // IPv4 literal check
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true; // AWS/GCP/Azure link-local & metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  }
  // IPv6 ULA (fc00::/7), link-local (fe80::/10), IPv4-mapped (::ffff:...)
  if (h.includes(':')) {
    if (/^(fc|fd|fe[89ab])/i.test(h)) return true;
    if (h.startsWith('::ffff:')) {
      const mapped = h.slice(7);
      return isBlockedUpstreamHost(mapped);
    }
  }
  return false;
}

/** Validate provider config fields against SSRF / host-injection vectors. */
function validateProviderConfig(type: string, config: Record<string, string>): void {
  if (type === 'openai' && config.baseUrl) {
    let parsed: URL;
    try {
      parsed = new URL(config.baseUrl);
    } catch {
      throw new Error('Invalid baseUrl: must be a valid HTTP(S) URL');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('Invalid baseUrl: only http:// and https:// URLs are allowed');
    }
    if (isBlockedUpstreamHost(parsed.hostname)) {
      throw new Error('Invalid baseUrl: private, loopback, or metadata hosts are not allowed');
    }
  }
  if (type === 'vertex_ai') {
    if (config.projectId && !/^[a-zA-Z0-9._:-]{1,128}$/.test(config.projectId)) {
      throw new Error('Invalid Vertex AI projectId');
    }
    if (config.location && !/^[a-z0-9-]{1,64}$/.test(config.location)) {
      throw new Error('Invalid Vertex AI location (must match ^[a-z0-9-]+$)');
    }
    if (config.serviceTier && !['standard', 'flex'].includes(config.serviceTier)) {
      throw new Error('Invalid Vertex AI serviceTier (must be "standard" or "flex")');
    }
  }
}

function rowToProvider(row: ProviderRow, decryptedConfig: Record<string, string>): Provider {
  return {
    id: row.id,
    type: row.type as Provider['type'],
    name: row.name,
    enabled: row.enabled === 1,
    config: decryptedConfig,
    models: safeParseStringArray(row.models),
    weight: row.weight,
    hiddenModels: safeParseStringArray(row.hidden_models),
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

async function decryptProviderConfig(env: Env, providerId: string, rawConfig: string | null | undefined): Promise<Record<string, string>> {
  const config = safeParseConfigObject(rawConfig);
  for (const [key, val] of Object.entries(config)) {
    if (typeof val === 'string' && val.startsWith('enc:')) {
      try {
        config[key] = await decrypt(env, val);
      } catch (err) {
        // Never leak raw "enc:..." ciphertext to external upstreams; blank out
        // the undecryptable field so other healthy providers keep working.
        console.error(`Failed to decrypt config.${key} for provider "${providerId}":`, (err as Error).message);
        config[key] = '';
      }
    }
  }
  return config;
}

export async function listProviders(env: Env): Promise<Provider[]> {
  const rows = await env.DB
    .prepare('SELECT * FROM providers ORDER BY id')
    .all<ProviderRow>();
  if (!rows.results?.length) return [];

  return Promise.all(
    rows.results.map(async (row) => {
      const config = await decryptProviderConfig(env, row.id, row.config);
      return rowToProvider(row, config);
    }),
  );
}

export async function listProvidersMasked(env: Env): Promise<Provider[]> {
  const rows = await env.DB
    .prepare('SELECT * FROM providers ORDER BY id')
    .all<ProviderRow>();
  if (!rows.results?.length) return [];

  return rows.results.map(row => {
    const config = safeParseConfigObject(row.config);
    return rowToProvider(row, maskSensitiveConfig(config));
  });
}

export async function getProvider(env: Env, id: string): Promise<Provider | null> {
  const row = await env.DB
    .prepare('SELECT * FROM providers WHERE id = ?')
    .bind(id)
    .first<ProviderRow>();
  if (!row) return null;

  const config = await decryptProviderConfig(env, row.id, row.config);
  return rowToProvider(row, config);
}

/** Get a single provider with sensitive fields masked (for admin API). */
export async function getProviderMasked(env: Env, id: string): Promise<Provider | null> {
  const row = await env.DB
    .prepare('SELECT * FROM providers WHERE id = ?')
    .bind(id)
    .first<ProviderRow>();
  if (!row) return null;

  const config = safeParseConfigObject(row.config);
  return rowToProvider(row, maskSensitiveConfig(config));
}

async function getProviderRaw(env: Env, id: string): Promise<ProviderRow | null> {
  return env.DB
    .prepare('SELECT * FROM providers WHERE id = ?')
    .bind(id)
    .first<ProviderRow>();
}

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

export async function saveProvider(
  env: Env,
  provider: Partial<Provider> & { id: string },
  opts?: { createOnly?: boolean },
): Promise<Provider> {
  const rawId = typeof provider.id === 'string' ? provider.id.trim() : '';
  const { type, name, enabled, models, weight, hiddenModels } = provider;

  if (!rawId) {
    throw new Error('Provider must have id');
  }
  const id = rawId;

  if (provider.config !== undefined && (typeof provider.config !== 'object' || provider.config === null || Array.isArray(provider.config))) {
    throw new Error('Provider config must be a JSON object');
  }
  const config: Record<string, string> = {};
  for (const [k, v] of Object.entries(provider.config || {})) {
    if (typeof v === 'string') config[k] = v;
  }

  if (models !== undefined && (!Array.isArray(models) || !models.every((m) => typeof m === 'string'))) {
    throw new Error('Provider models must be an array of strings');
  }
  if (hiddenModels !== undefined && (!Array.isArray(hiddenModels) || !hiddenModels.every((m) => typeof m === 'string'))) {
    throw new Error('Provider hiddenModels must be an array of strings');
  }

  const existing = await getProviderRaw(env, id);
  if (opts?.createOnly && existing) {
    throw new ConflictError(`提供商 ID "${id}" 已存在`);
  }

  const existingConfig = safeParseConfigObject(existing?.config);
  const existingModels = safeParseStringArray(existing?.models);
  const existingHidden = safeParseStringArray(existing?.hidden_models);

  // Resolve final values: use existing row values as defaults for omitted fields
  const finalType = type ?? (existing ? existing.type : undefined);
  const finalName = typeof name === 'string' ? name.trim() : (existing ? existing.name : undefined);
  if (!finalType || !finalName) {
    throw new Error('Provider must have id, type, and name');
  }

  const VALID_TYPES = ['vertex_ai', 'google_ai_studio', 'openai', 'anthropic'];
  if (!VALID_TYPES.includes(finalType)) {
    throw new Error(`Invalid provider type: ${finalType}`);
  }

  // Merge config: start with existing non-sensitive fields, overlay new values.
  // Sensitive fields (apiKey/privateKey) and explicit clears are handled below.
  const encryptedConfig: Record<string, string> = { ...existingConfig, ...config };

  // OpenAI: explicit empty baseUrl clears the previously saved custom baseUrl.
  if (finalType === 'openai' && 'baseUrl' in config && config.baseUrl.trim() === '') {
    delete encryptedConfig.baseUrl;
  }

  // Vertex AI: switching between service_account and api_key auth modes must
  // drop the opposite mode's credential, otherwise `isVertexApiKeyMode()` stays
  // permanently stuck on a leftover `apiKey`.
  if (finalType === 'vertex_ai') {
    const hasSaEmail = typeof config.serviceAccountEmail === 'string' && config.serviceAccountEmail.trim().length > 0;
    const hasApiKeyField = 'apiKey' in config;
    if (hasSaEmail && !hasApiKeyField) {
      delete encryptedConfig.apiKey;
    } else if (hasApiKeyField && !('serviceAccountEmail' in config) && !('privateKey' in config)) {
      delete encryptedConfig.serviceAccountEmail;
      delete encryptedConfig.privateKey;
    }
    // Normalize serviceTier: default ("standard" / empty) omits the field so
    // turning Flex off cleanly removes it instead of keeping an old value.
    if ('serviceTier' in config) {
      const tier = config.serviceTier.trim().toLowerCase();
      if (!tier || tier === 'standard') {
        delete encryptedConfig.serviceTier;
      } else {
        encryptedConfig.serviceTier = tier;
      }
    }
  }

  const sensitiveKeys = ['apiKey', 'privateKey'];
  for (const key of sensitiveKeys) {
    const newVal = config[key];
    if (newVal === undefined) {
      continue;
    }
    if (!newVal || newVal === '***encrypted***' || newVal.trim() === '') {
      if (existingConfig[key]) {
        encryptedConfig[key] = existingConfig[key];
      } else {
        delete encryptedConfig[key];
      }
    } else if (existingConfig[key] && newVal === existingConfig[key] && newVal.startsWith('enc:')) {
      // Exact match to existing ciphertext — preserve without double-encrypting.
      encryptedConfig[key] = existingConfig[key];
    } else {
      encryptedConfig[key] = await encrypt(env, newVal);
    }
  }

  validateProviderConfig(finalType, encryptedConfig);

  // Resolve enabled/weight/models with existing-row fallbacks
  const enabledInt = enabled === undefined
    ? (existing ? existing.enabled : 1)
    : (enabled !== false ? 1 : 0);
  let finalWeight = existing ? existing.weight : 1;
  if (weight !== undefined) {
    const w = Number(weight);
    if (!Number.isFinite(w) || w < 0) {
      throw new Error('Provider weight must be a non-negative number');
    }
    finalWeight = Math.min(1000, Math.floor(w));
  }
  const finalModels = models === undefined ? existingModels : models;
  const finalHiddenModels = hiddenModels === undefined ? existingHidden : hiddenModels;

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

  const genBeforeRead = configWriteGen;
  const raw = await getConfigCached(env, 'client_api_key', HOT_KEY_TTL_MS);
  if (!raw) return null;
  let decrypted: string;
  try {
    decrypted = await decrypt(env, raw);
  } catch (err) {
    console.error('Failed to decrypt legacy client_api_key:', (err as Error).message);
    return null;
  }
  if (genBeforeRead === configWriteGen) {
    configCache.set('__decrypted_client_api_key__', { value: decrypted, expiresAt: Date.now() + HOT_KEY_TTL_MS });
  }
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
	configCache.delete('__decrypted_client_api_key__');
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

export async function getApiKeyById(env: Env, id: number): Promise<ApiKeyInfo | null> {
	const row = await env.DB
		.prepare(`SELECT ${API_KEY_INFO_COLS} FROM api_keys WHERE id = ?`)
		.bind(id)
		.first<ApiKeyRow>();
	if (!row) return null;
	return await rowToApiKeyInfo(env, row);
}

export async function listApiKeys(env: Env): Promise<ApiKeyInfo[]> {
	const rows = await env.DB
		.prepare(`SELECT ${API_KEY_INFO_COLS} FROM api_keys ORDER BY id`)
		.all<ApiKeyRow>();
	const list = rows.results || [];
	if (list.length === 0) return [];

	// Batch usage lookup (2 queries max instead of 1 + N sequential queries)
	const dayFrom = quotaPeriodStart('day');
	const monthFrom = quotaPeriodStart('month');
	const [dayRows, monthRows] = await Promise.all([
		env.DB
			.prepare(
				'SELECT key_name, SUM(calls) as calls, SUM(prompt_tokens) as pt, SUM(completion_tokens) as ct FROM key_usage_daily WHERE date >= ? GROUP BY key_name',
			)
			.bind(dayFrom)
			.all<{ key_name: string; calls: number | null; pt: number | null; ct: number | null }>()
			.catch(() => ({ results: [] })),
		env.DB
			.prepare(
				'SELECT key_name, SUM(calls) as calls, SUM(prompt_tokens) as pt, SUM(completion_tokens) as ct FROM key_usage_daily WHERE date >= ? GROUP BY key_name',
			)
			.bind(monthFrom)
			.all<{ key_name: string; calls: number | null; pt: number | null; ct: number | null }>()
			.catch(() => ({ results: [] })),
	]);

	const dayMap = new Map<string, { calls: number; tokens: number }>();
	for (const r of dayRows.results || []) {
		dayMap.set(r.key_name, {
			calls: Number(r.calls) || 0,
			tokens: (Number(r.pt) || 0) + (Number(r.ct) || 0),
		});
	}
	const monthMap = new Map<string, { calls: number; tokens: number }>();
	for (const r of monthRows.results || []) {
		monthMap.set(r.key_name, {
			calls: Number(r.calls) || 0,
			tokens: (Number(r.pt) || 0) + (Number(r.ct) || 0),
		});
	}

	return list.map((r) => {
		const period = normalizePeriod(r.quota_period);
		const usage = (period === 'month' ? monthMap : dayMap).get(r.name) ?? { calls: 0, tokens: 0 };
		return {
			id: r.id,
			name: r.name,
			createdAt: r.created_at,
			lastUsedAt: r.last_used_at,
			quotaCalls: r.quota_calls ?? null,
			quotaTokens: r.quota_tokens ?? null,
			quotaPeriod: period,
			usageCalls: usage.calls,
			usageTokens: usage.tokens,
		};
	});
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
		// Key already migrated — update the name, delete legacy, and return the real row.
		await renameApiKey(env, existing.id, name);
		await setClientApiKey(env, null);
		return await getApiKeyById(env, existing.id);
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
 * Fails closed: DB errors propagate so transient failures never flip auth into public mode. */
export async function hasAnyApiKeys(env: Env): Promise<boolean> {
  const row = await env.DB
    .prepare('SELECT 1 as c FROM api_keys LIMIT 1')
    .first<{ c: number }>();
  return !!row;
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

export async function setCircuitBreakerConfig(env: Env, threshold: number, cooldownSeconds: number): Promise<{ threshold: number; cooldownSeconds: number }> {
	const safeThreshold = Number.isFinite(threshold) ? Math.min(100, Math.max(1, Math.floor(threshold))) : 5;
	const safeCooldown = Number.isFinite(cooldownSeconds) ? Math.min(3600, Math.max(5, Math.floor(cooldownSeconds))) : 30;
	await setConfig(env, 'circuit_breaker_threshold', String(safeThreshold));
	await setConfig(env, 'circuit_breaker_cooldown_seconds', String(safeCooldown));
	return { threshold: safeThreshold, cooldownSeconds: safeCooldown };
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
