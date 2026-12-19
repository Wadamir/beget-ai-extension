export interface SlashCommand {
	readonly command: string;
	readonly argument: string;
}

export function parseSlashCommand(question: string): SlashCommand | undefined {
	const match = /^\/([A-Za-z][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(question.trim());
	return match
		? { command: match[1].toLowerCase(), argument: (match[2] || "").trim() }
		: undefined;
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
	return new Intl.NumberFormat("en-US", {
		useGrouping: false,
		minimumFractionDigits: 0,
		maximumFractionDigits: 2,
	}).format(safeValue);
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
			(message) =>
				`## ${message.role === "user" ? userLabel : assistantLabel}\n\n${message.content}`,
		)
		.join("\n\n");
	return `# ${title}\n\n${body}`;
}

export interface RequestUsage {
	readonly promptTokens: number;
	readonly completionTokens: number;
	readonly cachedTokens?: number;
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
	if (pricing.inputPrice === undefined && pricing.outputPrice === undefined && pricing.cachedInputPrice === undefined) {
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
		!isValidPrice(inputPrice) ||
		!isValidPrice(outputPrice) ||
		(cachedInputPrice !== undefined && !isValidPrice(cachedInputPrice))
	) {
		return undefined;
	}

	const clampedCachedTokens = Math.min(promptTokens, cachedTokens);
	const regularInputTokens = promptTokens - clampedCachedTokens;
	const cachedPrice = cachedInputPrice ?? inputPrice;
	const cost =
		(regularInputTokens / TOKENS_PER_MILLION) * inputPrice +
		(clampedCachedTokens / TOKENS_PER_MILLION) * cachedPrice +
		(completionTokens / TOKENS_PER_MILLION) * outputPrice;
	return Number.isFinite(cost) ? cost : undefined;
}
