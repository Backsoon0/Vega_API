<script lang="ts">
	import { getProviders, getProviderModels, playgroundChat, type Provider } from "$lib/api";
	import { copyToClipboard, formatDuration } from "$lib/utils";
	import { toasts } from "$lib/toast-store";
	import Spinner from "$lib/Spinner.svelte";
	import Markdown from "$lib/Markdown.svelte";
	import Alert from "$lib/Alert.svelte";
	import {
		MessageSquare,
		Send,
		Menu,
		ChevronRight,
		Trash2,
		Search,
		X,
		RefreshCw,
		Copy,
		Check,
		RotateCcw,
		SlidersHorizontal,
		Brain,
		Sparkles,
		Plus,
	} from "lucide-svelte";

	const typeLabels: Record<string, string> = {
		vertex_ai: "Vertex AI",
		google_ai_studio: "AI Studio",
		openai: "OpenAI",
		anthropic: "Anthropic",
	};

	const typeTag: Record<string, string> = {
		vertex_ai: "tag-vertex",
		google_ai_studio: "tag-studio",
		openai: "tag-openai",
		anthropic: "tag-anthropic",
	};

	const STARTER_PROMPTS = [
		{ label: "自我介绍", prompt: "你好，请用简短清晰的要点介绍一下你的能力与特点。" },
		{ label: "代码生成", prompt: "请用 TypeScript 实现一个带泛型的防抖函数 debounce，并附带简短用法示例。" },
		{ label: "JSON 结构化", prompt: "请仅输出合法的 JSON 对象，描述一个包含 id、name、tags(数组) 的示例 API 服务配置。" },
		{ label: "公式与排版", prompt: "用 Markdown 表格对比 HTTP/2 与 HTTP/3 的核心差异，并写出香农熵公式。" },
	];

	const SYSTEM_PRESETS = [
		{ label: "精简回答", text: "请用简洁、直击要点的中文回答，避免冗余客套。" },
		{ label: "JSON 输出", text: "请始终只输出合法的 JSON，不要包含 Markdown 代码块或额外解释。" },
		{ label: "代码审查", text: "你是一位资深软件工程师，请重点指出代码中的边界问题、潜在 Bug 与优化建议。" },
	];

	const STORAGE_KEY = "vega_playground_state";

	interface TokenUsage {
		promptTokens: number;
		completionTokens: number;
		totalTokens: number;
	}

	interface ChatMessage {
		role: "user" | "assistant" | "divider";
		content: string;
		reasoning?: string;
		error?: string;
		modelTag?: string;
		durationMs?: number;
		ttftMs?: number;
		usage?: TokenUsage;
	}

	interface PlaygroundState {
		messages: ChatMessage[];
		selectedProviderId: string;
		selectedModel: string;
		systemPrompt?: string;
		streamMode?: boolean;
		tokenUsage: TokenUsage;
	}

	function saveState() {
		if (typeof window === "undefined") return;
		try {
			const state: PlaygroundState = {
				messages,
				selectedProviderId,
				selectedModel,
				systemPrompt,
				streamMode,
				tokenUsage,
			};
			localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
		} catch { /* storage full or unavailable */ }
	}

	function loadState(): PlaygroundState | null {
		if (typeof window === "undefined") return null;
		try {
			const raw = localStorage.getItem(STORAGE_KEY);
			if (!raw) return null;
			return JSON.parse(raw) as PlaygroundState;
		} catch {
			return null;
		}
	}

	let restoreDone = false;

	let providers = $state<Provider[]>([]);
	let loading = $state(true);
	let error = $state("");

	let selectedProviderId = $state("");
	let selectedModel = $state("");
	let expandedProviders = $state<Set<string>>(new Set());
	let liveModels = $state<Record<string, string[]>>({});
	let modelsLoading = $state<Record<string, boolean>>({});
	let modelQuery = $state("");
	let customModelInputs = $state<Record<string, string>>({});

	let messages = $state<ChatMessage[]>([]);
	let inputText = $state("");
	let systemPrompt = $state("");
	let showSystemPrompt = $state(false);
	let streamMode = $state(true);
	let streaming = $state(false);
	let tokenUsage = $state<TokenUsage>({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });
	let mobilePanelOpen = $state(false);

	let copiedModel = $state(false);
	let copiedMsgIndex = $state<number | null>(null);

	let inputEl = $state<HTMLTextAreaElement>();
	let messagesEl = $state<HTMLDivElement>();
	let abortController: AbortController | null = null;

	const selectedProvider = $derived(providers.find((p) => p.id === selectedProviderId));

	const sortedProviders = $derived(
		[...providers].sort((a, b) => Number(b.enabled) - Number(a.enabled) || b.weight - a.weight),
	);

	function getProviderModelList(p: Provider): string[] {
		return [...new Set([...(p.models || []), ...(liveModels[p.id] || [])])];
	}

	const filteredProviders = $derived.by(() => {
		const q = modelQuery.trim().toLowerCase();
		if (!q) return sortedProviders;
		return sortedProviders.filter((p) => {
			if (p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q)) return true;
			return getProviderModelList(p).some((m) => m.toLowerCase().includes(q));
		});
	});

	function getVisibleModels(p: Provider): string[] {
		const all = getProviderModelList(p);
		const q = modelQuery.trim().toLowerCase();
		if (!q) return all;
		// If the provider itself matched by name/id and none of its models matched, show all its models
		const matched = all.filter((m) => m.toLowerCase().includes(q));
		if (matched.length > 0) return matched;
		if (p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q)) return all;
		return [];
	}

	// Load providers
	$effect(() => {
		getProviders()
			.then((p) => {
				providers = p;
				loading = false;
				// Auto-expand selected provider, or the first enabled provider if none selected
				const targetId = selectedProviderId || p.find((x) => x.enabled)?.id;
				if (targetId && !expandedProviders.has(targetId)) {
					expandAndFetchProvider(targetId);
				}
			})
			.catch((err) => {
				error = err.message || "加载提供商失败";
				loading = false;
			});
	});

	// Restore cached state from localStorage on mount
	$effect(() => {
		const saved = loadState();
		if (saved) {
			messages = saved.messages || [];
			selectedProviderId = saved.selectedProviderId || "";
			selectedModel = saved.selectedModel || "";
			systemPrompt = saved.systemPrompt || "";
			if (typeof saved.streamMode === "boolean") streamMode = saved.streamMode;
			tokenUsage = saved.tokenUsage || { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
		}
		restoreDone = true;
	});

	// Persist state to localStorage on every change (after restore is complete)
	$effect(() => {
		void messages.length;
		void selectedProviderId;
		void selectedModel;
		void systemPrompt;
		void streamMode;
		void tokenUsage.totalTokens;
		if (restoreDone) saveState();
	});

	// Abort any active stream on unmount
	$effect(() => {
		return () => {
			if (abortController) {
				abortController.abort();
				abortController = null;
			}
		};
	});

	// Auto-scroll on new messages / streaming deltas
	function scrollToBottom() {
		if (!messagesEl) return;
		requestAnimationFrame(() => {
			if (messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
		});
	}

	$effect(() => {
		if (messages.length) scrollToBottom();
	});

	function fetchModelsForProvider(id: string, force = false) {
		if (!force && liveModels[id]) return;
		modelsLoading = { ...modelsLoading, [id]: true };
		getProviderModels(id)
			.then((models) => {
				liveModels = { ...liveModels, [id]: models };
			})
			.catch((err) => {
				if (force) toasts.show(err.message || "刷新模型列表失败", "error");
			})
			.finally(() => {
				modelsLoading = { ...modelsLoading, [id]: false };
			});
	}

	function expandAndFetchProvider(id: string) {
		const next = new Set(expandedProviders);
		next.add(id);
		expandedProviders = next;
		fetchModelsForProvider(id);
	}

	function toggleProvider(id: string) {
		const next = new Set(expandedProviders);
		if (next.has(id)) {
			next.delete(id);
		} else {
			next.add(id);
			fetchModelsForProvider(id);
		}
		expandedProviders = next;
	}

	function refreshExpandedModels() {
		const targets = new Set<string>(expandedProviders);
		if (selectedProviderId) targets.add(selectedProviderId);
		if (targets.size === 0) {
			const first = sortedProviders.find((p) => p.enabled);
			if (first) expandAndFetchProvider(first.id);
			return;
		}
		for (const id of targets) fetchModelsForProvider(id, true);
	}

	function selectModel(provider: Provider, model: string) {
		if (streaming) {
			toasts.show("正在生成回复，请先停止后再切换模型", "error");
			return;
		}
		if (!provider.enabled) {
			toasts.show(`提供商 "${provider.name}" 已禁用，请先在 API 设置中启用`, "error");
			return;
		}
		const trimmed = model.trim();
		if (!trimmed) return;
		if ((selectedModel !== trimmed || selectedProviderId !== provider.id) && selectedModel && messages.length > 0) {
			messages.push({ role: "divider", content: `${provider.name} · ${trimmed}` });
		}
		selectedProviderId = provider.id;
		selectedModel = trimmed;
		mobilePanelOpen = false;
		requestAnimationFrame(() => inputEl?.focus());
	}

	function handleCustomModelSubmit(provider: Provider) {
		const val = (customModelInputs[provider.id] || "").trim();
		if (!val) return;
		selectModel(provider, val);
		customModelInputs = { ...customModelInputs, [provider.id]: "" };
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.isComposing) return;
		if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault();
			sendMessage();
		}
	}

	function clearChat() {
		if (streaming) stopStream();
		messages = [];
		tokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
		saveState();
	}

	async function runAssistantTurn(assistantIdx: number) {
		const apiMessages: Array<{ role: string; content: string }> = [];
		if (systemPrompt.trim()) {
			apiMessages.push({ role: "system", content: systemPrompt.trim() });
		}
		for (let i = 0; i < assistantIdx; i++) {
			const m = messages[i];
			if (m.role !== "divider" && !m.error && m.content) {
				apiMessages.push({ role: m.role, content: m.content });
			}
		}

		streaming = true;
		abortController = new AbortController();
		const startAt = performance.now();
		let firstTokenAt: number | null = null;

		// Coalesce high-frequency SSE chunks per animation frame so Markdown + KaTeX
		// never re-parses hundreds of times per second during fast token streams.
		let pendingContent = "";
		let pendingReasoning = "";
		let rafId: number | null = null;
		const flushPending = () => {
			if (rafId !== null) {
				cancelAnimationFrame(rafId);
				rafId = null;
			}
			let changed = false;
			if (pendingContent) {
				messages[assistantIdx].content += pendingContent;
				pendingContent = "";
				changed = true;
			}
			if (pendingReasoning) {
				if (!messages[assistantIdx].reasoning) {
					messages[assistantIdx].reasoning = "";
				}
				messages[assistantIdx].reasoning += pendingReasoning;
				pendingReasoning = "";
				changed = true;
			}
			if (changed) scrollToBottom();
		};
		const scheduleFlush = () => {
			if (rafId === null) {
				rafId = requestAnimationFrame(() => {
					rafId = null;
					flushPending();
				});
			}
		};

		try {
			for await (const event of playgroundChat(
				selectedProviderId,
				selectedModel,
				apiMessages,
				{ signal: abortController.signal, stream: streamMode },
			)) {
				switch (event.type) {
					case "text-delta":
						if (event.text) {
							if (firstTokenAt == null) firstTokenAt = performance.now();
							pendingContent += event.text;
							scheduleFlush();
						}
						break;
					case "reasoning-delta":
						if (event.text) {
							if (firstTokenAt == null) firstTokenAt = performance.now();
							pendingReasoning += event.text;
							scheduleFlush();
						}
						break;
					case "done":
						flushPending();
						if (event.usage) {
							messages[assistantIdx].usage = event.usage;
							tokenUsage = event.usage;
						}
						break;
					case "error":
						flushPending();
						messages[assistantIdx].error = event.message || "未知错误";
						break;
				}
			}
		} catch (err: any) {
			flushPending();
			if (err.name !== "AbortError") {
				messages[assistantIdx].error = err.message || "请求失败";
			}
		} finally {
			flushPending();
			messages[assistantIdx].durationMs = Math.round(performance.now() - startAt);
			if (firstTokenAt != null && streamMode) {
				messages[assistantIdx].ttftMs = Math.round(firstTokenAt - startAt);
			}
			streaming = false;
			abortController = null;
			saveState();
		}
	}

	async function sendMessage(presetPrompt?: string) {
		const text = (presetPrompt ?? inputText).trim();
		if (!text || !selectedProviderId || !selectedModel || streaming) return;
		if (selectedProvider && !selectedProvider.enabled) {
			toasts.show(`提供商 "${selectedProvider.name}" 已禁用`, "error");
			return;
		}
		if (!presetPrompt) {
			inputText = "";
			if (inputEl) inputEl.style.height = "auto";
		}

		messages.push({ role: "user", content: text });
		const assistantIdx = messages.length;
		messages.push({
			role: "assistant",
			content: "",
			modelTag: `${providerName(selectedProviderId)} · ${selectedModel}`,
		});

		await runAssistantTurn(assistantIdx);
	}

	async function regenerateAt(idx: number) {
		if (streaming || !selectedProviderId || !selectedModel) return;
		if (selectedProvider && !selectedProvider.enabled) {
			toasts.show(`提供商 "${selectedProvider.name}" 已禁用`, "error");
			return;
		}
		const msg = messages[idx];
		if (!msg || msg.role !== "assistant") return;
		messages[idx] = {
			role: "assistant",
			content: "",
			modelTag: `${providerName(selectedProviderId)} · ${selectedModel}`,
		};
		await runAssistantTurn(idx);
	}

	function stopStream() {
		if (abortController) {
			abortController.abort();
			abortController = null;
		}
	}

	function adjustHeight(el: HTMLTextAreaElement | undefined) {
		if (!el) return;
		el.style.height = "auto";
		const next = Math.min(el.scrollHeight, 150);
		el.style.height = next + "px";
		el.style.overflowY = el.scrollHeight > 150 ? "auto" : "hidden";
	}

	function formatTokens(n: number): string {
		if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
		if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
		return String(n);
	}

	async function copyModelId() {
		if (!selectedModel) return;
		const ok = await copyToClipboard(selectedModel);
		if (!ok) {
			toasts.show("复制失败", "error");
			return;
		}
		copiedModel = true;
		toasts.show(`已复制模型：${selectedModel}`);
		setTimeout(() => (copiedModel = false), 1500);
	}

	async function copyMessage(idx: number, content: string) {
		const ok = await copyToClipboard(content);
		if (!ok) {
			toasts.show("复制失败", "error");
			return;
		}
		copiedMsgIndex = idx;
		setTimeout(() => {
			if (copiedMsgIndex === idx) copiedMsgIndex = null;
		}, 1500);
	}

	function providerName(id: string): string {
		return providers.find((p) => p.id === id)?.name || id;
	}

	const hasSystemPrompt = $derived(systemPrompt.trim().length > 0);
	const promptPct = $derived(
		tokenUsage.totalTokens > 0 ? Math.round((tokenUsage.promptTokens / tokenUsage.totalTokens) * 100) : 0,
	);
	const anyModelsLoading = $derived(Object.values(modelsLoading).some(Boolean));
