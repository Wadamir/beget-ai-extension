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
import { limitAgentMessages as limitAgentMessagesPure } from "./agentRunnerPure";

export type AgentApprovalDecision = "allow" | "allow_all" | "deny";

export type AgentEvent =
	| { type: "iteration"; index: number; max: number }
	| { type: "assistant"; text: string; isFinal: boolean }
	| { type: "tool_call"; id: string; name: string; args: string }
	| { type: "tool_result"; id: string; ok: boolean; content: string }
	| { type: "permission_denied"; name: string }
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
	maxReadChars: number;
	initialContextPaths: string[];
	log: (message: string) => void;
	onEvent: (event: AgentEvent) => void;
	requestApproval: (
		call: ChatToolCall,
		args: Record<string, unknown>,
	) => Promise<AgentApprovalDecision>;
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
	const maxContextChars = 300_000;
	const enforceMessageBudget = (): void => {
		if (limitAgentMessages(messages, maxContextChars)) {
			context.initialContextPaths.clear();
		}
	};
	enforceMessageBudget();
	let totalUsage: TokenUsage | undefined;
	let iterationLimit = options.maxIterations;
	let responseTokenLimit = options.maxTokens;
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
				break;
			}
			await applyBudgetIncrease(estimatedIterations, estimatedTokens);
		}
		if (options.signal.aborted) {
			throw new DOMException("Aborted", "AbortError");
		}
		options.onEvent({ type: "iteration", index: iteration + 1, max: iterationLimit });
		let result;
		try {
			result = await options.service.chatWithTools(
				messages,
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
			await applyBudgetIncrease(estimatedIterations, estimatedTokens);
			continue;
		}
		totalUsage = addUsage(totalUsage, result.usage);

		if (result.toolCalls.length === 0) {
			const answer = result.content.trim();
			if (!answer) {
				throw new Error("Beget AI returned an empty response.");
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
			try {
				if (context.callsRemaining <= 0) {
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
						toolResult = { ok: false, content: "The user denied this tool request." };
						options.onEvent({ type: "permission_denied", name: call.function.name });
					} else {
						context.callsRemaining -= 1;
						toolResult = await tool.execute(args, context, {
							diffPreview: options.diffPreview,
							pendingEdits: options.pendingEdits,
							onPendingEditsUpdated: () => {
								options.onEvent({
									type: "pendingEditsUpdated",
								});
							},
						});
						if (call.function.name === "request_budget_increase") {
							const additionalIterations =
								typeof args.additionalIterations === "number"
									? Math.min(32, Math.max(1, Math.floor(args.additionalIterations)))
									: 5;
							const additionalResponseTokens =
								typeof args.additionalResponseTokens === "number"
									? Math.min(100_000, Math.max(500, Math.floor(args.additionalResponseTokens)))
									: 2_000;
							await applyBudgetIncrease(additionalIterations, additionalResponseTokens);
						}
					}
				} else {
					context.callsRemaining -= 1;
					toolResult = await tool.execute(args, context, {
						diffPreview: options.diffPreview,
						pendingEdits: options.pendingEdits,
						onPendingEditsUpdated: () => {
							options.onEvent({
								type: "pendingEditsUpdated",
							});
						},
					});
				}

				if (toolResult.charsConsumed) {
					context.charsRemaining = Math.max(0, context.charsRemaining - toolResult.charsConsumed);
				}
				if (call.function.name === "propose_edit" && toolResult.ok) {
					readCache.clear();
					const relPath =
						typeof args.path === "string"
							? args.path.replace(/\\/g, "/").replace(/^\.\/+/, "")
							: undefined;
					if (relPath) {
						const resolved = await resolveSafeUri(relPath, context);
						if (resolved) {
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

	const finalResult = await options.service.chatWithTools(
		[
			...messages,
			{
				role: "user",
				content:
					"The iteration limit was reached. Summarize the collected results and provide a final answer without calling tools.",
			},
		],
		{ tools: [], toolChoice: "none", maxTokens: responseTokenLimit },
		options.signal,
	);
	totalUsage = addUsage(totalUsage, finalResult.usage);
	const answer = finalResult.content.trim();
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
