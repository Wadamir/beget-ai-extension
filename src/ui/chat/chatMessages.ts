import type { ReasoningEffort } from "../../config/settings";

export const CHAT_INPUT_LIMITS = {
	question: 20_000,
	text: 1_000_000,
	id: 256,
	query: 500,
	modelCode: 256,
} as const;

export type ChatMode = "ask" | "agent" | "agent-readonly";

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
	| { type: "setActiveEditorContext"; enabled: boolean }
	| { type: "applyAllEdits" }
	| { type: "discardAllEdits" }
	| { type: "applyPendingEdit"; relPath: string }
	| { type: "discardPendingEdit"; relPath: string }
	| { type: "previewPendingEdit"; relPath: string }
	| { type: "toolPermissionResponse"; requestId: string; decision: "allow" | "allow_all" | "deny" };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isLimitedString(value: unknown, limit: number): value is string {
	return typeof value === "string" && value.length <= limit;
}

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
		case "searchSessions":
			return isLimitedString(raw.query, CHAT_INPUT_LIMITS.query)
				? { type: "searchSessions", query: raw.query }
				: undefined;
		case "setActiveEditorContext":
			return typeof raw.enabled === "boolean"
				? { type: "setActiveEditorContext", enabled: raw.enabled }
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
