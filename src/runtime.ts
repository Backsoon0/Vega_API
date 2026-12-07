// src/runtime.ts
// Cross-platform runtime detection (deployment platform + database engine).
// Used by the admin "settings" panel to display where the app runs and which
// database backs it. This module MUST NOT import any database-specific client
// (it only inspects `env` / `process.env`), so it is safe for both Cloudflare
// and Vercel entry points.

import type { Env } from './types.js';

export type PlatformKind = 'cloudflare' | 'vercel' | 'cloudrun';
export type DatabaseKind = 'd1' | 'neon';

export interface RuntimeStatus {
	/** Deployment platform: "cloudflare" (Workers), "vercel" (Serverless), or "cloudrun" (Cloud Run). */
	platform: PlatformKind;
	/** Database engine: "d1" (Cloudflare D1) or "neon" (Neon Postgres). */
	database: DatabaseKind;
	/** Human-readable deployment model label. */
	deploymentModel: string;
	/** Database host or engine label (no credentials leaked). */
	databaseHost: string;
	/** Node.js version when running on Node (Vercel / Cloud Run), otherwise undefined. */
	nodeVersion?: string;
}

/** Read a Node `process.env` variable safely across Node and workerd. */
function readProcessEnv(name: string): string | undefined {
	try {
		const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
		return proc?.env?.[name];
	} catch {
		return undefined;
	}
}

/** True when running inside a Vercel serverless function. */
function isVercel(): boolean {
	// `process` exists under `nodejs_compat` in workerd too, but `VERCEL` is only
	// set by Vercel.
	return !!readProcessEnv('VERCEL');
}

/** True when running inside a Google Cloud Run container (`K_SERVICE` is injected by Cloud Run). */
function isCloudRun(): boolean {
	return !!readProcessEnv('K_SERVICE');
}

/** Resolve the deployment platform (explicit env var wins, then auto-detect). */
export function detectPlatform(env: Env): PlatformKind {
	if (env.DEPLOYMENT_PLATFORM === 'vercel' || env.DEPLOYMENT_PLATFORM === 'cloudflare' || env.DEPLOYMENT_PLATFORM === 'cloudrun') {
		return env.DEPLOYMENT_PLATFORM;
	}
	if (isCloudRun()) return 'cloudrun';
	return isVercel() ? 'vercel' : 'cloudflare';
}

/** Resolve the database engine (explicit selector wins, then auto-detect).
 * Accepts Waline-style values: "neon"/"postgres"/"pg" → Neon, "d1"/"sqlite" → D1. */
export function detectDatabase(env: Env): DatabaseKind {
	const sel = (env.DATABASE || env.DATABASE_PROVIDER || '').toLowerCase();
	if (sel === 'neon' || sel === 'postgres' || sel === 'pg') return 'neon';
	if (sel === 'd1' || sel === 'sqlite') return 'd1';
	// A Postgres/Neon connection string (any alias) implies Neon; otherwise use D1.
	if (env.PGURL || env.POSTGRES_URL || env.DATABASE_URL) return 'neon';
	return 'd1';
}

/** The resolved Postgres/Neon connection string (Waline `PGURL` or its aliases). */
function databaseUrl(env: Env): string {
	return env.PGURL || env.DATABASE_URL || env.POSTGRES_URL || '';
}

/** Extract a safe, credential-free hostname from a Postgres connection string. */
function databaseHost(env: Env): string {
	if (detectDatabase(env) === 'neon' && databaseUrl(env)) {
		try {
			const u = new URL(databaseUrl(env).replace(/^postgres(ql)?:\/\//i, 'http://'));
			return u.hostname || 'Neon';
		} catch {
			return 'Neon';
		}
	}
	return 'Cloudflare D1';
}

const DEPLOYMENT_MODEL_LABELS: Record<PlatformKind, string> = {
	cloudflare: 'Cloudflare Workers',
	vercel: 'Vercel Serverless (Node)',
	cloudrun: 'Google Cloud Run (Node)',
};

/** Full runtime report for the admin panel. */
export function getRuntimeStatus(env: Env): RuntimeStatus {
	const platform = detectPlatform(env);
	const database = detectDatabase(env);
	return {
		platform,
		database,
		deploymentModel: DEPLOYMENT_MODEL_LABELS[platform],
		databaseHost: databaseHost(env),
		nodeVersion: platform === 'cloudflare' ? undefined : tryNodeVersion(),
	};
}

function tryNodeVersion(): string | undefined {
	try {
		const proc = (globalThis as { process?: { version?: string } }).process;
		return typeof proc?.version === 'string' ? proc.version : undefined;
	} catch {
		return undefined;
	}
}
