import * as vscode from "vscode";
import * as fs from "fs";
import { BegetAiService, ChatContentPart, ChatMessage, ChatToolCall, TokenUsage } from "./begetAi";
import {
	AgentToolContext,
	AgentToolExtra,
	AgentToolResult,
	findAgentTool,
	getAgentToolSpecs,
	resolveSafeUri,
} from "./agentTools";

import { DiffPreviewProvider } from "../ui/diffPreview";
import { GitIgnoreRule } from "../utils/contextSecurity";
import { PendingEditsStore } from "../agent/pendingEdits";
import { normalizeWorkspaceSubpath } from "../utils/chatContextPure";
import { stripRelativePrefix } from "../utils/paths";
import {
	DEFAULT_MAX_AGENT_ITERATIONS,
	DEFAULT_MAX_CHAT_HISTORY_CHARS,
	DEFAULT_TOOL_CALL_BUDGET,
	MAX_AGENT_ITERATIONS_CAP,
	MIN_AGENT_ITERATIONS,
	TOOL_CALLS_PER_ITERATION,
} from "../config/limits";
import {
	addUsage,
	agentIterationNotice,
	appendAnswerChunk,
	applyBudgetIncrease,
	assertToolAllowed,
	BUDGET_INCREASE_TOOL_NAME,
	budgetGuardMessage,
	canRequestAgentBudgetIncrease,
	countsAgainstCallLimit,
	createBudgetIncreaseToolCall,
	decideNextStep,
	deniedToolResult,
	dropExpectedEdit,
	estimateTokenIncrease,
	expectedEditPath,
	type ExpectedEditMap,
	formatAgentToolCallForLog,
	formatAgentToolResultForLog,
	isCacheableTool,
	isExpectedEdit,
	joinAnswerSections,
	limitAgentMessages as limitAgentMessagesPure,
	markTruncatedAnswer,
	MAX_ITERATIONS_CAP,
	MAX_RESPONSE_TOKENS_CAP,
	normalizeBudgetIncreaseArgs,
	normalizeCacheKey,
	registerExpectedEdit,
	RUN_COMMAND_TOOL_NAME,
	shouldOfferLimitEscalation,
	shouldRetryFinalWithoutTools,
	toToolFailure,
	WRITE_TOOL_NAME,
} from "./agentRunnerPure";

export type AgentApprovalDecision = "allow" | "allow_all" | "deny";

export type AgentEvent =
	| { type: "iteration"; index: number; max: number }
	| { type: "assistant"; text: string; isFinal: boolean }
	| { type: "tool_call"; id: string; name: string; args: string }
	| { type: "tool_result"; id: string; ok: boolean; content: string; name: string }
	| { type: "permission_denied"; name: string }
	| { type: "dirty"; name: string; statusKind: "blocked" | "pending" }
	| { type: "pendingEditsUpdated" };

export interface AgentRunResult {
	answer: string;
	transcript: ChatMessage[];
	usage?: TokenUsage;
	readFiles: string[];
}

export interface AgentRunOptions {
	service: BegetAiService;
	systemPrompt: string;
	readOnly?: boolean;
	/** Plain text prompt or multimodal parts (text + pasted screenshots). */
	initialUserContent: string | ChatContentPart[];
	history: ChatMessage[];
	workspaceFolder: vscode.WorkspaceFolder;
	gitIgnoreRules: GitIgnoreRule[];
	diffPreview: DiffPreviewProvider;
	pendingEdits: PendingEditsStore;
	signal: AbortSignal;
	maxIterations: number;
	maxTokens?: number;
	maxContextChars: number;
	maxReadChars: number;
	initialContextPaths: string[];
	log: (message: string) => void;
	onEvent: (event: AgentEvent) => void;
	requestApproval: (
		call: ChatToolCall,
		args: Record<string, unknown>,
	) => Promise<AgentApprovalDecision>;
	requestPathApproval: (
		relPath: string,
		reason: string,
		diff: string,
		toolName: "read_file" | "propose_edit",
	) => Promise<boolean>;
	onBudgetIncrease?: (
		additionalIterations: number,
		additionalTokens: number,
	) => void | Promise<void>;
}

