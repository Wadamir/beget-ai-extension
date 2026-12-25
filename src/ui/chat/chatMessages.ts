/**
 * Webview <-> extension message protocol for the chat panel.
 *
 * Main contents:
 * - `CHAT_INPUT_LIMITS` - per-field length caps (question, free text, ids, queries, model code).
 * - `ChatWebviewMessage` - messages the webview sends to the extension host
 *   (send, session, model, attachment, tool-permission and pending-edit actions).
 * - `ChatLimits` / `ChatSessionSummary` - payload shapes shared by several messages.
 * - `ChatToWebviewMessage` - messages the extension host sends to the webview
 *   (hydrate, streamed chunks, agent status/tools, limits, models, configuration).
 * - `parseChatWebviewMessage` - single entry point that validates untrusted
 *   webview input and narrows it to a typed `ChatWebviewMessage` (or `undefined`).
 */
import type { ReasoningEffort } from "../../config/settings";
import type { ChatMode } from "../../chat/chatTypes";
import type { ChatMessage } from "../../chat/sessionStore";
import type { ChatMessageMetadata } from "../../chat/chatTypes";
import type { ModelDefinition } from "../../config/settings";
import type { WebviewTranslationKey } from "../../config/localization";
import type { EditorContextUpdate } from "../../utils/chatContextPure";
import {
	DEFAULT_MAX_MESSAGE_CHARS,
	MAX_WEBVIEW_TEXT_CHARS,
	CHAT_INPUT_ID_MAX_CHARS,
	CHAT_INPUT_QUERY_MAX_CHARS,
	CHAT_INPUT_MODEL_CODE_MAX_CHARS,
	CHAT_INPUT_IMAGE_DATA_MAX_CHARS,
} from "../../config/limits";

export type { ChatMode } from "../../chat/chatTypes";

/** Maximum accepted length for every user-controlled field of an inbound message. */
export const CHAT_INPUT_LIMITS = {
	question: DEFAULT_MAX_MESSAGE_CHARS,
	text: MAX_WEBVIEW_TEXT_CHARS,
	id: CHAT_INPUT_ID_MAX_CHARS,
	query: CHAT_INPUT_QUERY_MAX_CHARS,
	modelCode: CHAT_INPUT_MODEL_CODE_MAX_CHARS,
} as const;

/** Union of all messages the chat webview may post to the extension host. */
export type ChatWebviewMessage =
	| { type: "ready" }
	| { type: "send"; request: { question: string; mode: ChatMode } }
	| { type: "clear" }
	| { type: "newSession" }
	| { type: "switchSession"; id: string }
	| { type: "deleteSession"; id: string }
	| { type: "pinSession"; id: string }
	| { type: "archiveSession"; id: string }
	| { type: "cancel" }
	| { type: "insert"; text: string }
	| { type: "applyDiff"; text: string; path?: string }
	| { type: "setApiKey" }
	| { type: "switchModel"; code: string }
	| { type: "setChatMode"; mode: ChatMode }
	| { type: "switchReasoningEffort"; effort: ReasoningEffort }
	| { type: "manageModels" }
	| { type: "setMaxResponseLength" }
	| { type: "setMaxContextLength" }
	| { type: "setMaxAgentIterations"; scope: "default" | "session" }
	| { type: "searchSessions"; query: string }
	| { type: "exportSession" }
	| { type: "renameSession"; id?: string }
	| { type: "openAttachmentMenu" }
	| { type: "pickAttachment"; kind: "file" | "folder" }
	| { type: "removeAttachment"; id: string }
	| { type: "pasteImage"; name: string; mimeType: string; dataUrl: string }
	| { type: "applyAllEdits" }
	| { type: "discardAllEdits" }
	| { type: "applyPendingEdit"; relPath: string }
	| { type: "discardPendingEdit"; relPath: string }
	| { type: "previewPendingEdit"; relPath: string }
	| { type: "toolPermissionResponse"; requestId: string; decision: "allow" | "allow_all" | "deny" };

/** Token and iteration limits shared by the `limitsUpdated` and `hydrate` payloads. */
export type ChatLimits = {
	maxTokens: number;
	maxContextTokens: number;
	maxAgentIterations: number;
	sessionMaxAgentIterations: number;
	sessionMaxAgentIterationsOverride?: number;
};

