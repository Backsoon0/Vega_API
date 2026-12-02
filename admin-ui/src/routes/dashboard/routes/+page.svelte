<script lang="ts">
	import { getRoutes } from "$lib/api";
	import type { RouteTopologyModel } from "$lib/api";
	import {
		emptyTreeState,
		expandAll,
		collapseAll,
		filterModels,
		modelStats,
		providerHealth,
		toggleSetKey,
		MODE_LABELS,
		MATCHED_BY_LABELS,
		HEALTH_LABELS,
		type StatusFilter,
		type ModeFilter,
		type TreeState,
	} from "$lib/route-topology";
	import { getRouteStats, formatLatency, type RouteStatsResponse } from "$lib/route-stats";
	import { copyToClipboard, formatClockLocal, formatDayClockLocal } from "$lib/utils";
	import { toasts } from "$lib/toast-store";
	import Spinner from "$lib/Spinner.svelte";
	import CustomSelect from "$lib/CustomSelect.svelte";
	import EChart from "$lib/EChart.svelte";
	import { chartPalette, chartAxes, SERIES_COLORS } from "$lib/chart-theme";
	import { RefreshCw, Search, ChevronDown, ChevronRight, ListTree, BarChart3, Activity, Copy, Check } from "lucide-svelte";

	let models = $state<RouteTopologyModel[]>([]);
	let failoverEnabledGlobal = $state(true);
	let generatedAt = $state("");
	let loading = $state(true);
	let statsLoading = $state(true);
	let error = $state("");
	let statsError = $state("");
	let lastRefreshed = $state("");
	let periodHours = $state(24);
	let routeStats = $state<RouteStatsResponse | null>(null);
	let statsInitialized = false;

	let query = $state("");
	let statusFilter = $state<StatusFilter>("all");
	let modeFilter = $state<ModeFilter>("all");
	let expanded = $state<TreeState>(emptyTreeState());

	function groupKey(modelId: string) { return `route:${modelId}`; }
	function providerKey(modelId: string, providerId: string) { return `${modelId}::${providerId}`; }
	function toggleModel(id: string) { expanded = { ...expanded, models: toggleSetKey(expanded.models, id) }; }
	function toggleGroup(id: string) { expanded = { ...expanded, groups: toggleSetKey(expanded.groups, groupKey(id)) }; }
	function toggleProvider(modelId: string, providerId: string) {
		expanded = { ...expanded, providers: toggleSetKey(expanded.providers, providerKey(modelId, providerId)) };
	}
	function handleExpandAll() { expanded = expandAll(filtered); }
	function handleCollapseAll() { expanded = collapseAll(); }

	// ---- 复制模型名称 ----
	let copiedId = $state("");
	let copiedTimer: ReturnType<typeof setTimeout> | undefined;

	async function copyModelName(modelId: string, event: MouseEvent) {
		// 行本身是展开/收起开关，别把点击冒泡上去
		event.stopPropagation();
		const ok = await copyToClipboard(modelId);
		if (!ok) {
			toasts.show("复制失败，请手动选择复制", "error");
			return;
		}
		toasts.show(`已复制：${modelId}`);
		copiedId = modelId;
		clearTimeout(copiedTimer);
		copiedTimer = setTimeout(() => { if (copiedId === modelId) copiedId = ""; }, 1600);
	}

	function handleRowKeydown(event: KeyboardEvent, modelId: string) {
		if (event.key === "Enter" || event.key === " ") {
			event.preventDefault();
			toggleModel(modelId);
		}
	}

	async function loadRoutes() {
		loading = true;
		error = "";
		try {
			const res = await getRoutes();
			models = res.models || [];
			failoverEnabledGlobal = res.failoverEnabled;
			generatedAt = res.generatedAt || "";
			lastRefreshed = generatedAt
				? new Date(generatedAt).toLocaleTimeString("zh-CN", { hour12: false })
				: new Date().toLocaleTimeString("zh-CN", { hour12: false });
		} catch (err: any) {
			error = err?.message || "加载路由拓扑失败";
		} finally {
			loading = false;
		}
	}

	async function loadStats() {
		statsLoading = true;
		statsError = "";
		try {
			routeStats = await getRouteStats(periodHours);
		} catch (err: any) {
			statsError = err?.message || "加载路由统计失败";
		} finally {
			statsLoading = false;
		}
	}

	async function loadAll() {
		await Promise.all([loadRoutes(), loadStats()]);
	}

	$effect(() => { loadAll(); });
	$effect(() => {
		const hours = periodHours;
		if (!statsInitialized) {
			statsInitialized = true;
			return;
		}
		if (hours) loadStats();
	});

	const filtered = $derived(filterModels(models, { query, status: statusFilter, mode: modeFilter }));
	const barProviders = $derived(
		[...(routeStats?.providers || [])]
			.filter((provider) => Number.isFinite(provider.requestCount) && provider.requestCount >= 0)
			.sort((a, b) => b.requestCount - a.requestCount)
			.slice(0, 10),
	);
	const chartProviders = $derived(
		[...(routeStats?.providers || [])]
			.filter((provider) => provider.averageLatencyMs != null && Number.isFinite(provider.averageLatencyMs))
			.sort((a, b) => b.requestCount - a.requestCount)
			.slice(0, 6),
	);
	const chartPoints = $derived(routeStats?.latency.points || []);
	// 桶时间戳是 UTC；轴标签按用户本地时区渲染。范围跨天（>24h）时补上日期，
	// 免得 12 个桶出现重复的 "HH:MM"。
	const pointLabel = (ts: string) => (periodHours <= 24 ? formatClockLocal(ts) : formatDayClockLocal(ts));

	// ---- ECharts options (Code Dark themed) ----
	const pal = $derived(chartPalette());
	const axes = $derived(chartAxes(pal));

	const barOption = $derived({
		...axes,
		color: [pal.cta],
		tooltip: { ...axes.tooltip, trigger: "axis", axisPointer: { type: "shadow" } },
		grid: { left: 8, right: 24, top: 8, bottom: 4, containLabel: true },
		xAxis: { ...axes.xAxis, type: "value", minInterval: 1 },
		yAxis: { ...axes.yAxis, type: "category", inverse: true, data: barProviders.map((p) => p.name) },
		series: [
			{
				name: "请求量",
				type: "bar",
				barMaxWidth: 14,
				itemStyle: { borderRadius: [0, 4, 4, 0] },
				data: barProviders.map((p) => p.requestCount),
			},
		],
	});

	const latencyOption = $derived({
		...axes,
		color: SERIES_COLORS,
		tooltip: { ...axes.tooltip, trigger: "axis" },
		legend: { ...axes.legend, type: "scroll", data: chartProviders.map((p) => p.name) },
		xAxis: { ...axes.xAxis, type: "category", boundaryGap: false, data: chartPoints.map((pt) => pointLabel(pt.timestamp)) },
		yAxis: { ...axes.yAxis, type: "value", name: "ms", nameTextStyle: { color: pal.muted, fontSize: 10 } },
		series: chartProviders.map((provider) => ({
			name: provider.name,
			type: "line",
			connectNulls: true,
			showSymbol: false,
			smooth: 0.2,
			lineStyle: { width: 2 },
			data: chartPoints.map((pt) => {
				const v = pt.providers[provider.id];
				return v != null && Number.isFinite(v) ? v : null;
			}),
		})),
	});

	function typeLabel(type: string) {
		return type === "vertex_ai" ? "Vertex" : type === "google_ai_studio" ? "Studio" : type === "anthropic" ? "Anthropic" : "OpenAI";
	}

	const TYPE_TAG: Record<string, string> = {
		openai: "tag-openai",
		vertex_ai: "tag-vertex",
		google_ai_studio: "tag-studio",
		anthropic: "tag-anthropic",
	};
	const HEALTH_DOT: Record<string, string> = {
		healthy: "var(--success)",
		"half-open": "var(--warning)",
		open: "var(--danger)",
		disabled: "var(--muted)",
	};
	const HEALTH_COLOR: Record<string, string> = {
		healthy: "var(--success)",
		"half-open": "var(--warning)",
		open: "var(--danger)",
		disabled: "var(--muted)",
	};
	const MODE_TAG: Record<string, string> = {
		failover: "chip-cta",
		weighted: "chip-accent",
		priority: "chip-muted",
	};

	// ---- Custom dropdown option lists (native <select> popups render light) ----
	const periodOptions = [
		{ value: 6, label: "最近 6 小时" },
		{ value: 24, label: "最近 24 小时" },
		{ value: 72, label: "最近 3 天" },
		{ value: 168, label: "最近 7 天" },
	];
	const statusOptions = [
		{ value: "all", label: "全部状态" },
		{ value: "healthy", label: "Healthy" },
		{ value: "half-open", label: "Half Open" },
		{ value: "open", label: "Circuit Open" },
		{ value: "disabled", label: "Disabled" },
	];
	const modeOptions = [
		{ value: "all", label: "全部路由模式" },
		{ value: "priority", label: "Priority" },
		{ value: "failover", label: "Failover" },
		{ value: "weighted", label: "Weighted" },
	];