// --- Run tuning ------------------------------------------------------------
// Hard caps live in agentRunnerPure; here only run defaults, estimates and texts.
const MIN_CONTEXT_CHARS = 4_000;
const ESTIMATED_ESCALATION_ITERATIONS = 5;
const ESTIMATED_ESCALATION_TOKENS = 4_000;
const ESTIMATED_TOKEN_RETRY_ITERATIONS = 1;

const CONTINUE_PROMPT = "Continue exactly where you stopped without repeating.";
const FINAL_SUMMARY_PROMPT =
	"The iteration limit was reached. Summarize the collected results and provide a final answer without calling tools.";
const ITERATION_LIMIT_REASON = "The agent reached the iteration limit while continuing the task.";
const TOOL_CALL_LIMIT_REASON =
	"Reached the tool-call limit; requesting additional tool calls and iterations.";
const TOKEN_LIMIT_REASON = "The response reached the token limit.";
const TOKEN_LIMIT_ERROR_PATTERN = /maxTokens|max_tokens|token limit/i;
const TOKEN_RETRY_BLOCKED_MESSAGE =
	"The agent response token limit was reached again. The additional retry was blocked.";
const TRUNCATION_MARKER = (): string => vscode.l10n.t("Answer truncated due to the token limit.");

// Single place for usage logging so every model call is reported the same way.
function logUsage(
	log: (message: string) => void,
	label: string,
	usage: TokenUsage | undefined,
	finishReason: string,
): void {
	log(
		`${label}: in=${usage?.promptTokens ?? 0}, ` +
			`out=${usage?.completionTokens ?? 0}, ` +
			`cached=${usage?.cachedTokens ?? 0}, ` +
			`finish=${finishReason}`,
	);
}

// Builds the run result so every exit path returns the same shape.
function buildRunResult(
	messages: ChatMessage[],
	answer: string,
	usage: TokenUsage | undefined,
	readFiles: ReadonlySet<string>,
): AgentRunResult {
	return { answer, transcript: messages.slice(1), usage, readFiles: [...readFiles] };
}

// Assistant turn that requested tools; blank content becomes null exactly once.
function assistantToolCallMessage(content: string, toolCalls: ChatToolCall[]): ChatMessage {
	return {
		role: "assistant",
		content: content.trim() ? content : null,
		tool_calls: toolCalls,
	};
}

// Both limits stay inside the shared caps from the very first model call.
function clampIterationLimit(value: number): number {
	if (!Number.isFinite(value)) {
		return DEFAULT_MAX_AGENT_ITERATIONS;
	}
	return Math.min(MAX_AGENT_ITERATIONS_CAP, Math.max(MIN_AGENT_ITERATIONS, Math.floor(value)));
}

function clampResponseTokenLimit(value: number | undefined): number | undefined {
	if (!value || !Number.isFinite(value)) {
		return undefined;
	}
	return Math.min(MAX_RESPONSE_TOKENS_CAP, Math.floor(value));
}

// Normalizes the optional path argument used by read_file and propose_edit.
function argPath(args: Record<string, unknown>): string | undefined {
	return typeof args.path === "string" ? normalizeWorkspaceSubpath(args.path) : undefined;
}

// Message that is pushed for the first truncated assistant answer.
function continuationMessages(partial: string): ChatMessage[] {
	return [
		{ role: "assistant", content: partial },
		{ role: "user", content: CONTINUE_PROMPT },
	];
}

// Post-processing state a tool result may mutate.
interface ToolEffectState {
	options: AgentRunOptions;
	context: AgentToolContext;
	readCache: Map<string, AgentToolResult>;
	readFiles: Set<string>;
}

type ToolEffect = (
	state: ToolEffectState,
	args: Record<string, unknown>,
	toolResult: AgentToolResult,
) => Promise<void>;

