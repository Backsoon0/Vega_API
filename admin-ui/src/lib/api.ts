// API client for Vega API admin endpoints
// All requests go to /admin/* on the same origin

import { writable, get } from 'svelte/store';

let _authToken = '';
let _restored = false;

// Restore token from localStorage on load
if (typeof window !== 'undefined') {
  const saved = localStorage.getItem('admin_token');
  if (saved) _authToken = saved;
  _restored = true;
}

// Live-updating auth token (reactive for components)
export const authToken = writable(_authToken);

function setToken(token: string) {
  _authToken = token;
  authToken.set(token);
  localStorage.setItem('admin_token', token);
}

function clearToken() {
  _authToken = '';
  authToken.set('');
  localStorage.removeItem('admin_token');
}

if (typeof window !== 'undefined') {
  window.addEventListener('vega:unauthorized', () => clearToken());
}

function isAuthenticated() {
  return !!_authToken;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

async function request(
  method: string,
  path: string,
  body?: unknown,
  opts?: RequestOptions,
): Promise<{ ok: boolean; status: number; data: any }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (_authToken) {
    headers['Authorization'] = `Bearer ${_authToken}`;
  }

  const fetchOpts: RequestInit = { method, headers };
  if (body !== undefined) {
    fetchOpts.body = JSON.stringify(body);
  }
  if (opts?.signal) {
    fetchOpts.signal = opts.signal;
  }

  const resp = await fetch(`/admin${path}`, fetchOpts);
  let data;
  try {
    data = await resp.json();
  } catch {
    data = {};
  }

  // Auto-logout on 401
  if (resp.status === 401) {
    clearToken();
  }

  return { ok: resp.ok, status: resp.status, data };
}

// Auth
export async function login(password: string) {
  const { ok, data } = await request('POST', '/auth', { password });
  if (ok && data.token) {
    setToken(data.token);
  }
  return { ok, ...data };
}

export async function checkAuth(): Promise<boolean> {
  if (!_authToken) return false;
  const { ok } = await request('GET', '/check');
  if (!ok) clearToken();
  return ok;
}

// Providers
export async function getProviders() {
  const { ok, data } = await request('GET', '/providers');
  if (!ok) throw new Error(data.error || 'Failed to fetch providers');
  return data as Provider[];
}

export async function createProvider(provider: ProviderInput) {
  const { ok, data } = await request('POST', '/providers', provider);
  if (!ok) throw new Error(data.error || 'Failed to create provider');
  return data;
}

export async function updateProvider(id: string, provider: ProviderInput) {
  const { ok, data } = await request(
    'PUT',
    `/providers/${encodeURIComponent(id)}`,
    provider,
  );
  if (!ok) throw new Error(data.error || 'Failed to update provider');
  return data;
}

export async function deleteProvider(id: string) {
  const { ok, data } = await request(
    'DELETE',
    `/providers/${encodeURIComponent(id)}`,
  );
  if (!ok) throw new Error(data.error || 'Failed to delete provider');
}

// Provider preset templates (feature 2)
export interface ProviderTemplate {
  id: string;
  label: string;
  type: 'openai' | 'google_ai_studio' | 'vertex_ai' | 'anthropic';
  description: string;
  config: Record<string, string>;
  weight?: number;
}

export async function getProviderTemplates(): Promise<ProviderTemplate[]> {
  const { ok, data } = await request('GET', '/provider-templates');
  if (!ok) throw new Error(data.error || '获取模板失败');
  return data as ProviderTemplate[];
}

