import * as vscode from "vscode";
import * as fs from "fs";
import { BegetAiService, ChatMessage, ChatToolCall, TokenUsage } from "./begetAi";
import {
	AgentToolContext,
	AgentToolResult,
	findAgentTool,
	getAgentToolSpecs,
	resolveSafeUri,
} from "./agentTools";
import { DiffPreviewProvider } from "../ui/diffPreview";
import { GitIgnoreRule } from "../utils/contextSecurity";
import { PendingEditsStore } from "../agent/pendingEdits";
import {
	appendAnswerChunk,
	budgetIncreaseThreshold,
	canRequestAgentBudgetIncrease,
	joinAnswerSections,
	limitAgentMessages as limitAgentMessagesPure,
	markTruncatedAnswer,
	normalizeBudgetIncreaseArgs,
	shouldRetryFinalWithoutTools,
	shouldOfferLimitEscalation,
	toToolFailure,
} from "./agentRunnerPure";

export type AgentApprovalDecision = "allow" | "allow_all" | "deny";

export type AgentEvent =
	| { type: "iteration"; index: number; max: number }
	| { type: "assistant"; text: string; isFinal: boolean }
	| { type: "tool_call"; id: string; name: string; args: string }
	| { type: "tool_result"; id: string; ok: boolean; content: string }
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
	initialUserContent: string;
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
	requestPathApproval: (relPath: string, reason: string, diff: string) => Promise<boolean>;
	onBudgetIncrease?: (
		additionalIterations: number,
		additionalTokens: number,
	) => void | Promise<void>;
}

function addUsage(
	target: TokenUsage | undefined,
	usage: TokenUsage | undefined,
): TokenUsage | undefined {
	if (!usage) {
		return target;
	}
	const base = target ?? {
		promptTokens: 0,
		completionTokens: 0,
		totalTokens: 0,
		cachedTokens: 0,
	};
	return {
		promptTokens: base.promptTokens + usage.promptTokens,
		completionTokens: base.completionTokens + usage.completionTokens,
		totalTokens: base.totalTokens + usage.totalTokens,
		cachedTokens: (base.cachedTokens ?? 0) + (usage.cachedTokens ?? 0),
	};
}

function normalizeCacheKey(name: string, args: Record<string, unknown>): string {
	const normalizedArgs = Object.keys(args)
		.sort()
		.reduce<Record<string, unknown>>((result, key) => {
			result[key] = args[key];
			return result;
		}, {});
	return `${name}:${JSON.stringify(normalizedArgs)}`;
}

export function limitAgentMessages(messages: ChatMessage[], maxChars = 300_000): boolean {
	return limitAgentMessagesPure(messages, maxChars);
}

