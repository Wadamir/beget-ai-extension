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

export interface RequestUsage {
	readonly promptTokens: number;
	readonly completionTokens: number;
	readonly cachedTokens?: number;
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
	if (sources.length === 0) {
		return locale === "ru"
			? "Оценённый контекст: код не найден."
			: "Evaluated context: no code found.";
	}
	const anyTruncated = contextTruncated || sources.some((source) => source.truncated);
	const heading =
		locale === "ru"
			? anyTruncated
				? "Оценённый контекст (частично усечён):"
				: "Оценённый контекст (полный):"
			: anyTruncated
				? "Evaluated context (partially truncated):"
				: "Evaluated context (complete):";
	const lineLabel = locale === "ru" ? "строк" : "lines";
	const characterLabel = locale === "ru" ? "символов" : "characters";
	const tokenLabel = locale === "ru" ? "токенов" : "tokens";
	const kindLabels =
		locale === "ru"
			? { selection: "выделение", file: "файл целиком", attachment: "вложение" }
			: { selection: "selection", file: "full file", attachment: "attachment" };
	const truncatedLabel = locale === "ru" ? "усечено" : "truncated";
	const items = sources.map((source) => {
		const status = source.truncated
			? `${source.lineCount}/${source.originalLineCount} ${lineLabel}, ${truncatedLabel}`
			: `${source.lineCount} ${lineLabel}`;
		return `- ${source.filePath} — ${kindLabels[source.kind]}, ${status}, ${source.characterCount} ${characterLabel}, ~${source.estimatedTokens} ${tokenLabel}`;
	});
	return [heading, ...items].join("\n");
}

export function formatReviewAnalysisInstruction(
	sources: readonly ReviewSource[],
	locale: "ru" | "en",
	contextTruncated = false,
): string {
	const summary = formatReviewSourceSummary(sources, locale, contextTruncated);
	if (locale === "ru") {
		return `Начни ответ с одной строки, в которой точно перечислены все проанализированные файлы в формате: "Проанализировано: chat.html (100 строк, 1230 символов), chat.css (200 строк, 3450 символов)". Если контекст был усечён, явно напиши об этом в той же первой строке. Не перечисляй файлы, которые отсутствуют в фактическом контексте ниже.\n\n${summary}`;
	}
	return `Start your response with one line that accurately lists every analyzed file using this format: "Analyzed: chat.html (100 lines, 1230 characters), chat.css (200 lines, 3450 characters)". If the context was truncated, state that explicitly in the same first line. Do not list files that are absent from the actual context below.\n\n${summary}`;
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
	if (!Number.isInteger(legacyChars) || legacyChars < 100) {
		return 20_000;
	}
	return Math.min(250_000, Math.max(100, Math.ceil(legacyChars / 4)));
}

export function normalizeAgentIterations(value: unknown, fallback = 15): number {
	return typeof value === "number" && Number.isInteger(value)
		? Math.min(32, Math.max(1, value))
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
	const normalizedPath = filePath.replace(/\\/g, "/");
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

export interface ModelPricing {
	readonly inputPrice?: number;
	readonly outputPrice?: number;
	readonly cachedInputPrice?: number;
}

const TOKENS_PER_MILLION = 1_000_000;

function isValidTokenCount(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0;
}

function isValidPrice(value: number | undefined): value is number {
	return value !== undefined && Number.isFinite(value) && value >= 0;
}

/** Calculates a cost in RUB using prices per 1,000,000 tokens. */
export function calculateRequestCostRoubles(
	usage: RequestUsage | undefined,
	pricing: ModelPricing | undefined,
): number | undefined {
	if (!usage || !pricing) {
		return undefined;
	}
	if (
		pricing.inputPrice === undefined &&
		pricing.outputPrice === undefined &&
		pricing.cachedInputPrice === undefined
	) {
		return undefined;
	}

	const promptTokens = usage.promptTokens;
	const completionTokens = usage.completionTokens;
	const cachedTokens = usage.cachedTokens ?? 0;
	const inputPrice = pricing.inputPrice;
	const outputPrice = pricing.outputPrice;
	const cachedInputPrice = pricing.cachedInputPrice;
	if (
		!isValidTokenCount(promptTokens) ||
		!isValidTokenCount(completionTokens) ||
		!isValidTokenCount(cachedTokens)
	) {
		return undefined;
	}
	if (
		(inputPrice !== undefined && !isValidPrice(inputPrice)) ||
		(outputPrice !== undefined && !isValidPrice(outputPrice)) ||
		(cachedInputPrice !== undefined && !isValidPrice(cachedInputPrice))
	) {
		return undefined;
	}

	const clampedCachedTokens = Math.min(promptTokens, cachedTokens);
	const regularInputTokens = promptTokens - clampedCachedTokens;
	const effectiveInputPrice = inputPrice ?? 0;
	const effectiveOutputPrice = outputPrice ?? 0;
	const cachedPrice = cachedInputPrice ?? effectiveInputPrice;
	const cost =
		(regularInputTokens / TOKENS_PER_MILLION) * effectiveInputPrice +
		(clampedCachedTokens / TOKENS_PER_MILLION) * cachedPrice +
		(completionTokens / TOKENS_PER_MILLION) * effectiveOutputPrice;
	return Number.isFinite(cost) ? cost : undefined;
}
