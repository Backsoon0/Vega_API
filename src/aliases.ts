// src/aliases.ts
// Model alias / redirect rules (feature 1).
//
// An alias maps a client-visible model name to a target model (which is then
// routed to a provider by findProviderForModel). Rules live in the `model_aliases`
// table. `resolveAliasWithProvider` is the entry point the router calls at the
// TOP of findProviderForModel so all API dialects (/v1, /v1beta, /anthropic)
// resolve aliases (and optional provider locks) uniformly.

import type { Env, ModelAlias } from './types.js';

const MAX_CHAIN_DEPTH = 10;

/** ISO timestamp — used instead of `datetime('now')` for cross-platform (D1 + Neon) safety. */
function nowIso(): string {
	return new Date().toISOString();
}

interface AliasRow {
	id: number;
	alias: string;
	target: string;
	provider_id: string | null;
	enabled: number;
	description: string;
	created_at: string;
	updated_at: string;
}

function rowToAlias(row: AliasRow): ModelAlias {
	return {
		id: row.id,
		alias: row.alias,
		target: row.target,
		providerId: row.provider_id,
		enabled: row.enabled === 1,
		description: row.description,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

export async function listAliases(env: Env): Promise<ModelAlias[]> {
	const res = await env.DB
		.prepare('SELECT * FROM model_aliases ORDER BY alias ASC')
		.all<AliasRow>();
	return (res.results || []).map(rowToAlias);
}

export async function getAlias(env: Env, alias: string): Promise<ModelAlias | null> {
	const row = await env.DB
		.prepare('SELECT * FROM model_aliases WHERE alias = ?')
		.bind(alias)
		.first<AliasRow>();
	return row ? rowToAlias(row) : null;
}

export async function getAliasById(env: Env, id: number): Promise<ModelAlias | null> {
	const row = await env.DB
		.prepare('SELECT * FROM model_aliases WHERE id = ?')
		.bind(id)
		.first<AliasRow>();
	return row ? rowToAlias(row) : null;
}

export interface AliasInput {
	alias: string;
	target: string;
	providerId?: string | null;
	enabled?: boolean;
	description?: string;
}

/** Validate + resolve whether writing a rule creates a cycle or exceeds MAX_CHAIN_DEPTH. */
async function assertNoCycle(env: Env, alias: string, target: string, ignoreId?: number): Promise<void> {
	// Single query instead of up to 10 sequential DB roundtrips.
	const allRules = await listAliases(env);
	const byName = new Map<string, ModelAlias>();
	for (const r of allRules) {
		if (r.id !== ignoreId) byName.set(r.alias, r);
	}

	const seen = new Set<string>([alias]);
	let current = target;
	for (let i = 0; i < MAX_CHAIN_DEPTH; i++) {
		if (current === alias) {
			throw new Error(`别名规则会形成循环引用: ${alias} → ${target}`);
		}
		if (seen.has(current)) {
			throw new Error(`别名规则会形成循环引用: ${current}`);
		}
		seen.add(current);
		const next = byName.get(current);
		if (!next) return;
		current = next.target;
	}
	throw new Error(`别名链长度超过最大限制(${MAX_CHAIN_DEPTH})，可能存在循环引用: ${alias} → ${target}`);
}

/**
 * Create or update an alias. Returns the saved record. Throws an Error with a
 * user-facing message on any conflict (invalid target/self-reference/cycle/duplicate).
 */
export async function upsertAlias(env: Env, input: AliasInput, id?: number): Promise<ModelAlias> {
	const alias = typeof input.alias === 'string' ? input.alias.trim() : '';
	const target = typeof input.target === 'string' ? input.target.trim() : '';

	if (!alias) throw new Error('别名不能为空');
	if (!target) throw new Error('目标模型不能为空');
	if (alias === target) throw new Error('别名与目标模型不能相同');

	// If updating, ensure the rule exists.
	const existingId = id;
	if (existingId !== undefined) {
		const existing = await getAliasById(env, existingId);
		if (!existing) throw new Error('别名规则不存在');
	}

	// Duplicate check (excluding self on update).
	const byName = await getAlias(env, alias);
	if (byName && byName.id !== existingId) {
		throw new Error(`别名已存在: ${alias}`);
	}

	// Cycle & depth detection
	await assertNoCycle(env, alias, target, existingId);

	const providerId =
		typeof input.providerId === 'string' && input.providerId.trim().length > 0
			? input.providerId.trim()
			: null;
	const enabled = input.enabled === undefined ? true : input.enabled !== false;
	const description = typeof input.description === 'string' ? input.description.slice(0, 500) : '';
	const ts = nowIso();

	if (existingId !== undefined) {
		await env.DB
			.prepare(
				'UPDATE model_aliases SET alias = ?, target = ?, provider_id = ?, enabled = ?, description = ?, updated_at = ? WHERE id = ?',
			)
			.bind(alias, target, providerId, enabled ? 1 : 0, description, ts, existingId)
			.run();
		invalidateAliasCache();
		return (await getAliasById(env, existingId))!;
	}

	const res = await env.DB
		.prepare(
			'INSERT INTO model_aliases (alias, target, provider_id, enabled, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
		)
		.bind(alias, target, providerId, enabled ? 1 : 0, description, ts, ts)
		.run();
	invalidateAliasCache();
	// D1 reports meta.last_row_id; the Neon adapter always returns 0 — fall back
	// to a lookup by the UNIQUE alias name so both platforms read the row back.
	const newId = Number(res.meta.last_row_id);
	const created = Number.isFinite(newId) && newId > 0
		? await getAliasById(env, newId)
		: await getAlias(env, alias);
	if (!created) throw new Error('保存失败：无法读取新建的别名规则');
	return created;
}

export async function deleteAlias(env: Env, id: number): Promise<boolean> {
	const res = await env.DB
		.prepare('DELETE FROM model_aliases WHERE id = ?')
		.bind(id)
		.run();
	invalidateAliasCache();
	return (res.meta.changes ?? 0) > 0;
}

export async function setAliasEnabled(env: Env, id: number, enabled: boolean): Promise<boolean> {
	const res = await env.DB
		.prepare('UPDATE model_aliases SET enabled = ?, updated_at = ? WHERE id = ?')
		.bind(enabled ? 1 : 0, nowIso(), id)
		.run();
	invalidateAliasCache();
	return (res.meta.changes ?? 0) > 0;
}

// ---- Alias cache (per isolate, write-generation guarded) ----

const ALIAS_CACHE_TTL_MS = 60_000;
let aliasMap: Map<string, ModelAlias> | null = null;
let aliasMapAt = 0;
let aliasMapPromise: Promise<Map<string, ModelAlias>> | null = null;
let aliasWriteGen = 0;

/** Test/admin hook: drop the cached alias map (mirrors invalidateCaches). */
export function invalidateAliasCache(): void {
	aliasMap = null;
	aliasMapAt = 0;
	aliasMapPromise = null;
	aliasWriteGen++;
}

async function getAliasMap(env: Env): Promise<Map<string, ModelAlias>> {
	if (aliasMap && Date.now() - aliasMapAt < ALIAS_CACHE_TTL_MS) return aliasMap;
	if (!aliasMapPromise) {
		const genAtStart = aliasWriteGen;
		const p = listAliases(env)
			.then((rules) => {
				const map = new Map<string, ModelAlias>();
				for (const r of rules) map.set(r.alias, r);
				if (genAtStart === aliasWriteGen) {
					aliasMap = map;
					aliasMapAt = Date.now();
				}
				return map;
			})
			.finally(() => {
				if (aliasMapPromise === p) aliasMapPromise = null;
			});
		aliasMapPromise = p;
	}
	return aliasMapPromise;
}

export interface ResolvedAlias {
	model: string;
	providerId: string | null;
}

/**
 * Resolve a requested model name through the alias chain — returning both the
 * final target model name and the most specific provider lock (`providerId`)
 * encountered along the chain, if any.
 */
export async function resolveAliasWithProvider(env: Env, modelId: string): Promise<ResolvedAlias> {
	let map: Map<string, ModelAlias>;
	try {
		map = await getAliasMap(env);
	} catch {
		return { model: modelId, providerId: null };
	}
	let current = modelId;
	let lockedProviderId: string | null = null;
	for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth++) {
		const rule = map.get(current);
		if (!rule || !rule.enabled) return { model: current, providerId: lockedProviderId };
		if (rule.providerId) lockedProviderId = rule.providerId;
		if (rule.target === current) return { model: current, providerId: lockedProviderId };
		current = rule.target;
	}
	throw new Error(`别名解析超出最大深度(${MAX_CHAIN_DEPTH})，可能存在循环: ${modelId}`);
}

/** Backward-compatible wrapper returning only the resolved target model name. */
export async function resolveAlias(env: Env, modelId: string): Promise<string> {
	const resolved = await resolveAliasWithProvider(env, modelId);
	return resolved.model;
}
