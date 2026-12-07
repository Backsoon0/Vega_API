// src/crypto.ts
// AES-256-GCM encryption, PBKDF2 password hashing, HMAC-SHA256 session tokens,
// SHA-256 key hashing, and constant-time comparison (Web Crypto API).

import type { Env } from './types.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Cache imported AES-GCM CryptoKey per raw key hex to avoid repeated importKey overhead.
let cachedAesKeyHex = '';
let cachedAesKey: CryptoKey | null = null;

function hexToBytes(hex: string): Uint8Array {
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < hex.length; i += 2) {
		bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
	}
	return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
	return Array.from(bytes)
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
}

/**
 * Constant-time string comparison over UTF-8 bytes.
 * Avoids timing leaks on secret/token/hash checks.
 */
export function timingSafeEqual(a: string, b: string): boolean {
	const bufA = encoder.encode(a);
	const bufB = encoder.encode(b);
	const len = Math.max(bufA.length, bufB.length);
	let diff = bufA.length ^ bufB.length;
	for (let i = 0; i < len; i++) {
		diff |= (bufA[i] ?? 0) ^ (bufB[i] ?? 0);
	}
	return diff === 0;
}

async function getKey(env: Env): Promise<CryptoKey> {
	const keyHex = (env.ENCRYPTION_KEY || '').trim();
	if (!keyHex) throw new Error('ENCRYPTION_KEY is not configured');

	if (cachedAesKey && cachedAesKeyHex === keyHex) {
		return cachedAesKey;
	}

	if (!/^[0-9a-fA-F]+$/.test(keyHex)) {
		throw new Error('ENCRYPTION_KEY must be a hex string (got non-hex characters).');
	}
	if (keyHex.length % 2 !== 0) {
		throw new Error(
			`ENCRYPTION_KEY has an odd hex length (${keyHex.length} chars). It must be 64 hex chars = 32 bytes.`,
		);
	}
	const bytes = hexToBytes(keyHex);
	if (bytes.length !== 16 && bytes.length !== 24 && bytes.length !== 32) {
		throw new Error(
			`ENCRYPTION_KEY must be 16/24/32 bytes for AES-GCM (the project expects 64 hex chars = 32 bytes). Got ${bytes.length} bytes (${keyHex.length} chars). Regenerate with: openssl rand -hex 32`,
		);
	}

	const key = await crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, [
		'encrypt',
		'decrypt',
	]);
	cachedAesKeyHex = keyHex;
	cachedAesKey = key;
	return key;
}

/**
 * Encrypt plaintext → "enc:<iv_hex>:<ciphertext_hex>"
 */
export async function encrypt(env: Env, plaintext: string): Promise<string> {
	const key = await getKey(env);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const encoded = encoder.encode(plaintext);
	const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
	return `enc:${bytesToHex(iv)}:${bytesToHex(new Uint8Array(ciphertext))}`;
}

/**
 * Decrypt "enc:<iv_hex>:<ciphertext_hex>" → plaintext.
 * Returns the input unchanged if it doesn't start with "enc:".
 * Throws on decryption failure so raw ciphertext ("enc:...") is never leaked
 * to third-party upstreams or accepted as a client key.
 */
export async function decrypt(env: Env, value: string): Promise<string> {
	if (!value || !value.startsWith('enc:')) return value;
	const parts = value.slice(4).split(':');
	if (parts.length < 2) {
		throw new Error('Invalid encrypted value format');
	}
	const [ivHex, ...cipherParts] = parts;
	const cipherHex = cipherParts.join(':');
	if (!ivHex || !cipherHex || ivHex.length % 2 !== 0 || cipherHex.length % 2 !== 0) {
		throw new Error('Invalid encrypted value hex encoding');
	}
	const key = await getKey(env);
	const iv = hexToBytes(ivHex);
	const ciphertext = hexToBytes(cipherHex);
	try {
		const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
		return decoder.decode(decrypted);
	} catch {
		throw new Error('Decryption failed — ENCRYPTION_KEY may have been rotated or data is corrupted');
	}
}

/**
 * SHA-256 hash — returns lowercase hex string.
 */
export async function sha256(input: string): Promise<string> {
	const hash = await crypto.subtle.digest('SHA-256', encoder.encode(input));
	return bytesToHex(new Uint8Array(hash));
}

/**
 * Hash an API key for lookup — uses SHA-256.
 */
export async function hashKey(key: string): Promise<string> {
	return sha256(key);
}

// ---- Admin password hashing (PBKDF2-HMAC-SHA256 with smooth legacy SHA-256 migration) ----

/** Cloudflare Workers Web Crypto caps PBKDF2 iterations at 100,000. */
const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_PREFIX = 'pbkdf2:';

