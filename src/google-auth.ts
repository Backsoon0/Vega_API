// src/google-auth.ts
// Google auth utilities (app-wide, not tied to any single consumer):
// service-account JWT → OAuth access token exchange for Vertex AI, plus
// API-key/JWT mode detection. No internal imports — Web Crypto only.
// Consumers: src/ai-providers.ts (AI SDK factory), src/providers/vertex.ts
// (model-list fetch), src/routes/* (Vertex passthrough).

const ACCESS_TOKEN_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const TOKEN_CACHE_SKEW_SECONDS = 60;

const tokenCache = new Map<string, { token: string; exp: number }>();
const tokenPromises = new Map<string, Promise<string>>();

// ---- JWT helpers ----

function normalizePem(pem: string): string {
	return (pem || '').replace(/\\n/g, '\n').trim();
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
	let clean = normalizePem(pem)
		.replace('-----BEGIN PRIVATE KEY-----', '')
		.replace('-----END PRIVATE KEY-----', '')
		.replace(/\s+/g, '');
	clean = clean.replace(/[^A-Za-z0-9+/=]/g, '');
	if (!clean) throw new Error('Vertex AI: Invalid private key — PEM is empty after cleaning');
	const binary = atob(clean);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes.buffer;
}

function base64UrlEncode(bytes: Uint8Array): string {
	let binary = '';
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlEncodeString(str: string): string {
	return base64UrlEncode(new TextEncoder().encode(str));
}

async function getSigningKey(privateKey: string): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		'pkcs8',
		pemToArrayBuffer(privateKey),
		{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
		false,
		['sign'],
	);
}

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- Access token (JWT service account → OAuth access token) ----

export async function getVertexAccessToken(config: Record<string, string>): Promise<string> {
	const now = Math.floor(Date.now() / 1000);
	const { serviceAccountEmail, privateKey } = config;
	if (!serviceAccountEmail) throw new Error('Vertex AI: Missing serviceAccountEmail');
	if (!privateKey) throw new Error('Vertex AI: Missing privateKey');

	// Cache key uses a SHA-256 hash of the normalized private key so rotated keys
	// never collide and raw key material is never kept in map keys.
	const keyHash = await sha256Hex(normalizePem(privateKey));
	const cacheKey = `${serviceAccountEmail}:${keyHash}`;

	// Periodic eviction of expired entries
	if (Math.random() < 0.05) {
		for (const [key, entry] of tokenCache) {
			if (now >= entry.exp) tokenCache.delete(key);
		}
	}

	const cached = tokenCache.get(cacheKey);
	if (cached && now < cached.exp - TOKEN_CACHE_SKEW_SECONDS) return cached.token;

	const pending = tokenPromises.get(cacheKey);
	if (pending) return pending;

	const promise = (async (): Promise<string> => {
		const key = await getSigningKey(privateKey);
		const header = { alg: 'RS256', typ: 'JWT' };
		const payload = {
			iss: serviceAccountEmail,
			scope: ACCESS_TOKEN_SCOPE,
			aud: 'https://oauth2.googleapis.com/token',
			iat: now,
			exp: now + 3600,
		};
		const unsignedJwt =
			`${base64UrlEncodeString(JSON.stringify(header))}.${base64UrlEncodeString(JSON.stringify(payload))}`;
		const signature = await crypto.subtle.sign(
			'RSASSA-PKCS1-v1_5',
			key,
			new TextEncoder().encode(unsignedJwt),
		);
		const jwt = `${unsignedJwt}.${base64UrlEncode(new Uint8Array(signature))}`;
		const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
				assertion: jwt,
			}),
			signal: AbortSignal.timeout(30_000),
		});
		const rawText = await tokenResp.text();
		let data: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(rawText);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				data = parsed as Record<string, unknown>;
			}
		} catch {
			// non-JSON response (e.g. HTML error page from proxy/Google)
		}
		if (!tokenResp.ok) {
			const detail = Object.keys(data).length > 0 ? JSON.stringify(data) : rawText.slice(0, 300);
			throw new Error(`Vertex AI token exchange failed (${tokenResp.status}): ${detail}`);
		}
		const accessToken = typeof data.access_token === 'string' ? data.access_token.trim() : '';
		if (!accessToken) {
			throw new Error('Vertex AI token exchange succeeded without access_token');
		}
		const expiresIn = typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
			? data.expires_in
			: 3600;
		tokenCache.set(cacheKey, {
			token: accessToken,
			exp: now + expiresIn,
		});
		return accessToken;
	})().finally(() => {
		tokenPromises.delete(cacheKey);
	});

	tokenPromises.set(cacheKey, promise);
	return promise;
}

// ---- Auth mode detection ----

export function isVertexApiKeyMode(config: Record<string, string>): boolean {
	return !!(config.apiKey);
}

// ---- Vertex AI Service Tier (Flex PayGo) ----

/**
 * Vertex AI Flex PayGo HTTP headers:
 * - `X-Vertex-AI-LLM-Request-Type: shared` bypasses dedicated Provisioned Throughput
 *   so requests route to the shared PayGo pool.
 * - `X-Vertex-AI-LLM-Shared-Request-Type: flex` selects the discounted, latency-tolerant
 *   Flex PayGo tier (global endpoint only).
 */
export const VERTEX_FLEX_HEADERS: Readonly<Record<string, string>> = {
	'X-Vertex-AI-LLM-Request-Type': 'shared',
	'X-Vertex-AI-LLM-Shared-Request-Type': 'flex',
};

/**
 * Gemini models supported by Vertex AI Flex PayGo (global endpoint only).
 * Requests for other models skip Flex headers automatically so they don't fail
 * with `Flex API is not supported for model: ...`.
 */
export const VERTEX_FLEX_SUPPORTED_MODELS: ReadonlySet<string> = new Set([
	'gemini-3.8-flash-cyber',
	'gemini-3.8-flash',
	'gemini-3.7-flash',
	'gemini-3.6-flash',
	'gemini-3.5-flash',
	'gemini-3.5-flash-lite',
	'gemini-3.1-pro-preview',
	'gemini-3.1-flash-lite',
	'gemini-3-flash-preview',
	'gemini-3-pro-image',
	'gemini-3.1-flash-image',
	'gemini-3.1-flash-lite-image',
]);

function normalizeVertexModelId(modelId: string): string {
	return modelId
		.trim()
		.toLowerCase()
		.replace(/^(publishers\/google\/models\/|google\/|models\/)+/, '');
}

export function isVertexFlexModelSupported(modelId: string | undefined): boolean {
	if (!modelId) return false;
	return VERTEX_FLEX_SUPPORTED_MODELS.has(normalizeVertexModelId(modelId));
}

export function isVertexFlexMode(config: Record<string, string> | undefined): boolean {
	return config?.serviceTier?.trim().toLowerCase() === 'flex';
}

export function getVertexServiceTierHeaders(
	config: Record<string, string> | undefined,
	modelId?: string,
): Record<string, string> {
	if (!isVertexFlexMode(config)) return {};
	if (modelId !== undefined && !isVertexFlexModelSupported(modelId)) return {};
	return { ...VERTEX_FLEX_HEADERS };
}