</script>

<svelte:head><title>路由拓扑 — Vega API</title></svelte:head>

<div class="page-head">
	<div>
		<h1>路由拓扑</h1>
		<p class="lead">模型 → Provider 路由关系与实时统计</p>
	</div>
	<div class="actions">
		<CustomSelect options={periodOptions} bind:value={periodHours} onchange={() => {}} />
		<button class="btn btn-ghost" onclick={loadAll} disabled={loading || statsLoading}>
			<RefreshCw class={loading || statsLoading ? "animate-spin" : ""} stroke-width={1.8} />
			刷新
		</button>
	</div>
</div>

{#if loading && models.length === 0}
	<div class="empty" style="min-height:40vh;display:grid;place-items:center">
		<div class="flex items-center justify-center min-h-[40vh]">
			<div class="flex flex-col items-center gap-4"><Spinner class="text-cta" /><span class="mono" style="font-size:13px;color:var(--muted)">加载路由拓扑...</span></div>
		</div>
	</div>
{:else if error && models.length === 0}
	<div class="empty" style="padding:40px;color:var(--danger)">{error}
		<div style="margin-top:14px"><button class="btn btn-primary btn-sm" onclick={loadRoutes}>重试</button></div>
	</div>
{:else}
	<!-- Overview stat cards -->
	<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(160px,1fr));margin-bottom:16px">
		<div class="card card-pad rise" style="--d:40ms;display:flex;flex-direction:column;justify-content:space-between;gap:8px">
			<div style="font-size:11.5px;color:var(--muted)">模型</div>
			<div class="kpi-val" style="font-size:21px">{routeStats?.overview.models ?? models.length}</div>
			<div style="font-size:10.5px;color:var(--muted)">已聚合路由</div>
		</div>
		<div class="card card-pad rise" style="--d:90ms;display:flex;flex-direction:column;justify-content:space-between;gap:8px">
			<div style="font-size:11.5px;color:var(--muted)">上游 Provider</div>
			<div class="kpi-val" style="font-size:21px">{routeStats?.overview.upstreams ?? "—"}</div>
			<div style="font-size:10.5px;color:var(--muted)">总配置数</div>
		</div>
		<div class="card card-pad rise" style="--d:140ms;display:flex;flex-direction:column;justify-content:space-between;gap:8px">
			<div style="font-size:11.5px;color:var(--muted)">健康上游</div>
			<div class="kpi-val" style="font-size:21px;color:var(--success)">{routeStats ? routeStats.overview.healthyUpstreams : "—"}</div>
			<div style="font-size:10.5px;color:var(--muted)">可用节点</div>
		</div>
		<div class="card card-pad rise" style="--d:190ms;display:flex;flex-direction:column;justify-content:space-between;gap:8px">
			<div style="font-size:11.5px;color:var(--muted)">跟踪请求</div>
			<div class="kpi-val" style="font-size:21px">{routeStats ? routeStats.overview.trackedRequests.toLocaleString() : "—"}</div>
			<div style="font-size:10.5px;color:var(--muted)">最近 {periodHours}h</div>
		</div>
		<div class="card card-pad rise" style="--d:240ms;display:flex;flex-direction:column;justify-content:space-between;gap:8px">
			<div style="font-size:11.5px;color:var(--muted)">平均时延</div>
			<div class="kpi-val" style="font-size:21px">{formatLatency(routeStats?.overview.averageLatencyMs ?? null)}</div>
			<div style="font-size:10.5px;color:var(--muted)">真实样本</div>
		</div>
	</div>

	<div class="grid grid-2 mb-lg">
		<!-- Provider request volume -->
		<div class="card rise" style="--d:280ms;display:flex;flex-direction:column">
			<div class="card-head">
				<div>
					<h2><BarChart3 stroke-width={1.5} />Provider 请求量</h2>
					<div class="sub">按调用记录聚合</div>
				</div>
			</div>
			<div style="padding:18px 20px;flex:1;display:flex;flex-direction:column;justify-content:center" id="reqBars">
				{#if statsLoading && !routeStats}
					<div style="height:200px;display:grid;place-items:center"><Spinner /></div>
				{:else if statsError && !routeStats}
					<div class="empty" style="min-height:200px;display:grid;place-items:center;padding:24px">{statsError}</div>
				{:else if barProviders.length === 0}
					<div class="empty" style="min-height:200px;display:grid;place-items:center;padding:24px">暂无数据</div>
				{:else}
					<EChart option={barOption} height={Math.min(320, Math.max(200, barProviders.length * 30 + 30))} />
				{/if}
			</div>
		</div>

		<!-- Latency trend -->
		<div class="card rise" style="--d:320ms;display:flex;flex-direction:column">
			<div class="card-head">
				<div>
					<h2><Activity stroke-width={1.5} />延迟趋势 (ms)</h2>
					<div class="sub">真实 duration_ms 样本 · 本地时间</div>
				</div>
				<span style="font-size:12px;color:var(--muted)">平均 {formatLatency(routeStats?.overview.averageLatencyMs ?? null)}</span>
			</div>
			<div style="padding:18px 20px;flex:1;display:flex;flex-direction:column;justify-content:center">
				{#if !routeStats || chartProviders.length === 0 || chartPoints.length === 0}
					<div class="empty" style="min-height:200px;display:grid;place-items:center;padding:24px">暂无数据</div>
				{:else}
					<EChart option={latencyOption} height={200} />
				{/if}
			</div>
		</div>
	</div>

	<!-- Search & filters -->
	<div class="mb flex flex-col gap-2.5 md:flex-row md:items-center md:gap-3">
		<div class="input-search w-full md:flex-1 min-w-[200px]">
			<Search stroke-width={1.8} />
			<input placeholder="搜索模型 ID / Provider 名称..." bind:value={query} />
		</div>
		<div class="flex flex-wrap items-center gap-2.5">
			<CustomSelect options={statusOptions} bind:value={statusFilter} onchange={() => {}} />
			<CustomSelect options={modeOptions} bind:value={modeFilter} onchange={() => {}} />
			<button class="btn btn-ghost" style="height:41px;padding-inline:14px" onclick={() => { query = ""; statusFilter = "all"; modeFilter = "all"; }}>清除</button>
		</div>
	</div>

	<!-- Route tree -->
	<div class="card rise" style="--d:360ms">
		<div class="card-head">
			<div>
				<h2><ListTree stroke-width={1.5} />模型路由关系</h2>
				<div class="sub">点击展开每个模型的 Provider 参与链</div>
			</div>
			<div class="row">
				<button class="btn btn-ghost btn-sm" onclick={handleExpandAll}>展开全部</button>
				<button class="btn btn-ghost btn-sm" onclick={handleCollapseAll}>收起全部</button>
			</div>
		</div>
		<div style="padding:6px 0">
			{#if models.length === 0}
				<div class="empty" style="padding:30px">暂无模型路由数据 — 请先到 API 设置页面添加并启用 Provider</div>
			{:else if filtered.length === 0}
				<div class="empty" style="padding:30px">没有符合当前筛选条件的模型</div>
			{:else}
				{#each filtered as model (model.id)}
					{@const stats = modelStats(model)}
					{@const modelExpanded = expanded.models.has(model.id)}
					{@const isFailoverChain = model.routingMode === "failover" && model.failoverEnabled}
					<div class="tree-model {modelExpanded ? 'open' : ''}">
						<div
							class="tree-row"
							role="button"
							tabindex="0"
							aria-expanded={modelExpanded}
							onclick={() => toggleModel(model.id)}
							onkeydown={(e) => handleRowKeydown(e, model.id)}
						>
							{#if modelExpanded}
								<ChevronDown class="chev" stroke-width={2} />
							{:else}
								<ChevronRight class="chev" stroke-width={2} />
							{/if}
							<span class="mono" style="font-weight:600;color:var(--fg);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{model.id}</span>
							<button
								type="button"
								class="copy-btn {copiedId === model.id ? 'copied' : ''}"
								title="复制模型名称"
								aria-label="复制模型名称：{model.id}"
								onclick={(e) => copyModelName(model.id, e)}
							>
								{#if copiedId === model.id}
									<Check stroke-width={2.4} />
								{:else}
									<Copy stroke-width={1.9} />
								{/if}
							</button>
							<span class="chip {MODE_TAG[model.routingMode]}" style="margin-left:auto;flex-shrink:0">{MODE_LABELS[model.routingMode]}</span>
							<span class="tag tag-muted" style="flex-shrink:0">{stats.total} upstream{stats.total === 1 ? "" : "s"}</span>
						</div>
						{#if modelExpanded}
							<div class="tree-depth">
								{#each model.providers as p, index (p.id)}
									{@const health = providerHealth(p)}
									{@const providerExpanded = expanded.providers.has(providerKey(model.id, p.id))}
									<button type="button" class="tree-row" style="padding-left:22px;flex-wrap:wrap" aria-expanded={providerExpanded} onclick={() => toggleProvider(model.id, p.id)}>
										<span class="mono" style="font-size:11px;color:var(--muted);width:18px;text-align:center">{index === 0 ? "P" : index + 1}</span>
										<span style="width:8px;height:8px;border-radius:50%;flex-shrink:0;background:{HEALTH_DOT[health]};box-shadow:0 0 8px {HEALTH_DOT[health]}"></span>
										<span style="color:var(--fg-2);font-size:13px">{p.name}</span>
										<span class="tag {TYPE_TAG[p.type]}">{typeLabel(p.type)}</span>
										<span class="tag tag-muted">{MATCHED_BY_LABELS[p.matchedBy]}</span>
										<span class="mono" style="margin-left:auto;font-size:11px;color:{HEALTH_COLOR[health]}">{HEALTH_LABELS[health]}</span>
									</button>
									{#if providerExpanded}
										<div style="margin-left:45px;margin-bottom:10px;margin-top:6px;padding:14px 16px;border-radius:12px;background:var(--surface-3);border:1px solid var(--b-sub)">
											<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px 24px;font-size:12px">
												<div><div style="color:var(--muted);margin-bottom:2px">Provider</div><div style="color:var(--primary);font-weight:500;word-break:break-all">{p.name}</div></div>
												<div><div style="color:var(--muted);margin-bottom:2px">ID</div><div style="color:var(--fg-2);font-family:var(--font-mono);word-break:break-all">{p.id}</div></div>
												<div><div style="color:var(--muted);margin-bottom:2px">Type</div><div style="color:var(--fg-2);font-family:var(--font-mono);text-transform:uppercase">{p.type}</div></div>
												<div><div style="color:var(--muted);margin-bottom:2px">Weight</div><div style="color:var(--fg-2);font-family:var(--font-mono)">{p.weight}</div></div>
												<div><div style="color:var(--muted);margin-bottom:2px">Enabled</div><div style="color:{p.enabled ? "var(--success)" : "var(--muted)"}">{p.enabled ? "是" : "否"}</div></div>
												<div><div style="color:var(--muted);margin-bottom:2px">Matched Model</div><div style="color:var(--fg-2);font-family:var(--font-mono);word-break:break-all">{p.matchedModel}</div></div>
												<div><div style="color:var(--muted);margin-bottom:2px">Matched By</div><div style="color:var(--fg-2)">{MATCHED_BY_LABELS[p.matchedBy]}{#if p.matchedPattern}<span style="color:var(--muted);font-family:var(--font-mono)">（{p.matchedPattern}）</span>{/if}</div></div>
												<div><div style="color:var(--muted);margin-bottom:2px">Circuit</div><div style="color:{HEALTH_COLOR[health]}">{HEALTH_LABELS[health]}</div></div>
											</div>
										</div>
									{/if}
								{/each}
							</div>
						{/if}
					</div>
				{/each}
			{/if}
		</div>
	</div>
{/if}