async function pbkdf2Hex(password: string, salt: Uint8Array, iterations: number): Promise<string> {
	const keyMaterial = await crypto.subtle.importKey(
		'raw',
		encoder.encode(password),
		{ name: 'PBKDF2' },
		false,
		['deriveBits'],
	);
	const bits = await crypto.subtle.deriveBits(
		{ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
		keyMaterial,
		256,
	);
	return bytesToHex(new Uint8Array(bits));
}

/** Hash an admin password with per-password random salt + PBKDF2-HMAC-SHA256. */
export async function hashAdminPassword(password: string): Promise<string> {
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const derivedHex = await pbkdf2Hex(password, salt, PBKDF2_ITERATIONS);
	return `${PBKDF2_PREFIX}${PBKDF2_ITERATIONS}:${bytesToHex(salt)}:${derivedHex}`;
}

/**
 * Verify an admin password against either the modern PBKDF2 format
 * (`pbkdf2:<iterations>:<saltHex>:<hashHex>`) or the legacy unsalted SHA-256
 * hex digest. When a legacy hash matches, `needsUpgrade: true` signals the
 * caller to transparently re-hash and persist the PBKDF2 format.
 */
export async function verifyAdminPassword(
	password: string,
	storedHash: string,
): Promise<{ valid: boolean; needsUpgrade: boolean }> {
	if (!storedHash) return { valid: false, needsUpgrade: false };

	if (storedHash.startsWith(PBKDF2_PREFIX)) {
		const parts = storedHash.slice(PBKDF2_PREFIX.length).split(':');
		if (parts.length !== 3) return { valid: false, needsUpgrade: false };
		const [iterStr, saltHex, expectedHex] = parts;
		const iterations = parseInt(iterStr, 10);
		if (
			!Number.isInteger(iterations) ||
			iterations < 10_000 ||
			iterations > 100_000 ||
			!saltHex ||
			saltHex.length % 2 !== 0 ||
			!/^[0-9a-fA-F]+$/.test(saltHex) ||
			!expectedHex
		) {
			return { valid: false, needsUpgrade: false };
		}
		const derivedHex = await pbkdf2Hex(password, hexToBytes(saltHex), iterations);
		return { valid: timingSafeEqual(derivedHex, expectedHex), needsUpgrade: false };
	}

	// Legacy unsalted SHA-256 hex digest — accepted on login for smooth upgrade.
	const legacyHash = await sha256(password);
	const valid = timingSafeEqual(legacyHash, storedHash);
	return { valid, needsUpgrade: valid };
}

// ---- Expiring HMAC-SHA256 Admin Session Tokens ----
// Format: `v2.<expUnixSec>.<nonceHex>.<sigHex>`
// Signing payload binds the current `storedHash`, so changing the admin
// password immediately invalidates all previously issued session tokens.

const ADMIN_TOKEN_PREFIX = 'v2.';
const DEFAULT_ADMIN_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

async function getAdminSigningKey(env: Env, storedHash: string): Promise<CryptoKey> {
	// Derive a domain-separated HMAC key from ENCRYPTION_KEY (if set) + storedHash.
	// Even if ENCRYPTION_KEY is absent in a minimal test environment, signing still works;
	// in production, read-only DB leaks of `storedHash` alone cannot forge tokens.
	const seed = `vega-admin-session-v2:${(env.ENCRYPTION_KEY || '').trim()}:${storedHash}`;
	const keyBytes = await crypto.subtle.digest('SHA-256', encoder.encode(seed));
	return crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, [
		'sign',
	]);
}

async function signAdminPayload(env: Env, storedHash: string, payload: string): Promise<string> {
	const key = await getAdminSigningKey(env, storedHash);
	const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
	return bytesToHex(new Uint8Array(sig));
}

/** Issue a signed, expiring admin session token bound to the current password hash. */
export async function issueAdminToken(
	env: Env,
	storedHash: string,
	ttlSeconds = DEFAULT_ADMIN_TOKEN_TTL_SECONDS,
): Promise<string> {
	const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(ttlSeconds));
	const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(12)));
	const body = `${ADMIN_TOKEN_PREFIX}${exp}.${nonce}`;
	const sig = await signAdminPayload(env, storedHash, body);
	return `${body}.${sig}`;
}

/** Verify a signed admin session token against the current password hash and expiry. */
export async function verifyAdminToken(
	env: Env,
	token: string,
	storedHash: string,
): Promise<boolean> {
	if (!token || !storedHash || !token.startsWith(ADMIN_TOKEN_PREFIX)) return false;
	const parts = token.split('.');
	if (parts.length !== 4 || parts[0] !== 'v2') return false;
	const [, expStr, nonce, sig] = parts;
	if (!/^\d+$/.test(expStr) || !/^[0-9a-f]{24}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sig)) {
		return false;
	}
	const exp = Number(expStr);
	const now = Math.floor(Date.now() / 1000);
	if (!Number.isFinite(exp) || exp <= now) return false;
	const expectedSig = await signAdminPayload(env, storedHash, `v2.${expStr}.${nonce}`);
	return timingSafeEqual(sig, expectedSig);
}