// Successful reads feed the "files read" summary of the run.
const recordReadFile: ToolEffect = async (state, args, toolResult) => {
	if (!toolResult.ok) {
		return;
	}
	const relPath = argPath(args);
	if (relPath) {
		state.readFiles.add(relPath);
	}
};

// Edit outcomes drive the UI events, cache invalidation and context cleanup.
const reactToEditOutcome: ToolEffect = async (state, args, toolResult) => {
	const { options, context } = state;
	if (!toolResult.ok && toolResult.reason === "permission_denied") {
		options.onEvent({ type: "permission_denied", name: WRITE_TOOL_NAME });
	}
	if (!toolResult.ok && (toolResult.reason === "dirty" || toolResult.reason === "dirty_pending")) {
		options.onEvent({
			type: "dirty",
			name: WRITE_TOOL_NAME,
			statusKind: toolResult.reason === "dirty_pending" ? "pending" : "blocked",
		});
	}
	if (!toolResult.ok) {
		return;
	}
	// Any successful write invalidates cached reads of the affected tree.
	state.readCache.clear();
	const relPath = argPath(args);
	if (relPath) {
		context.userModifiedPaths.delete(relPath);
		context.initialContextPaths.delete(relPath);
		const resolved = await resolveSafeUri(relPath, context);
		if (resolved.ok) {
			context.initialContextPaths.delete(resolved.relPath);
			context.userModifiedPaths.delete(resolved.relPath);
		}
	}
};

// A shell command can run formatters, code generators or git operations, so a
// run makes every cached read stale for exactly the same reason a write does.
// Commands are also the main way the tree changes behind our back without a
// matching editor change event. A failing command is invalidated too: a partly
// applied `npm run build`, a `git checkout` that aborted half-way or a script
// killed by its timeout has already written to disk, and the rejected ones cost
// only one extra read because the cache is rebuilt lazily.
const reactToCommandOutcome: ToolEffect = async (state) => {
	state.readCache.clear();
	// The run may have rewritten files the user attached as context: offering
	// their pre-run text back as "the user's edits" would be wrong.
	state.context.initialContextPaths.clear();
};

// Per-tool post-processing table; unmapped tools need no extra handling.
const TOOL_EFFECTS: Readonly<Record<string, ToolEffect | undefined>> = {
	[WRITE_TOOL_NAME]: reactToEditOutcome,
	[RUN_COMMAND_TOOL_NAME]: reactToCommandOutcome,
	read_file: recordReadFile,
};

// Budget increases are handled in the execution path itself: they must grow
// the run limits, which is not pure post-processing of a tool result.
async function applyToolEffects(
	state: ToolEffectState,
	toolName: string,
	args: Record<string, unknown>,
	toolResult: AgentToolResult,
): Promise<void> {
	const effect = TOOL_EFFECTS[toolName];
	if (effect) {
		await effect(state, args, toolResult);
	}
}

export function limitAgentMessages(
	messages: ChatMessage[],
	maxChars = DEFAULT_MAX_CHAT_HISTORY_CHARS,
): boolean {
	return limitAgentMessagesPure(messages, maxChars);
}

