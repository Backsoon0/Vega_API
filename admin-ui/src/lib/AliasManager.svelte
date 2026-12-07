<script lang="ts">
  import { getAliases, createAlias, updateAlias, deleteAlias, toggleAliasEnabled, getProviders } from "$lib/api";
  import type { ModelAlias } from "$lib/api";
  import { toasts } from "$lib/toast-store";
  import Alert from "$lib/Alert.svelte";
  import { Link2, Plus, Trash2 } from "lucide-svelte";

  let aliases = $state<ModelAlias[]>([]);
  let loading = $state(true);
  let models = $state<string[]>([]);

  // New-rule form
  let aliasInput = $state("");
  let targetInput = $state("");
  let descriptionInput = $state("");
  let error = $state("");
  let saving = $state(false);

  // Editing state
  let editingId = $state<number | null>(null);
  let editAlias = $state("");
  let editTarget = $state("");
  let editDesc = $state("");
  let editEnabled = $state(true);

  $effect(() => { load(); });

  async function load() {
    loading = true;
    try {
      aliases = await getAliases();
    } catch (err: any) {
      toasts.show(err.message, 'error');
    } finally {
      loading = false;
    }
  }

  // Build a candidate model list (from all providers' configured models) for the target dropdown.
  $effect(() => {
    getProviders().then((ps) => {
      const set = new Set<string>();
      for (const p of ps) for (const m of p.models || []) set.add(m);
      models = Array.from(set).sort();
    }).catch(() => {});
  });

  async function handleAdd() {
    error = "";
    if (!aliasInput.trim() || !targetInput.trim()) {
      error = "别名与目标模型都不能为空";
      return;
    }
    saving = true;
    try {
      await createAlias({ alias: aliasInput.trim(), target: targetInput.trim(), description: descriptionInput.trim() || undefined });
      aliasInput = ""; targetInput = ""; descriptionInput = "";
      await load();
      toasts.show('别名已创建');
    } catch (err: any) {
      error = err.message || '创建失败';
      toasts.show(error, 'error');
    } finally {
      saving = false;
    }
  }

  function startEdit(a: ModelAlias) {
    editingId = a.id; editAlias = a.alias; editTarget = a.target; editDesc = a.description || ""; editEnabled = a.enabled;
  }

  async function saveEdit() {
    if (editingId == null) return;
    if (!editAlias.trim() || !editTarget.trim()) {
      toasts.show('别名与目标模型都不能为空', 'error');
      return;
    }
    saving = true;
    try {
      // Preserve the rule's enabled state — editing must not silently re-enable a disabled rule.
      await updateAlias(editingId, { alias: editAlias.trim(), target: editTarget.trim(), description: editDesc.trim() || undefined, enabled: editEnabled });
      editingId = null;
      await load();
      toasts.show('别名已更新');
    } catch (err: any) {
      toasts.show(err.message, 'error');
    } finally {
      saving = false;
    }
  }

  async function remove(id: number) {
    if (!confirm('确定删除该别名规则？')) return;
    try {
      await deleteAlias(id);
      await load();
      toasts.show('已删除');
    } catch (err: any) {
      toasts.show(err.message, 'error');
    }
  }

  async function toggle(a: ModelAlias) {
    try {
      await toggleAliasEnabled(a.id, !a.enabled);
      await load();
    } catch (err: any) {
      toasts.show(err.message, 'error');
    }
  }
</script>

