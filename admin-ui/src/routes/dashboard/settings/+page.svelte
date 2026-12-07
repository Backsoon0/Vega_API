<script lang="ts">
	import { changePassword, getSettings, updateSettings } from "$lib/api";
	import { ToggleLeft, Columns, Shield, Database, Lock, Eye, EyeOff, Server, HardDrive } from "lucide-svelte";
	import Alert from "$lib/Alert.svelte";
	import Spinner from "$lib/Spinner.svelte";
	import AliasManager from "$lib/AliasManager.svelte";
	import { toasts } from "$lib/toast-store";

	// ---- Password state ----
	let currentPassword = $state('');
	let newPassword = $state('');
	let confirmPassword = $state('');
	let showCurrent = $state(false);
	let showNew = $state(false);
	let showConfirm = $state(false);
	let saving = $state(false);
	let message = $state('');
	let error = $state('');

	// ---- Failover state ----
	let failoverEnabled = $state(false);
	let settingsLoading = $state(true);
	let failoverSaving = $state(false);

	// ---- Circuit breaker state ----
	let cbThreshold = $state(5);
	let cbCooldown = $state(30);
	let cbSaving = $state(false);

	// ---- Call log retention state ----
	let logRetention = $state(10000);
	let retentionSaving = $state(false);

	// ---- Deployment / database state (read-only display) ----
	let platform = $state('');
	let database = $state('');
	let databaseHost = $state('');
	let deploymentModel = $state('');
	let nodeVersion = $state('');

	// ---- Column visibility ----
	const ALL_COLUMNS = [
		{ key: 'time', label: '时间' },
		{ key: 'ip', label: 'IP' },
		{ key: 'provider', label: '提供商' },
		{ key: 'model', label: '模型' },
		{ key: 'keyName', label: '密钥名称' },
		{ key: 'stream', label: '流式' },
		{ key: 'tokens', label: 'Token' },
		{ key: 'duration', label: '耗时' },
		{ key: 'status', label: '状态' },
	];
	let visibleColumns = $state<string[]>(ALL_COLUMNS.map(c => c.key));

	function loadColumnPrefs() {
		try {
			const saved = localStorage.getItem('vega_log_columns');
			if (saved) {
				const arr = JSON.parse(saved);
				if (Array.isArray(arr) && arr.length > 0) {
					visibleColumns = arr;
				}
			}
		} catch { /* use defaults */ }
	}
	function saveColumnPrefs() {
		localStorage.setItem('vega_log_columns', JSON.stringify(visibleColumns));
		toasts.show('栏位设置已保存');
	}

	function toggleColumn(key: string) {
		if (visibleColumns.includes(key)) {
			if (visibleColumns.length > 1) {
				visibleColumns = visibleColumns.filter(c => c !== key);
			}
		} else {
			visibleColumns = [...visibleColumns, key];
		}
	}

	function selectAllColumns() {
		visibleColumns = ALL_COLUMNS.map(c => c.key);
	}

	// ---- Load settings ----
	$effect(() => {
		getSettings().then(s => {
			failoverEnabled = s.failoverEnabled;
			cbThreshold = s.circuitBreakerThreshold || 5;
			cbCooldown = s.circuitBreakerCooldownSeconds || 30;
			logRetention = s.logRetentionLimit || 10000;
			platform = s.platform || '';
			database = s.database || '';
			databaseHost = s.databaseHost || '';
			deploymentModel = s.deploymentModel || '';
			nodeVersion = s.nodeVersion || '';
		}).catch((err: any) => {
			toasts.show(err?.message || '加载设置失败', 'error');
		}).finally(() => {
			settingsLoading = false;
		});
		loadColumnPrefs();
	});

	// ---- Failover toggle ----
	async function toggleFailover() {
		failoverSaving = true;
		try {
			await updateSettings({ failoverEnabled: !failoverEnabled });
			failoverEnabled = !failoverEnabled;
			toasts.show(failoverEnabled ? '故障转移已开启' : '故障转移已关闭');
		} catch (err: any) {
			toasts.show(err.message || '保存失败', 'error');
		} finally {
			failoverSaving = false;
		}
	}

	// ---- Circuit breaker save ----
	async function saveCircuitBreaker() {
		const thresholdNum = Number(cbThreshold);
		const cooldownNum = Number(cbCooldown);
		if (cbThreshold == null || !Number.isFinite(thresholdNum) || cbCooldown == null || !Number.isFinite(cooldownNum)) {
			toasts.show('请输入有效的熔断器数值', 'error');
			return;
		}
		cbThreshold = Math.min(50, Math.max(1, Math.floor(thresholdNum)));
		cbCooldown = Math.min(600, Math.max(5, Math.floor(cooldownNum)));
		cbSaving = true;
		try {
			await updateSettings({ circuitBreakerThreshold: cbThreshold, circuitBreakerCooldownSeconds: cbCooldown });
			toasts.show('熔断器设置已保存');
		} catch (err: any) {
			toasts.show(err.message || '保存失败', 'error');
		} finally {
			cbSaving = false;
		}
	}

	// ---- Call log retention save ----
	async function saveRetentionLimit() {
		const raw = logRetention as unknown;
		const parsed = raw === '' || raw == null ? NaN : Number(raw);
		if (!Number.isFinite(parsed)) {
			toasts.show('请输入有效的保留条数（100 ~ 1,000,000）', 'error');
			return;
		}
		logRetention = Math.min(1000000, Math.max(100, Math.floor(parsed)));
		retentionSaving = true;
		try {
			await updateSettings({ logRetentionLimit: logRetention });
			toasts.show('调用记录保留上限已保存');
		} catch (err: any) {
			toasts.show(err.message || '保存失败', 'error');
		} finally {
			retentionSaving = false;
		}
	}

	// ---- Password ----
	async function handleChangePassword(e: Event) {
		e.preventDefault();
		error = ''; message = '';
		if (!currentPassword || !newPassword || !confirmPassword) {
			error = '请填写所有字段'; return;
		}
		if (newPassword.length < 6) {
			error = '新密码至少 6 个字符'; return;
		}
		if (newPassword !== confirmPassword) {
			error = '两次输入的新密码不一致'; return;
		}
		saving = true;
		try {
			const res = await changePassword(currentPassword, newPassword);
			if (res.ok) {
				message = '密码修改成功';
				currentPassword = ''; newPassword = ''; confirmPassword = '';
			} else {
				error = res.error || '修改失败';
			}
		} catch (err: any) {
			error = err.message || '修改失败';
		} finally { saving = false; }
	}
