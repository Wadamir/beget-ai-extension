/**
 * Shared chat type definitions.
 *
 * This module is intentionally type-only (no runtime code) so it can be imported
 * from the extension host, webview-related helpers and tests without side effects.
 *
 * Contents:
 * - `ChatMode` describes how a request is handled:
 *   "ask" (plan/questions only), "agent" (full read/write tooling)
 *   and "agent-readonly" (tools restricted to reading the workspace).
 * - `ChatMessageMetadata` is the optional bookkeeping attached to a single chat
 *   message: timestamp, model name, token usage (prompt/completion/cached) and
 *   cost, request duration, the mode used, a cancellation flag, the list of
 *   workspace files that were read, an aggregated summary of edited files
 *   (total counts plus per-file added/removed line stats) and the collected
 *   agent tool steps rendered by the collapsible `<details class="agent-steps">`.
 * - `AgentStep` describes a single tool invocation of an agent run: tool name,
 *   truncated arguments/result, status and timing. It is collected host-side and
 *   persisted with the assistant message so the history keeps the step list.
 */

export type ChatMode = "ask" | "agent" | "agent-readonly";

export type AgentStepStatus = "running" | "ok" | "error";

export interface AgentStep {
	/** Tool call id reported by the agent runtime (`tool_call`/`tool_result` events). */
	id: string;
	/** Tool name, e.g. `read_file`. */
	name: string;
	/** Truncated JSON arguments (AGENT_STEP_ARGS_MAX_CHARS). */
	args?: string;
	/** Truncated tool output (AGENT_STEP_RESULT_MAX_CHARS). */
	result?: string;
	status: AgentStepStatus;
	/**
	 * 1-based attempt number of the tool call. Set to >= 2 when the runtime reuses
	 * the id of an already finished call: the step is reopened in place, so the
	 * retry never takes an extra slot of the step budget.
	 */
	attempt?: number;
	/** Epoch milliseconds when the tool call was observed. */
	startedAt: number;
	/** Epoch milliseconds when the tool result was observed. */
	finishedAt?: number;
}

export interface ChatMessageMetadata {
	timestamp?: string;
	service?: boolean;
	model?: string;
	tokens?: number;
	promptTokens?: number;
	completionTokens?: number;
	cachedTokens?: number;
	cost?: string;
	duration?: string;
	mode?: ChatMode;
	cancelled?: boolean;
	readFiles?: string[];
	editedFiles?: {
		filesCount: number;
		addedLines: number;
		removedLines: number;
		files: Array<{
			relPath: string;
			addedLines: number;
			removedLines: number;
		}>;
	};
	/** Tool steps of an agent run, in execution order. */
	agentSteps?: AgentStep[];
}