</script>

<svelte:head><title>模型调试 — Vega API</title></svelte:head>

{#if loading}
	<div class="empty" style="min-height:50vh;display:grid;place-items:center">
		<div class="flex flex-col items-center gap-4">
			<Spinner class="text-cta" />
			<span class="mono" style="font-size:13px;color:var(--muted)">加载提供商列表...</span>
		</div>
	</div>
{:else if error}
	<div class="empty" style="min-height:50vh;display:grid;place-items:center">
		<Alert type="error" message={error} />
	</div>
{:else}
	<div class="chat">
		<!-- Left rail: provider & model selector -->
		<aside class="chat-side {mobilePanelOpen ? 'open' : ''}" id="chatSide" aria-label="模型选择器">
			<div class="pg-side-head">
				<div class="between">
					<div class="row" style="gap:8px">
						<MessageSquare class="w-4 h-4" style="color:var(--cta)" stroke-width={1.7} />
						<span style="font-size:13.5px;font-weight:600;color:var(--fg)">模型选择</span>
					</div>
					<div class="row" style="gap:4px">
						<button
							type="button"
							class="icon-btn"
							style="width:28px;height:28px"
							onclick={refreshExpandedModels}
							disabled={anyModelsLoading}
							title="刷新已展开提供商的模型列表"
							aria-label="刷新模型列表"
						>
							<RefreshCw class={anyModelsLoading ? "w-3.5 h-3.5 animate-spin" : "w-3.5 h-3.5"} stroke-width={1.8} />
						</button>
						<button
							type="button"
							class="icon-btn pg-mobile-close"
							style="width:28px;height:28px"
							onclick={() => (mobilePanelOpen = false)}
							aria-label="关闭模型面板"
						>
							<X class="w-4 h-4" stroke-width={1.8} />
						</button>
					</div>
				</div>
				<div class="pg-search">
					<Search class="w-3.5 h-3.5" style="color:var(--muted);flex-shrink:0" stroke-width={1.8} />
					<input
						type="text"
						placeholder="筛选提供商或模型 ID..."
						bind:value={modelQuery}
						aria-label="筛选提供商或模型"
					/>
					{#if modelQuery}
						<button type="button" class="pg-search-clear" onclick={() => (modelQuery = "")} aria-label="清除搜索">
							<X class="w-3 h-3" stroke-width={2} />
						</button>
					{/if}
				</div>
			</div>

			<div class="model-list" id="modelList">
				{#if providers.length === 0}
					<div class="empty" style="padding:28px 12px;font-size:12.5px">
						暂无提供商，请先到 <a href="/dashboard/api-settings" class="cta" style="text-decoration:underline">API 设置</a> 添加
					</div>
				{:else if filteredProviders.length === 0}
					<div class="empty" style="padding:28px 12px;font-size:12.5px">未匹配到相关提供商或模型</div>
				{:else}
					{#each filteredProviders as p (p.id)}
						{@const isExpanded = expandedProviders.has(p.id) || (modelQuery.trim().length > 0 && getVisibleModels(p).length > 0)}
						{@const models = getVisibleModels(p)}
						<div class="pg-prov-group">
							<button
								type="button"
								class="model-prov {selectedProviderId === p.id ? 'sel' : ''} {isExpanded ? 'open' : ''}"
								style={p.enabled ? "" : "opacity:.55"}
								onclick={() => toggleProvider(p.id)}
								aria-expanded={isExpanded}
							>
								<span
									style="width:7px;height:7px;border-radius:50%;flex-shrink:0;background:{p.enabled ? 'var(--success)' : 'var(--muted)'};box-shadow:{p.enabled ? '0 0 8px var(--accent-glow)' : 'none'}"
								></span>
								<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{p.name}</span>
								{#if !p.enabled}
									<span class="chip chip-muted" style="font-size:10px;padding:1px 6px">已禁用</span>
								{:else}
									<span class="tag {typeTag[p.type]}" style="font-size:9.5px;padding:2px 6px;flex-shrink:0">{typeLabels[p.type]}</span>
								{/if}
								<ChevronRight class="w-3.5 h-3.5 prov-chev" stroke-width={1.7} />
							</button>

							{#if isExpanded}
								<div class="model-group" id="models-{p.id}">
									{#if modelsLoading[p.id]}
										<div class="row" style="padding:8px 12px 8px 24px;font-size:11.5px;color:var(--muted)">
											<Spinner size="sm" /> 获取在线模型...
										</div>
									{:else if models.length > 0}
										{#each models as model (model)}
											{@const isSel = selectedProviderId === p.id && selectedModel === model}
											<button
												type="button"
												class="model-item {isSel ? 'sel' : ''}"
												onclick={() => selectModel(p, model)}
												title={model}
											>
												<span class="pg-model-dot {isSel ? 'on' : ''}"></span>
												<span class="pg-model-name">{model}</span>
											</button>
										{/each}
									{:else}
										<p style="font-size:11px;color:var(--muted);padding:6px 12px 6px 24px;margin:0">
											{modelQuery.trim() ? "无匹配模型" : "未返回模型列表"}
										</p>
									{/if}

									{#if p.enabled}
										<form
											class="pg-custom-model"
											onsubmit={(e) => {
												e.preventDefault();
												handleCustomModelSubmit(p);
											}}
										>
											<input
												type="text"
												placeholder="输入模型或别名..."
												bind:value={customModelInputs[p.id]}
												aria-label={`为 ${p.name} 输入自定义模型 ID`}
											/>
											<button type="submit" title="使用该模型" aria-label="使用自定义模型">
												<Plus class="w-3 h-3" stroke-width={2} />
											</button>
										</form>
									{/if}
								</div>
							{/if}
						</div>
					{/each}
				{/if}
			</div>

			<!-- Pinned Token Usage Footer -->
			<div class="pg-usage-foot">
				<div class="between" style="margin-bottom:8px">
					<span style="font-size:11px;font-weight:600;color:var(--fg-2)">最近一次用量</span>
					<span class="mono cta" style="font-size:12px;font-weight:700">{formatTokens(tokenUsage.totalTokens)} tok</span>
				</div>
				<div class="pg-usage-bar" style={tokenUsage.totalTokens > 0 ? "background:rgba(59,130,246,.32)" : ""} aria-hidden="true">
					<div class="pg-usage-prompt" style="width:{promptPct}%"></div>
				</div>
				<div class="pg-usage-grid">
					<div class="pg-usage-item">
						<span class="pg-dot-prompt"></span>
						<span>Prompt</span>
						<span class="mono secondary">{formatTokens(tokenUsage.promptTokens)}</span>
					</div>
					<div class="pg-usage-item">
						<span class="pg-dot-comp"></span>
						<span>Completion</span>
						<span class="mono secondary">{formatTokens(tokenUsage.completionTokens)}</span>
					</div>
				</div>
			</div>
		</aside>

		<!-- Right: chat workspace -->
		<div class="chat-main">
			<!-- Unified Top Toolbar -->
			<div class="chat-hd">
				<div class="row pg-hd-left">
					<!-- Mobile trigger: combines drawer button + active model into one clean pill -->
					<button
						type="button"
						class="pg-mobile-trigger"
						onclick={() => (mobilePanelOpen = true)}
						aria-label="打开模型选择列表"
					>
						<Menu class="w-4 h-4" style="color:var(--cta);flex-shrink:0" stroke-width={1.9} />
						{#if selectedModel && selectedProvider}
							<span
								class="pg-active-dot"
								style="background:{selectedProvider.enabled ? 'var(--success)' : 'var(--warning)'}"
							></span>
							<span class="mono pg-mobile-model">{selectedModel}</span>
						{:else}
							<span style="font-size:12.5px;color:var(--fg-2);white-space:nowrap">选择模型</span>
						{/if}
					</button>
					{#if selectedModel && selectedProvider}
						<button
							type="button"
							class="pg-copy-id pg-mobile-copy {copiedModel ? 'copied' : ''}"
							onclick={copyModelId}
							title="复制模型 ID"
							aria-label="复制当前模型 ID"
						>
							{#if copiedModel}
								<Check class="w-3.5 h-3.5" stroke-width={2.2} />
							{:else}
								<Copy class="w-3.5 h-3.5" stroke-width={1.8} />
							{/if}
						</button>
					{/if}

					<!-- Desktop active model pill -->
					<div class="pg-desktop-model">
						{#if selectedModel && selectedProvider}
							<div class="pg-active-model">
								<span
									class="pg-active-dot"
									style="background:{selectedProvider.enabled ? 'var(--success)' : 'var(--warning)'}"
								></span>
								<span class="pg-active-prov">{selectedProvider.name}</span>
								<span class="tag {typeTag[selectedProvider.type]} pg-active-tag">{typeLabels[selectedProvider.type]}</span>
								<span class="mono pg-active-id" title={selectedModel}>{selectedModel}</span>
								<button
									type="button"
									class="pg-copy-id {copiedModel ? 'copied' : ''}"
									onclick={copyModelId}
									title="复制模型 ID"
									aria-label="复制当前模型 ID"
								>
									{#if copiedModel}
										<Check class="w-3.5 h-3.5" stroke-width={2.2} />
									{:else}
										<Copy class="w-3.5 h-3.5" stroke-width={1.8} />
									{/if}
								</button>
							</div>
						{:else}
							<span style="font-size:12.5px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
								请从左侧选择一个提供商与模型
							</span>
						{/if}
					</div>
				</div>

				<div class="row pg-hd-right">
					<button
						type="button"
						class="btn btn-ghost btn-sm {showSystemPrompt ? 'pg-btn-active' : ''}"
						onclick={() => (showSystemPrompt = !showSystemPrompt)}
						title="设置系统提示词 (System Prompt)"
					>
						<SlidersHorizontal class="w-3.5 h-3.5" stroke-width={1.8} />
						<span class="pg-hide-xs">系统提示词</span>
						{#if hasSystemPrompt}
							<span class="pg-sys-dot" aria-label="已配置系统提示词"></span>
						{/if}
					</button>

					<div class="pg-seg" role="group" aria-label="响应模式">
						<button
							type="button"
							class={streamMode ? "on" : ""}
							disabled={streaming}
							onclick={() => (streamMode = true)}
						>
							流式
						</button>
						<button
							type="button"
							class={!streamMode ? "on" : ""}
							disabled={streaming}
							onclick={() => (streamMode = false)}
						>
							非流式
						</button>
					</div>

					<button
						type="button"
						class="btn btn-ghost btn-sm"
						style="color:{messages.length > 0 ? 'var(--danger)' : 'var(--muted)'}"
						onclick={clearChat}
						disabled={messages.length === 0 || streaming}
						title="清空对话记录"
						aria-label="清空对话"
					>
						<Trash2 class="w-3.5 h-3.5" stroke-width={1.8} />
						<span class="pg-hide-xs">清空</span>
					</button>
				</div>
			</div>

			<!-- Collapsible System Prompt Bar -->
			{#if showSystemPrompt}
				<div class="pg-sys-bar">
					<div class="between" style="flex-wrap:wrap;gap:8px;margin-bottom:8px">
						<div class="row" style="gap:6px;flex-wrap:wrap">
							<span style="font-size:11.5px;font-weight:600;color:var(--fg-2)">System Prompt</span>
							{#each SYSTEM_PRESETS as preset}
								<button
									type="button"
									class="chip chip-muted"
									style="font-size:10.5px;padding:2px 8px"
									onclick={() => (systemPrompt = preset.text)}
								>
									{preset.label}
								</button>
							{/each}
						</div>
						<div class="row" style="gap:8px">
							{#if hasSystemPrompt}
								<button
									type="button"
									style="font-size:11px;color:var(--muted)"
									onclick={() => (systemPrompt = "")}
								>
									清空
								</button>
							{/if}
							<button
								type="button"
								class="icon-btn"
								style="width:24px;height:24px"
								onclick={() => (showSystemPrompt = false)}
								aria-label="收起系统提示词"
							>
								<X class="w-3.5 h-3.5" stroke-width={1.8} />
							</button>
						</div>
					</div>
					<textarea
						class="textarea"
						rows="2"
						style="padding:8px 11px;font-size:12.5px;line-height:1.5"
						bind:value={systemPrompt}
						placeholder="输入全局系统指令，将在每次请求时作为 system message 发送…"
					></textarea>
				</div>
			{/if}

			<!-- Message Stream -->
			<div class="chat-scroll" bind:this={messagesEl} id="chatScroll">
				{#if messages.length === 0}
					<div class="empty" id="chatEmpty">
						<div class="ic" style="background:var(--cta-soft);color:var(--cta);border:1px solid rgba(59,130,246,.18)">
							<Sparkles style="width:22px;height:22px" stroke-width={1.6} />
						</div>
						<div style="font-size:15px;color:var(--fg);font-weight:600;margin-bottom:6px">
							{selectedModel ? `准备就绪 · ${selectedModel}` : "Vega API 模型调试台"}
						</div>
						<div style="font-size:12.5px;color:var(--muted);line-height:1.6">
							{#if selectedModel && selectedProvider}
								当前通过 <span class="secondary">{selectedProvider.name}</span> 直连调试（不计入配额与用量报表）。点击下方预设可快速发起测试：
							{:else}
								选择提供商与模型（或输入自定义别名），即可开始流式或单次响应测试。
							{/if}
						</div>

						{#if !selectedModel}
							<div class="pg-empty-mobile-cta">
								<button type="button" class="btn btn-primary btn-sm" onclick={() => (mobilePanelOpen = true)}>
									<Menu class="w-4 h-4" stroke-width={1.8} /> 选择模型
								</button>
							</div>
						{/if}

						<div class="pg-starters">
							{#each STARTER_PROMPTS as item}
								<button
									type="button"
									class="pg-starter-btn"
									disabled={!selectedModel || streaming}
									onclick={() => sendMessage(item.prompt)}
								>
									<span class="pg-starter-title">{item.label}</span>
									<span class="pg-starter-desc">{item.prompt}</span>
								</button>
							{/each}
						</div>
					</div>
				{/if}

				{#each messages as msg, i (i)}
					{#if msg.role === "divider"}
						<div class="row" style="justify-content:center;gap:12px;padding:4px 0">
							<div style="flex:1;height:1px;background:var(--b-sub)"></div>
							<span class="chip chip-muted mono" style="font-size:10.5px">切换至 {msg.content}</span>
							<div style="flex:1;height:1px;background:var(--b-sub)"></div>
						</div>
					{:else if msg.role === "user"}
						<div class="msg user">
							<div class="ava">
								<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>
							</div>
							<div class="pg-msg-col pg-msg-col-user">
								<div class="msg-bubble" style="white-space:pre-wrap">{msg.content}</div>
								<div class="pg-msg-actions">
									<button
										type="button"
										class="pg-act-btn"
										onclick={() => copyMessage(i, msg.content)}
										title="复制内容"
									>
										{#if copiedMsgIndex === i}
											<Check class="w-3 h-3" stroke-width={2.2} /> 已复制
										{:else}
											<Copy class="w-3 h-3" stroke-width={1.8} /> 复制
										{/if}
									</button>
								</div>
							</div>
						</div>
					{:else}
						{@const isActiveTurn = streaming && i === messages.length - 1}
						{@const isThinking = isActiveTurn && !!msg.reasoning && !msg.content}
						<div class="msg bot">
							<div class="ava">
								<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3v3" /><path d="M8 8a4 4 0 0 1 8 0v3a4 4 0 0 1-8 0V8z" /><path d="M8 8H6a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h2M16 8h2a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2M9 16v2h6v-2" /><path d="M10 12h.01M14 12h.01" /></svg>
							</div>
							<div class="pg-msg-col">
								{#if msg.modelTag || isActiveTurn}
									<div class="pg-bot-head">
										{#if msg.modelTag}
											<span class="mono pg-bot-model">{msg.modelTag}</span>
										{/if}
										{#if isActiveTurn}
											<span class="pg-live-pill">
												<span class="pg-live-dot"></span>
												{isThinking ? "思考中…" : "生成中…"}
											</span>
										{/if}
									</div>
								{/if}

								{#if msg.reasoning}
									<details class="pg-reasoning" open={isThinking}>
										<summary>
											<Brain class="w-3.5 h-3.5" style="color:var(--cta);flex-shrink:0" stroke-width={1.8} />
											<span>{isThinking ? "正在思考…" : "思考过程"}</span>
										</summary>
										<div class="pg-reasoning-body">
											<Markdown text={msg.reasoning} />
										</div>
									</details>
								{/if}

								<div class="msg-bubble pg-bot-bubble">
									{#if msg.content}
										<Markdown text={msg.content} />
									{:else if isActiveTurn && !msg.reasoning}
										<div class="pg-typing">
											<span></span><span></span><span></span>
										</div>
									{/if}

									{#if isActiveTurn && msg.content}
										<span class="pg-cursor">▌</span>
									{/if}

									{#if msg.error}
										<div style={msg.content ? "margin-top:10px" : ""}>
											<Alert type="error" message={msg.error} />
										</div>
									{/if}
								</div>

								{#if !isActiveTurn}
									<div class="pg-msg-foot">
										<div class="pg-msg-metrics">
											{#if msg.ttftMs != null}
												<span>首字 {formatDuration(msg.ttftMs)}</span>
											{/if}
											{#if msg.durationMs != null}
												<span>耗时 {formatDuration(msg.durationMs)}</span>
											{/if}
											{#if msg.usage && msg.usage.totalTokens > 0}
												<span>{msg.usage.promptTokens} / {msg.usage.completionTokens} tok</span>
											{/if}
										</div>
										<div class="pg-msg-actions" style="opacity:1">
											{#if msg.content}
												<button
													type="button"
													class="pg-act-btn"
													onclick={() => copyMessage(i, msg.content)}
													title="复制回复"
												>
													{#if copiedMsgIndex === i}
														<Check class="w-3 h-3" stroke-width={2.2} /> 已复制
													{:else}
														<Copy class="w-3 h-3" stroke-width={1.8} /> 复制
													{/if}
												</button>
											{/if}
											{#if i === messages.length - 1}
												<button
													type="button"
													class="pg-act-btn"
													onclick={() => regenerateAt(i)}
													disabled={streaming || !selectedModel}
													title="重新生成"
												>
													<RotateCcw class="w-3 h-3" stroke-width={1.8} /> 重试
												</button>
											{/if}
										</div>
									</div>
								{/if}
							</div>
						</div>
					{/if}
				{/each}
			</div>

			<!-- Bottom Composer -->
			<div class="chat-input">
				<div class="pg-composer">
					<div class="chat-field">
						<textarea
							bind:this={inputEl}
							bind:value={inputText}
							onkeydown={handleKeydown}
							oninput={() => adjustHeight(inputEl)}
							rows="1"
							style="overflow-y:hidden"
							placeholder={selectedModel ? "输入测试消息…" : "请先选择模型…"}
							disabled={!selectedModel}
						></textarea>
						{#if streaming}
							<button type="button" class="btn btn-danger pg-send-btn" onclick={stopStream} title="停止生成" aria-label="停止生成">
								<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2" /></svg>
								<span>停止</span>
							</button>
						{:else}
							<button
								type="button"
								class="btn btn-primary pg-send-btn"
								onclick={() => sendMessage()}
								disabled={!inputText.trim() || !selectedModel}
								title="发送 (Enter)"
								aria-label="发送消息"
							>
								<Send class="w-4 h-4" stroke-width={2} />
								<span>发送</span>
							</button>
						{/if}
					</div>
				</div>
				<div class="between pg-composer-foot">
					<span class="pg-key-hint">Enter 发送 · Shift+Enter 换行</span>
					<span class="row pg-composer-meta">
						<span>{streamMode ? "流式输出" : "非流式单次"}</span>
						{#if hasSystemPrompt}
							<span style="color:var(--accent)">● System</span>
						{/if}
						<span>{formatTokens(tokenUsage.totalTokens)} tok</span>
					</span>
				</div>
			</div>
		</div>
	</div>

	{#if mobilePanelOpen}
		<div
			class="scrim on"
			style="display:block;z-index:55"
			onclick={() => (mobilePanelOpen = false)}
			role="presentation"
			aria-label="关闭模型列表"
		></div>
	{/if}
{/if}

<style>
	.pg-side-head {
		padding: 12px 14px;
		border-bottom: 1px solid var(--b-sub);
		display: flex;
		flex-direction: column;
		gap: 10px;
		flex-shrink: 0;
	}
	.pg-mobile-close {
		display: none;
	}
	.pg-hd-left {
		min-width: 0;
		flex: 1;
		gap: 6px;
	}
	.pg-hd-right {
		flex-shrink: 0;
		gap: 6px;
	}
	.pg-mobile-trigger,
	.pg-mobile-copy {
		display: none;
	}
	.pg-desktop-model {
		display: flex;
		align-items: center;
		min-width: 0;
		flex: 1;
	}
	.pg-empty-mobile-cta {
		display: none;
		margin-top: 12px;
	}
	.pg-composer-foot {
		margin-top: 8px;
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--muted);
	}
	.pg-composer-meta {
		gap: 10px;
	}
	@media (max-width: 819px) {
		.pg-mobile-close {
			display: grid;
		}
		.pg-mobile-trigger {
			display: inline-flex;
			align-items: center;
			gap: 7px;
			min-width: 0;
			max-width: 100%;
			padding: 5px 10px;
			border-radius: var(--r-sm);
			background: var(--input);
			border: 1px solid var(--b-def);
		}
		.pg-mobile-model {
			font-size: 12px;
			font-weight: 600;
			color: var(--fg);
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
			min-width: 0;
		}
		.pg-mobile-copy {
			display: grid;
		}
		.pg-desktop-model {
			display: none;
		}
		.pg-empty-mobile-cta {
			display: flex;
			justify-content: center;
		}
	}
	@media (max-width: 639px) {
		.pg-hide-xs,
		.pg-key-hint {
			display: none;
		}
		.pg-composer-foot {
			justify-content: flex-end;
		}
		#chatEmpty {
			padding: 16px 8px;
		}
		.pg-starters {
			gap: 8px;
			margin-top: 14px;
		}
		.pg-starter-btn {
			padding: 10px 12px;
		}
		.pg-starter-desc {
			-webkit-line-clamp: 1;
		}
		.pg-active-prov,
		.pg-active-tag {
			display: none;
		}
	}
	.pg-search {
		display: flex;
		align-items: center;
		gap: 7px;
		background: var(--input);
		border: 1px solid var(--b-def);
		border-radius: var(--r-sm);
		padding: 0 10px;
	}
	.pg-search:focus-within {
		border-color: var(--cta);
		box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.14);
	}
	.pg-search input {
		flex: 1;
		min-width: 0;
		border: none;
		outline: none;
		background: transparent;
		padding: 7px 0;
		font-size: 12.5px;
		color: var(--fg);
	}
	.pg-search input::placeholder {
		color: var(--placeholder);
	}
	.pg-search-clear {
		display: grid;
		place-items: center;
		width: 20px;
		height: 20px;
		border-radius: 6px;
		color: var(--muted);
	}
	.pg-search-clear:hover {
		background: var(--surface-3);
		color: var(--fg);
	}
	.pg-prov-group {
		display: flex;
		flex-direction: column;
		gap: 2px;
	}
	.model-group {
		display: flex;
		flex-direction: column;
		gap: 2px;
		padding: 2px 0 6px;
	}
	.pg-model-dot {
		width: 5px;
		height: 5px;
		border-radius: 50%;
		flex-shrink: 0;
		background: var(--placeholder);
	}
	.pg-model-dot.on {
		background: var(--cta);
		box-shadow: 0 0 6px var(--cta-glow);
	}
	.pg-model-name {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.pg-custom-model {
		display: flex;
		align-items: center;
		gap: 6px;
		margin: 4px 6px 0 20px;
		padding: 3px 6px 3px 9px;
		border-radius: 8px;
		border: 1px dashed var(--b-def);
		background: var(--input);
	}
	.pg-custom-model:focus-within {
		border-color: var(--cta);
		border-style: solid;
	}
	.pg-custom-model input {
		flex: 1;
		min-width: 0;
		background: transparent;
		border: none;
		outline: none;
		font-family: var(--font-mono);
		font-size: 11.5px;
		color: var(--fg);
		padding: 3px 0;
	}
	.pg-custom-model input::placeholder {
		color: var(--placeholder);
	}
	.pg-custom-model button {
		display: grid;
		place-items: center;
		width: 22px;
		height: 22px;
		border-radius: 6px;
		background: var(--surface-3);
		color: var(--fg-2);
		flex-shrink: 0;
	}
	.pg-custom-model button:hover {
		background: var(--cta);
		color: #fff;
	}
	.pg-usage-foot {
		padding: 12px 14px;
		border-top: 1px solid var(--b-sub);
		background: var(--surface-2);
		flex-shrink: 0;
	}
	.pg-usage-bar {
		height: 4px;
		border-radius: 999px;
		background: var(--surface-3);
		overflow: hidden;
		margin-bottom: 9px;
	}
	.pg-usage-prompt {
		height: 100%;
		background: var(--accent);
		transition: width 0.25s var(--ease);
	}
	.pg-usage-grid {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 8px;
		font-size: 11px;
		color: var(--muted);
	}
	.pg-usage-item {
		display: flex;
		align-items: center;
		gap: 5px;
	}
	.pg-usage-item span:last-child {
		margin-left: auto;
	}
	.pg-dot-prompt,
	.pg-dot-comp {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		flex-shrink: 0;
	}
	.pg-dot-prompt {
		background: var(--accent);
	}
	.pg-dot-comp {
		background: var(--cta);
	}
	.pg-active-model {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		padding: 5px 10px;
		border-radius: var(--r-sm);
		background: var(--input);
		border: 1px solid var(--b-def);
	}
	.pg-active-dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		flex-shrink: 0;
	}
	.pg-active-prov {
		font-size: 12.5px;
		font-weight: 500;
		color: var(--fg-2);
		white-space: nowrap;
	}
	.pg-active-id {
		font-size: 12.5px;
		font-weight: 600;
		color: var(--fg);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		min-width: 0;
	}
	.pg-copy-id {
		display: grid;
		place-items: center;
		width: 22px;
		height: 22px;
		border-radius: 6px;
		color: var(--muted);
		flex-shrink: 0;
	}
	.pg-copy-id:hover {
		background: var(--surface-3);
		color: var(--fg);
	}
	.pg-copy-id.copied {
		color: var(--success);
	}
	.pg-btn-active {
		background: var(--cta-soft);
		color: var(--cta);
		border-color: rgba(59, 130, 246, 0.25);
	}
	.pg-sys-dot {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--accent);
		box-shadow: 0 0 6px var(--accent-glow);
	}
	.pg-seg {
		display: inline-flex;
		padding: 2px;
		border-radius: 9px;
		background: var(--input);
		border: 1px solid var(--b-def);
	}
	.pg-seg button {
		padding: 4px 10px;
		border-radius: 7px;
		font-size: 12px;
		font-weight: 500;
		color: var(--muted);
		transition: background var(--dur), color var(--dur);
	}
	.pg-seg button.on {
		background: var(--surface-3);
		color: var(--fg);
		font-weight: 600;
	}
	.pg-seg button:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}
	.pg-sys-bar {
		padding: 12px 16px;
		border-bottom: 1px solid var(--b-sub);
		background: rgba(17, 20, 29, 0.6);
		flex-shrink: 0;
	}
	.pg-starters {
		display: grid;
		grid-template-columns: 1fr;
		gap: 10px;
		margin-top: 20px;
		text-align: left;
	}
	@media (min-width: 620px) {
		.pg-starters {
			grid-template-columns: 1fr 1fr;
		}
	}
	.pg-starter-btn {
		display: flex;
		flex-direction: column;
		gap: 4px;
		padding: 12px 14px;
		border-radius: var(--r-md);
		border: 1px solid var(--b-def);
		background: var(--surface-2);
		text-align: left;
		transition: border-color var(--dur), background var(--dur), transform var(--dur);
	}
	.pg-starter-btn:hover:not(:disabled) {
		border-color: rgba(59, 130, 246, 0.35);
		background: var(--surface-3);
		transform: translateY(-1px);
	}
	.pg-starter-btn:disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}
	.pg-starter-title {
		font-size: 12.5px;
		font-weight: 600;
		color: var(--fg);
	}
	.pg-starter-desc {
		font-size: 11.5px;
		color: var(--muted);
		line-height: 1.45;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}
	.pg-msg-col {
		display: flex;
		flex-direction: column;
		gap: 6px;
		min-width: 0;
		flex: 1;
	}
	.pg-msg-col-user {
		align-items: flex-end;
	}
	.pg-bot-head {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}
	.pg-bot-model {
		font-size: 11px;
		color: var(--muted);
	}
	.pg-live-pill {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		font-size: 10.5px;
		color: var(--cta);
		background: var(--cta-soft);
		padding: 1px 8px;
		border-radius: 999px;
	}
	.pg-live-dot {
		width: 5px;
		height: 5px;
		border-radius: 50%;
		background: var(--cta);
		animation: blink 1s infinite;
	}
	.pg-reasoning {
		border: 1px solid var(--b-def);
		border-left: 2px solid var(--cta);
		border-radius: var(--r-sm);
		background: var(--input);
		padding: 8px 12px;
	}
	.pg-reasoning summary {
		display: flex;
		align-items: center;
		gap: 7px;
		font-size: 12px;
		font-weight: 500;
		color: var(--fg-2);
		cursor: pointer;
		user-select: none;
	}
	.pg-reasoning-body {
		margin-top: 8px;
		padding-top: 8px;
		border-top: 1px solid var(--b-sub);
		font-size: 12px;
		color: var(--muted);
	}
	.pg-bot-bubble {
		width: fit-content;
		max-width: 100%;
		overflow-x: auto;
	}
	.pg-typing {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		padding: 4px 2px;
	}
	.pg-typing span {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--muted);
		animation: blink 1.2s infinite;
	}
	.pg-typing span:nth-child(2) {
		animation-delay: 0.2s;
	}
	.pg-typing span:nth-child(3) {
		animation-delay: 0.4s;
	}
	.pg-cursor {
		color: var(--cta);
		animation: blink 1s infinite;
		margin-left: 2px;
	}
	.pg-msg-foot {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 8px 14px;
		padding-inline: 2px;
	}
	.pg-msg-metrics {
		display: flex;
		align-items: center;
		gap: 10px;
		font-family: var(--font-mono);
		font-size: 10.5px;
		color: var(--muted);
	}
	.pg-msg-actions {
		display: flex;
		align-items: center;
		gap: 6px;
		opacity: 0.75;
		transition: opacity var(--dur);
	}
	.msg:hover .pg-msg-actions {
		opacity: 1;
	}
	.pg-act-btn {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		padding: 2px 7px;
		border-radius: 6px;
		font-size: 11px;
		color: var(--muted);
		transition: background var(--dur), color var(--dur);
	}
	.pg-act-btn:hover:not(:disabled) {
		background: var(--surface-3);
		color: var(--fg);
	}
	.pg-act-btn:disabled {
		opacity: 0.4;
		cursor: not-allowed;
	}
	.pg-composer {
		background: var(--input);
		border: 1px solid var(--b-def);
		border-radius: var(--r-md);
		padding: 8px 10px 8px 14px;
		transition: border-color var(--dur), box-shadow var(--dur);
	}
	.pg-composer:focus-within {
		border-color: var(--cta);
		box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.14);
	}
	.pg-send-btn {
		height: 36px;
		padding: 0 14px;
		flex-shrink: 0;
		font-size: 13px;
	}
</style>
