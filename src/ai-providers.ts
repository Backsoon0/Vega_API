// src/ai-providers.ts
// AI SDK Provider factory — creates LanguageModel from Vega Provider config
// Supports Google AI Studio, Vertex AI (JWT + API Key), and Anthropic.
// OpenAI-compatible providers are now handled by direct fetch (src/routes/v1/chat.ts).

import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createAnthropic } from '@ai-sdk/anthropic';
import type { Provider } from './types.js';
import { getVertexAccessToken, getVertexServiceTierHeaders, isVertexApiKeyMode } from './google-auth.js';

// Cache of the verified working base URL for each Vertex model, keyed by
// `${projectId}:${location}:${modelId}`. Avoids re-running the 404 fallback on
// every request while keeping regional providers isolated.
const vertexBaseCache = new Map<string, string>();

// ---- AI SDK Model Factory ----

/**
 * Create an AI SDK LanguageModel from a Vega Provider config.
 * Uses the appropriate @ai-sdk/* provider for each backend.
 *
 * @param provider - Vega Provider record from D1
 * @param modelId - The specific model ID to use (e.g. "gpt-4o", "gemini-2.5-flash")
 * @returns LanguageModelV3 instance for use with streamText/generateText
 */
export function createModelFromProvider(
	provider: Provider,
	modelId: string,
) {
	switch (provider.type) {
		case 'google_ai_studio': {
			const google = createGoogleGenerativeAI({
				apiKey: provider.config.apiKey,
			});
			return google(modelId);
		}

		case 'vertex_ai': {
			const { projectId, location } = provider.config;
			// Default location `global` (Gemini 3.x models live there). Keep a
			// `us-central1` fallback in the candidate list for regional models.
			const loc = location || 'global';
			// Native Vertex API uses a full publisher resource path — a bare
			// `.../v1beta/models/{model}` returns HTTP 404 "Not Found".
			//
			// Gemini 3.x models (e.g. gemini-3.7-flash) are served under
			// `locations/global`, and host/region semantics differ between the
			// OpenAI-compat passthrough (global host) and the native API (regional
			// host). So we try a sequence of candidate base URLs and fall through
			// on a 404: global/regional host × configured/global location.
			// `name` must start with `google.vertex.` so the provider is treated as
			// Vertex (drops functionCall ids, uses Vertex streaming, etc.).
			const vertexName = 'google.vertex.ai';

			const isJwt = !isVertexApiKeyMode(provider.config);
			const jwtConfig = isJwt ? provider.config : undefined;

			// NOTE: use API version `v1`, NOT `v1beta` (verified against a live project).
			const base = (host: string, l: string) =>
				`https://${host}/v1/projects/${projectId}/locations/${l}/publishers/google`;

			// Candidate base URLs. `{loc}-aiplatform.googleapis.com` is NOT a valid
			// host when `loc === 'global'`, so skip it there. If we already learned a
			// working base for this model, put it first so the 404 fallback isn't
			// re-run on every request (which was costing latency).
			const cacheKey = `${projectId}:${loc}:${modelId}`;
			const cachedBase = vertexBaseCache.get(cacheKey);
			const candidatesRaw: string[] = [];
			if (loc !== 'global') {
				candidatesRaw.push(base('aiplatform.googleapis.com', loc));
				candidatesRaw.push(base(`${loc}-aiplatform.googleapis.com`, loc));
			}
			candidatesRaw.push(base('aiplatform.googleapis.com', 'global'));
			if (loc !== 'global' && loc !== 'us-central1') candidatesRaw.push(base('aiplatform.googleapis.com', 'us-central1'));
			if (cachedBase) candidatesRaw.unshift(cachedBase);
			const candidates = [...new Set(candidatesRaw)];
			const primaryBase = candidates[0];

			// Fetch wrapper: injects the JWT Bearer token (JWT mode) and, ONLY on 404
			// or network failure (never on 400/401/403/429/500), tries the alternate
			// candidate base URLs. Cancels discarded response bodies and caches the
			// working base on success.
			const vertexFetch = async (url: any, init?: any): Promise<Response> => {
				const tierHeaders = getVertexServiceTierHeaders(provider.config, modelId);
				const run = async (u: any): Promise<Response> => {
					const headers = new Headers(init?.headers);
					if (jwtConfig) {
						const token = await getVertexAccessToken(jwtConfig);
						headers.set('Authorization', `Bearer ${token}`);
						headers.set('x-goog-user-project', projectId);
						// Remove empty x-goog-api-key that the provider may inject
						headers.delete('x-goog-api-key');
					}
					for (const [k, v] of Object.entries(tierHeaders)) {
						headers.set(k, v);
					}
					return fetch(u, { ...init, headers });
				};
				const ok = (r: Response) => r.status >= 200 && r.status < 300;
				const sameBase = typeof url === 'string' && url.startsWith(primaryBase);

				let resp: Response | null = null;
				let shouldFallback = false;
				try {
					resp = await run(url);
					shouldFallback = resp.status === 404;
				} catch (err) {
					console.error(`[vega:vertex] fetch error on "${url}": ${(err as Error)?.message} (model "${modelId}")`);
					shouldFallback = true;
				}

				if (!sameBase) {
					return resp ?? new Response(JSON.stringify({ error: { message: 'Vertex fetch failed', type: 'server_error' } }), { status: 502 });
				}

				let workingBase = primaryBase;
				if (shouldFallback) {
					for (const alt of candidates.slice(1)) {
						if (alt === primaryBase) continue;
						const altUrl = alt + url.slice(primaryBase.length);
						let altResp: Response;
						try {
							altResp = await run(altUrl);
						} catch (err) {
							console.error(`[vega:vertex] fetch error on "${altUrl}": ${(err as Error)?.message}`);
							continue;
						}
						if (ok(altResp)) {
							if (resp) void resp.body?.cancel().catch(() => {});
							resp = altResp;
							workingBase = alt;
							break;
						}
						// If alt returned a non-404 status (e.g. 429/400/403), the endpoint exists — stop probing.
						if (altResp.status !== 404) {
							if (resp) void resp.body?.cancel().catch(() => {});
							resp = altResp;
							break;
						}
						if (resp) void resp.body?.cancel().catch(() => {});
						resp = altResp;
					}
				}
				const finalResp =
					resp ?? new Response(JSON.stringify({ error: { message: 'Vertex fetch failed', type: 'server_error' } }), { status: 502 });
				if (ok(finalResp) && workingBase !== primaryBase) vertexBaseCache.set(cacheKey, workingBase);
				return finalResp;
			};

			const google = createGoogleGenerativeAI({
				apiKey: isJwt ? '' : provider.config.apiKey,
				baseURL: primaryBase,
				name: vertexName,
				fetch: vertexFetch,
			});
			return google(modelId);
			}

		case 'anthropic': {
			const anthropic = createAnthropic({
				apiKey: provider.config.apiKey,
			});
			return anthropic(modelId);
		}

		default:
			throw new Error(`Unknown provider type: ${(provider as Provider).type}`);
	}
}
