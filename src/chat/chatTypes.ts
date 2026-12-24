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
 *   workspace files that were read, and an aggregated summary of edited files
 *   (total counts plus per-file added/removed line stats).
 */

export type ChatMode = "ask" | "agent" | "agent-readonly";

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
}