/** Lightweight session entry rendered in the chat session list. */
export type ChatSessionSummary = {
	id: string;
	title: string;
	updatedAt: number;
	pinned: boolean;
};

/** Union of all messages the extension host may post to the chat webview. */
export type ChatToWebviewMessage =
	| ({
			type: "hydrate";
			activeModel: string;
			reasoningEffort: ReasoningEffort;
			sessions: ChatSessionSummary[];
			activeSessionId: string;
			messages: ChatMessage[];
			activeChatMode: ChatMode;
			models?: ModelDefinition[];
			locale?: "ru" | "en";
			i18n?: Record<WebviewTranslationKey, string>;
	  } & ChatLimits)
	| { type: "loading"; loading: boolean }
	| {
			type: "message";
			role: "user" | "assistant";
			text: string;
			loading?: boolean;
			metadata?: ChatMessageMetadata;
	  }
	| { type: "assistantChunk"; text: string; reasoning?: string; loading?: boolean }
	| { type: "agentStatus"; text: string }
	| { type: "agentTool"; phase: "call"; id: string; name: string; args: string }
	| { type: "agentTool"; phase: "result"; id: string; ok: boolean; content: string }
	| {
			type: "toolPermissionRequest";
			requestId: string;
			name: string;
			path?: string;
			/** Full command of a `run_command` call; `path` is never used for it. */
			command?: string;
			arguments: string;
			/** Set when the approved tool is not governed by the file path policies. */
			notice?: "unrestricted_shell";
			/** Binary outside the tool-chain allowlist, shown as an extra warning. */
			unlistedBinary?: string;
			/** Destructive command label (rm -r, git clean, download), shown as a warning. */
			destructiveCommand?: string;
			/** Environment variable an inline prefix sets to change what executes. */
			envOverride?: string;
			/** File a redirect writes to, which the path policies do not cover. */
			redirectTarget?: string;
			/** Repository-overriding git option (--git-dir/--work-tree). */
			gitOption?: string;
			/** Set when the script uses shell syntax the pattern guard cannot follow. */
			complexShell?: boolean;
			/**
			 * Set when the command is plain enough for the approval to be
			 * remembered for this chat instead of asking again on every call.
			 */
			sessionApprovable?: boolean;
	  }
	| { type: "modelsUpdated"; models: ModelDefinition[]; activeModel: string }
	| ({ type: "limitsUpdated" } & ChatLimits)
	| {
			type: "configurationUpdated";
			fontSize: number;
			fontFamily: string;
			width: number;
			locale: "ru" | "en";
			i18n: Record<WebviewTranslationKey, string>;
			reasoningEffort: ReasoningEffort;
	  }
	| {
			type: "pendingEditsUpdated";
			files: Array<{ relPath: string; addedLines: number; removedLines: number }>;
			filesCount: number;
			addedLines: number;
			removedLines: number;
	  }
	| { type: "sessionsUpdated"; sessions: ChatSessionSummary[]; activeSessionId?: string }
	| {
			type: "attachmentsUpdated";
			items: Array<{
				id: string;
				kind: "file" | "folder" | "image";
				label: string;
				relPath: string;
			}>;
	  }
	| ({ type: "contextUpdate" } & EditorContextUpdate)
	| { type: "modelSelected"; code: string }
	| { type: "chatModeSelected"; mode: ChatMode }
	| { type: "reasoningEffortSelected"; effort: ReasoningEffort }
	| { type: "error"; text: string };

/** Type guard for non-null plain objects (candidate message payloads). */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** Type guard for strings that fit into the given character limit. */
function isLimitedString(value: unknown, limit: number): value is string {
	return typeof value === "string" && value.length <= limit;
}

/**
 * Validates a raw webview message and converts it into a typed {@link ChatWebviewMessage}.
 * Unknown types, wrong field types or values above `CHAT_INPUT_LIMITS` are rejected
 * by returning `undefined`, so callers can safely ignore malformed input.
 */
