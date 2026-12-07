// src/upstream-timeout.ts
// Configurable, platform-aware upstream timeouts and explicit abort classification.
//
// Replaces bare `AbortController.abort()` (which produces the opaque Node.js
// "This operation was aborted" error) with typed `UpstreamTimeoutError` /
// `ClientAbortError` instances so:
//   - call logs distinguish `timeout_error` from generic `failover_error`,
//   - retry loops skip pointless same-provider retries after an upstream timeout
//     or client disconnect,
//   - Cloud Run / Cloudflare / Vercel each get sensible defaults that can be
//     overridden via env vars without rebuilding.

import type { Env } from './types.js';
import { detectPlatform } from './runtime.js';
import type { PlatformKind } from './runtime.js';

export type TimeoutPhase = 'connect' | 'first_chunk' | 'idle' | 'response';

export interface UpstreamTimeouts {
	/** Max wait for TCP + TLS + response headers (or first chunk on AI SDK). */
	connectTimeoutMs: number;
	/** Max silence between streaming chunks once connected. */
	idleTimeoutMs: number;
	/** Total wait for non-streaming upstream completion. */
	nonStreamTimeoutMs: number;
}

const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 600_000;

const PLATFORM_DEFAULTS: Record<PlatformKind, UpstreamTimeouts> = {
	// Cloud Run deploys with --timeout=300 (and supports up to 3600s); give
	// large Gemini prompts / deep thinking plenty of headroom.
	cloudrun: {
		connectTimeoutMs: 180_000,
		idleTimeoutMs: 180_000,
		nonStreamTimeoutMs: 240_000,
	},
	// Cloudflare Workers has no fixed 60s wall-clock cap for upstream I/O.
	cloudflare: {
		connectTimeoutMs: 120_000,
		idleTimeoutMs: 120_000,
		nonStreamTimeoutMs: 180_000,
	},
	// Vercel Hobby defaults to maxDuration=60; stay safely inside that unless
	// overridden via env vars (e.g. on Pro/Fluid plans).
	vercel: {
		connectTimeoutMs: 55_000,
		idleTimeoutMs: 55_000,
		nonStreamTimeoutMs: 55_000,
	},
};

function parseTimeoutEnv(raw: string | undefined, fallback: number): number {
	if (!raw) return fallback;
	const n = Number(raw.trim());
	if (!Number.isFinite(n) || n <= 0) return fallback;
	return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(n)));
}

/** Resolve upstream timeouts for the current platform with optional env overrides. */
export function getUpstreamTimeouts(env: Env): UpstreamTimeouts {
	const defaults = PLATFORM_DEFAULTS[detectPlatform(env)];
	return {
		connectTimeoutMs: parseTimeoutEnv(env.UPSTREAM_CONNECT_TIMEOUT_MS, defaults.connectTimeoutMs),
		idleTimeoutMs: parseTimeoutEnv(env.UPSTREAM_IDLE_TIMEOUT_MS, defaults.idleTimeoutMs),
		nonStreamTimeoutMs: parseTimeoutEnv(env.UPSTREAM_NONSTREAM_TIMEOUT_MS, defaults.nonStreamTimeoutMs),
	};
}

function formatTimeoutMessage(phase: TimeoutPhase, timeoutMs: number): string {
	const secs = Math.round((timeoutMs / 1000) * 10) / 10;
	switch (phase) {
		case 'connect':
			return `Upstream connect timeout after ${secs}s (waiting for response headers)`;
		case 'first_chunk':
			return `Upstream first-chunk timeout after ${secs}s (waiting for first stream chunk)`;
		case 'idle':
			return `Upstream stream idle timeout after ${secs}s (no data received)`;
		case 'response':
			return `Upstream response timeout after ${secs}s`;
	}
}

export class UpstreamTimeoutError extends Error {
	readonly isUpstreamTimeout = true;
	readonly phase: TimeoutPhase;
	readonly timeoutMs: number;

	constructor(phase: TimeoutPhase, timeoutMs: number) {
		super(formatTimeoutMessage(phase, timeoutMs));
		this.name = 'UpstreamTimeoutError';
		this.phase = phase;
		this.timeoutMs = timeoutMs;
	}
}

export class ClientAbortError extends Error {
	readonly isClientAbort = true;

	constructor(message = 'Client disconnected') {
		super(message);
		this.name = 'ClientAbortError';
	}
}

export function isTimeoutError(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false;
	const e = err as { isUpstreamTimeout?: unknown; name?: unknown; message?: unknown };
	if (e.isUpstreamTimeout === true) return true;
	if (e.name === 'UpstreamTimeoutError' || e.name === 'TimeoutError') return true;
	if (typeof e.message === 'string' && /timed?\s*out|timeout/i.test(e.message)) return true;
	return false;
}

export function isClientAbortError(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false;
	const e = err as { isClientAbort?: unknown; name?: unknown };
	return e.isClientAbort === true || e.name === 'ClientAbortError';
}

export interface TimeoutHandle {
	controller: AbortController;
	clear: () => void;
	/** Convert a caught fetch/stream error into a typed timeout or client-abort error when applicable. */
	classifyError: (err: unknown, clientSignal?: AbortSignal) => unknown;
}

/**
 * Create an AbortController-backed timeout that aborts with a typed
 * `UpstreamTimeoutError`. Even if a runtime (workerd / AI SDK) replaces the
 * abort reason with a generic `AbortError`, `classifyError` inspects
 * `controller.signal.aborted` and `clientSignal.aborted` to restore the exact cause.
 */
export function createUpstreamTimeout(timeoutMs: number, phase: TimeoutPhase): TimeoutHandle {
	const controller = new AbortController();
	const timeoutError = new UpstreamTimeoutError(phase, timeoutMs);
	const timer = setTimeout(() => {
		controller.abort(timeoutError);
	}, timeoutMs);

	return {
		controller,
		clear: () => clearTimeout(timer),
		classifyError: (err: unknown, clientSignal?: AbortSignal): unknown => {
			if (controller.signal.aborted) {
				return controller.signal.reason instanceof Error ? controller.signal.reason : timeoutError;
			}
			if (clientSignal?.aborted) {
				return new ClientAbortError();
			}
			return err;
		},
	};
}

/**
 * Read the next chunk from a `ReadableStreamDefaultReader` with a properly
 * cleared idle timeout (avoids leaking timers on every chunk).
 */
export async function readWithIdleTimeout<T>(
	reader: ReadableStreamDefaultReader<T>,
	timeoutMs: number,
	phase: TimeoutPhase = 'idle',
): Promise<ReadableStreamReadResult<T>> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const readPromise = reader.read();
	try {
		return await Promise.race([
			readPromise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					const err = new UpstreamTimeoutError(phase, timeoutMs);
					// Cancel the underlying stream so the abandoned read settles and
					// caller's `finally { reader.releaseLock() }` does not throw TypeError.
					readPromise.catch(() => {});
					void reader.cancel(err).catch(() => {});
					reject(err);
				}, timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
