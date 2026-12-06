// src/upstream-errors.ts
// Helpers for building safe, JSON-parseable, proxy-safe error responses from
// upstream provider replies.
//
// Two problems solved here:
// 1. A proxied upstream can return a non-JSON body on error (HTML from
//    Cloudflare, a WAF, or an API gateway) or a JSON array (Google AI Studio's
//    `[{"error":{...}}]`). Clients expecting a JSON error object (e.g. Rikka /
//    kotlinx.serialization) choke with JSON parse errors instead of showing the
//    real error message.
// 2. When Vega itself runs behind Cloudflare's reverse proxy (e.g. Cloud Run +
//    Cloudflare Orange Cloud DNS), Cloudflare intercepts origin HTTP 502 and
//    504 responses on Free/Pro/Business plans and overwrites Vega's JSON body
//    with Cloudflare's branded HTML error page (`<!DOCTYPE html><!--[if lt IE 7]>...`).
//    Preserving real upstream 4xx/500/503 statuses and mapping 502/504/52x to
//    503 ensures Cloudflare passes Vega's JSON error body through untouched.

export type ApiErrorDialect = 'openai' | 'google' | 'anthropic';

/**
 * Map an HTTP status code to one that reverse proxies (especially Cloudflare
 * Orange Cloud in front of Cloud Run / Vercel) pass through with its JSON body
 * intact instead of replacing with an HTML gateway error page.
 *
 * - Real 4xx client errors (400, 401, 402, 403, 404, 408, 413, 422, 429, ...)
 *   are preserved as-is.
 * - 500 and 503 are preserved as-is (Cloudflare passes through non-empty bodies).
 * - 502, 504, Cloudflare-reserved 520-530, and unknown/network/timeout errors
 *   map to 503 Service Unavailable (with `error.type` still distinguishing
 *   `timeout_error` vs `server_error` / `overloaded_error`).
 */
export function toProxySafeErrorStatus(status: number | undefined, isTimeout = false): number {
	if (typeof status === 'number' && Number.isFinite(status)) {
		if (status >= 400 && status < 500 && status !== 499) {
			return status;
		}
		if (status === 500 || status === 503) {
			return status;
		}
	}
	// Map 502, 504, 520+, timeouts, and network errors to 503 so Cloudflare Proxy
	// does not overwrite the JSON error response with an HTML error page.
	void isTimeout;
	return 503;
}

/** Determine a dialect-appropriate error `type` string for a given HTTP status. */
export function errorTypeForStatus(
	status: number,
	isTimeout = false,
	dialect: ApiErrorDialect = 'openai',
): string {
	if (isTimeout) return 'timeout_error';
	if (status === 429) return 'rate_limit_error';
	if (status === 401) return 'authentication_error';
	if (status === 403) return 'permission_error';
	if (status === 404) return 'not_found_error';
	if (status >= 400 && status < 500) return 'invalid_request_error';
	if (dialect === 'anthropic') {
		return status === 503 || status === 529 ? 'overloaded_error' : 'api_error';
	}
	return 'server_error';
}

function googleStatusForCode(status: number, isTimeout = false): string {
	if (isTimeout) return 'DEADLINE_EXCEEDED';
	switch (status) {
		case 400: return 'INVALID_ARGUMENT';
		case 401: return 'UNAUTHENTICATED';
		case 403: return 'PERMISSION_DENIED';
		case 404: return 'NOT_FOUND';
		case 429: return 'RESOURCE_EXHAUSTED';
		case 500: return 'INTERNAL';
		case 503: return 'UNAVAILABLE';
		default: return status >= 400 && status < 500 ? 'INVALID_ARGUMENT' : 'UNAVAILABLE';
	}
}

/** Check whether a Response advertises an HTML content type. */
export function isHtmlResponse(response: Response): boolean {
	const ct = (response.headers.get('content-type') || '').toLowerCase();
	return ct.includes('text/html') || ct.includes('application/xhtml');
}

function decodeBasicHtmlEntities(text: string): string {
	return text
		.replace(/&amp;/gi, '&')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&nbsp;/gi, ' ');
}

/** Extract a concise human-readable summary (preferring `<title>`) from HTML. */
function extractHtmlSummary(html: string, maxLen: number): string {
	const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
	if (titleMatch?.[1]) {
		const title = decodeBasicHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim();
		if (title) return title.slice(0, maxLen);
	}
	const stripped = decodeBasicHtmlEntities(
		html
			.replace(/<script[\s\S]*?<\/script>/gi, ' ')
			.replace(/<style[\s\S]*?<\/style>/gi, ' ')
			.replace(/<!--[\s\S]*?-->/g, ' ')
			.replace(/<[^>]+>/g, ' '),
	)
		.replace(/\s+/g, ' ')
		.trim();
	return stripped.slice(0, maxLen);
}

