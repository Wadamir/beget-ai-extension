import { maskGitCredentials } from "../utils/contextSecurity";

export interface AgentLimitToolCall {
	id: string;
	function: {
		arguments: string;
	};
}

export interface AgentLimitMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | null;
	tool_calls?: AgentLimitToolCall[];
	tool_call_id?: string;
}

export function toToolFailure(error: unknown): {
	ok: false;
	content: string;
	reason?: "dirty" | "dirty_pending";
} {
	const text = error instanceof Error ? error.message : String(error);
	const rawReason = (error as { reason?: unknown })?.reason;
	const reason =
		rawReason === "dirty" || rawReason === "dirty_pending"
			? (rawReason as "dirty" | "dirty_pending")
			: undefined;
	const masked = maskGitCredentials(text);
	return {
		ok: false,
		content: masked.slice(0, 1_000),
		...(reason ? { reason } : {}),
	};
}

export function appendAnswerChunk(prefix: string, chunk: string): string {
	return `${prefix}${chunk}`;
}

export interface BudgetIncreaseContext {
	/** 1-based iteration; on the call-site MUST be `iteration + 1`. */
	currentIteration: number;
	iterationLimit: number;
	manualBudgetIncreaseUsed: boolean;
	budgetIncreaseDenied: boolean;
	manualIncreaseBlocked: boolean;
}

export function budgetIncreaseThreshold(iterationLimit: number): number {
	if (!Number.isFinite(iterationLimit) || iterationLimit <= 1) {
		return iterationLimit;
	}
	return Math.min(Math.max(1, Math.ceil(iterationLimit * 0.7)), iterationLimit - 1);
}

export function shouldOfferLimitEscalation(state: {
	limitEscalationUsed: boolean;
	budgetIncreaseDenied: boolean;
}): boolean {
	return !state.limitEscalationUsed && !state.budgetIncreaseDenied;
}

export function canRequestAgentBudgetIncrease({
	currentIteration,
	iterationLimit,
	manualBudgetIncreaseUsed,
	budgetIncreaseDenied,
	manualIncreaseBlocked,
}: BudgetIncreaseContext): boolean {
	if (manualBudgetIncreaseUsed || budgetIncreaseDenied || manualIncreaseBlocked) {
		return false;
	}
	if (!Number.isFinite(iterationLimit) || iterationLimit <= 1) {
		return false;
	}
	if (!Number.isFinite(currentIteration) || currentIteration <= 0) {
		return false;
	}
	const threshold = budgetIncreaseThreshold(iterationLimit);
	return currentIteration >= threshold;
}

export function normalizeBudgetIncreaseArgs(args: Record<string, unknown>): {
	additionalIterations: number;
	additionalResponseTokens: number;
} {
	const iterations = args.additionalIterations;
	const tokens = args.additionalResponseTokens;
	return {
		additionalIterations:
			typeof iterations === "number" && Number.isFinite(iterations)
				? Math.min(32, Math.max(1, Math.floor(iterations)))
				: 5,
		additionalResponseTokens:
			typeof tokens === "number" && Number.isFinite(tokens)
				? Math.min(100_000, Math.max(500, Math.floor(tokens)))
				: 2_000,
	};
}

export function shouldRetryFinalWithoutTools(
	message: string,
	state: { aborted: boolean; isContextOverflow?: boolean },
): boolean {
	if (state.aborted || state.isContextOverflow) {
		return false;
	}
	return /(tool_choice|tools|tool calling|does not support tool|unsupported|not supported)/i.test(
		message,
	);
}

export function joinAnswerSections(prefix: string, suffix: string): string {
	const left = prefix.trim();
	const right = suffix.trim();
	if (!left) return right;
	if (!right) return left;
	return `${left}\n${right}`;
}

export function markTruncatedAnswer(text: string, marker: string): string {
	const trimmed = text.trimEnd();
	if (!trimmed) return "";
	return `${trimmed}\n\n*[${marker}]*`;
}

export function normalizeRecentAgentHistory<
	T extends { role: "system" | "user" | "assistant" | "tool"; content: string | null },