</script>

<svelte:head><title>设置 — Vega API</title></svelte:head>

<div class="page-head">
	<div>
		<h1>设置</h1>
		<p class="lead">路由策略、熔断与显示偏好</p>
	</div>
</div>

<div class="grid-2 settings-grid">
	<!-- Deployment & database (read-only runtime info) -->
	{#if deploymentModel}
		<div class="card rise span-2" style="--d:10ms">
			<div class="card-head">
				<div>
					<h2>
						<Server stroke-width={1.7} />
						部署与数据库
					</h2>
					<div class="sub">当前运行时平台与存储后端</div>
				</div>
				<span class="chip {database === 'neon' ? 'chip-accent' : 'chip-warn'}">
					<span class="c-dot" style="background:currentColor"></span>
					{database === 'neon' ? 'Neon Postgres' : 'Cloudflare D1'}
				</span>
			</div>
			<div class="card-pad">
				<div class="deploy-grid" style="--deploy-cols:{databaseHost ? 3 : 2}">
					<div class="deploy-chip">
						<span class="deploy-label"><HardDrive class="w-3 h-3" stroke-width={1.6} /> 部署平台</span>
						<span class="deploy-value">{deploymentModel}{(platform === 'vercel' || platform === 'cloudrun') && nodeVersion ? ` · Node ${nodeVersion}` : ''}</span>
					</div>
					<div class="deploy-chip">
						<span class="deploy-label"><Database class="w-3 h-3" stroke-width={1.6} /> 数据库</span>
						<span class="deploy-value" style="color:{database === 'neon' ? 'var(--accent)' : 'var(--warning)'}">
							{database === 'neon' ? 'Neon Postgres' : 'Cloudflare D1'}
						</span>
					</div>
					{#if databaseHost}
						<div class="deploy-chip">
							<span class="deploy-label">数据库主机</span>
							<span class="deploy-value deploy-host" title={databaseHost}>{databaseHost}</span>
						</div>
					{/if}
				</div>
			</div>
		</div>
	{/if}

	<!-- Failover toggle -->
	<div class="card setting-card rise" style="--d:40ms">
		<div class="card-head">
			<div>
				<h2>
					<ToggleLeft stroke-width={1.7} />
					故障转移模式
				</h2>
				<div class="sub">主 Provider 调用失败时自动切换到下一个可用 Provider</div>
			</div>
			{#if settingsLoading}
				<div style="display:flex;align-items:center;flex-shrink:0"><Spinner size="sm" /></div>
			{:else}
				<button
					class="switch {failoverEnabled ? 'on' : ''}"
					style="width:46px"
					onclick={toggleFailover}
					disabled={failoverSaving}
					role="switch"
					aria-checked={failoverEnabled}
					aria-label="故障转移模式"
				></button>
			{/if}
		</div>
		<div class="card-pad">
			<p class="setting-desc">
				开启后，当首选上游返回错误或处于熔断冷却期时，网关会自动按权重顺序尝试下一个健康提供商。
			</p>
			<div class="status-banner {failoverEnabled ? 'is-on' : ''}">
				<span class="status-dot"></span>
				<span class="mono">{failoverEnabled ? '已开启 — 失败时自动切换上游' : '已关闭 — 仅使用权重最高的提供商'}</span>
			</div>
		</div>
	</div>

	<!-- Circuit breaker -->
	<div class="card setting-card rise" style="--d:90ms">
		<div class="card-head">
			<div>
				<h2>
					<Shield style="color:var(--warning)" stroke-width={1.7} />
					熔断器
				</h2>
				<div class="sub">连续失败达阈值后自动跳过，冷却后恢复</div>
			</div>
		</div>
		<div class="card-pad">
			<p class="setting-desc">
				保护故障上游不被持续请求，冷却计时结束后将放行探测请求以自动恢复。
			</p>
			<div class="setting-inline-form">
				<div class="field setting-field">
					<label for="cb-threshold">失败阈值（次）</label>
					<input id="cb-threshold" class="input mono" type="number" style="text-align:center" bind:value={cbThreshold} min="1" max="50" />
				</div>
				<div class="field setting-field">
					<label for="cb-cooldown">冷却时间（秒）</label>
					<input id="cb-cooldown" class="input mono" type="number" style="text-align:center" bind:value={cbCooldown} min="5" max="600" />
				</div>
				<button class="btn btn-primary setting-save-btn" onclick={saveCircuitBreaker} disabled={cbSaving}>
					{cbSaving ? '保存中...' : '保存'}
				</button>
			</div>
		</div>
	</div>

	<!-- Call log retention -->
	<div class="card setting-card rise" style="--d:140ms">
		<div class="card-head">
			<div>
				<h2>
					<Database stroke-width={1.7} />
					调用记录保留上限
				</h2>
				<div class="sub">超出上限后自动清理最旧的调用明细</div>
			</div>
		</div>
		<div class="card-pad">
			<p class="setting-desc">
				仅控制明细日志表留存条数（100 ~ 1,000,000），不影响按天与按小时聚合的用量报表。
			</p>
			<div class="setting-inline-form">
				<div class="field setting-field">
					<label for="log-retention">保留条数上限</label>
					<div class="input-with-unit">
						<input id="log-retention" class="input mono" type="number" bind:value={logRetention} min="100" max="1000000" step="100" />
						<span class="input-unit">条</span>
					</div>
				</div>
				<button class="btn btn-primary setting-save-btn" onclick={saveRetentionLimit} disabled={retentionSaving}>
					{retentionSaving ? '保存中...' : '保存'}
				</button>
			</div>
		</div>
	</div>

	<!-- Display columns -->
	<div class="card setting-card rise" style="--d:190ms">
		<div class="card-head">
			<div>
				<h2>
					<Columns stroke-width={1.7} />
					显示栏位
				</h2>
				<div class="sub">选择调用记录页默认显示的列</div>
			</div>
			<span class="chip chip-muted mono">{visibleColumns.length} / {ALL_COLUMNS.length}</span>
		</div>
		<div class="card-pad">
			<div class="row" style="flex-wrap:wrap;gap:8px" id="colChips">
				{#each ALL_COLUMNS as col}
					<button
						type="button"
						class="chip {visibleColumns.includes(col.key) ? 'chip-accent' : 'chip-muted'}"
						data-col={col.key}
						onclick={() => toggleColumn(col.key)}
					>
						{#if visibleColumns.includes(col.key)}
							<span class="c-dot" style="background:currentColor"></span>
						{/if}
						{col.label}
					</button>
				{/each}
			</div>
			<div class="between" style="flex-wrap:wrap;gap:10px;margin-top:auto">
				{#if visibleColumns.length < ALL_COLUMNS.length}
					<button type="button" class="btn btn-ghost btn-sm" onclick={selectAllColumns}>全选</button>
				{:else}
					<span style="font-size:11.5px;color:var(--muted)">已显示全部列</span>
				{/if}
				<button class="btn btn-primary setting-save-btn" onclick={saveColumnPrefs}>保存栏位设置</button>
			</div>
		</div>
	</div>
</div>

<!-- Model aliases -->
<AliasManager />

<!-- Password change -->
<div class="card rise mt" style="--d:240ms">
	<div class="card-head">
		<div>
			<h2>
				<Lock stroke-width={1.7} />
				修改管理密码
			</h2>
			<div class="sub">更新管理控制台登录凭据</div>
		</div>
	</div>
	<div class="card-pad">
		<form onsubmit={handleChangePassword}>
			<div class="pw-grid">
				<div class="field" style="margin-bottom:0">
					<label for="pw-current">当前密码</label>
					<div style="position:relative">
						<input id="pw-current" class="input" type={showCurrent ? 'text' : 'password'} style="padding-right:42px" bind:value={currentPassword} placeholder="输入当前密码" />
						<button type="button" class="icon-btn" style="position:absolute;right:4px;top:50%;transform:translateY(-50%);width:32px;height:32px" onclick={() => (showCurrent = !showCurrent)} aria-label="显示/隐藏密码">
							{#if showCurrent}<EyeOff style="width:15px;height:15px" stroke-width={1.8} />{:else}<Eye style="width:15px;height:15px" stroke-width={1.8} />{/if}
						</button>
					</div>
				</div>
				<div class="field" style="margin-bottom:0">
					<label for="pw-new">新密码</label>
					<div style="position:relative">
						<input id="pw-new" class="input" type={showNew ? 'text' : 'password'} style="padding-right:42px" bind:value={newPassword} placeholder="至少 6 个字符" />
						<button type="button" class="icon-btn" style="position:absolute;right:4px;top:50%;transform:translateY(-50%);width:32px;height:32px" onclick={() => (showNew = !showNew)} aria-label="显示/隐藏密码">
							{#if showNew}<EyeOff style="width:15px;height:15px" stroke-width={1.8} />{:else}<Eye style="width:15px;height:15px" stroke-width={1.8} />{/if}
						</button>
					</div>
				</div>
				<div class="field" style="margin-bottom:0">
					<label for="pw-confirm">确认新密码</label>
					<div style="position:relative">
						<input id="pw-confirm" class="input" type={showConfirm ? 'text' : 'password'} style="padding-right:42px" bind:value={confirmPassword} placeholder="再次输入新密码" />
						<button type="button" class="icon-btn" style="position:absolute;right:4px;top:50%;transform:translateY(-50%);width:32px;height:32px" onclick={() => (showConfirm = !showConfirm)} aria-label="显示/隐藏密码">
							{#if showConfirm}<EyeOff style="width:15px;height:15px" stroke-width={1.8} />{:else}<Eye style="width:15px;height:15px" stroke-width={1.8} />{/if}
						</button>
					</div>
				</div>
			</div>

			{#if error}<div class="mt"><Alert type="error" message={error} /></div>{/if}
			{#if message}<div class="mt"><Alert type="success" message={message} /></div>{/if}

			<div class="between" style="flex-wrap:wrap;gap:12px;margin-top:16px">
				<span style="font-size:12px;color:var(--muted)">新密码长度至少 6 个字符，修改后立即生效</span>
				<button type="submit" disabled={saving} class="btn btn-primary">
					{#if saving}<span class="spark"></span> 保存中...{:else}修改密码{/if}
				</button>
			</div>
		</form>
	</div>
</div>

<style>
	.deploy-grid {
		display: grid;
		grid-template-columns: 1fr;
		gap: 12px;
	}
	@media (min-width: 720px) {
		.deploy-grid {
			grid-template-columns: repeat(var(--deploy-cols, 3), minmax(0, 1fr));
		}
	}
	.deploy-chip {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 12px 14px;
		border: 1px solid var(--b-def);
		border-radius: var(--r-md);
		background: var(--input);
		min-width: 0;
	}
	.deploy-label {
		display: flex;
		align-items: center;
		gap: 6px;
		font-size: 11px;
		color: var(--muted);
		text-transform: uppercase;
		letter-spacing: 0.04em;
	}
	.deploy-value {
		font-size: 13px;
		font-weight: 600;
		color: var(--fg);
		font-family: var(--font-mono);
		min-width: 0;
	}
	.deploy-host {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.setting-desc {
		margin: 0;
		font-size: 12.5px;
		line-height: 1.6;
		color: var(--muted);
	}
	.status-banner {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 41px;
		padding: 9px 13px;
		border-radius: var(--r-sm);
		border: 1px solid var(--b-def);
		background: var(--input);
		font-size: 12px;
		color: var(--muted);
	}
	.status-banner .status-dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		flex-shrink: 0;
		background: var(--muted);
	}
	.status-banner.is-on {
		border-color: rgba(34, 197, 94, 0.22);
		background: var(--accent-soft);
		color: var(--success);
	}
	.status-banner.is-on .status-dot {
		background: var(--success);
		box-shadow: 0 0 8px var(--accent-glow);
	}
	.setting-inline-form {
		display: flex;
		align-items: flex-end;
		gap: 10px;
		flex-wrap: wrap;
	}
	.setting-field {
		flex: 1 1 110px;
		margin-bottom: 0;
		min-width: 0;
	}
	.setting-save-btn {
		height: 41px;
		padding-inline: 18px;
		flex-shrink: 0;
	}
	.input-with-unit {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.input-with-unit .input {
		flex: 1;
		min-width: 0;
	}
	.input-unit {
		font-size: 12.5px;
		color: var(--muted);
		flex-shrink: 0;
	}
	.pw-grid {
		display: grid;
		grid-template-columns: 1fr;
		gap: 14px;
	}
	@media (min-width: 820px) {
		.pw-grid {
			grid-template-columns: repeat(3, minmax(0, 1fr));
		}
	}
</style>
