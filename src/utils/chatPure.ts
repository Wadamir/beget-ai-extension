export interface SlashCommand {
	command: string;
	argument: string;
}

export function parseSlashCommand(question: string): SlashCommand | undefined {
	const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(question.trim());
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
			const key = rule.toLowerCase();
			if (!unique.has(key)) {
				unique.set(key, rule);
			}
		}
	}
	return [...unique.values()];
}

export function formatRoubles(value: number): string {
	const safeValue = Number.isFinite(value) ? value : 0;
	const rounded = Math.round(safeValue * 100) / 100;
	return rounded.toFixed(2).replace(/\.?0+$/, "");
}

export interface ExportChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
}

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
	promptTokens: number;
	completionTokens: number;
	cachedTokens?: number;
}

export interface ModelPricing {
	inputPrice?: number;
	outputPrice?: number;
	cachedInputPrice?: number;
}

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
	const promptTokens = Math.max(0, usage.promptTokens);
	const cachedTokens = Math.min(promptTokens, Math.max(0, usage.cachedTokens ?? 0));
	const regularInputTokens = promptTokens - cachedTokens;
	const inputPrice = pricing.inputPrice ?? 0;
	const cachedPrice = pricing.cachedInputPrice ?? (pricing.inputPrice ?? 0);
	const outputPrice = pricing.outputPrice ?? 0;
	return (
		(regularInputTokens / 1_000_000) * inputPrice +
		(cachedTokens / 1_000_000) * cachedPrice +
		(usage.completionTokens / 1_000_000) * outputPrice
	);
}