// Model aliases (feature 1)
export interface ModelAlias {
  id: number;
  alias: string;
  target: string;
  providerId: string | null;
  enabled: boolean;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export async function getAliases(): Promise<ModelAlias[]> {
  const { ok, data } = await request('GET', '/aliases');
  if (!ok) throw new Error(data.error || '获取别名失败');
  return data as ModelAlias[];
}

export async function createAlias(input: {
  alias: string; target: string; providerId?: string | null; enabled?: boolean; description?: string;
}) {
  const { ok, data } = await request('POST', '/aliases', input);
  if (!ok) throw new Error(data.error || '创建别名失败');
  return data as ModelAlias;
}

export async function updateAlias(id: number, input: {
  alias: string; target: string; providerId?: string | null; enabled?: boolean; description?: string;
}) {
  const { ok, data } = await request('PUT', `/aliases/${id}`, input);
  if (!ok) throw new Error(data.error || '更新别名失败');
  return data as ModelAlias;
}

export async function deleteAlias(id: number) {
  const { ok, data } = await request('DELETE', `/aliases/${id}`);
  if (!ok) throw new Error(data.error || '删除别名失败');
  return data;
}

export async function toggleAliasEnabled(id: number, enabled: boolean) {
  const { ok, data } = await request('PATCH', `/aliases/${id}/enabled`, { enabled });
  if (!ok) throw new Error(data.error || '切换别名状态失败');
  return data;
}

// Client API Key
export async function getClientKey() {
  const { ok, data } = await request('GET', '/client-key');
  return data as ClientKeyInfo;
}

export async function setClientKey(key?: string, generate?: boolean) {
  const { ok, data } = await request('POST', '/client-key', {
    key,
    generate,
  });
  if (!ok) throw new Error(data.error || 'Failed to set API key');
  return data as { ok: boolean; message: string; masked: string; fullKey: string; configured: boolean };
}

export async function deleteClientKey() {
  const { ok, data } = await request('DELETE', '/client-key');
  if (!ok) throw new Error(data.error || 'Failed to delete API key');
  return data;
}

export async function revealClientKey() {
  const { ok, data } = await request('GET', '/client-key?reveal=true');
  if (!ok) throw new Error(data.error || 'Failed to reveal API key');
  return data as ClientKeyInfo & { fullKey?: string };
}

// Password
export async function changePassword(currentPassword: string, newPassword: string) {
  const { ok, data } = await request('POST', '/change-password', {
    currentPassword,
    newPassword,
  });
  if (ok && data.token) {
    setToken(data.token);
  }
  return { ok, ...data };
}

// Fail2ban
export async function getFail2banConfig() {
  const { data } = await request('GET', '/fail2ban-config');
  return data;
}

// Usage statistics
export async function getUsage(from?: string, to?: string) {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  const qs = params.toString();
  const { data } = await request('GET', `/usage${qs ? `?${qs}` : ''}`);
  return data as UsageData;
}

// Call logs (with AbortController support)
export async function getCallLogs(params: URLSearchParams, signal?: AbortSignal) {
  const qs = params.toString();
  const { ok, data } = await request('GET', `/logs${qs ? `?${qs}` : ''}`, undefined, { signal });
  if (!ok) throw new Error(data.error || 'Failed to fetch logs');
  return data as { logs: LogEntry[]; total: number; hasMore: boolean };
}

// Clear all call logs (one-click wipe). Only detail records are removed;
// aggregated usage statistics (usage_daily) are kept.
export async function clearCallLogs() {
  const { ok, data } = await request('DELETE', '/logs');
  if (!ok) throw new Error(data.error || '清空记录失败');
  return data as { ok: boolean; deleted: number; message: string };
}

export interface UsageData {
  totals?: Record<string, { calls: number; promptTokens: number; completionTokens: number }>;
  total?: { calls: number; promptTokens: number; completionTokens: number };
  byProvider?: Record<string, { calls: number; promptTokens: number; completionTokens: number }>;
  daily?: Record<string, { calls: number; promptTokens: number; completionTokens: number }>;
}

// Multi-key API keys
export async function getApiKeys() {
	const { ok, data } = await request('GET', '/api-keys');
	if (!ok) throw new Error(data.error || '获取密钥列表失败');
	return data as { keys: ApiKeyInfo[]; hasLegacyKey: boolean };
}

export interface ApiKeyQuotaInput {
	quotaCalls?: number | null;
	quotaTokens?: number | null;
	quotaPeriod?: 'day' | 'month';
}

export async function createApiKey(name: string, key?: string, generate?: boolean, quota?: ApiKeyQuotaInput) {
	const { ok, data } = await request('POST', '/api-keys', { name, key, generate, ...(quota ? { quota } : {}) });
	if (!ok) throw new Error(data.error || '创建密钥失败');
	return data as { ok: boolean; message: string; key: ApiKeyInfo; fullKey: string };
}

export async function updateApiKeyQuota(id: number, quota: ApiKeyQuotaInput) {
	const { ok, data } = await request('PUT', `/api-keys/${id}`, { quota });
	if (!ok) throw new Error(data.error || '更新配额失败');
	return data;
}

export async function deleteApiKey(id: number) {
	const { ok, data } = await request('DELETE', `/api-keys/${id}`);
	if (!ok) throw new Error(data.error || '删除密钥失败');
	return data;
}

export async function renameApiKey(id: number, name: string) {
	const { ok, data } = await request('PUT', `/api-keys/${id}`, { name });
	if (!ok) throw new Error(data.error || '重命名密钥失败');
	return data;
}

export async function migrateLegacyKey(name: string) {
	const { ok, data } = await request('POST', '/api-keys/legacy/migrate', { name });
	if (!ok) throw new Error(data.error || '迁移旧版密钥失败');
	return data as { ok: boolean; message: string; key: ApiKeyInfo };
}

export async function deleteLegacyKey() {
	const { ok, data } = await request('DELETE', '/api-keys/legacy');
	if (!ok) throw new Error(data.error || '删除旧版密钥失败');
	return data;
}

// Playground — fetch live models for a provider
export async function getProviderModels(providerId: string): Promise<string[]> {
	const headers: Record<string, string> = {};
	if (_authToken) headers['Authorization'] = `Bearer ${_authToken}`;
	const resp = await fetch(`/admin/playground/models/${encodeURIComponent(providerId)}`, { headers });
	if (resp.status === 401) {
		clearToken();
	}
	if (!resp.ok) throw new Error(`Failed to fetch models: ${resp.status}`);
	const data = await resp.json();
	return data.models || [];
}

// Playground — chat with a provider+model (streaming)
export interface PlaygroundChatMessage {
	role: string;
	content: string;
}

export interface PlaygroundChatEvent {
	type: 'text-delta' | 'reasoning-delta' | 'done' | 'error';
	text?: string;
	message?: string;
	usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
}

export interface PlaygroundChatResult {
	content: string | null;
	reasoning: string | null;
	usage: { promptTokens: number; completionTokens: number; totalTokens: number };
}

export interface PlaygroundChatOptions {
	signal?: AbortSignal;
	stream?: boolean;
}

export async function* playgroundChat(
	providerId: string,
	model: string,
	messages: PlaygroundChatMessage[],
	signalOrOpts?: AbortSignal | PlaygroundChatOptions,
): AsyncGenerator<PlaygroundChatEvent> {
	const opts: PlaygroundChatOptions =
		signalOrOpts instanceof AbortSignal ? { signal: signalOrOpts } : (signalOrOpts || {});
	const stream = opts.stream !== false;

	const headers: Record<string, string> = { 'Content-Type': 'application/json' };
	if (_authToken) headers['Authorization'] = `Bearer ${_authToken}`;

	const resp = await fetch('/admin/playground/chat', {
		method: 'POST',
		headers,
		body: JSON.stringify({ providerId, model, messages, stream }),
		signal: opts.signal,
	});

	if (!resp.ok) {
		if (resp.status === 401) {
			clearToken();
		}
		let err: any;
		try { err = await resp.json(); } catch { err = {}; }
		throw new Error(err.error || `HTTP ${resp.status}`);
	}

	if (!stream) {
		const data: PlaygroundChatResult = await resp.json();
		if (data.reasoning) {
			yield { type: 'reasoning-delta', text: data.reasoning };
		}
		if (data.content) {
			yield { type: 'text-delta', text: data.content };
		}
		yield {
			type: 'done',
			usage: data.usage || { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
		};
		return;
	}

	if (!resp.body) {
		throw new Error('Upstream returned an empty stream body');
	}
	const reader = resp.body.getReader();
	const decoder = new TextDecoder();
	let buf = '';

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buf += decoder.decode(value, { stream: true });

			let nl: number;
			while ((nl = buf.indexOf('\n')) >= 0) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				if (!line.trim()) continue;
				try {
					yield JSON.parse(line) as PlaygroundChatEvent;
				} catch { /* skip invalid lines */ }
			}
		}
		// Flush remaining multi-byte UTF-8 sequence and trailing NDJSON line
		buf += decoder.decode();
		const tail = buf.trim();
		if (tail) {
			try {
				yield JSON.parse(tail) as PlaygroundChatEvent;
			} catch { /* skip incomplete trailing line */ }
		}
	} finally {
		reader.releaseLock();
	}
}

