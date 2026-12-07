// src/google-thinking.ts
// Request & response helpers for surfacing Gemini chain-of-thought (thoughts)
// consistently across Google AI Studio, Vertex AI, OpenAI-compat direct
// passthrough, and the AI SDK Google provider.
//
// Why this exists:
//   1. Google's OpenAI-compat endpoints (`generativelanguage.googleapis.com/v1beta/openai`
//      and Vertex `.../endpoints/openapi`) ignore top-level `thinking` / `thinking_config`
//      and default `include_thoughts` to false — even when Gemini 2.5/3.x models spend
//      tens of seconds thinking. They expect wire-level `google.thinking_config`
//      (`include_thoughts: true`) and reject conflicting `reasoning_effort` +
//      `google.thinking_config` or `thinking_config` on non-thinking models.
//   2. When `include_thoughts: true` is active, Google's OpenAI-compat endpoints may
//      return thoughts in any of several shapes depending on endpoint & version:
//        - `delta.reasoning_content` (standard OpenAI-compat reasoning field)
//        - `delta.reasoning` (alternate OpenAI-compat field)
//        - `delta.extra_content.google.thought === true` (text stored in `delta.content`)
//        - `<thought>...</thought>` tags inside `delta.content` / `message.content`
//      Normalizing all of these into `reasoning_content` lets clients (RikkaHub,
//      Cherry Studio, ChatBox, OpenWebUI, etc.) render Gemini's thinking chain cleanly.

const NON_THINKING_MODEL_RE = /(?:embedding|imagen|veo|tts|-image(?:-|$)|native-audio|aqa|bison|gecko)/i;
const GEMINI_THINKING_MODEL_RE = /^gemini-(?:2\.5|[3-9])|thinking/i;
const GEMINI_3_PLUS_RE = /^gemini-[3-9]/i;

const VALID_THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high']);

const EFFORT_TO_BUDGET: Record<string, number> = {
	minimal: 512,
	low: 1024,
	medium: 8192,
	high: 24576,
};

function stripModelPrefix(modelId: string): string {
	return modelId.replace(/^(?:publishers\/google\/models\/|google\/|models\/)+/i, '').trim();
}

/** True when the model is a Gemini thinking-capable chat model (2.5+, 3.x+, or *-thinking*). */
export function isGeminiThinkingModel(modelId: string): boolean {
	const name = stripModelPrefix(modelId);
	if (!name || NON_THINKING_MODEL_RE.test(name)) return false;
	return GEMINI_THINKING_MODEL_RE.test(name);
}

/** True for Gemini 3.x+ models that accept `thinking_level` (`minimal`/`low`/`medium`/`high`). */
export function isGemini3OrNewer(modelId: string): boolean {
	return GEMINI_3_PLUS_RE.test(stripModelPrefix(modelId));
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
	return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : undefined;
}

interface NormalizedThinkingConfig {
	include_thoughts?: boolean;
	thinking_budget?: number;
	thinking_level?: string;
}

function extractRawThinkingConfig(body: Record<string, unknown>): {
	tc: NormalizedThinkingConfig;
	hasExplicitConfig: boolean;
	existingGoogle: Record<string, unknown>;
} {
	const extraBody = asRecord(body.extra_body);
	const extraGoogle = asRecord(extraBody?.google);
	const topGoogle = asRecord(body.google);
	const existingGoogle: Record<string, unknown> = {
		...(extraGoogle || {}),
		...(topGoogle || {}),
	};

	const rawSources = [
		asRecord(extraGoogle?.thinking_config),
		asRecord(extraGoogle?.thinkingConfig),
		asRecord(topGoogle?.thinking_config),
		asRecord(topGoogle?.thinkingConfig),
		asRecord(body.thinking_config),
	].filter((s): s is Record<string, unknown> => !!s);

	const tc: NormalizedThinkingConfig = {};
	for (const src of rawSources) {
		if (typeof src.include_thoughts === 'boolean') tc.include_thoughts = src.include_thoughts;
		else if (typeof src.includeThoughts === 'boolean') tc.include_thoughts = src.includeThoughts;

		if (typeof src.thinking_budget === 'number') tc.thinking_budget = src.thinking_budget;
		else if (typeof src.thinkingBudget === 'number') tc.thinking_budget = src.thinkingBudget;

		if (typeof src.thinking_level === 'string') tc.thinking_level = src.thinking_level.toLowerCase();
		else if (typeof src.thinkingLevel === 'string') tc.thinking_level = src.thinkingLevel.toLowerCase();
	}

	delete existingGoogle.thinking_config;
	delete existingGoogle.thinkingConfig;

	return {
		tc,
		hasExplicitConfig: rawSources.length > 0,
		existingGoogle,
	};
}