<div class="card rise mt" style="--d:200ms">
	<div class="card-head">
		<div>
			<h2>
				<Link2 stroke-width={1.7} />
				模型别名与重定向
			</h2>
			<div class="sub">为模型配置自定义别名或重定向规则（别名优先级高于真实模型名）</div>
		</div>
		{#if !loading}
			<span class="chip chip-muted mono">{aliases.length} 条规则</span>
		{/if}
	</div>

	<div class="card-pad">
		<!-- Add form -->
		<div class="alias-add-box">
			<div class="alias-form-grid">
				<div class="field" style="margin-bottom:0">
					<label for="al-alias">别名（调用时使用）<span style="color:var(--danger)">*</span></label>
					<input id="al-alias" class="input mono" bind:value={aliasInput} placeholder="如: fast" />
				</div>
				<div class="field" style="margin-bottom:0">
					<label for="al-target">重定向到目标模型 <span style="color:var(--danger)">*</span></label>
					<input id="al-target" class="input mono" list="alias-target-list" bind:value={targetInput} placeholder="如: gemini-2.5-flash" />
					<datalist id="alias-target-list">
						{#each models as m}<option value={m}></option>{/each}
					</datalist>
				</div>
			</div>
			<div class="alias-desc-row">
				<div class="field" style="margin-bottom:0;flex:1;min-width:0">
					<label for="al-desc">描述（可选）</label>
					<input id="al-desc" class="input" bind:value={descriptionInput} placeholder="说明这条别名的用途" />
				</div>
				<button class="btn btn-primary alias-add-btn" disabled={saving} onclick={handleAdd}>
					<Plus style="width:15px;height:15px" /> {saving ? '添加中...' : '添加规则'}
				</button>
			</div>
			{#if error}
				<Alert type="error" message={error} />
			{/if}
		</div>

		<!-- List -->
		{#if loading}
			<div style="padding:20px;text-align:center;color:var(--muted);font-size:12.5px">加载别名...</div>
		{:else if aliases.length === 0}
			<div style="padding:20px;text-align:center;color:var(--muted);font-size:12.5px">暂无别名规则</div>
		{:else}
			<div style="display:flex;flex-direction:column;gap:8px">
				{#each aliases as a (a.id)}
					{#if editingId === a.id}
						<div class="alias-edit-box">
							<div class="alias-form-grid">
								<div class="field" style="margin-bottom:0">
									<label for="al-edit-alias">别名</label>
									<input id="al-edit-alias" class="input mono" bind:value={editAlias} />
								</div>
								<div class="field" style="margin-bottom:0">
									<label for="al-edit-target">目标模型</label>
									<input id="al-edit-target" class="input mono" list="alias-target-list" bind:value={editTarget} />
								</div>
							</div>
							<div class="field" style="margin-bottom:0">
								<label for="al-edit-desc">描述</label>
								<input id="al-edit-desc" class="input" bind:value={editDesc} />
							</div>
							<div style="display:flex;gap:8px">
								<button class="btn btn-primary btn-sm" style="justify-content:center" disabled={saving} onclick={saveEdit}>保存</button>
								<button class="btn btn-soft btn-sm" style="justify-content:center" onclick={() => (editingId = null)}>取消</button>
							</div>
						</div>
					{:else}
						<div class="alias-row" style={a.enabled ? '' : 'opacity:.55'}>
							<div class="alias-main">
								<span class="mono" style="font-weight:600;color:var(--accent);font-size:12.5px">{a.alias}</span>
								<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" style="color:var(--muted);flex-shrink:0"><path d="M5 12h14M13 6l6 6-6 6" /></svg>
								<span class="mono" style="color:var(--fg);font-size:12.5px;word-break:break-all">{a.target}</span>
								{#if a.description}
									<span class="alias-row-desc">{a.description}</span>
								{/if}
							</div>
							<div class="alias-actions">
								<button class="icon-btn" style="width:32px;height:32px" onclick={() => toggle(a)} title={a.enabled ? '禁用' : '启用'} aria-label="切换状态">
									<span style="width:30px;height:16px;border-radius:999px;background:{a.enabled ? 'var(--success)' : 'var(--muted)'};position:relative;display:inline-block">
										<span style="position:absolute;top:2px;left:{a.enabled ? '16px' : '2px'};width:12px;height:12px;border-radius:50%;background:#fff;transition:left .15s"></span>
									</span>
								</button>
								<button class="icon-btn" style="width:32px;height:32px" onclick={() => startEdit(a)} title="编辑" aria-label="编辑别名">
									<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor"><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z" /></svg>
								</button>
								<button class="icon-btn" style="width:32px;height:32px;color:var(--danger)" onclick={() => remove(a.id)} title="删除" aria-label="删除别名">
									<Trash2 style="width:13px;height:13px" />
								</button>
							</div>
						</div>
					{/if}
				{/each}
			</div>
		{/if}
	</div>
</div>

<style>
	.alias-add-box {
		display: flex;
		flex-direction: column;
		gap: 12px;
		padding: 16px;
		border-radius: var(--r-md);
		background: var(--input);
		border: 1px solid var(--b-def);
		margin-bottom: 14px;
	}
	.alias-edit-box {
		display: flex;
		flex-direction: column;
		gap: 10px;
		padding: 14px;
		border-radius: var(--r-md);
		border: 1px solid var(--cta);
		background: var(--cta-soft);
	}
	.alias-form-grid {
		display: grid;
		grid-template-columns: 1fr;
		gap: 12px;
	}
	@media (min-width: 640px) {
		.alias-form-grid {
			grid-template-columns: 1fr 1fr;
		}
	}
	.alias-desc-row {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	@media (min-width: 640px) {
		.alias-desc-row {
			flex-direction: row;
			align-items: flex-end;
		}
	}
	.alias-add-btn {
		height: 41px;
		padding-inline: 18px;
		flex-shrink: 0;
	}
	.alias-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 10px;
		padding: 10px 14px;
		border-radius: var(--r-md);
		border: 1px solid var(--b-def);
		background: var(--surface-2);
	}
	.alias-main {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 8px;
		flex: 1;
		min-width: 0;
	}
	.alias-row-desc {
		font-size: 11.5px;
		color: var(--muted);
		margin-left: 4px;
	}
	.alias-actions {
		display: flex;
		align-items: center;
		gap: 4px;
		flex-shrink: 0;
	}
</style>