// Settings
export async function getSettings() {
	const { ok, data } = await request('GET', '/settings');
	if (!ok) throw new Error(data.error || '获取设置失败');
	return data as {
		failoverEnabled: boolean;
		circuitBreakerThreshold: number;
		circuitBreakerCooldownSeconds: number;
		logRetentionLimit: number;
		platform?: string;
		database?: string;
		databaseHost?: string;
		deploymentModel?: string;
		nodeVersion?: string | null;
	};
}

export async function updateSettings(settings: { failoverEnabled?: boolean; circuitBreakerThreshold?: number; circuitBreakerCooldownSeconds?: number; logRetentionLimit?: number }) {
	const { ok, data } = await request('PUT', '/settings', settings);
	if (!ok) throw new Error(data.error || '保存设置失败');
	return data;
}

// Route topology — read-only model → provider routing visualization.
// The tree data is computed server-side (router.getRouteTopology), never derived here.
export async function getRoutes() {
	const { ok, data } = await request('GET', '/routes');
	if (!ok) throw new Error(data.error || '获取路由拓扑失败');
	return data as RouteTopologyResponse;
}

// Types
export interface ApiKeyInfo {
	id: number;
	name: string;
	createdAt: string;
	lastUsedAt: string | null;
	quotaCalls: number | null;
	quotaTokens: number | null;
	quotaPeriod: 'day' | 'month';
	usageCalls: number;
	usageTokens: number;
}