/**
 * Normalize thinking/reasoning parameters for Google AI Studio & Vertex AI
 * OpenAI-compatible endpoints (`generativelanguage.googleapis.com/v1beta/openai`
 * and `aiplatform.googleapis.com/.../endpoints/openapi`).
 *
 * Output wire format uses top-level `extra_body.google.thinking_config` (the
 * literal protobuf field name on Google's OpenAI-compat request schema; sending
 * top-level `google` fails with `400 Unknown name "google": Cannot find field.`),
 * strips non-standard keys (`thinking`, `thinking_config`, top-level `google`),
 * avoids sending conflicting `reasoning_effort` alongside `thinking_config`,
 * and enables `include_thoughts: true` by default on Gemini thinking models
 * unless explicitly disabled.
 */
export function normalizeGoogleOpenAIThinking(
	body: Record<string, unknown>,
	modelId: string,
): Record<string, unknown> {
	const copy: Record<string, unknown> = { ...body };

	// Unwrap accidental double-nested `extra_body.extra_body` (e.g. Python SDK quirk).
	const rawExtra = asRecord(copy.extra_body);
	const nestedExtra = asRecord(rawExtra?.extra_body);
	const effectiveExtra: Record<string, unknown> | undefined = rawExtra
		? { ...rawExtra, ...(nestedExtra || {}) }
		: undefined;
	if (effectiveExtra) delete effectiveExtra.extra_body;
	if (effectiveExtra) copy.extra_body = effectiveExtra;

	const { tc, hasExplicitConfig, existingGoogle } = extractRawThinkingConfig(copy);

	const thinking = asRecord(copy.thinking);
	const effort = typeof copy.reasoning_effort === 'string' ? copy.reasoning_effort.trim().toLowerCase() : undefined;

	// Strip non-standard top-level keys before forwarding to Google OpenAI-compat.
	// Google's OpenAI-compat protobuf rejects top-level `google`, `thinking`, `thinking_config`.
	delete copy.thinking;
	delete copy.thinking_config;
	delete copy.google;

	const restExtra: Record<string, unknown> = effectiveExtra ? { ...effectiveExtra } : {};
	delete restExtra.google;

	if (!isGeminiThinkingModel(modelId)) {
		if (Object.keys(existingGoogle).length > 0) {
			copy.extra_body = { ...restExtra, google: existingGoogle };
		} else if (Object.keys(restExtra).length > 0) {
			copy.extra_body = restExtra;
		} else {
			delete copy.extra_body;
		}
		return copy;
	}

	const nextTc: Record<string, unknown> = {};
	if (tc.thinking_budget !== undefined) nextTc.thinking_budget = tc.thinking_budget;
	if (tc.thinking_level !== undefined) nextTc.thinking_level = tc.thinking_level;

	const explicitlyDisabled =
		thinking?.type === 'disabled' ||
		effort === 'none' ||
		tc.thinking_budget === 0;

	if (explicitlyDisabled) {
		nextTc.thinking_budget = 0;
		delete nextTc.thinking_level;
		nextTc.include_thoughts = tc.include_thoughts ?? false;
		delete copy.reasoning_effort;
	} else if (thinking?.type === 'enabled') {
		if (typeof thinking.budget_tokens === 'number') {
			nextTc.thinking_budget = thinking.budget_tokens;
		} else if (nextTc.thinking_budget === undefined && nextTc.thinking_level === undefined) {
			nextTc.thinking_budget = 8192;
		}
		nextTc.include_thoughts = tc.include_thoughts ?? true;
		delete copy.reasoning_effort;
	} else if (effort && VALID_THINKING_LEVELS.has(effort)) {
		// Google's OpenAI-compat rejects sending BOTH `reasoning_effort` and
		// `extra_body.google.thinking_config`, and `reasoning_effort` alone leaves
		// `include_thoughts` false. Translate effort into `thinking_config`
		// so both the effort level and visible thoughts work together.
		if (nextTc.thinking_budget === undefined && nextTc.thinking_level === undefined) {
			if (isGemini3OrNewer(modelId)) {
				nextTc.thinking_level = effort;
			} else {
				nextTc.thinking_budget = EFFORT_TO_BUDGET[effort] ?? 8192;
			}
		}
		nextTc.include_thoughts = tc.include_thoughts ?? true;
		delete copy.reasoning_effort;
	} else if (hasExplicitConfig) {
		nextTc.include_thoughts = tc.include_thoughts ?? true;
		delete copy.reasoning_effort;
	} else {
		// Default for Gemini thinking models: let Google pick its dynamic budget/level,
		// and opt in to returning thought summaries so clients can display them.
		// Strip any unrecognized reasoning_effort so Google never rejects the
		// combination of reasoning_effort + extra_body.google.thinking_config.
		nextTc.include_thoughts = true;
		delete copy.reasoning_effort;
	}

	copy.extra_body = {
		...restExtra,
		google: {
			...existingGoogle,
			thinking_config: nextTc,
		},
	};
	return copy;
}

