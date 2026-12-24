import { REVIEW_LOCALIZATION } from "../config/localizationPure";
import { toPosixPath } from "./paths";
import {
	DEFAULT_MAX_AGENT_ITERATIONS,
	DEFAULT_MAX_MESSAGE_CHARS,
	MAX_AGENT_ITERATIONS_SETTING,
	MIN_AGENT_ITERATIONS,
	MIN_MAX_CONTEXT_TOKENS,
	MAX_MAX_CONTEXT_TOKENS,
} from "../config/limits";
export {
	calculateRequestCostRoubles,
	type ModelPricing,
	type RequestUsage,
} from "./chatMetadataPure";

export interface SlashCommand {
	readonly command: string;
	readonly argument: string;
}

export interface ThinkTagSplit {
	readonly answer: string;
	readonly reasoning: string;
}

export interface ReviewSource {
	readonly filePath: string;
	readonly lineCount: number;
	readonly originalLineCount: number;
	readonly characterCount: number;
	readonly estimatedTokens: number;
	readonly truncated: boolean;
	readonly kind: "selection" | "file" | "attachment";
}

export function normalizeApiBaseUrl(apiUrl: string): string {
	return apiUrl.replace(/\/+$/, "");
}

export function extractCodeFromAnswer(answer: string): string {
	const trimmed = answer.trim();
	if (!trimmed) {
		return "";
	}

	const fenced = trimmed.match(/```[^\r\n]*\r?\n([\s\S]*?)\r?\n```/);
	if (fenced?.[1]) {
		return fenced[1].trim();
	}

	const closingFence = trimmed.match(/^```[^\r\n]*\r?\n([\s\S]*?)\r?\n?```$/);
	if (closingFence?.[1]) {
		return closingFence[1].trim();
	}

	const inlineFence = trimmed.match(/^```[^\r\n]*([\s\S]*?)```$/);
	return (inlineFence?.[1] ?? trimmed).trim();
}

export function formatReviewSourceSummary(
	sources: readonly ReviewSource[],
	locale: "ru" | "en",
	contextTruncated = false,
): string {
	const strings = REVIEW_LOCALIZATION[locale];
	if (sources.length === 0) {
		return strings.noCodeFound;
	}
	const anyTruncated = contextTruncated || sources.some((source) => source.truncated);
	const heading = anyTruncated ? strings.truncatedHeading : strings.completeHeading;
	const items = sources.map((source) => {
		const status = source.truncated
			? `${source.lineCount}/${source.originalLineCount} ${strings.lineLabel}, ${strings.truncatedLabel}`
			: `${source.lineCount} ${strings.lineLabel}`;
		return `- ${source.filePath} — ${strings.kindLabels[source.kind]}, ${status}, ${source.characterCount} ${strings.characterLabel}, ~${source.estimatedTokens} ${strings.tokenLabel}`;
	});
	return [heading, ...items].join("\n");
}

export function formatReviewAnalysisInstruction(
	sources: readonly ReviewSource[],
	locale: "ru" | "en",
	contextTruncated = false,
): string {
	const summary = formatReviewSourceSummary(sources, locale, contextTruncated);
	return REVIEW_LOCALIZATION[locale].analysisInstruction(summary);
}

export function estimateTextTokens(text: string): number {
	let weight = 0;
	for (const character of text) {
		if (/[\t\n\r ]/.test(character)) {
			weight += 0.25;
		} else if (/^[\x20-\x7E]$/.test(character)) {
			weight += 0.25;
		} else {
			weight += 0.5;
		}
	}
	return Math.ceil(weight);
}

export function migrateLegacyContextTokens(legacyChars: number): number {
	if (!Number.isInteger(legacyChars) || legacyChars < MIN_MAX_CONTEXT_TOKENS) {
		return DEFAULT_MAX_MESSAGE_CHARS;
	}
	return Math.min(
		MAX_MAX_CONTEXT_TOKENS,
		Math.max(MIN_MAX_CONTEXT_TOKENS, Math.ceil(legacyChars / 4)),
	);
}