/**
 * Extract a concise, human-readable error message from an upstream response body.
 * Handles:
 * - Standard JSON objects: `{ error: { message } }`, `{ error: "..." }`, `{ message }`, `{ detail }`
 * - Google AI Studio / Vertex JSON arrays: `[{ error: { code, message } }]`
 * - HTML error pages: extracts `<title>` or stripped text instead of raw markup
 * - Plain text: trims and collapses whitespace
 */
export function extractUpstreamErrorMessage(raw: string, maxLen = 400): string {
	if (!raw || !raw.trim()) return '';
	const trimmed = raw.trim();

	try {
		const parsed = JSON.parse(trimmed);
		const obj = Array.isArray(parsed) ? parsed[0] : parsed;
		if (obj && typeof obj === 'object') {
			const rec = obj as Record<string, any>;
			if (typeof rec.error?.message === 'string' && rec.error.message.trim()) {
				return rec.error.message.trim().slice(0, maxLen);
			}
			if (typeof rec.error === 'string' && rec.error.trim()) {
				return rec.error.trim().slice(0, maxLen);
			}
			if (typeof rec.message === 'string' && rec.message.trim()) {
				return rec.message.trim().slice(0, maxLen);
			}
			if (typeof rec.detail === 'string' && rec.detail.trim()) {
				return rec.detail.trim().slice(0, maxLen);
			}
		}
		return JSON.stringify(obj).slice(0, maxLen);
	} catch {
		if (/^<!doctype\s+html|^<html[\s>]|<title[\s>]/i.test(trimmed)) {
			return extractHtmlSummary(trimmed, maxLen);
		}
		return trimmed.replace(/\s+/g, ' ').slice(0, maxLen);
	}
}

/** Format a JSON error body matching the requested client API dialect. */
export function formatDialectErrorBody(
	message: string,
	status: number,
	dialect: ApiErrorDialect = 'openai',
	isTimeout = false,
): string {
	if (dialect === 'google') {
		return JSON.stringify({
			error: {
				code: status,
				message,
				status: googleStatusForCode(status, isTimeout),
			},
		});
	}
	if (dialect === 'anthropic') {
		return JSON.stringify({
			type: 'error',
			error: {
				type: errorTypeForStatus(status, isTimeout, 'anthropic'),
				message,
			},
		});
	}
	return JSON.stringify({
		error: {
			message,
			type: errorTypeForStatus(status, isTimeout, 'openai'),
		},
	});
}

/**
 * Build error-response headers with retry guidance for the client.
 * Passes through Retry-After from upstream, sets x-should-retry based on status.
 */
export function buildErrorHeaders(
	baseHeaders: Record<string, string>,
	upstreamStatus: number,
	upstreamHeaders?: Headers,
): Record<string, string> {
	const headers: Record<string, string> = { ...baseHeaders };
	// Passthrough Retry-After from upstream (rate limit, maintenance)
	if (upstreamHeaders) {
		const retryAfter = upstreamHeaders.get('Retry-After') || upstreamHeaders.get('retry-after');
		if (retryAfter) headers['Retry-After'] = retryAfter;
	}
	// Signal client SDKs whether to retry
	if (upstreamStatus === 429 || upstreamStatus >= 500) {
		headers['x-should-retry'] = 'true';
	} else {
		headers['x-should-retry'] = 'false';
	}
	return headers;
}

/**
 * Ensure the body sent to the client parses as a dialect-valid JSON error object.
 * - Empty body → clean dialect JSON error.
 * - Already-valid JSON object matching the dialect → passed through verbatim.
 * - JSON array (e.g. Google `[{"error":{...}}]`) or mismatched shape → unwrapped
 *   and normalized into a clean JSON error object for the client's dialect.
 * - Non-JSON (HTML error page, plain text) → summarized (preferring HTML `<title>`)
 *   and wrapped in a JSON error object so the client never receives unparseable HTML.
 */
export function toJsonErrorBody(
	errText: string,
	fallbackMessage: string,
	dialect: ApiErrorDialect = 'openai',
	status = 500,
): string {
	if (!errText || !errText.trim()) {
		return formatDialectErrorBody(fallbackMessage, status, dialect);
	}

	try {
		const parsed = JSON.parse(errText);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			const rec = parsed as Record<string, any>;
			const hasErrorMsg = typeof rec.error?.message === 'string';
			if (dialect === 'anthropic') {
				if (rec.type === 'error' && hasErrorMsg) return errText;
			} else if (hasErrorMsg) {
				return errText;
			}
		}
		// Array (e.g. Google `[{"error": ...}]`) or non-standard JSON shape —
		// normalize into a clean object matching the client's API dialect.
		const detail = extractUpstreamErrorMessage(errText);
		return formatDialectErrorBody(detail || fallbackMessage, status, dialect);
	} catch {
		// Non-JSON (e.g. an HTML error page) — summarize and wrap in a JSON error object.
		const summary = extractUpstreamErrorMessage(errText, 300);
		const msg = summary
			? `${fallbackMessage} (non-JSON upstream response): ${summary}`
			: `${fallbackMessage} (non-JSON upstream response)`;
		return formatDialectErrorBody(msg, status, dialect);
	}
}