// 用量报表 — GET /admin/usage/report?hours=N&tz=<分钟>
// hours <= 24 返回按小时序列（date = UTC 小时键 'YYYY-MM-DDTHH'，前端按本地时区渲染标签）；
// 更长范围返回按天序列（date = 查看者本地日历日 'YYYY-MM-DD'，由后端按 tz 切分）
export interface UsageReport {
	granularity: 'hour' | 'day';
	hours: number | null;
	days: number;
	tzOffsetMinutes: number;
	series: Array<{ date: string; calls: number; tokens: number }>;
	byModel: Array<{ model: string; calls: number; tokens: number }>;
	byKey: Array<{ keyName: string; calls: number; tokens: number }>;
}

/** Viewer's UTC offset in minutes east of UTC (UTC+8 → 480). */
export function localTzOffsetMinutes(): number {
	return -new Date().getTimezoneOffset();
}

/**
 * Range ≤ 24h → hourly buckets, longer ranges → daily buckets (server decides).
 * The browser's UTC offset is sent along so the server can split daily buckets by
 * the VIEWER's local day.
 */
export async function getUsageReport(hours = 24, tzOffsetMinutes = localTzOffsetMinutes()) {
	const tz = Math.round(tzOffsetMinutes) || 0;
	const { ok, data } = await request('GET', `/usage/report?hours=${hours}&tz=${tz}`);
	if (!ok) throw new Error(data.error || '获取用量报表失败');
	return data as UsageReport;
}

export interface Provider {
  id: string;
  type: 'vertex_ai' | 'google_ai_studio' | 'openai' | 'anthropic';
  name: string;
  enabled: boolean;
  config: Record<string, string>;
  models: string[];
  weight: number;
  hiddenModels?: string[];
}

export interface ProviderInput {
  id?: string;
  type: string;
  name: string;
  enabled: boolean;
  config: Record<string, string>;
  models: string[];
  weight: number;
  hiddenModels?: string[];
}

export interface ClientKeyInfo {
  configured: boolean;
  masked?: string;
  length?: number;
  prefix?: string;
  message?: string;
}

export interface LogEntry {
	id: number;
	timestamp: string;
	ip: string;
	providerId: string;
	model: string;
	promptTokens: number;
	completionTokens: number;
	durationMs: number;
	success: boolean;
	requestId: string;
	isStream: boolean;
	extra: Record<string, string>;
	cacheReadInputTokens: number;
	cacheCreationInputTokens: number;
	apiKeyName: string;
}

// Export state getters
export { isAuthenticated, clearToken };

// Route topology types (mirror of src/router.ts DTO)
export type RoutingMode = 'priority' | 'failover' | 'weighted';
export type MatchedBy = 'live' | 'configured' | 'prefix' | 'fallback';
export type CircuitState = 'closed' | 'open' | 'half-open';

export interface RouteTopologyProvider {
	id: string;
	name: string;
	type: string;
	enabled: boolean;
	weight: number;
	matchedBy: MatchedBy;
	matchedModel: string;
	matchedPattern?: string;
	modelConfigured: boolean;
	circuitState: CircuitState;
}

export interface RouteTopologyModel {
	id: string;
	routingMode: RoutingMode;
	failoverEnabled: boolean;
	providers: RouteTopologyProvider[];
}

export interface RouteTopologyResponse {
	models: RouteTopologyModel[];
	failoverEnabled: boolean;
	generatedAt?: string;
}