export function normalizeAgentIterations(
	value: unknown,
	fallback = DEFAULT_MAX_AGENT_ITERATIONS,
): number {
	return typeof value === "number" && Number.isInteger(value)
		? Math.min(MAX_AGENT_ITERATIONS_SETTING, Math.max(MIN_AGENT_ITERATIONS, value))
		: fallback;
}

export function truncateTextByTokens(text: string, maxTokens: number): string {
	if (maxTokens < 1 || text.length === 0) {
		return "";
	}
	if (estimateTextTokens(text) <= maxTokens) {
		return text;
	}

	const characters = Array.from(text);
	const marker = "\n[truncated]";
	const markerTokens = estimateTextTokens(marker);
	const contentBudget = Math.max(0, maxTokens - markerTokens);
	let low = 0;
	let high = characters.length;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (estimateTextTokens(characters.slice(0, middle).join("")) <= contentBudget) {
			low = middle;
		} else {
			high = middle - 1;
		}
	}
	return `${characters.slice(0, low).join("")}${marker}`;
}

/** Marker appended by truncateStepPayloadText. */
export const STEP_PAYLOAD_TRUNCATION_MARKER = "\n[truncated]";

/**
 * Hard character cut for agent step payloads (args / result).
 *
 * The host bounds every payload before posting it to the webview and the
 * webview bounds it again on receipt, so the helper must be idempotent: an
 * already bounded string is returned unchanged and the marker appears once.
 */
export function truncateStepPayloadText(text: string, maxChars: number): string {
	if (maxChars <= 0) {
		return "";
	}
	const characters = Array.from(text);
	if (characters.length <= maxChars) {
		return text;
	}
	const budget = Math.max(0, maxChars - STEP_PAYLOAD_TRUNCATION_MARKER.length);
	return `${characters.slice(0, budget).join("")}${STEP_PAYLOAD_TRUNCATION_MARKER}`;
}

export function truncateSessionTitle(title: string): string {
	const points = Array.from(title.replace(/\s+/g, " ").trim());
	return points.length <= 120 ? points.join("") : `${points.slice(0, 119).join("")}…`;
}

export function buildSmartSessionTitle(
	displayQuestion: string,
	filePath?: string,
	startLine?: number,
	endLine?: number,
	isSelection = false,
): string {
	const question = displayQuestion.replace(/\s+/g, " ").trim();
	const slashCommand = parseSlashCommand(question);
	const commandLabels: Record<string, string> = {
		remember: "Remember",
		rules: "Rules",
		explain: "Explain",
		fix: "Fix",
		tests: "Tests",
		review: "Review",
		clear: "New context",
	};
	const baseLabel = slashCommand
		? slashCommand.argument
			? `${commandLabels[slashCommand.command] || "Run"}: ${slashCommand.argument}`
			: `${commandLabels[slashCommand.command] || "Chat"}${filePath ? "" : " code"}`
		: question;

	if (!filePath) {
		return truncateSessionTitle(baseLabel);
	}
	const normalizedPath = toPosixPath(filePath);
	let fileLabel = normalizedPath.split("/").pop()?.trim() || "";
	if (!fileLabel) {
		return truncateSessionTitle(baseLabel);
	}
	if (
		isSelection &&
		typeof startLine === "number" &&
		typeof endLine === "number" &&
		startLine > 0 &&
		endLine >= startLine
	) {
		fileLabel += startLine === endLine ? `:${startLine}` : `:${startLine}-${endLine}`;
	}

	const title = slashCommand ? `${baseLabel} · ${fileLabel}` : `${fileLabel} · ${baseLabel}`;
	return truncateSessionTitle(title);
}

const THINK_TAG_NAMES = ["think", "thinking", "analysis", "analysis_channel", "reasoning"] as const;
const META_TAG_NAMES = ["meta", "metadata", "tool_call"] as const;
const ANSWER_TAG_NAMES = ["final", "answer", "response"] as const;
const ALL_TAG_NAMES = [...THINK_TAG_NAMES, ...META_TAG_NAMES, ...ANSWER_TAG_NAMES] as const;

const TAG_PATTERN = new RegExp(`</?(?:${ALL_TAG_NAMES.join("|")})>`, "gi");

