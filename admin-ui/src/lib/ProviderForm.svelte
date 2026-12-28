<script lang="ts">
  import { createProvider, updateProvider, getProviderTemplates } from "$lib/api";
  import type { Provider, ProviderTemplate } from "$lib/api";
  import { toasts } from "$lib/toast-store";
  import { Upload, Database, Globe, Key, AlertCircle, Lock, ShieldCheck, KeyRound, Brain, LayoutTemplate } from "lucide-svelte";
  import Spinner from "$lib/Spinner.svelte";
  import Alert from "$lib/Alert.svelte";
  import CustomSelect from "$lib/CustomSelect.svelte";

  interface Props {
    editing?: Provider | null;
    onsave: () => void;
  }

  let { editing = null, onsave }: Props = $props();

  let type = $state("vertex_ai");
  let name = $state("");
  let provId = $state("");
  let enabled = $state(true);
  let weight = $state(1);
  let loading = $state(false);
  let error = $state("");

  // Preset templates (feature 2)
  let templates = $state<ProviderTemplate[]>([]);
  let selectedTemplate = $state("");
  let templatesLoaded = $state(false);
  const templateOptions = $derived(
    templates.map((t) => ({ value: t.id, label: `${t.label} — ${t.description}` })),
  );

  // Vertex AI fields
  let vAuthMode = $state("service_account");
  let vProjectId = $state("");
  let vLocation = $state("global");
  let vSaEmail = $state("");
  let vPrivateKey = $state("");
  let vApiKey = $state("");
  let vFlexMode = $state(false);

  // API Key fields (AI Studio / OpenAI / Anthropic)
  let fApiKey = $state("");
  let oBaseUrl = $state("");

  // Import status
  let importStatus = $state("");
  let importOk = $state(false);

  const typeOptions = [
    { value: "vertex_ai", label: "Google Vertex AI", icon: Database },
    { value: "google_ai_studio", label: "Google AI Studio", icon: Globe },
    { value: "openai", label: "OpenAI 官方", icon: Key },
    { value: "anthropic", label: "Anthropic", icon: Brain },
  ];

  const vertexAuthOptions = [
    { value: "service_account", label: "服务账号", icon: ShieldCheck, desc: "JSON 密钥文件或手动输入 PEM" },
    { value: "api_key", label: "API 密钥", icon: KeyRound, desc: "使用 Vertex AI API 密钥" },
  ];

  // Load templates once on mount (only meaningful for creating a provider)
  $effect(() => {
    if (!templatesLoaded && !editing) {
      templatesLoaded = true;
      getProviderTemplates().then((t) => (templates = t)).catch(() => {});
    }
  });

  // Apply a template to the form fields (feature 2). Templates are a quick
  // prefill — everything can still be edited before saving.
  function onSelectTemplate(tid: string) {
    if (!tid) return;
    const t = templates.find((x) => x.id === tid);
    if (!t) return;
    type = t.type;
    name = t.label;
    provId = t.id;
    weight = t.weight ?? 1;
    // Prefill openai baseUrl (or clear when switching to a non-custom template);
    // always clear secret fields so the user enters their own.
    oBaseUrl = t.type === "openai" ? (t.config.baseUrl || "") : "";
    vLocation = t.type === "vertex_ai" ? (t.config.location || "global") : "global";
    vFlexMode = t.type === "vertex_ai" && t.config.serviceTier === "flex";
    fApiKey = "";
    vApiKey = "";
    vPrivateKey = "";
  }

  $effect(() => {
    if (editing) {
      type = editing.type;
      name = editing.name;
      provId = editing.id;
      enabled = editing.enabled;
      weight = editing.weight;
      const cfg = editing.config || {};
      if (editing.type === "vertex_ai") {
        vProjectId = cfg.projectId || "";
        vLocation = cfg.location || "global";
        vSaEmail = cfg.serviceAccountEmail || "";
        vPrivateKey = "";
        vApiKey = "";
        vFlexMode = cfg.serviceTier === "flex";
        if (cfg.apiKey) {
          vAuthMode = "api_key";
        } else {
          vAuthMode = "service_account";
        }
      } else if (editing.type === "google_ai_studio" || editing.type === "openai" || editing.type === "anthropic") {
        fApiKey = "";
        if (editing.type === "openai") oBaseUrl = cfg.baseUrl || "";
      }
    } else {
      reset();
    }
  });

  function reset() {
    type = "vertex_ai";
    name = "";
    provId = "";
    enabled = true;
    weight = 1;
    vAuthMode = "service_account";
    vProjectId = "";
    vLocation = "global";
    vSaEmail = "";
    vPrivateKey = "";
    vApiKey = "";
    vFlexMode = false;
    fApiKey = "";
    oBaseUrl = "";
    selectedTemplate = "";
    error = "";
    importStatus = "";
    importOk = false;
  }

  function getConfig(): Record<string, string> {
    if (type === "vertex_ai") {
      const cfg: Record<string, string> = {
        projectId: vProjectId.trim(),
        location: vLocation.trim() || "global",
        serviceTier: vFlexMode ? "flex" : "",
      };
      if (vAuthMode === "api_key") {
        cfg.apiKey = vApiKey.trim();
      } else {
        cfg.serviceAccountEmail = vSaEmail.trim();
        cfg.privateKey = vPrivateKey.trim();
      }
      return cfg;
    } else if (type === "google_ai_studio" || type === "anthropic") {
      return { apiKey: fApiKey.trim() };
    } else {
      return { apiKey: fApiKey.trim(), baseUrl: oBaseUrl.trim() };
    }
  }

  async function handleSubmit(e: Event) {
    e.preventDefault();
    error = "";

    if (!type || !name.trim() || !provId.trim()) {
      error = "请填写所有必填字段";
      return;
    }

    const config = getConfig();
    const body = {
      id: provId.trim(),
      type,
      name: name.trim(),
      enabled,
      weight,
      config,
      models: editing ? (editing.models || []) : [],
      ...(editing?.hiddenModels ? { hiddenModels: editing.hiddenModels } : {}),
    };

    loading = true;
    try {
      if (editing) {
        await updateProvider(editing.id, body);
      } else {
        await createProvider(body);
      }
      onsave();
      reset();
    } catch (err: any) {
      error = err.message || "保存失败";
      toasts.show(error, 'error');
    } finally {
      loading = false;
    }
  }

  function importFromJson() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const data = JSON.parse(text);
        if (data.type !== "service_account") {
          importStatus = "不是有效的服务账号密钥文件 (缺少 type: service_account)";
          importOk = false;
          return;
        }
        if (data.project_id) vProjectId = data.project_id;
        if (data.client_email) vSaEmail = data.client_email;
        if (data.private_key) vPrivateKey = data.private_key;
        importStatus = `已导入项目: ${data.project_id || "未知"}`;
        importOk = true;
      } catch (err: any) {
        importStatus = `JSON 解析失败: ${err.message}`;
        importOk = false;
      }
    };
    input.click();
  }
