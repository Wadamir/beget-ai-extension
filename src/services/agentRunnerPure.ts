import { maskGitCredentials } from "../utils/contextSecurity";
import {
	normalizeWorkspaceSubpath,
	parsePathWithLineRange,
	type ChatContentPart,
} from "../utils/chatContextPure";
import {
	DEFAULT_MAX_CHAT_HISTORY_CHARS,
	MAX_AGENT_ITERATIONS_CAP,
	MIN_AGENT_ITERATIONS,
	MIN_BUDGET_INCREASE_TOKENS,
	MAX_BUDGET_INCREASE_ITERATIONS,
	MAX_BUDGET_INCREASE_TOKENS,
	DEFAULT_BUDGET_INCREASE_TOKENS,
	MAX_RESPONSE_TOKENS_CAP,
} from "../config/limits";

export interface ToolResultLogFlags {
	cached?: boolean;
	reason?: string;
	detail?: string;
}

function formatLineRange(parsed: Record<string, unknown>): string {
	const start = typeof parsed.startLine === "number" ? parsed.startLine : undefined;
	const end = typeof parsed.endLine === "number" ? parsed.endLine : undefined;
	if (start !== undefined && end !== undefined) {
		return `:${start}-${end}`;
	}
	if (start !== undefined) {
		return `:${start}-`;
	}
	if (end !== undefined) {
		return `:1-${end}`;
	}
	return "";
}

function formatReadFileCall(parsed: Record<string, unknown>): string {
	const filePath = typeof parsed.path === "string" ? parsed.path : "";
	return `read_file(${filePath || "."}${formatLineRange(parsed)})`;
}

function formatSearchTextCall(parsed: Record<string, unknown>): string {
	const query = typeof parsed.query === "string" ? parsed.query : "";
	const glob = typeof parsed.glob === "string" ? `, glob="${parsed.glob}"` : "";
	return `search_text("${query}"${glob})`;
}

function formatProposeEditCall(parsed: Record<string, unknown>): string {
	const rawPath = typeof parsed.path === "string" ? parsed.path : "";
	// Line ranges are meaningless for edits; make the silent drop visible in the log.
	const filePath = /:\d+(-\d*)?$/.test(rawPath) ? `${rawPath} (range ignored)` : rawPath;
	if (typeof parsed.oldText === "string" || typeof parsed.newText === "string") {
		const oldLen = typeof parsed.oldText === "string" ? parsed.oldText.length : 0;
		const newLen = typeof parsed.newText === "string" ? parsed.newText.length : 0;
		return `propose_edit(${filePath}, "${oldLen}" -> "${newLen}" chars)`;
	}
	const contentLen = typeof parsed.content === "string" ? parsed.content.length : 0;
	return `propose_edit(${filePath}, full rewrite, ${contentLen} chars)`;
}

function formatRunCommandCall(parsed: Record<string, unknown>): string {
	const command =
		typeof parsed.command === "string"
			? maskGitCredentials(parsed.command).replace(/\s+/g, " ").trim()
			: "";
	const preview = command.length > 80 ? `${command.slice(0, 80)}…` : command;
	return `run_command("${preview}")`;
}

function formatBudgetIncreaseCall(parsed: Record<string, unknown>): string {
	const addIter = Number(parsed.additionalIterations) || 0;
	const addTokens = Number(parsed.additionalResponseTokens) || 0;
	return `request_budget_increase(+${addIter} iter, +${addTokens} tokens)`;
}