export function splitThinkTags(rawText: string): ThinkTagSplit {
	const normalizedText = normalizeChannelMarkers(rawText);
	let answer = "";
	let reasoning = "";
	let index = 0;
	let mode: "answer" | "reasoning" | "meta" = "answer";

	for (;;) {
		TAG_PATTERN.lastIndex = index;
		const match = TAG_PATTERN.exec(normalizedText);
		if (!match) {
			const remaining = normalizedText.slice(index);
			appendVisibleText(remaining, mode, answerOrReasoningAppender);
			break;
		}

		const textBeforeTag = normalizedText.slice(index, match.index);
		appendVisibleText(textBeforeTag, mode, answerOrReasoningAppender);

		const tag = match[0].toLowerCase();
		if (tag.startsWith("</")) {
			const name = tag.slice(2, -1);
			if (
				(THINK_TAG_NAMES as readonly string[]).includes(name) ||
				(META_TAG_NAMES as readonly string[]).includes(name) ||
				(ANSWER_TAG_NAMES as readonly string[]).includes(name)
			) {
				mode = "answer";
			}
		} else {
			const name = tag.slice(1, -1);
			if ((THINK_TAG_NAMES as readonly string[]).includes(name)) {
				mode = "reasoning";
			} else if ((META_TAG_NAMES as readonly string[]).includes(name)) {
				mode = "meta";
			} else if ((ANSWER_TAG_NAMES as readonly string[]).includes(name)) {
				mode = "answer";
			}
		}
		index = TAG_PATTERN.lastIndex;
	}

	return { answer, reasoning };

	function answerOrReasoningAppender(text: string): void {
		if (mode === "reasoning") {
			reasoning += text;
		} else if (mode === "answer") {
			answer += text;
		}
	}
}

function normalizeChannelMarkers(text: string): string {
	return text
		.replace(/<\|channel\|>\s*analysis\s*<\|message\|>/gi, "<analysis>")
		.replace(/<\|channel\|>\s*reasoning\s*<\|message\|>/gi, "<reasoning>")
		.replace(/<\|channel\|>\s*(?:final|answer|response)\s*<\|message\|>/gi, "<final>")
		.replace(
			/<\|(?:begin(?:_|▁)?of(?:_|▁)?sentence|assistant|end(?:_|▁)?of(?:_|▁)?sentence|channel|message)\|>/gi,
			"",
		);
}

function appendVisibleText(
	text: string,
	mode: "answer" | "reasoning" | "meta",
	append: (visibleText: string) => void,
): void {
	if (mode === "meta") {
		return;
	}
	if (!text) {
		return;
	}
	append(text);
}

export function parseSlashCommand(question: string): SlashCommand | undefined {
	const match = /^\/([\p{L}][\p{L}\p{N}_-]*)(?:\s+([\s\S]*))?$/u.exec(question.trim());
	return match ? { command: match[1].toLowerCase(), argument: (match[2] || "").trim() } : undefined;
}

export function normalizeChatRules(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const unique = new Map<string, string>();
	for (const item of value) {
		if (typeof item !== "string") {
			continue;
		}
		const rule = item.trim();
		if (rule) {
			const key = rule.normalize("NFKC").toLowerCase();
			if (!unique.has(key)) {
				unique.set(key, rule);
			}
		}
	}
	return [...unique.values()];
}

export function formatRoubles(value: number): string {
	const safeValue = Number.isFinite(value) ? value : 0;
	const formatted = new Intl.NumberFormat("ru-RU", {
		useGrouping: true,
		minimumFractionDigits: 0,
		maximumFractionDigits: 2,
	}).format(safeValue);
	return formatted.replace(/\u00a0/g, " ");
}

export interface ExportChatMessage {
	readonly role: "system" | "user" | "assistant";
	readonly content: string;
}

/**
 * Formats a chat export as Markdown. System messages are intentionally omitted;
 * only user and assistant messages are included in the export.
 */
export function formatChatMarkdown(
	title: string,
	messages: readonly ExportChatMessage[],
	userLabel: string,
	assistantLabel: string,
): string {
	const body = messages
		.filter((message) => message.role === "user" || message.role === "assistant")
		.map(
			(message) => `## ${message.role === "user" ? userLabel : assistantLabel}\n\n${message.content}`,
		)
		.join("\n\n");
	return body ? `# ${title}\n\n${body}` : `# ${title}`;
}
