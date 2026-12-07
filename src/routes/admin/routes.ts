// src/routes/admin/routes.ts
// Admin route topology and provider statistics.

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env } from '../../types.js';
import { getRouteTopology, loadProviders } from '../../router.js';
import { getCircuitState } from '../../circuit-breaker.js';

export const adminRouteTopologyRoutes = new Hono<{ Bindings: Env }>();

// GET /admin/routes — model route topology
adminRouteTopologyRoutes.get('/routes', async (c: Context<{ Bindings: Env }>) => {
	try {
		const { models, failoverEnabled } = await getRouteTopology(c.env);
		return c.json({
			models,
			failoverEnabled,
			generatedAt: new Date().toISOString(),
		});
	} catch (err) {
		console.error('Route topology error:', (err as Error).message);
		return c.json({ error: 'Failed to build route topology' }, 500);
	}
});

// GET /admin/routes/stats — real provider request/latency statistics from call_logs.
// Uses loadProviders() so providers without static/live model lists (e.g. Anthropic
// fallback providers) are still represented, and weights overview.averageLatencyMs
// strictly by positive-duration samples (`duration_ms > 0`).
adminRouteTopologyRoutes.get('/routes/stats', async (c: Context<{ Bindings: Env }>) => {
	try {
		const requestedHours = Number(c.req.query('hours') || '24');
		const periodHours = Number.isFinite(requestedHours)
			? Math.min(Math.max(Math.floor(requestedHours), 1), 168)
			: 24;

		const to = new Date();
		const from = new Date(to.getTime() - periodHours * 60 * 60 * 1000);
		const fromIso = from.toISOString();
		const toIso = to.toISOString();

		const bucketCount = 12;
		const bucketMs = (to.getTime() - from.getTime()) / bucketCount;

		// Parallelize independent lookups (topology + provider list + 2 log aggregations).
		const [topology, allProviders, rows, bucketRows] = await Promise.all([
			getRouteTopology(c.env),
			loadProviders(c.env),
			c.env.DB.prepare(
				`SELECT provider_id,
				        COUNT(*) AS request_count,
				        COUNT(CASE WHEN duration_ms > 0 THEN 1 END) AS latency_samples,
				        AVG(CASE WHEN duration_ms > 0 THEN duration_ms END) AS avg_latency_ms
				 FROM call_logs
				 WHERE timestamp >= ? AND timestamp <= ?
				 GROUP BY provider_id`,
			)
				.bind(fromIso, toIso)
				.all<{
					provider_id: string;
					request_count: number;
					latency_samples: number;
					avg_latency_ms: number | null;
				}>(),
			c.env.DB.prepare(
				`SELECT provider_id,
				        FLOOR(((julianday(timestamp) - julianday(?)) * 86400000.0) / ?) AS bucket,
				        COUNT(CASE WHEN duration_ms > 0 THEN 1 END) AS sample_count,
				        AVG(CASE WHEN duration_ms > 0 THEN duration_ms END) AS avg_latency_ms
				 FROM call_logs
				 WHERE timestamp >= ? AND timestamp <= ?
				 GROUP BY provider_id, bucket
				 ORDER BY bucket ASC`,
			)
				.bind(fromIso, bucketMs, fromIso, toIso)
				.all<{
					provider_id: string;
					bucket: number;
					sample_count: number;
					avg_latency_ms: number | null;
				}>(),
		]);

		const providerMap = new Map<string, { id: string; name: string; type: string; enabled: boolean }>();
		for (const p of allProviders) {
			providerMap.set(p.id, {
				id: p.id,
				name: p.name,
				type: p.type,
				enabled: p.enabled,
			});
		}

		const aggregate = new Map<string, { requests: number; latencySamples: number; latency: number | null }>();
		for (const row of rows.results || []) {
			aggregate.set(row.provider_id, {
				requests: Number(row.request_count) || 0,
				latencySamples: Number(row.latency_samples) || 0,
				latency: row.avg_latency_ms == null ? null : Number(row.avg_latency_ms),
			});
		}

		const providers = Array.from(providerMap.values()).map((provider) => ({
			...provider,
			requestCount: aggregate.get(provider.id)?.requests || 0,
			averageLatencyMs: aggregate.get(provider.id)?.latency ?? null,
		}));

		const trackedRequests = providers.reduce((sum, provider) => sum + provider.requestCount, 0);
		let latencyWeighted = 0;
		let latencySamples = 0;
		for (const provider of providers) {
			const agg = aggregate.get(provider.id);
			if (agg && agg.latency != null && agg.latencySamples > 0) {
				latencyWeighted += agg.latency * agg.latencySamples;
				latencySamples += agg.latencySamples;
			}
		}

		const healthyUpstreams = providers.filter(
			(provider) => provider.enabled && getCircuitState(provider.id) === 'closed',
		).length;

		// Merge clamped boundary buckets (e.g. timestamp === toIso) via weighted average
		// instead of overwriting the last bucket.
		const bucketAgg = new Map<string, Map<number, { sum: number; count: number }>>();
		for (const row of bucketRows.results || []) {
			const samples = Number(row.sample_count) || 0;
			if (row.avg_latency_ms == null || samples <= 0) continue;
			const idx = Math.min(Math.max(Math.floor(Number(row.bucket) || 0), 0), bucketCount - 1);
			let provBuckets = bucketAgg.get(row.provider_id);
			if (!provBuckets) {
				provBuckets = new Map();
				bucketAgg.set(row.provider_id, provBuckets);
			}
			const prev = provBuckets.get(idx) || { sum: 0, count: 0 };
			prev.sum += Number(row.avg_latency_ms) * samples;
			prev.count += samples;
			provBuckets.set(idx, prev);
		}

		const trackedProviderIds = providers
			.filter((provider) => provider.requestCount > 0 && provider.averageLatencyMs != null)
			.map((provider) => provider.id);
		const points = Array.from({ length: bucketCount }, (_, index) => ({
			timestamp: new Date(from.getTime() + index * bucketMs).toISOString(),
			providers: Object.fromEntries(
				trackedProviderIds.map((providerId) => {
					const entry = bucketAgg.get(providerId)?.get(index);
					return [providerId, entry && entry.count > 0 ? entry.sum / entry.count : null];
				}),
			),
		}));

		return c.json({
			periodHours,
			from: fromIso,
			to: toIso,
			overview: {
				models: topology.models.length,
				upstreams: providers.length,
				healthyUpstreams,
				trackedRequests,
				averageLatencyMs: latencySamples > 0 ? latencyWeighted / latencySamples : null,
			},
			providers,
			latency: {
				providerIds: trackedProviderIds,
				points,
			},
		});
	} catch (err) {
		console.error('Route statistics error:', (err as Error).message);
		return c.json({ error: 'Failed to build route statistics' }, 500);
	}
});