export function formatAgentToolCallForLog(toolName: string, rawArgs: string): string {
	let parsed: Record<string, unknown>;
	try {
		const candidate = JSON.parse(rawArgs || "{}");
		if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
			throw new Error("Expected JSON object");
		}
		parsed = candidate as Record<string, unknown>;
	} catch {
		if (toolName === "propose_edit") {
			return `propose_edit(<invalid args, ${rawArgs.length} chars>)`;
		}
		const masked = maskGitCredentials((rawArgs || "").replace(/\s+/g, " ").trim()).slice(0, 80);
		return `${toolName}(<invalid args: ${masked}>)`;
	}

	switch (toolName) {
		case "read_file":
			return formatReadFileCall(parsed);
		case "search_text":
			return formatSearchTextCall(parsed);
		case "list_files":
			return `list_files("${typeof parsed.glob === "string" ? parsed.glob : "**/*"}")`;
		case "get_diagnostics":
			return `get_diagnostics(${typeof parsed.path === "string" ? parsed.path : ""})`;
		case "propose_edit":
			return formatProposeEditCall(parsed);
		case "run_command":
			return formatRunCommandCall(parsed);
		case "request_budget_increase":
			return formatBudgetIncreaseCall(parsed);
		default:
			return `${toolName}(${Object.keys(parsed).join(", ")})`;
	}
}

export function formatAgentToolResultForLog(
	ok: boolean,
	content: string,
	flags?: ToolResultLogFlags,
): string {
	if (flags?.detail) {
		return `${ok ? "ok" : "ERROR"} -> ${flags.detail}`;
	}
	if (ok) {
		const cacheSuffix = flags?.cached ? ", cache" : "";
		return `ok (${content.length} chars${cacheSuffix})`;
	}
	const reasonPart = flags?.reason ? ` (${flags.reason})` : "";
	const preview = maskGitCredentials((content || "").replace(/\s+/g, " ").trim()).slice(0, 120);
	return `ERROR${reasonPart}: ${preview}`;
}

export interface AgentLimitToolCall {
	id: string;
	function: {
		arguments: string;
	};
}

export interface AgentLimitMessage {
	role: "system" | "user" | "assistant" | "tool";
	/** Plain text or multimodal parts (text + pasted screenshots). */
	content: string | null | ChatContentPart[];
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
	if (iterationLimit >= MAX_ITERATIONS_CAP) {
		return false;
	}
	if (!Number.isFinite(currentIteration) || currentIteration <= 0) {
		return false;
	}
	const threshold = budgetIncreaseThreshold(iterationLimit);
	return currentIteration >= threshold;
}

/** Internal per-iteration metadata line; the model must never reply to it. */
export function agentIterationNotice(iteration: number, limit: number): string {
	return `[agent iteration ${iteration}/${limit} — internal metadata, do not reply to this line]`;
}

/** Model-facing explanation for why a manual budget increase is not available. */
export function budgetGuardMessage(state: BudgetIncreaseContext): string {
	if (state.budgetIncreaseDenied) {
		return "Budget increase was already denied by the user. Do not call this tool again; finish with the information you have.";
	}
	if (state.manualIncreaseBlocked) {
		return "Budget has already been extended automatically in this run. Do not call this tool again.";
	}
	if (state.manualBudgetIncreaseUsed) {
		return "Budget increase has already been used in this run. Do not call this tool again.";
	}
	const threshold = budgetIncreaseThreshold(state.iterationLimit);
	return `Budget increase is available only from iteration ${threshold} of ${state.iterationLimit} (now ${state.currentIteration}/${state.iterationLimit}). Do not call this tool again until then.`;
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
				? Math.min(
						MAX_BUDGET_INCREASE_ITERATIONS,
						Math.max(MIN_AGENT_ITERATIONS, Math.floor(iterations)),
					)
				: 5,
		additionalResponseTokens:
			typeof tokens === "number" && Number.isFinite(tokens)
				? Math.min(MAX_BUDGET_INCREASE_TOKENS, Math.max(MIN_BUDGET_INCREASE_TOKENS, Math.floor(tokens)))
				: DEFAULT_BUDGET_INCREASE_TOKENS,
	};
}

// Caps for a single agent run; shared by the runner and the pure budget helpers.
export const MAX_ITERATIONS_CAP = MAX_AGENT_ITERATIONS_CAP;
export { MAX_RESPONSE_TOKENS_CAP };

export type NextStepAction =
	"continue" | "escalate_tool_calls" | "escalate_iterations" | "stop_for_summary";