</script>

<form onsubmit={handleSubmit} class="space-y-5">
  <!-- ═══════════ Preset Template (feature 2) — new-provider only ═══════════ -->
  {#if !editing && templates.length > 0}
    <div style="padding:16px 18px;border-radius:14px;background:var(--input);border:1px dashed var(--b-def)">
      <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--fg-2);text-transform:uppercase;letter-spacing:.06em;margin-bottom:10px">
        <LayoutTemplate style="width:13px;height:13px" /> 从预置模板创建
      </label>
      <CustomSelect
        options={templateOptions}
        bind:value={selectedTemplate}
        onchange={(v) => onSelectTemplate(String(v))}
        placeholder="选择模板自动填充（可再自定义）"
      />
      <p style="font-size:11px;color:var(--muted);display:flex;align-items:center;gap:6px;margin-top:8px">
        <AlertCircle style="width:12px;height:12px;flex-shrink:0" /> 模板仅自动填充配置项，API 密钥需自行填写；选择后仍可自由修改
      </p>
    </div>
  {/if}

  <!-- Provider Type — visual radio cards -->
  <fieldset>
    <legend style="display:flex;align-items:center;gap:8px;font-size:12px;font-weight:600;color:var(--fg-2);text-transform:uppercase;letter-spacing:.06em;margin-bottom:12px">
      提供商类型 <span style="color:var(--danger)">*</span>
      {#if editing}
        <span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:6px;background:var(--warning-soft);border:1px solid rgba(245,158,11,.2);color:var(--warning);font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em">
          <Lock class="w-3 h-3" /> 不可更改
        </span>
      {/if}
    </legend>
    <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin-bottom:6px">
      {#each typeOptions as opt}
        {@const isSelected = type === opt.value}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <label
          style="cursor:pointer;display:flex;align-items:center;gap:8px;padding:10px 14px;border-radius:12px;border:1px solid {isSelected ? 'rgba(59,130,246,.4)' : 'var(--b-def)'};background:{isSelected ? 'var(--cta-soft)' : 'var(--input)'};color:{isSelected ? 'var(--fg)' : 'var(--muted)'};transition:all 150ms;{editing ? (isSelected ? 'cursor:default;border-color:rgba(255,255,255,.12);background:var(--surface);color:var(--fg)' : 'opacity:.3;cursor:not-allowed') : ''}"
        >
          <input type="radio" bind:group={type} value={opt.value} disabled={!!editing} class="sr-only" />
          <opt.icon class="w-4 h-4 shrink-0" />
          <span style="font-size:12px;font-weight:500">{opt.label}</span>
        </label>
      {/each}
    </div>
    {#if editing}
      <p style="font-size:11px;color:var(--warning);display:flex;align-items:center;gap:6px;margin-top:8px">
        <Lock class="w-3 h-3 shrink-0" /> 提供商类型创建后无法修改，如需切换类型请删除后重新添加
      </p>
    {/if}
  </fieldset>

  <!-- Name + ID -->
  <div class="pf-two-col">
    <div class="field" style="margin-bottom:0">
      <label for="pf-name">名称 <span style="color:var(--danger)">*</span></label>
      <input id="pf-name" type="text" class="input" bind:value={name} placeholder="如: Vertex AI Primary" required />
    </div>
    <div class="field" style="margin-bottom:0">
      <label for="pf-id">提供商 ID <span style="color:var(--danger)">*</span></label>
      <input id="pf-id" type="text" class="input" style="font-family:var(--font-mono)" bind:value={provId} placeholder="如: vertex-1" required disabled={!!editing} />
    </div>
  </div>

  <!-- ═══════════ Vertex AI Fields ═══════════ -->
  {#if type === "vertex_ai"}
    <div style="padding:16px 18px;border-radius:14px;background:var(--input);border:1px solid var(--b-def);display:flex;flex-direction:column;gap:14px">
      <span style="font-size:12px;font-weight:600;color:var(--fg-2);text-transform:uppercase;letter-spacing:.06em">Vertex AI 配置</span>

      <!-- Auth Mode Toggle -->
      <fieldset>
        <legend style="font-size:12px;font-weight:600;color:var(--fg-2);text-transform:uppercase;letter-spacing:.06em;margin-bottom:10px">认证方式 <span style="color:var(--danger)">*</span></legend>
        <div class="pf-two-col" style="gap:8px">
          {#each vertexAuthOptions as opt}
            {@const isSelected = vAuthMode === opt.value}
            <!-- svelte-ignore a11y_click_events_have_key_events -->
            <label style="cursor:pointer;display:flex;align-items:center;gap:8px;padding:10px 14px;border-radius:12px;border:1px solid {isSelected ? 'rgba(59,130,246,.4)' : 'var(--b-def)'};background:{isSelected ? 'var(--cta-soft)' : 'var(--surface)'};color:{isSelected ? 'var(--fg)' : 'var(--muted)'};transition:all 150ms">
              <input type="radio" bind:group={vAuthMode} value={opt.value} class="sr-only" />
              <opt.icon class="w-4 h-4 shrink-0" />
              <div style="display:flex;flex-direction:column;gap:2px">
                <span style="font-size:12px;font-weight:500">{opt.label}</span>
                <span style="font-size:10px;color:var(--muted);line-height:1.3">{opt.desc}</span>
              </div>
            </label>
          {/each}
        </div>
      </fieldset>

      <!-- Project ID + Location -->
      <div class="pf-two-col">
        <div class="field" style="margin-bottom:0">
          <label for="pf-proj">项目 ID <span style="color:var(--danger)">*</span></label>
          <input id="pf-proj" type="text" class="input" style="font-family:var(--font-mono)" bind:value={vProjectId} placeholder="Google Cloud Project ID" required />
        </div>
        <div class="field" style="margin-bottom:0">
          <label for="pf-loc">区域</label>
          <input id="pf-loc" type="text" class="input" style="font-family:var(--font-mono)" bind:value={vLocation} placeholder="global" />
        </div>
      </div>

      <!-- ═══ Service Account Mode ═══ -->
      {#if vAuthMode === "service_account"}
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
          <span style="font-size:11px;color:var(--muted);font-weight:500">服务账号凭据</span>
          <button type="button" class="btn btn-soft btn-sm" onclick={importFromJson} style="display:inline-flex;align-items:center;gap:6px">
            <Upload style="width:13px;height:13px" /> 从 JSON 密钥文件导入
          </button>
        </div>

        {#if importStatus}
          <Alert type={importOk ? 'success' : 'error'} message={importStatus} />
        {/if}

        <div class="field" style="margin-bottom:0">
          <label for="pf-email">服务账号邮箱 <span style="color:var(--danger)">*</span></label>
          <input id="pf-email" type="text" class="input" style="font-family:var(--font-mono)" bind:value={vSaEmail} placeholder="xxx@yyy.iam.gserviceaccount.com" required />
        </div>
        <div class="field" style="margin-bottom:0">
          <label for="pf-key">私钥 (PEM){#if editing}<span style="color:var(--muted);font-weight:400;text-transform:none"> — 留空则不修改</span>{/if}</label>
          <textarea id="pf-key" class="textarea" style="font-family:var(--font-mono)" rows={5} bind:value={vPrivateKey} placeholder="-----BEGIN PRIVATE KEY-----&#10;...&#10;-----END PRIVATE KEY-----"></textarea>
        </div>
      {/if}

      <!-- ═══ API Key Mode ═══ -->
      {#if vAuthMode === "api_key"}
        <div class="field" style="margin-bottom:0">
          <label for="pf-vapikey">Vertex AI API Key <span style="color:var(--danger)">*</span>{#if editing}<span style="color:var(--muted);font-weight:400;text-transform:none"> — 留空则不修改</span>{/if}</label>
          <input id="pf-vapikey" type="password" class="input" style="font-family:var(--font-mono)" bind:value={vApiKey} placeholder="输入 Vertex AI API Key" />
          <p style="font-size:11px;color:var(--muted);display:flex;align-items:center;gap:6px;margin-top:4px">
            <AlertCircle style="width:12px;height:12px;flex-shrink:0" /> 使用 Vertex AI API 密钥进行认证，无需服务账号 JSON 文件
          </p>
        </div>
      {/if}

      <!-- ═══ Flex PayGo (慢速低价 API) ═══ -->
      <div style="display:flex;flex-direction:column;gap:8px;padding-top:4px;border-top:1px solid var(--b-def)">
        <button
          type="button"
          style="display:flex;align-items:center;justify-content:space-between;gap:12px;cursor:pointer;background:var(--surface);border:1px solid {vFlexMode ? 'rgba(129,140,248,.4)' : 'var(--b-def)'};border-radius:12px;padding:10px 14px;color:inherit;font:inherit;text-align:left;transition:border-color 150ms"
          onclick={() => (vFlexMode = !vFlexMode)}
          role="switch"
          aria-checked={vFlexMode}
        >
          <div style="display:flex;flex-direction:column;gap:2px;min-width:0">
            <span style="font-size:12.5px;font-weight:600;color:var(--fg)">慢速低价模式 (Flex PayGo)</span>
            <span style="font-size:11px;color:var(--muted);line-height:1.4">
              仅对支持 Flex 的模型（<code style="font-family:var(--font-mono)">global</code> 区域）发送 Flex 请求头，约省 50% 费用；不支持的模型自动走 Standard（默认关闭）
            </span>
          </div>
          <span class="switch {vFlexMode ? 'on' : ''}" style="flex-shrink:0"></span>
        </button>
        {#if vFlexMode}
          <div style="display:flex;flex-direction:column;gap:6px;padding:8px 12px;border-radius:10px;background:var(--surface);border:1px solid var(--b-def)">
            <span style="font-size:11px;color:var(--muted)">
              当前支持 Flex PayGo 的 Gemini 模型（仅 <code style="font-family:var(--font-mono)">global</code> 端点，其余模型自动回退 Standard）：
            </span>
            <div style="display:flex;flex-wrap:wrap;gap:4px">
              {#each [
                "gemini-3.8-flash-cyber",
                "gemini-3.8-flash",
                "gemini-3.7-flash",
                "gemini-3.6-flash",
                "gemini-3.5-flash",
                "gemini-3.5-flash-lite",
                "gemini-3.1-pro-preview",
                "gemini-3.1-flash-lite",
                "gemini-3-flash-preview",
                "gemini-3-pro-image",
                "gemini-3.1-flash-image",
                "gemini-3.1-flash-lite-image",
              ] as flexModel}
                <code style="font-family:var(--font-mono);font-size:10.5px;color:var(--fg-2);background:var(--input);border:1px solid var(--b-def);border-radius:6px;padding:1px 6px">{flexModel}</code>
              {/each}
            </div>
          </div>
        {/if}
        {#if vFlexMode && vLocation.trim() && vLocation.trim() !== "global"}
          <p style="font-size:11px;color:var(--warning);display:flex;align-items:center;gap:6px;margin:0;flex-wrap:wrap">
            <AlertCircle style="width:12px;height:12px;flex-shrink:0" />
            <span>Flex 模式仅支持 <code style="font-family:var(--font-mono)">global</code> 区域，当前为 <code style="font-family:var(--font-mono)">{vLocation.trim()}</code>。</span>
            <button
              type="button"
              onclick={() => (vLocation = "global")}
              style="background:none;border:none;padding:0;color:var(--accent);font:inherit;font-size:11px;font-weight:600;cursor:pointer;text-decoration:underline"
            >
              切换为 global
            </button>
          </p>
        {/if}
      </div>
    </div>
  {/if}

  <!-- ═══════════ API Key Fields ═══════════ -->
  {#if type === "google_ai_studio" || type === "openai" || type === "anthropic"}
    <div style="padding:16px 18px;border-radius:14px;background:var(--input);border:1px solid var(--b-def);display:flex;flex-direction:column;gap:14px">
      <span style="font-size:12px;font-weight:600;color:var(--fg-2);text-transform:uppercase;letter-spacing:.06em">
        {type === "anthropic" ? "Anthropic" : ""}{type === "google_ai_studio" ? "Google AI Studio" : ""}{type === "openai" ? "OpenAI" : ""} API 密钥配置
      </span>

      <div class="field" style="margin-bottom:0">
        <label for="pf-apikey">API Key <span style="color:var(--danger)">*</span>{#if editing}<span style="color:var(--muted);font-weight:400;text-transform:none"> — 留空则不修改</span>{/if}</label>
        <input id="pf-apikey" type="password" class="input" style="font-family:var(--font-mono)" bind:value={fApiKey} placeholder="输入 API Key" />
      </div>

      {#if type === "openai"}
        <div class="field" style="margin-bottom:0">
          <label for="pf-url">自定义 Base URL <span style="color:var(--muted);font-weight:400;text-transform:none">（可选）</span></label>
          <input id="pf-url" type="text" class="input" style="font-family:var(--font-mono)" bind:value={oBaseUrl} placeholder="https://api.openai.com/v1" />
        </div>
      {/if}
    </div>
  {/if}

  <!-- ═══════════ Common: Weight + Enabled ═══════════ -->
  <div class="pf-two-col" style="align-items:end">
    <div class="field" style="margin-bottom:0">
      <label for="pf-weight">权重</label>
      <input id="pf-weight" type="number" class="input" style="font-family:var(--font-mono)" bind:value={weight} min="0" max="100" />
    </div>

    <!-- Toggle Switch -->
    <button
      type="button"
      style="display:flex;align-items:center;gap:12px;cursor:pointer;background:var(--input);border:1px solid var(--b-def);border-radius:var(--r-sm);padding:8px 13px;height:41px;color:inherit;font:inherit"
      onclick={() => (enabled = !enabled)}
      role="switch"
      aria-checked={enabled}
    >
      <span class="switch {enabled ? 'on' : ''}"></span>
      <span style="font-size:12.5px;font-weight:500;color:var(--fg-2)">{enabled ? "已启用" : "已禁用"}</span>
    </button>
  </div>

  <!-- Hint -->
  <Alert type="info">模型列表将自动从提供商 API 获取，无需手动配置。</Alert>

  <!-- Error -->
  {#if error}
    <Alert type="error" message={error} />
  {/if}

  <!-- Actions -->
  <div style="display:flex;flex-direction:column-reverse;gap:10px;padding-top:8px">
    <button type="submit" disabled={loading} class="btn btn-primary" style="width:100%;justify-content:center">
      {#if loading}
        <span class="spark"></span> 保存中...
      {:else}
        保 存
      {/if}
    </button>
  </div>
</form>

<style>
  .pf-two-col {
    display: grid;
    grid-template-columns: 1fr;
    gap: 14px;
  }
  @media (min-width: 520px) {
    .pf-two-col {
      grid-template-columns: 1fr 1fr;
    }
  }
</style>