export async function runAgent(options: AgentRunOptions): Promise<AgentRunResult> {
	let rootRealPath = options.workspaceFolder.uri.fsPath;
	try {
		rootRealPath = await fs.promises.realpath(rootRealPath);
	} catch {
		// Keep the workspace path as a conservative fallback.
	}
	const context: AgentToolContext = {
		signal: options.signal,
		workspaceFolder: options.workspaceFolder,
		rootRealPath,
		gitIgnoreRules: options.gitIgnoreRules,
		charsRemaining: options.maxReadChars,
		callsRemaining: 32,
		log: options.log,
		initialContextPaths: new Set(
			options.initialContextPaths.map((value) => value.replace(/\\/g, "/").replace(/^\.\/+/, "")),
		),
	};
	const readCache = new Map<string, AgentToolResult>();
	const readFiles = new Set<string>();
	const messages: ChatMessage[] = [
		{ role: "system", content: options.systemPrompt },
		...options.history,
		{ role: "user", content: options.initialUserContent },
	];
	const maxContextChars = Math.max(4_000, Math.floor(options.maxContextChars));
	const enforceMessageBudget = (): void => {
		if (limitAgentMessages(messages, maxContextChars)) {
			context.initialContextPaths.clear();
		}
	};
	enforceMessageBudget();
	let totalUsage: TokenUsage | undefined;
	let iterationLimit = options.maxIterations;
	let responseTokenLimit = options.maxTokens;
	let catchRetryUsed = false;
	let lengthRetryUsed = false;
	let partialAnswerPrefix = "";
	let manualBudgetIncreaseUsed = false;
	let budgetIncreaseDenied = false;
	let manualIncreaseBlocked = false;
	let limitEscalationUsed = false;
	const applyBudgetIncrease = async (additionalIterations: number, additionalTokens: number) => {
		iterationLimit = Math.min(64, iterationLimit + additionalIterations);
		responseTokenLimit = responseTokenLimit
			? Math.min(200_000, responseTokenLimit + additionalTokens)
			: additionalTokens;
		await options.onBudgetIncrease?.(additionalIterations, additionalTokens);
	};

	let iteration = 0;
	while (true) {
		enforceMessageBudget();
		if (iteration >= iterationLimit) {
			if (
				!shouldOfferLimitEscalation({
					limitEscalationUsed,
					budgetIncreaseDenied,
				})
			) {
				break;
			}
			const estimatedIterations = 5;
			const estimatedTokens = 4_000;
			const budgetCall: ChatToolCall = {
				id: `budget-${iteration + 1}`,
				type: "function",
				function: {
					name: "request_budget_increase",
					arguments: JSON.stringify({
						additionalIterations: estimatedIterations,
						additionalResponseTokens: estimatedTokens,
						reason: "The agent reached the iteration limit while continuing the task.",
					}),
				},
			};
			const decision = await options.requestApproval(budgetCall, {
				additionalIterations: estimatedIterations,
				additionalResponseTokens: estimatedTokens,
				reason: "The agent reached the iteration limit while continuing the task.",
			});
			if (decision === "deny") {
				budgetIncreaseDenied = true;
				break;
			}
			limitEscalationUsed = true;
			manualIncreaseBlocked = true;
			await applyBudgetIncrease(estimatedIterations, estimatedTokens);
		}
		if (options.signal.aborted) {
			throw new DOMException("Aborted", "AbortError");
		}
		options.onEvent({ type: "iteration", index: iteration + 1, max: iterationLimit });
		const requestMessages: ChatMessage[] = [
			...messages,
			{
				role: "user",
				content: `[agent iteration ${iteration + 1}/${iterationLimit} — internal metadata, do not reply to this line]`,
			},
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
			if (!/maxTokens|max_tokens|token limit/i.test(message)) {
				throw error;
			}
			if (catchRetryUsed) {
				throw new Error(
					"The agent response token limit was reached again. The additional retry was blocked.",
				);
			}
			catchRetryUsed = true;
			const estimatedIterations = 1;
			const estimatedTokens = Math.min(
				100_000,
				Math.max(2_000, Math.ceil((responseTokenLimit ?? 2_000) * 0.5)),
			);
			const budgetCall: ChatToolCall = {
				id: `budget-tokens-${iteration + 1}`,
				type: "function",
				function: {
					name: "request_budget_increase",
					arguments: JSON.stringify({
						additionalIterations: estimatedIterations,
						additionalResponseTokens: estimatedTokens,
						reason: "The response reached the token limit.",
					}),
				},
			};
			const decision = await options.requestApproval(budgetCall, {
				additionalIterations: estimatedIterations,
				additionalResponseTokens: estimatedTokens,
				reason: "The response reached the token limit.",
			});
			if (decision === "deny") {
				throw error;
			}
			manualIncreaseBlocked = true;
			await applyBudgetIncrease(estimatedIterations, estimatedTokens);
			continue;
		}
		totalUsage = addUsage(totalUsage, result.usage);
		options.log(
			`iteration ${iteration + 1}: in=${result.usage?.promptTokens ?? 0}, ` +
				`out=${result.usage?.completionTokens ?? 0}, ` +
				`cached=${result.usage?.cachedTokens ?? 0}, ` +
				`finish=${result.finishReason}`,
		);

		if (result.toolCalls.length === 0) {
			const answer = result.content.trim();
			if (result.finishReason === "length") {
				if (lengthRetryUsed) {
					if (answer) {
						partialAnswerPrefix = appendAnswerChunk(partialAnswerPrefix, result.content);
					}
					const completeAnswer = partialAnswerPrefix.trim();
					if (completeAnswer) {
						const markedAnswer = markTruncatedAnswer(
							completeAnswer,
							vscode.l10n.t("Answer truncated due to the token limit."),
						);
						options.onEvent({
							type: "assistant",
							text: markedAnswer,
							isFinal: true,
						});
						messages.push({ role: "assistant", content: markedAnswer });
						return {
							answer: markedAnswer,
							transcript: messages.slice(1),
							usage: totalUsage,
							readFiles: [...readFiles],
						};
					}
					throw new Error(
						"The agent response token limit was reached again. The additional retry was blocked.",
					);
				}
				lengthRetryUsed = true;
				if (answer) {
					partialAnswerPrefix = appendAnswerChunk(partialAnswerPrefix, result.content);
					messages.push({ role: "assistant", content: result.content });
					messages.push({
						role: "user",
						content: "Continue exactly where you stopped without repeating.",
					});
				} else {
					throw new Error("Beget AI returned an empty response after a length limit.");
				}
				const estimatedIterations = 1;
				const estimatedTokens = Math.min(
					100_000,
					Math.max(2_000, Math.ceil((responseTokenLimit ?? 2_000) * 0.5)),
				);
				const budgetCall: ChatToolCall = {
					id: `budget-length-${iteration + 1}`,
					type: "function",
					function: {
						name: "request_budget_increase",
						arguments: JSON.stringify({
							additionalIterations: estimatedIterations,
							additionalResponseTokens: estimatedTokens,
							reason: "The response reached the token limit.",
						}),
					},
				};
				const decision = await options.requestApproval(budgetCall, {
					additionalIterations: estimatedIterations,
					additionalResponseTokens: estimatedTokens,
					reason: "The response reached the token limit.",
				});
				if (decision === "deny") {
					const completeAnswer = partialAnswerPrefix.trim();
					if (completeAnswer) {
						options.onEvent({
							type: "assistant",
							text: completeAnswer,
							isFinal: true,
						});
						messages.push({ role: "assistant", content: completeAnswer });
						return {
							answer: completeAnswer,
							transcript: messages.slice(1),
							usage: totalUsage,
							readFiles: [...readFiles],
						};
					}
					throw new Error("The response reached the token limit and the retry was denied.");
				}
				manualIncreaseBlocked = true;
				await applyBudgetIncrease(estimatedIterations, estimatedTokens);
				continue;
			}
			if (!answer) {
				throw new Error("Beget AI returned an empty response.");
			}
			const completeAnswer = joinAnswerSections(partialAnswerPrefix, answer);
			options.onEvent({ type: "assistant", text: completeAnswer, isFinal: true });
			messages.push({ role: "assistant", content: completeAnswer });
			return {
				answer: completeAnswer,
				transcript: messages.slice(1),
				usage: totalUsage,
				readFiles: [...readFiles],
			};
		}

		messages.push({
			role: "assistant",
			content: result.content || null,
			tool_calls: result.toolCalls,
		});
		if (result.content.trim()) {
			options.onEvent({ type: "assistant", text: result.content, isFinal: false });
		}

		for (const call of result.toolCalls) {
			if (options.signal.aborted) {
				throw new DOMException("Aborted", "AbortError");
			}
			let args: Record<string, unknown> = {};
			try {
				args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
			} catch {
				const content = "Invalid JSON arguments for tool call.";
				options.onEvent({
					type: "tool_result",
					id: call.id,
					ok: false,
					content,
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

			let toolResult: AgentToolResult;
			if (call.function.name === "request_budget_increase") {
				const currentIteration = iteration + 1;
				const allowed = canRequestAgentBudgetIncrease({
					currentIteration,
					iterationLimit,
					manualBudgetIncreaseUsed,
					budgetIncreaseDenied,
					manualIncreaseBlocked,
				});
				options.log(
					`budget guard: ${currentIteration}/${iterationLimit} allowed=${allowed} ` +
						`(used=${manualBudgetIncreaseUsed}, denied=${budgetIncreaseDenied}, blocked=${manualIncreaseBlocked}, limitEscalated=${limitEscalationUsed})`,
				);
				if (!allowed) {
					const content = budgetIncreaseDenied
						? "Budget increase was already denied by the user. Do not call this tool again; finish with the information you have."
						: manualIncreaseBlocked
							? "Budget has already been extended automatically in this run. Do not call this tool again."
							: manualBudgetIncreaseUsed
								? "Budget increase has already been used in this run. Do not call this tool again."
								: `Budget increase is available only from iteration ${budgetIncreaseThreshold(iterationLimit)} of ${iterationLimit} (now ${currentIteration}/${iterationLimit}). Do not call this tool again until then.`;
					options.onEvent({ type: "tool_result", id: call.id, ok: false, content });
					messages.push({ role: "tool", tool_call_id: call.id, content });
					enforceMessageBudget();
					continue;
				}
			}
			try {
				if (context.callsRemaining <= 0 && call.function.name !== "request_budget_increase") {
					throw new Error("The agent tool-call limit has been exhausted.");
				}
				const tool = findAgentTool(call.function.name);
				if (!tool) {
					throw new Error(`Unknown tool: ${call.function.name}`);
				}
				if (options.readOnly && call.function.name === "propose_edit") {
					throw new Error("Write tools are disabled in read-only Agent mode.");
				}

				const cacheKey = normalizeCacheKey(call.function.name, args);
				const canCache =
					call.function.name === "read_file" ||
					call.function.name === "list_files" ||
					call.function.name === "search_text";
				if (canCache) {
					const cached = readCache.get(cacheKey);
					if (cached) {
						toolResult = cached;
						options.onEvent({
							type: "tool_result",
							id: call.id,
							ok: cached.ok,
							content: `${cached.content}\n[cache hit]`,
						});
						messages.push({
							role: "tool",
							tool_call_id: call.id,
							content: `${cached.content}\n[cache hit]`,
						});
						continue;
					}
				}

				if (tool.requiresApproval) {
					const decision = await options.requestApproval(call, args);
					if (decision === "deny") {
						if (call.function.name === "request_budget_increase") {
							budgetIncreaseDenied = true;
						}
						toolResult = { ok: false, content: "The user denied this tool request." };
						options.onEvent({ type: "permission_denied", name: call.function.name });
					} else {
						if (call.function.name !== "request_budget_increase") {
							context.callsRemaining -= 1;
						}
						try {
							toolResult = await tool.execute(args, context, {
								diffPreview: options.diffPreview,
								pendingEdits: options.pendingEdits,
								onPendingEditsUpdated: () => {
									options.onEvent({
										type: "pendingEditsUpdated",
									});
								},
								requestPathApproval: options.requestPathApproval,
							});
						} catch (error) {
							toolResult = toToolFailure(error);
						}
						if (call.function.name === "request_budget_increase") {
							manualBudgetIncreaseUsed = true;
							const { additionalIterations, additionalResponseTokens } = normalizeBudgetIncreaseArgs(args);
							await applyBudgetIncrease(additionalIterations, additionalResponseTokens);
						}
					}
				} else {
					if (call.function.name !== "request_budget_increase") {
						context.callsRemaining -= 1;
					}
					try {
						toolResult = await tool.execute(args, context, {
							diffPreview: options.diffPreview,
							pendingEdits: options.pendingEdits,
							onPendingEditsUpdated: () => {
								options.onEvent({
									type: "pendingEditsUpdated",
								});
							},
							requestPathApproval: options.requestPathApproval,
						});
					} catch (error) {
						toolResult = toToolFailure(error);
					}
				}

				if (toolResult.charsConsumed) {
					context.charsRemaining = Math.max(0, context.charsRemaining - toolResult.charsConsumed);
				}
				if (
					call.function.name === "propose_edit" &&
					!toolResult.ok &&
					toolResult.reason === "permission_denied"
				) {
					options.onEvent({ type: "permission_denied", name: call.function.name });
				}
				if (
					call.function.name === "propose_edit" &&
					!toolResult.ok &&
					(toolResult.reason === "dirty" || toolResult.reason === "dirty_pending")
				) {
					options.onEvent({
						type: "dirty",
						name: call.function.name,
						statusKind: toolResult.reason === "dirty_pending" ? "pending" : "blocked",
					});
				}
				if (call.function.name === "propose_edit" && toolResult.ok) {
					readCache.clear();
					const relPath =
						typeof args.path === "string"
							? args.path.replace(/\\/g, "/").replace(/^\.\/+/, "")
							: undefined;
					if (relPath) {
						const resolved = await resolveSafeUri(relPath, context);
						if (resolved.ok) {
							context.initialContextPaths.delete(resolved.relPath);
						}
					}
				}
				if (call.function.name === "read_file" && toolResult.ok) {
					const relPath =
						typeof args.path === "string"
							? args.path.replace(/\\/g, "/").replace(/^\.\/+/, "")
							: undefined;
					if (relPath) {
						readFiles.add(relPath);
					}
				}
				if (canCache && toolResult.ok) {
					readCache.set(cacheKey, toolResult);
				}
			} catch (error) {
				toolResult = {
					ok: false,
					content: error instanceof Error ? error.message : String(error),
				};
			}

			options.onEvent({
				type: "tool_result",
				id: call.id,
				ok: toolResult.ok,
				content: toolResult.content,
			});
			messages.push({
				role: "tool",
				tool_call_id: call.id,
				content: toolResult.content,
			});
			enforceMessageBudget();
		}
		iteration += 1;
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
		{
			role: "user",
			content:
				"The iteration limit was reached. Summarize the collected results and provide a final answer without calling tools.",
		},
	]);
	totalUsage = addUsage(totalUsage, finalResult.usage);
	options.log(
		`final response: in=${finalResult.usage?.promptTokens ?? 0}, ` +
			`out=${finalResult.usage?.completionTokens ?? 0}, ` +
			`cached=${finalResult.usage?.cachedTokens ?? 0}, ` +
			`finish=${finalResult.finishReason}`,
	);
	let finalAnswerContent = finalResult.content;
	if (finalResult.finishReason === "length" && finalAnswerContent.trim()) {
		const continuedResult = await chatFinal([
			...messages,
			{ role: "assistant", content: finalAnswerContent },
			{
				role: "user",
				content: "Continue exactly where you stopped without repeating.",
			},
		]);
		totalUsage = addUsage(totalUsage, continuedResult.usage);
		options.log(
			`continued final response: in=${continuedResult.usage?.promptTokens ?? 0}, ` +
				`out=${continuedResult.usage?.completionTokens ?? 0}, ` +
				`cached=${continuedResult.usage?.cachedTokens ?? 0}, ` +
				`finish=${continuedResult.finishReason}`,
		);
		finalAnswerContent = appendAnswerChunk(finalAnswerContent, continuedResult.content);
		if (continuedResult.finishReason === "length") {
			finalAnswerContent = markTruncatedAnswer(
				finalAnswerContent,
				vscode.l10n.t("Answer truncated due to the token limit."),
			);
		}
	}
	const answer = joinAnswerSections(partialAnswerPrefix, finalAnswerContent);
	if (!answer) {
		throw new Error("Beget AI could not produce a final answer after the iteration limit.");
	}
	options.onEvent({ type: "assistant", text: answer, isFinal: true });
	messages.push({ role: "assistant", content: answer });
	return {
		answer,
		transcript: messages.slice(1),
		usage: totalUsage,
		readFiles: [...readFiles],
	};
}