export async function runAgent(options: AgentRunOptions): Promise<AgentRunResult> {
	let rootRealPath = options.workspaceFolder.uri.fsPath;
	try {
		rootRealPath = await fs.promises.realpath(rootRealPath);
	} catch {
		// Keep the workspace path as a conservative fallback.
	}
	const userModifiedPaths = new Set<string>();
	const context: AgentToolContext = {
		signal: options.signal,
		workspaceFolder: options.workspaceFolder,
		rootRealPath,
		gitIgnoreRules: options.gitIgnoreRules,
		charsRemaining: options.maxReadChars,
		callsRemaining: DEFAULT_TOOL_CALL_BUDGET,
		log: options.log,
		initialContextPaths: new Set(
			options.initialContextPaths.map((value) => stripRelativePrefix(value)),
		),
		userModifiedPaths,
	};
	const readCache = new Map<string, AgentToolResult>();
	const readFiles = new Set<string>();
	// Paths the agent is editing, with an expiry timestamp per path.
	const expectedEdits: ExpectedEditMap = new Map();
	const markUserModifiedPath = (uri: vscode.Uri): void => {
		if (uri.scheme !== "file") {
			return;
		}
		const relative = vscode.workspace.asRelativePath(uri, false);
		if (!relative || relative === uri.fsPath) {
			return;
		}
		const relPath = normalizeWorkspaceSubpath(relative);
		if (!relPath) {
			return;
		}
		// Change events of the agent's own edits arrive after the tool returned,
		// so the window - not the call stack - decides what is a user change.
		if (isExpectedEdit(expectedEdits, relPath, Date.now())) {
			return;
		}
		readCache.clear();
		context.initialContextPaths.delete(relPath);
		context.userModifiedPaths.add(relPath);
	};
	const subscriptions: vscode.Disposable[] = [];
	if (typeof vscode.Disposable?.from === "function") {
		if (typeof vscode.workspace.onDidChangeTextDocument === "function") {
			subscriptions.push(
				vscode.workspace.onDidChangeTextDocument((event) => {
					if (event.document.uri.scheme === "file" && event.contentChanges.length > 0) {
						markUserModifiedPath(event.document.uri);
					}
				}),
			);
		}
		if (typeof vscode.workspace.onDidSaveTextDocument === "function") {
			subscriptions.push(
				vscode.workspace.onDidSaveTextDocument((document) => {
					if (document.uri.scheme === "file") {
						markUserModifiedPath(document.uri);
					}
				}),
			);
		}
		if (typeof vscode.workspace.onDidCreateFiles === "function") {
			subscriptions.push(
				vscode.workspace.onDidCreateFiles((event) => {
					for (const uri of event.files) {
						markUserModifiedPath(uri);
					}
				}),
			);
		}
		if (typeof vscode.workspace.onDidDeleteFiles === "function") {
			subscriptions.push(
				vscode.workspace.onDidDeleteFiles((event) => {
					for (const uri of event.files) {
						markUserModifiedPath(uri);
					}
				}),
			);
		}
	}
	const runSubscriptions =
		subscriptions.length > 0
			? vscode.Disposable.from(...subscriptions)
			: { dispose: () => undefined };
	// Shared mutable view of the run passed to the tool effect handlers.
	const effectState: ToolEffectState = { options, context, readCache, readFiles };

	const messages: ChatMessage[] = [
		{ role: "system", content: options.systemPrompt },
		...options.history,
		{ role: "user", content: options.initialUserContent },
	];
	const maxContextChars = Math.max(MIN_CONTEXT_CHARS, Math.floor(options.maxContextChars));
	const enforceMessageBudget = (): void => {
		if (limitAgentMessages(messages, maxContextChars)) {
			context.initialContextPaths.clear();
		}
	};
	enforceMessageBudget();

	let totalUsage: TokenUsage | undefined;
	let iterationLimit = clampIterationLimit(options.maxIterations);
	let responseTokenLimit = clampResponseTokenLimit(options.maxTokens);
	let catchRetryUsed = false;
	let lengthRetryUsed = false;
	let partialAnswerPrefix = "";
	let manualBudgetIncreaseUsed = false;
	let budgetIncreaseDenied = false;
	let manualIncreaseBlocked = false;
	let limitEscalationUsed = false;
	let budgetCallSeq = 0;

	// Single place that mutates the run budget, so both limits stay capped.
	const extendBudget = async (
		additionalIterations: number,
		additionalTokens: number,
	): Promise<boolean> => {
		const previousIterationLimit = iterationLimit;
		const result = applyBudgetIncrease(
			{ iterationLimit, responseTokenLimit },
			additionalIterations,
			additionalTokens,
		);
		const { limits } = result;
		iterationLimit = limits.iterationLimit;
		responseTokenLimit = limits.responseTokenLimit;
		const addedIterations = iterationLimit - previousIterationLimit;
		if (addedIterations > 0) {
			context.callsRemaining += addedIterations * TOOL_CALLS_PER_ITERATION;
		}
		await options.onBudgetIncrease?.(additionalIterations, additionalTokens);
		return result.grew;
	};

	// Asks the user for extra budget; every retry path shares one synthetic tool call.
	const requestBudgetApproval = async (
		idPrefix: string,
		reason: string,
		additionalIterations: number,
		additionalTokens: number,
	): Promise<AgentApprovalDecision> => {
		budgetCallSeq += 1;
		const budgetCall: ChatToolCall = createBudgetIncreaseToolCall({
			id: `${idPrefix}-${budgetCallSeq}`,
			additionalIterations,
			additionalResponseTokens: additionalTokens,
			reason,
		});
		return options.requestApproval(budgetCall, {
			additionalIterations,
			additionalResponseTokens: additionalTokens,
			reason,
		});
	};

	// Token-limit retries grow the response budget and reuse the same iteration slot.
	const requestTokenRetry = async (idPrefix: string): Promise<boolean> => {
		const additionalTokens = estimateTokenIncrease(responseTokenLimit);
		const decision = await requestBudgetApproval(
			idPrefix,
			TOKEN_LIMIT_REASON,
			ESTIMATED_TOKEN_RETRY_ITERATIONS,
			additionalTokens,
		);
		if (decision === "deny") {
			return false;
		}
		manualIncreaseBlocked = true;
		await extendBudget(ESTIMATED_TOKEN_RETRY_ITERATIONS, additionalTokens);
		return true;
	};

	// Last-chance iteration growth once the current limit is spent.
	const tryEscalateIterations = async (reason = ITERATION_LIMIT_REASON): Promise<boolean> => {
		if (!shouldOfferLimitEscalation({ limitEscalationUsed, budgetIncreaseDenied })) {
			return false;
		}
		if (iterationLimit >= MAX_ITERATIONS_CAP) {
			return false;
		}
		const decision = await requestBudgetApproval(
			"budget",
			reason,
			ESTIMATED_ESCALATION_ITERATIONS,
			ESTIMATED_ESCALATION_TOKENS,
		);
		if (decision === "deny") {
			budgetIncreaseDenied = true;
			return false;
		}
		limitEscalationUsed = true;
		manualIncreaseBlocked = true;
		return await extendBudget(ESTIMATED_ESCALATION_ITERATIONS, ESTIMATED_ESCALATION_TOKENS);
	};

	const extra: AgentToolExtra = {
		diffPreview: options.diffPreview,
		pendingEdits: options.pendingEdits,
		onPendingEditsUpdated: () => options.onEvent({ type: "pendingEditsUpdated" }),
		requestPathApproval: options.requestPathApproval,
	};

	// One execution path for every tool: guard -> cache -> approval -> execute.
	const invokeTool = async (
		call: ChatToolCall,
		args: Record<string, unknown>,
	): Promise<AgentToolResult> => {
		const tool = assertToolAllowed(findAgentTool(call.function.name), call, {
			readOnly: Boolean(options.readOnly),
			callsRemaining: context.callsRemaining,
		});
		const cacheKey = isCacheableTool(call.function.name)
			? normalizeCacheKey(call.function.name, args)
			: undefined;
		if (cacheKey) {
			const hit = readCache.get(cacheKey);
			if (hit) {
				return { ...hit, cached: true };
			}
		}
		const decision = tool.requiresApproval ? await options.requestApproval(call, args) : "allow";
		if (decision === "deny") {
			if (call.function.name === BUDGET_INCREASE_TOOL_NAME) {
				budgetIncreaseDenied = true;
			}
			options.onEvent({ type: "permission_denied", name: call.function.name });
			const denial = deniedToolResult();
			return { ok: denial.ok, content: denial.content };
		}
		if (countsAgainstCallLimit(call.function.name)) {
			context.callsRemaining -= 1;
		}
		let toolResult: AgentToolResult;
		if (call.function.name === WRITE_TOOL_NAME) {
			// Parsed before validation so "src/a.ts:10-20" still marks "src/a.ts".
			registerExpectedEdit(expectedEdits, expectedEditPath(args), Date.now());
		}
		try {
			toolResult = await tool.execute(args, context, extra);
		} catch (error) {
			toolResult = toToolFailure(error);
		}
		if (call.function.name === WRITE_TOOL_NAME && !toolResult.ok) {
			// A denied or failed edit never touched the file: close the window early.
			dropExpectedEdit(expectedEdits, expectedEditPath(args));
		}
		if (call.function.name === BUDGET_INCREASE_TOOL_NAME && toolResult.ok) {
			manualBudgetIncreaseUsed = true;
			const { additionalIterations, additionalResponseTokens } = normalizeBudgetIncreaseArgs(args);
			await extendBudget(additionalIterations, additionalResponseTokens);
		}
		if (toolResult.charsConsumed) {
			context.charsRemaining = Math.max(0, context.charsRemaining - toolResult.charsConsumed);
		}
		// Tool-specific bookkeeping lives in the TOOL_EFFECTS table, not in the loop.
		await applyToolEffects(effectState, call.function.name, args, toolResult);

		if (cacheKey && toolResult.ok) {
			readCache.set(cacheKey, toolResult);
		}
		return toolResult;
	};

	// Single place that bills and logs a model call, so totals can never diverge.
	const recordUsage = (
		label: string,
		result: { usage?: TokenUsage; finishReason: string },
	): void => {
		totalUsage = addUsage(totalUsage, result.usage);
		logUsage(options.log, label, result.usage, result.finishReason);
	};

	// Every exit path publishes the final answer the same way.
	const finishRun = (answer: string): AgentRunResult => {
		options.onEvent({ type: "assistant", text: answer, isFinal: true });
		messages.push({ role: "assistant", content: answer });
		return buildRunResult(messages, answer, totalUsage, readFiles);
	};

	// Handles a no-tool-call assistant answer; undefined means "retry the loop".
	const handleAssistantAnswer = async (result: {
		content: string;
		finishReason: string;
	}): Promise<AgentRunResult | undefined> => {
		const answer = result.content.trim();

		if (result.finishReason !== "length") {
			if (!answer) {
				throw new Error("Beget AI returned an empty response.");
			}
			return finishRun(joinAnswerSections(partialAnswerPrefix, answer));
		}

		if (lengthRetryUsed) {
			if (answer) {
				partialAnswerPrefix = appendAnswerChunk(partialAnswerPrefix, result.content);
			}
			const completeAnswer = partialAnswerPrefix.trim();
			if (!completeAnswer) {
				throw new Error(TOKEN_RETRY_BLOCKED_MESSAGE);
			}
			return finishRun(markTruncatedAnswer(completeAnswer, TRUNCATION_MARKER()));
		}

		// An empty answer after a length cutoff still gets one retry: the budget is
		// the likely culprit, and the usage of this call is already recorded.
		lengthRetryUsed = true;
		if (answer) {
			partialAnswerPrefix = appendAnswerChunk(partialAnswerPrefix, result.content);
			messages.push(...continuationMessages(result.content));
		}
		if (await requestTokenRetry("budget-length")) {
			return undefined;
		}
		const completeAnswer = partialAnswerPrefix.trim();
		if (completeAnswer) {
			return finishRun(completeAnswer);
		}
		throw new Error("The response reached the token limit and the retry was denied.");
	};

	try {
		let iteration = 0;
		while (iteration < iterationLimit) {
			enforceMessageBudget();
			if (options.signal.aborted) {
				throw new DOMException("Aborted", "AbortError");
			}
			options.onEvent({ type: "iteration", index: iteration + 1, max: iterationLimit });
			const requestMessages: ChatMessage[] = [
				...messages,
				{ role: "user", content: agentIterationNotice(iteration + 1, iterationLimit) },
			];
			let result;
			try {
				result = await options.service.chatWithTools(
					requestMessages,
					{
						tools: getAgentToolSpecs(Boolean(options.readOnly)),
						toolChoice: "auto",
						maxTokens: responseTokenLimit,
					},
					options.signal,
				);
			} catch (error) {
				if ((error as { isContextOverflow?: boolean }).isContextOverflow) {
					throw error;
				}
				const message = error instanceof Error ? error.message : String(error);
				if (!TOKEN_LIMIT_ERROR_PATTERN.test(message)) {
					throw error;
				}
				if (catchRetryUsed) {
					throw new Error(TOKEN_RETRY_BLOCKED_MESSAGE);
				}
				catchRetryUsed = true;
				if (!(await requestTokenRetry("budget-tokens"))) {
					throw error;
				}
				continue;
			}
			// Every iteration is billed, so accumulate usage before handling the response.
			recordUsage(`iteration ${iteration + 1}`, result);

			if (result.toolCalls.length === 0) {
				const outcome = await handleAssistantAnswer(result);
				if (outcome) {
					return outcome;
				}
				continue;
			}

			messages.push(assistantToolCallMessage(result.content, result.toolCalls));
			if (result.content.trim()) {
				options.onEvent({ type: "assistant", text: result.content, isFinal: false });
			}

			for (const call of result.toolCalls) {
				const iterPrefix = `iter ${iteration + 1}/${iterationLimit}`;
				if (options.signal.aborted) {
					throw new DOMException("Aborted", "AbortError");
				}
				options.log(
					`${iterPrefix} -> ${formatAgentToolCallForLog(call.function.name, call.function.arguments)}`,
				);
				let args: Record<string, unknown> = {};
				try {
					args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
				} catch {
					const content = "Invalid JSON arguments for tool call.";
					options.log(
						`${iterPrefix} <- ${call.function.name}: ${formatAgentToolResultForLog(
							false,
							"Invalid JSON arguments",
							{ reason: "invalid_json" },
						)}`,
					);
					options.onEvent({
						type: "tool_result",
						id: call.id,
						ok: false,
						content,
						name: call.function.name,
					});
					messages.push({ role: "tool", tool_call_id: call.id, content });
					continue;
				}
				options.onEvent({
					type: "tool_call",
					id: call.id,
					name: call.function.name,
					args: call.function.arguments,
				});

				if (call.function.name === BUDGET_INCREASE_TOOL_NAME) {
					const guardState = {
						currentIteration: iteration + 1,
						iterationLimit,
						manualBudgetIncreaseUsed,
						budgetIncreaseDenied,
						manualIncreaseBlocked,
					};
					const allowed = canRequestAgentBudgetIncrease(guardState);
					options.log(
						`budget guard: ${guardState.currentIteration}/${iterationLimit} allowed=${allowed} ` +
							`(used=${manualBudgetIncreaseUsed}, denied=${budgetIncreaseDenied}, blocked=${manualIncreaseBlocked}, limitEscalated=${limitEscalationUsed})`,
					);
					if (!allowed) {
						const content = budgetGuardMessage(guardState);
						options.log(
							`${iterPrefix} <- request_budget_increase: ${formatAgentToolResultForLog(false, content, {
								reason: "guard",
							})}`,
						);
						options.onEvent({
							type: "tool_result",
							id: call.id,
							ok: false,
							content,
							name: call.function.name,
						});
						messages.push({ role: "tool", tool_call_id: call.id, content });
						enforceMessageBudget();
						continue;
					}
				}

				let toolResult: AgentToolResult;
				try {
					toolResult = await invokeTool(call, args);
				} catch (error) {
					toolResult = toToolFailure(error);
				}

				const isBudgetApproved = call.function.name === BUDGET_INCREASE_TOOL_NAME && toolResult.ok;
				options.log(
					`${iterPrefix} <- ${call.function.name}: ${formatAgentToolResultForLog(
						toolResult.ok,
						toolResult.content,
						{
							cached: toolResult.cached,
							reason: toolResult.ok ? undefined : (toolResult.reason ?? "failed"),
							detail: isBudgetApproved
								? `iterLimit=${iterationLimit}, maxResponseTokens=${responseTokenLimit ?? "default"}`
								: undefined,
						},
					)}`,
				);

				const content = toolResult.cached ? `${toolResult.content}\n[cache hit]` : toolResult.content;
				options.onEvent({
					type: "tool_result",
					id: call.id,
					ok: toolResult.ok,
					content,
					name: call.function.name,
				});
				messages.push({
					role: "tool",
					tool_call_id: call.id,
					content,
				});
				enforceMessageBudget();
			}

			// Spends one iteration slot; the last slot tries to buy more budget first.
			iteration += 1;
			if (context.callsRemaining <= 0) {
				options.log(
					`[agent] tool-call budget exhausted (remaining=${context.callsRemaining}, iter=${iteration}/${iterationLimit})`,
				);
			}
			const nextStep = decideNextStep({
				callsRemaining: context.callsRemaining,
				iteration,
				iterationLimit,
				maxIterationsCap: MAX_ITERATIONS_CAP,
				limitEscalationUsed,
			});
			if (nextStep === "escalate_tool_calls") {
				if (!(await tryEscalateIterations(TOOL_CALL_LIMIT_REASON))) {
					break;
				}
			} else if (nextStep === "escalate_iterations") {
				if (!(await tryEscalateIterations())) {
					break;
				}
			} else if (nextStep === "stop_for_summary") {
				break;
			}
		}

		const finalToolSpecs = getAgentToolSpecs(Boolean(options.readOnly));
		const chatFinal = async (finalMessages: ChatMessage[]) => {
			try {
				return await options.service.chatWithTools(
					finalMessages,
					{ tools: finalToolSpecs, toolChoice: "none", maxTokens: responseTokenLimit },
					options.signal,
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (
					!shouldRetryFinalWithoutTools(message, {
						aborted: options.signal.aborted,
						isContextOverflow: (error as { isContextOverflow?: boolean }).isContextOverflow,
					})
				) {
					throw error;
				}
				options.log(`final tools+tool_choice=none rejected; retrying without tools`);
				try {
					return await options.service.chatWithTools(
						finalMessages,
						{ tools: [], toolChoice: "none", maxTokens: responseTokenLimit },
						options.signal,
					);
				} catch (fallbackError) {
					if ((fallbackError as { isContextOverflow?: boolean }).isContextOverflow) {
						throw fallbackError;
					}
					const details = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
					throw new Error(`Final retry without tools failed: ${details}`, { cause: fallbackError });
				}
			}
		};

		const finalResult = await chatFinal([
			...messages,
			{ role: "user", content: FINAL_SUMMARY_PROMPT },
		]);
		recordUsage("final response", finalResult);
		let finalAnswerContent = finalResult.content;
		if (finalResult.finishReason === "length" && finalAnswerContent.trim()) {
			const continuedResult = await chatFinal([
				...messages,
				{ role: "assistant", content: finalAnswerContent },
				{ role: "user", content: CONTINUE_PROMPT },
			]);
			recordUsage("continued final response", continuedResult);
			finalAnswerContent = appendAnswerChunk(finalAnswerContent, continuedResult.content);
			if (continuedResult.finishReason === "length") {
				finalAnswerContent = markTruncatedAnswer(finalAnswerContent, TRUNCATION_MARKER());
			}
		}
		const answer = joinAnswerSections(partialAnswerPrefix, finalAnswerContent);
		if (!answer) {
			throw new Error("Beget AI could not produce a final answer after the iteration limit.");
		}
		return finishRun(answer);
	} finally {
		runSubscriptions.dispose();
	}
}
