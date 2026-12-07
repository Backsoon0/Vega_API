<script module lang="ts">
	import { Marked, type TokenizerAndRendererExtension } from "marked";
	import katex from "katex";

	function escapeHtml(input: string): string {
		return input
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&#39;");
	}

	function isSafeUrl(href: string | null | undefined, allowMailto = true): boolean {
		if (!href) return false;
		const trimmed = href.trim();
		if (!trimmed) return false;
		if (trimmed.startsWith("/") || trimmed.startsWith("#") || trimmed.startsWith("?")) {
			// Disallow protocol-relative URLs like //evil.com
			return !trimmed.startsWith("//");
		}
		try {
			const parsed = new URL(trimmed, "https://localhost");
			if (parsed.protocol === "http:" || parsed.protocol === "https:") return true;
			if (allowMailto && parsed.protocol === "mailto:") return true;
			return false;
		} catch {
			return false;
		}
	}

	function normalizeLatexSegment(segment: string): string {
		// \[...\] → display math (block level)
		let out = segment.replace(/\\\[([\s\S]*?)\\\]/g, (_m: string, math: string) => {
			return `\n\n$$\n${math.trim()}\n$$\n\n`;
		});
		// \(...\) → inline math
		out = out.replace(/\\\(([\s\S]*?)\\\)/g, (_m: string, math: string) => {
			return `$${math.trim()}$`;
		});
		return out;
	}

	// Preprocess: normalize LaTeX delimiters outside fenced/inline code blocks.
	// Many models output \[...\] / \(...\) instead of $$...$$ / $...$.
	function normalizeLatex(input: string): string {
		const codePattern = /(```[\s\S]*?```|~~~[\s\S]*?~~~|```[\s\S]*$|~~~[\s\S]*$|`[^`\n]+`)/g;
		let result = "";
		let lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = codePattern.exec(input)) !== null) {
			if (match.index > lastIndex) {
				result += normalizeLatexSegment(input.slice(lastIndex, match.index));
			}
			result += match[0];
			lastIndex = match.index + match[0].length;
		}
		if (lastIndex < input.length) {
			result += normalizeLatexSegment(input.slice(lastIndex));
		}
		return result;
	}

	const latexBlock: TokenizerAndRendererExtension = {
		name: "latexBlock",
		level: "block",
		start(src: string) {
			return src.indexOf("$$");
		},
		tokenizer(src: string) {
			const match = src.match(/^\$\$([\s\S]*?)\$\$/);
			if (match) {
				return {
					type: "latexBlock",
					raw: match[0],
					text: match[1].trim(),
				};
			}
		},
		renderer(token: any) {
			try {
				return katex.renderToString(token.text, {
					displayMode: true,
					throwOnError: false,
					trust: false,
					strict: false,
				});
			} catch {
				return `<pre>${escapeHtml(String(token.text || ""))}</pre>`;
			}
		},
	};

	const latexInline: TokenizerAndRendererExtension = {
		name: "latexInline",
		level: "inline",
		start(src: string) {
			return src.indexOf("$");
		},
		tokenizer(src: string) {
			if (src.startsWith("$$")) return;
			const match = src.match(/^\$([^\$\n]+?)\$/);
			if (match) {
				return {
					type: "latexInline",
					raw: match[0],
					text: match[1].trim(),
				};
			}
		},
		renderer(token: any) {
			try {
				return katex.renderToString(token.text, {
					throwOnError: false,
					trust: false,
					strict: false,
				});
			} catch {
				return escapeHtml(String(token.text || ""));
			}
		},
	};

	// Dedicated, module-scoped Marked instance with XSS-safe rendering:
	// - Raw HTML in markdown is escaped rather than injected.
	// - Links/images only permit safe protocols (http/https/mailto/relative).
	const safeMarked = new Marked({ breaks: true });
	safeMarked.use({
		extensions: [latexBlock, latexInline],
		renderer: {
			html({ text }: { text: string }) {
				return escapeHtml(text);
			},
			link({ href, title, tokens }: { href: string; title?: string | null; tokens: any[] }) {
				const body = this.parser.parseInline(tokens);
				if (!isSafeUrl(href, true)) {
					return body;
				}
				const safeHref = escapeHtml(href);
				const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
				return `<a href="${safeHref}"${titleAttr} target="_blank" rel="noopener noreferrer">${body}</a>`;
			},
			image({ href, title, text }: { href: string; title?: string | null; text: string }) {
				if (!isSafeUrl(href, false)) {
					return escapeHtml(text || "");
				}
				const safeHref = escapeHtml(href);
				const altAttr = escapeHtml(text || "");
				const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
				return `<img src="${safeHref}" alt="${altAttr}"${titleAttr} loading="lazy" />`;
			},
		},
	});
</script>

<script lang="ts">
	import "katex/dist/katex.min.css";

	interface Props {
		text: string;
		class?: string;
	}

	let { text: rawText, class: cls = "" }: Props = $props();

	let text = $derived(normalizeLatex(rawText));
	let html = $derived(safeMarked.parse(text) as string);
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="markdown-body {cls}">{@html html}</div>

<style>
	.markdown-body {
		line-height: 1.7;
		word-break: break-word;
	}
	.markdown-body :global(h1) {
		font-size: 1.4em;
		font-weight: 700;
		margin: 1em 0 0.5em;
		color: var(--color-primary);
	}
	.markdown-body :global(h2) {
		font-size: 1.2em;
		font-weight: 600;
		margin: 0.8em 0 0.4em;
		color: var(--color-primary);
	}
	.markdown-body :global(h3) {
		font-size: 1.05em;
		font-weight: 600;
		margin: 0.6em 0 0.3em;
		color: var(--color-secondary);
	}
	.markdown-body :global(p) {
		margin: 0.5em 0;
	}
	.markdown-body :global(ul),
	.markdown-body :global(ol) {
		padding-left: 1.5em;
		margin: 0.4em 0;
	}
	.markdown-body :global(li) {
		margin: 0.15em 0;
	}
	.markdown-body :global(code) {
		background: var(--color-surface-elevated);
		padding: 0.15em 0.4em;
		border-radius: 4px;
		font-size: 0.85em;
		font-family: var(--font-family-mono);
		color: #fbbf24;
	}
	.markdown-body :global(pre) {
		background: var(--color-surface-elevated);
		padding: 0.75em 1em;
		border-radius: 8px;
		overflow-x: auto;
		margin: 0.5em 0;
		border: 1px solid rgba(255, 255, 255, 0.06);
	}
	.markdown-body :global(pre code) {
		background: none;
		padding: 0;
		color: inherit;
	}
	.markdown-body :global(blockquote) {
		border-left: 3px solid var(--color-cta);
		padding-left: 0.75em;
		margin: 0.5em 0;
		color: var(--color-muted);
	}
	.markdown-body :global(a) {
		color: var(--color-cta);
		text-decoration: underline;
	}
	.markdown-body :global(strong) {
		font-weight: 600;
		color: var(--color-primary);
	}
	.markdown-body :global(table) {
		border-collapse: collapse;
		margin: 0.5em 0;
		font-size: 0.85em;
	}
	.markdown-body :global(th),
	.markdown-body :global(td) {
		border: 1px solid rgba(255, 255, 255, 0.08);
		padding: 0.4em 0.75em;
		text-align: left;
	}
	.markdown-body :global(th) {
		background: var(--color-surface-elevated);
	}
	.markdown-body :global(hr) {
		border: none;
		border-top: 1px solid rgba(255, 255, 255, 0.08);
		margin: 1em 0;
	}
</style>