>(history: T[]): T[] {
	const recent = history.slice(-4);
	while (recent.length && recent[0].role !== "user") {
		recent.shift();
	}
	for (let index = recent.length - 1; index > 0; index -= 1) {
		if (recent[index].role === "user" && recent[index - 1].role === "user") {
			recent[index - 1] = {
				...recent[index - 1],
				content: `${recent[index - 1].content ?? ""}\n\n${recent[index].content ?? ""}`,
			};
			recent.splice(index, 1);
		}
	}
	return recent;
}

/** Returns true only when the final user message is truncated. */
export function limitAgentMessages(messages: AgentLimitMessage[], maxChars = 300_000): boolean {
	const messageChars = (message: AgentLimitMessage): number => {
		const contentChars = typeof message.content === "string" ? Array.from(message.content).length : 0;
		const argumentChars =
			message.tool_calls?.reduce((sum, call) => sum + Array.from(call.function.arguments).length, 0) ??
			0;
		return contentChars + argumentChars;
	};
	let total = messages.reduce((totalChars, message) => totalChars + messageChars(message), 0);
	if (total <= maxChars) {
		return false;
	}

	for (const message of messages) {
		if (total <= maxChars) {
			break;
		}
		if (message.role !== "tool" || typeof message.content !== "string") {
			continue;
		}
		const oldLength = Array.from(message.content).length;
		if (message.content === "[Earlier tool result omitted to fit the agent context.]") {
			continue;
		}
		message.content = "[Earlier tool result omitted to fit the agent context.]";
		total -= oldLength - Array.from(message.content).length;
	}

	while (total > maxChars) {
		const assistantIndex = messages.findIndex(
			(message) => message.role === "assistant" && (message.tool_calls?.length ?? 0) > 0,
		);
		if (assistantIndex < 0) {
			break;
		}
		const assistant = messages[assistantIndex];
		const toolCallIds = new Set((assistant.tool_calls ?? []).map((call) => call.id));
		messages.splice(
			0,
			messages.length,
			...messages.filter(
				(message, index) =>
					index !== assistantIndex &&
					!(message.role === "tool" && message.tool_call_id && toolCallIds.has(message.tool_call_id)),
			),
		);
		total = messages.reduce((totalChars, message) => totalChars + messageChars(message), 0);
	}

	if (total <= maxChars) {
		return false;
	}

	let initialUserIndex = -1;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		if (messages[index].role === "user") {
			initialUserIndex = index;
			break;
		}
	}
	if (initialUserIndex < 0) {
		return false;
	}

	while (total > maxChars && initialUserIndex > 1) {
		const firstMessage = messages[1];
		if (firstMessage?.role === "assistant" && (firstMessage.tool_calls?.length ?? 0) > 0) {
			const toolCallIds = new Set(firstMessage.tool_calls?.map((call) => call.id) ?? []);
			messages.splice(1, 1);
			while (
				messages.length > 1 &&
				messages[1].role === "tool" &&
				messages[1].tool_call_id &&
				toolCallIds.has(messages[1].tool_call_id)
			) {
				messages.splice(1, 1);
			}
		} else {
			messages.splice(1, 1);
		}
		initialUserIndex = -1;
		for (let index = messages.length - 1; index >= 0; index -= 1) {
			if (messages[index].role === "user") {
				initialUserIndex = index;
				break;
			}
		}
		if (initialUserIndex < 0) {
			break;
		}
		total = messages.reduce((totalChars, message) => totalChars + messageChars(message), 0);
	}

	if (total <= maxChars) {
		return false;
	}

	const initialUser = messages[initialUserIndex];
	if (typeof initialUser.content !== "string") {
		initialUser.content = "[…context truncated]";
		return true;
	}

	const initialUserLength = Array.from(initialUser.content).length;
	const remainingChars = maxChars - (total - initialUserLength);
	if (remainingChars <= 0) {
		initialUser.content = "[…context truncated]";
		return true;
	}
	const truncated = Array.from(initialUser.content).slice(0, remainingChars);
	initialUser.content = truncated.join("");
	return true;
}