export interface GoogleAISDKThinkingConfig {
	[key: string]: string | number | boolean | undefined;
	includeThoughts?: boolean;
	thinkingBudget?: number;
	thinkingLevel?: string;
}

/**
 * Build `@ai-sdk/google` `providerOptions.google.thinkingConfig` (camelCase)
 * from any OpenAI / Anthropic / Google thinking field in `body`.
 */
export function buildGoogleAISDKThinkingConfig(
	body: Record<string, unknown>,
	modelId: string,
): GoogleAISDKThinkingConfig | undefined {
	if (!isGeminiThinkingModel(modelId)) return undefined;

	const { tc, hasExplicitConfig } = extractRawThinkingConfig(body);
	const thinking = asRecord(body.thinking);
	const effort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort.trim().toLowerCase() : undefined;

	const result: GoogleAISDKThinkingConfig = {};
	if (tc.thinking_budget !== undefined) result.thinkingBudget = tc.thinking_budget;
	if (tc.thinking_level !== undefined && VALID_THINKING_LEVELS.has(tc.thinking_level)) {
		result.thinkingLevel = tc.thinking_level;
	}

	const explicitlyDisabled =
		thinking?.type === 'disabled' ||
		effort === 'none' ||
		tc.thinking_budget === 0;

	if (explicitlyDisabled) {
		result.thinkingBudget = 0;
		delete result.thinkingLevel;
		result.includeThoughts = tc.include_thoughts ?? false;
	} else if (thinking?.type === 'enabled') {
		if (typeof thinking.budget_tokens === 'number') {
			result.thinkingBudget = thinking.budget_tokens;
		} else if (result.thinkingBudget === undefined && result.thinkingLevel === undefined) {
			result.thinkingBudget = 8192;
		}
		result.includeThoughts = tc.include_thoughts ?? true;
	} else if (effort && VALID_THINKING_LEVELS.has(effort)) {
		if (result.thinkingBudget === undefined && result.thinkingLevel === undefined) {
			if (isGemini3OrNewer(modelId)) {
				result.thinkingLevel = effort;
			} else {
				result.thinkingBudget = EFFORT_TO_BUDGET[effort] ?? 8192;
			}
		}
		result.includeThoughts = tc.include_thoughts ?? true;
	} else if (hasExplicitConfig) {
		result.includeThoughts = tc.include_thoughts ?? true;
	} else {
		result.includeThoughts = true;
	}

	return result;
}

// ---- Response-side thought parsing (<thought>...</thought> & extra_content.google.thought) ----