export function decideNextStep(state: {
	callsRemaining: number;
	iteration: number;
	iterationLimit: number;
	maxIterationsCap: number;
	limitEscalationUsed: boolean;
}): NextStepAction {
	const canEscalate =
		!state.limitEscalationUsed &&
		Number.isFinite(state.iterationLimit) &&
		state.iterationLimit < state.maxIterationsCap;

	if (state.callsRemaining <= 0) {
		return canEscalate ? "escalate_tool_calls" : "stop_for_summary";
	}
	if (state.iteration >= state.iterationLimit) {
		return canEscalate ? "escalate_iterations" : "stop_for_summary";
	}
	return "continue";
}

export interface AgentBudgetLimits {
	iterationLimit: number;
	responseTokenLimit?: number;
}

// Applies an approved budget increase while keeping both limits capped.
export function applyBudgetIncrease(
	limits: AgentBudgetLimits,
	additionalIterations: number,
	additionalTokens: number,
): { limits: AgentBudgetLimits; grew: boolean } {
	const iterations =
		Number.isFinite(additionalIterations) && additionalIterations > 0
			? Math.floor(additionalIterations)
			: 0;
	const tokens =
		Number.isFinite(additionalTokens) && additionalTokens > 0 ? Math.floor(additionalTokens) : 0;
	const currentIterations =
		Number.isFinite(limits.iterationLimit) && limits.iterationLimit > 0
			? Math.floor(limits.iterationLimit)
			: 0;
	const iterationLimit = Math.min(MAX_ITERATIONS_CAP, currentIterations + iterations);
	const currentResponseTokens =
		typeof limits.responseTokenLimit === "number" &&
		Number.isFinite(limits.responseTokenLimit) &&
		limits.responseTokenLimit > 0
			? Math.floor(limits.responseTokenLimit)
			: 0;
	const responseTokenLimit =
		tokens > 0
			? Math.min(MAX_RESPONSE_TOKENS_CAP, currentResponseTokens + tokens)
			: limits.responseTokenLimit &&
				  Number.isFinite(limits.responseTokenLimit) &&
				  limits.responseTokenLimit > 0
				? Math.min(MAX_RESPONSE_TOKENS_CAP, Math.floor(limits.responseTokenLimit))
				: undefined;
	return {
		limits: { iterationLimit, responseTokenLimit },
		grew: iterationLimit > currentIterations,
	};
}

export interface BudgetIncreaseToolCall {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
}