export function parseChatWebviewMessage(raw: unknown): ChatWebviewMessage | undefined {
	if (!isRecord(raw) || typeof raw.type !== "string") {
		return undefined;
	}

	switch (raw.type) {
		case "ready":
		case "clear":
		case "newSession":
		case "cancel":
		case "setApiKey":
		case "manageModels":
		case "setMaxResponseLength":
		case "setMaxContextLength":
		case "exportSession":
		case "openAttachmentMenu":
			return { type: raw.type };
		case "setMaxAgentIterations":
			return raw.scope === "default" || raw.scope === "session"
				? { type: "setMaxAgentIterations", scope: raw.scope }
				: undefined;
		case "renameSession":
			if (raw.id === undefined) {
				return { type: "renameSession" };
			}
			return isLimitedString(raw.id, CHAT_INPUT_LIMITS.id)
				? { type: "renameSession", id: raw.id }
				: undefined;
		case "send":
			if (isRecord(raw.request) && isLimitedString(raw.request.question, CHAT_INPUT_LIMITS.question)) {
				const mode: ChatMode =
					raw.request.mode === "agent" ||
					raw.request.mode === "agent-readonly" ||
					raw.request.mode === "ask"
						? raw.request.mode
						: "ask";
				return { type: "send", request: { question: raw.request.question, mode } };
			}
			return undefined;
		case "switchSession":
		case "deleteSession":
		case "pinSession":
		case "archiveSession":
		case "removeAttachment":
			return isLimitedString(raw.id, CHAT_INPUT_LIMITS.id)
				? { type: raw.type, id: raw.id }
				: undefined;
		case "insert":
			return isLimitedString(raw.text, CHAT_INPUT_LIMITS.text)
				? { type: raw.type, text: raw.text }
				: undefined;
		case "applyDiff": {
			if (!isLimitedString(raw.text, CHAT_INPUT_LIMITS.text)) {
				return undefined;
			}
			if (raw.path !== undefined) {
				return isLimitedString(raw.path, CHAT_INPUT_LIMITS.id)
					? { type: "applyDiff", text: raw.text, path: raw.path }
					: undefined;
			}
			return { type: "applyDiff", text: raw.text };
		}
		case "switchModel":
			return isLimitedString(raw.code, CHAT_INPUT_LIMITS.modelCode)
				? { type: "switchModel", code: raw.code }
				: undefined;
		case "setChatMode":
			if (raw.mode === "ask" || raw.mode === "agent" || raw.mode === "agent-readonly") {
				return { type: "setChatMode", mode: raw.mode };
			}
			return undefined;
		case "switchReasoningEffort":
			if (
				raw.effort === "auto" ||
				raw.effort === "low" ||
				raw.effort === "medium" ||
				raw.effort === "high"
			) {
				return { type: "switchReasoningEffort", effort: raw.effort };
			}
			return undefined;
		case "pickAttachment":
			if (raw.kind === "file" || raw.kind === "folder") {
				return { type: "pickAttachment", kind: raw.kind };
			}
			return undefined;
		case "pasteImage":
			if (
				isLimitedString(raw.name, CHAT_INPUT_LIMITS.id) &&
				typeof raw.mimeType === "string" &&
				raw.mimeType.startsWith("image/") &&
				typeof raw.dataUrl === "string" &&
				raw.dataUrl.startsWith("data:image/") &&
				isLimitedString(raw.dataUrl, CHAT_INPUT_IMAGE_DATA_MAX_CHARS)
			) {
				return {
					type: "pasteImage",
					name: raw.name,
					mimeType: raw.mimeType,
					dataUrl: raw.dataUrl,
				};
			}
			return undefined;
		case "searchSessions":
			return isLimitedString(raw.query, CHAT_INPUT_LIMITS.query)
				? { type: "searchSessions", query: raw.query }
				: undefined;
		case "applyAllEdits":
		case "discardAllEdits":
			return { type: raw.type };
		case "applyPendingEdit":
		case "discardPendingEdit":
		case "previewPendingEdit":
			return isLimitedString(raw.relPath, CHAT_INPUT_LIMITS.id)
				? { type: raw.type, relPath: raw.relPath }
				: undefined;
		case "toolPermissionResponse":
			if (
				isLimitedString(raw.requestId, CHAT_INPUT_LIMITS.id) &&
				(raw.decision === "allow" || raw.decision === "allow_all" || raw.decision === "deny")
			) {
				return {
					type: "toolPermissionResponse",
					requestId: raw.requestId,
					decision: raw.decision,
				};
			}
			return undefined;
		default:
			return undefined;
	}
}