const OPEN_TAG = '<thought>';
const CLOSE_TAG = '</thought>';

function partialTagSuffixLength(text: string, tag: string): number {
	const max = Math.min(text.length, tag.length - 1);
	for (let len = max; len > 0; len--) {
		if (text.endsWith(tag.slice(0, len))) return len;
	}
	return 0;
}

/**
 * Streaming parser that splits `<thought>...</thought>` tags embedded inside
 * `delta.content` (Google AI Studio OpenAI-compat format) into separate
 * `reasoning` and `content` streams, handling tags split across arbitrary SSE
 * chunk boundaries.
 */
export class ThoughtTagStreamParser {
	private inThought = false;
	private pending = '';
	private trimNextContentLeadingNewline = false;

	/** True when currently inside `<thought>` or holding buffered partial-tag state. */
	hasPendingState(): boolean {
		return this.inThought || this.pending.length > 0 || this.trimNextContentLeadingNewline;
	}

	push(chunk: string): { reasoning: string; content: string } {
		if (!chunk) return { reasoning: '', content: '' };

		// Fast path: not in thought mode, no buffered partial tag, and no '<' in chunk.
		if (!this.inThought && !this.pending && !this.trimNextContentLeadingNewline && chunk.indexOf('<') < 0) {
			return { reasoning: '', content: chunk };
		}

		let buf = this.pending + chunk;
		this.pending = '';
		let reasoning = '';
		let content = '';

		while (buf.length > 0) {
			if (!this.inThought) {
				const openIdx = buf.indexOf(OPEN_TAG);
				const closeIdx = buf.indexOf(CLOSE_TAG);
				// Handle stray closing `</thought>` tags even when `inThought` is false
				// (e.g. when `<thought>` arrived on an `extra_content.google.thought: true`
				// chunk and the closing `</thought>` arrived on an unflagged chunk).
				if (closeIdx >= 0 && (openIdx < 0 || closeIdx < openIdx)) {
					if (closeIdx > 0) {
						content += this.emitContent(buf.slice(0, closeIdx));
					}
					buf = buf.slice(closeIdx + CLOSE_TAG.length);
					this.trimNextContentLeadingNewline = true;
					continue;
				}
				if (openIdx >= 0) {
					if (openIdx > 0) {
						content += this.emitContent(buf.slice(0, openIdx));
					}
					buf = buf.slice(openIdx + OPEN_TAG.length);
					if (buf.startsWith('\r\n')) buf = buf.slice(2);
					else if (buf.startsWith('\n')) buf = buf.slice(1);
					this.inThought = true;
					continue;
				}
				const suffixLen = Math.max(
					partialTagSuffixLength(buf, OPEN_TAG),
					partialTagSuffixLength(buf, CLOSE_TAG),
				);
				if (suffixLen > 0) {
					content += this.emitContent(buf.slice(0, buf.length - suffixLen));
					this.pending = buf.slice(buf.length - suffixLen);
				} else {
					content += this.emitContent(buf);
				}
				break;
			} else {
				const closeIdx = buf.indexOf(CLOSE_TAG);
				if (closeIdx >= 0) {
					if (closeIdx > 0) {
						reasoning += buf.slice(0, closeIdx);
					}
					buf = buf.slice(closeIdx + CLOSE_TAG.length);
					this.inThought = false;
					this.trimNextContentLeadingNewline = true;
					continue;
				}
				const suffixLen = partialTagSuffixLength(buf, CLOSE_TAG);
				if (suffixLen > 0) {
					reasoning += buf.slice(0, buf.length - suffixLen);
					this.pending = buf.slice(buf.length - suffixLen);
				} else {
					reasoning += buf;
				}
				break;
			}
		}

		return { reasoning, content };
	}

	flush(): { reasoning: string; content: string } {
		if (!this.pending) return { reasoning: '', content: '' };
		const rest = this.pending;
		this.pending = '';
		if (this.inThought) return { reasoning: rest, content: '' };
		return { reasoning: '', content: this.emitContent(rest) };
	}