// Builds the synthetic budget tool call so every approval request looks the same.
export function createBudgetIncreaseToolCall(request: {
	id: string;
	additionalIterations: number;
	additionalResponseTokens: number;
	reason: string;
}): BudgetIncreaseToolCall {
	const normalized = normalizeBudgetIncreaseArgs({
		additionalIterations: request.additionalIterations,
		additionalResponseTokens: request.additionalResponseTokens,
	});
	return {
		id: request.id,
		type: "function",
		function: {
			name: "request_budget_increase",
			arguments: JSON.stringify({
				additionalIterations: normalized.additionalIterations,
				additionalResponseTokens: normalized.additionalResponseTokens,
				reason: request.reason,
			}),
		},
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

/** Flattens message content to plain text; image parts carry no text budget. */
export function contentText(content: string | null | ChatContentPart[] | undefined): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.filter((part): part is Extract<ChatContentPart, { type: "text" }> => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/** Replaces the text of a multimodal message with a marker but keeps image parts. */
export function truncateInitialUserContent(
	content: string | null | ChatContentPart[],
): string | ChatContentPart[] {
	if (typeof content === "string") {
		return "[…context truncated]";
	}
	const parts = Array.isArray(content) ? content : [];
	const images = parts.filter(
		(part): part is Extract<ChatContentPart, { type: "image_url" }> => part.type === "image_url",
	);
	return images.length
		? [{ type: "text" as const, text: "[…context truncated]" }, ...images]
		: "[…context truncated]";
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
export function limitAgentMessages(
	messages: AgentLimitMessage[],
	maxChars = DEFAULT_MAX_CHAT_HISTORY_CHARS,
): boolean {
	const safeMaxChars =
		Number.isFinite(maxChars) && maxChars >= 0
			? Math.floor(maxChars)
			: DEFAULT_MAX_CHAT_HISTORY_CHARS;
	const messageChars = (message: AgentLimitMessage): number => {
		const contentChars = Array.from(contentText(message.content)).length;
		const argumentChars =
			message.tool_calls?.reduce((sum, call) => sum + Array.from(call.function.arguments).length, 0) ??
			0;
		return contentChars + argumentChars;
	};
	let total = messages.reduce((totalChars, message) => totalChars + messageChars(message), 0);
	if (total <= safeMaxChars) {
		return false;
	}

	for (const message of messages) {
		if (total <= safeMaxChars) {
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

	while (total > safeMaxChars) {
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

	if (total <= safeMaxChars) {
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

	while (total > safeMaxChars && initialUserIndex > 1) {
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

	if (total <= safeMaxChars) {
		return false;
	}

	const initialUser = messages[initialUserIndex];
	if (typeof initialUser.content !== "string") {
		initialUser.content = truncateInitialUserContent(initialUser.content);
		return true;
	}

	const initialUserLength = Array.from(initialUser.content).length;
	const remainingChars = safeMaxChars - (total - initialUserLength);
	if (remainingChars <= 0) {
		initialUser.content = "[…context truncated]";
		return true;
	}
	const truncated = Array.from(initialUser.content).slice(0, remainingChars);
	initialUser.content = truncated.join("");
	return true;
}

// --- Tool invocation helpers (pure) -----------------------------------------

/** Minimal token-usage shape so these helpers stay independent from the API layer. */
export interface TokenUsageLike {
	promptTokens: number;
	completionTokens: number;
	totalTokens: number;
	cachedTokens?: number;
}

// Sums model usage; a missing target starts from zero so every caller reports totals.
export function addUsage<T extends TokenUsageLike>(
	target: T | undefined,
	usage: T | undefined,
): T | undefined {
	if (!usage) {
		return target;
	}
	const base: TokenUsageLike = target ?? {
		promptTokens: 0,
		completionTokens: 0,
		totalTokens: 0,
		cachedTokens: 0,
	};
	const summed: TokenUsageLike = {
		promptTokens: base.promptTokens + usage.promptTokens,
		completionTokens: base.completionTokens + usage.completionTokens,
		totalTokens: base.totalTokens + usage.totalTokens,
		cachedTokens: (base.cachedTokens ?? 0) + (usage.cachedTokens ?? 0),
	};
	const merged = { ...(target ?? {}), ...summed } as TokenUsageLike;
	return merged as T;
}

/** Stable cache key: argument order must not create duplicate entries. */
export function normalizeCacheKey(name: string, args: Record<string, unknown>): string {
	const normalize = (value: unknown): unknown => {
		if (Array.isArray(value)) {
			return value.map(normalize);
		}
		if (value && typeof value === "object") {
			return Object.keys(value as Record<string, unknown>)
				.sort()
				.reduce<Record<string, unknown>>((result, key) => {
					result[key] = normalize((value as Record<string, unknown>)[key]);
					return result;
				}, {});
		}
		if (typeof value === "number" && !Number.isFinite(value)) {
			return String(value);
		}
		return value;
	};
	return `${name}:${JSON.stringify(normalize(args))}`;
}

// --- Expected edits --------------------------------------------------------
// Editor events arrive asynchronously (sometimes long after a tool finished),
// so an agent edit is remembered as a time window instead of a stack-scoped flag.
export const EXPECTED_EDIT_WINDOW_MS = 1500;

export type ExpectedEditMap = Map<string, number>;

/**
 * The path the model asked to edit, parsed before validation:
 * "src/a.ts:10-20" must mark "src/a.ts" and never the raw argument.
 */
export function expectedEditPath(args: Record<string, unknown>): string | undefined {
	if (typeof args.path !== "string") {
		return undefined;
	}
	return normalizeWorkspaceSubpath(parsePathWithLineRange(args.path).path);
}

/** Opens (or refreshes) the window in which change events belong to the agent. */
export function registerExpectedEdit(
	edits: ExpectedEditMap,
	relPath: string | undefined,
	now: number,
	windowMs = EXPECTED_EDIT_WINDOW_MS,
): void {
	if (!relPath) {
		return;
	}
	pruneExpectedEdits(edits, now);
	edits.set(relPath, now + Math.max(0, windowMs));
}

/** Forgets the window early, for example when the edit never touched the file. */
export function dropExpectedEdit(edits: ExpectedEditMap, relPath: string | undefined): void {
	if (relPath) {
		edits.delete(relPath);
	}
}

/** True while a change event for this path is the agent's own edit. */
export function isExpectedEdit(edits: ExpectedEditMap, relPath: string, now: number): boolean {
	const expiresAt = edits.get(relPath);
	if (expiresAt === undefined) {
		return false;
	}
	if (now <= expiresAt) {
		return true;
	}
	edits.delete(relPath);
	return false;
}

/** Drops expired windows so the map cannot grow during a long run. */
export function pruneExpectedEdits(edits: ExpectedEditMap, now: number): void {
	for (const [relPath, expiresAt] of edits) {
		if (now > expiresAt) {
			edits.delete(relPath);
		}
	}
}

// Truncation retries ask for a proportional slice of the current response budget.
export const TOKEN_RETRY_MIN_TOKENS = DEFAULT_BUDGET_INCREASE_TOKENS;
export const TOKEN_RETRY_MAX_TOKENS = MAX_BUDGET_INCREASE_TOKENS;
const TOKEN_RETRY_RATIO = 0.5;

export function estimateTokenIncrease(responseTokenLimit: number | undefined): number {
	const base =
		typeof responseTokenLimit === "number" &&
		Number.isFinite(responseTokenLimit) &&
		responseTokenLimit > 0
			? responseTokenLimit
			: TOKEN_RETRY_MIN_TOKENS;
	return Math.min(
		TOKEN_RETRY_MAX_TOKENS,
		Math.max(TOKEN_RETRY_MIN_TOKENS, Math.ceil(base * TOKEN_RETRY_RATIO)),
	);
}

export const BUDGET_INCREASE_TOOL_NAME = "request_budget_increase";
export const WRITE_TOOL_NAME = "propose_edit";
export const RUN_COMMAND_TOOL_NAME = "run_command";

// Tools that must never run in read-only Agent mode.
export const READ_ONLY_FORBIDDEN_TOOL_NAMES = new Set<string>([
	WRITE_TOOL_NAME,
	RUN_COMMAND_TOOL_NAME,
]);

/** Read-only Agent mode hides and blocks write/command tools. */
export function isToolForbiddenInReadOnlyMode(name: string): boolean {
	return READ_ONLY_FORBIDDEN_TOOL_NAMES.has(name);
}

const CACHEABLE_TOOL_NAMES = new Set(["read_file", "list_files", "search_text"]);

/** Read-only tools are safe to replay from the per-run cache. */
export function isCacheableTool(name: string): boolean {
	return CACHEABLE_TOOL_NAMES.has(name);
}

/** The synthetic budget tool must not consume the tool-call quota. */
export function countsAgainstCallLimit(name: string): boolean {
	return name !== BUDGET_INCREASE_TOOL_NAME;
}

export interface ToolAllowanceState {
	readOnly: boolean;
	callsRemaining: number;
}

// Guard order matters: quota, then tool existence, then the read-only policy.
export function assertToolAllowed<T extends { requiresApproval: boolean }>(
	tool: T | undefined,
	call: { function: { name: string } },
	state: ToolAllowanceState,
): T {
	const name = call.function.name;
	if (state.callsRemaining <= 0 && countsAgainstCallLimit(name)) {
		throw new Error("The agent tool-call limit has been exhausted.");
	}
	if (!tool) {
		throw new Error(`Unknown tool: ${name}`);
	}
	if (state.readOnly && READ_ONLY_FORBIDDEN_TOOL_NAMES.has(name)) {
		throw new Error("Write tools are disabled in read-only Agent mode.");
	}
	return tool;
}

/** Shared denial result so both approval paths answer the model the same way. */
export function deniedToolResult(): { ok: false; content: string } {
	return { ok: false, content: "The user denied this tool request." };
}
