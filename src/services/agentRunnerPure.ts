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
		messages.splice(1, 1);
		initialUserIndex -= 1;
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