	private emitContent(text: string): string {
		if (!text) return '';
		if (this.trimNextContentLeadingNewline) {
			this.trimNextContentLeadingNewline = false;
			if (text.startsWith('\r\n')) return text.slice(2);
			if (text.startsWith('\n')) return text.slice(1);
		}
		return text;
	}
}

/** Extract `<thought>...</thought>` blocks from a non-streaming completion string. */
export function extractThoughtTags(text: string): { reasoning: string; content: string } {
	if (!text || (!text.includes(OPEN_TAG) && !text.includes(CLOSE_TAG))) return { reasoning: '', content: text };
	const parser = new ThoughtTagStreamParser();
	const a = parser.push(text);
	const b = parser.flush();
	return {
		reasoning: a.reasoning + b.reasoning,
		content: a.content + b.content,
	};
}

function stripThoughtTags(text: string): string {
	if (!text || (!text.includes(OPEN_TAG) && !text.includes(CLOSE_TAG))) return text;
	return text.replace(/<thought>\r?\n?/g, '').replace(/\r?\n?<\/thought>/g, '');
}

/**
 * Normalize a single OpenAI-compat `delta` object (from Google AI Studio,
 * Vertex AI, or other reasoning providers) into separated `{ reasoning, content }`.
 *
 * Recognizes:
 *   - `delta.extra_content.google.thought === true` (moves `delta.content` → `reasoning`)
 *   - `delta.reasoning_content`
 *   - `delta.reasoning`
 *   - `<thought>...</thought>` inside `delta.content` (when `tagParser` is provided)
 */
export function normalizeStreamDeltaReasoning(
	delta: Record<string, any>,
	tagParser: ThoughtTagStreamParser | null,
): { reasoning: string; content: string; handled: boolean } {
	let reasoning = '';
	let content = '';
	let handled = false;

	if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
		reasoning += tagParser ? stripThoughtTags(delta.reasoning_content) : delta.reasoning_content;
		handled = true;
	} else if (typeof delta.reasoning === 'string' && delta.reasoning.length > 0) {
		reasoning += tagParser ? stripThoughtTags(delta.reasoning) : delta.reasoning;
		handled = true;
	}

	const isGoogleThoughtFlag = delta?.extra_content?.google?.thought === true;
	if (typeof delta.content === 'string' && delta.content.length > 0) {
		if (isGoogleThoughtFlag) {
			reasoning += stripThoughtTags(delta.content);
			handled = true;
		} else if (tagParser) {
			const split = tagParser.push(delta.content);
			reasoning += split.reasoning;
			content += split.content;
			if (split.reasoning.length > 0 || split.content !== delta.content) {
				handled = true;
			}
		} else {
			content += delta.content;
		}
	}

	return { reasoning, content, handled };
}

/**
 * Normalize a non-streaming OpenAI-compat `message` object into separated
 * `{ reasoning, content }`.
 */
export function normalizeMessageReasoning(
	msg: Record<string, any>,
	parseThoughtTags: boolean,
): { reasoning: string | null; content: string | null } {
	let reasoning =
		typeof msg.reasoning_content === 'string' && msg.reasoning_content.length > 0
			? (parseThoughtTags ? stripThoughtTags(msg.reasoning_content) : msg.reasoning_content)
			: typeof msg.reasoning === 'string' && msg.reasoning.length > 0
				? (parseThoughtTags ? stripThoughtTags(msg.reasoning) : msg.reasoning)
				: '';

	let content = typeof msg.content === 'string' ? msg.content : '';

	if (msg?.extra_content?.google?.thought === true && content) {
		const cleaned = stripThoughtTags(content);
		reasoning = reasoning ? `${reasoning}${cleaned}` : cleaned;
		content = '';
	} else if (parseThoughtTags && content && (content.includes(OPEN_TAG) || content.includes(CLOSE_TAG))) {
		const split = extractThoughtTags(content);
		if (split.reasoning || split.content !== content) {
			reasoning = reasoning ? `${reasoning}${split.reasoning}` : split.reasoning;
			content = split.content;
		}
	}

	return {
		reasoning: reasoning || null,
		content: content || null,
	};
}
