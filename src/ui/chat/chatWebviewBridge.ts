import type * as vscode from "vscode";
import type { ChatToWebviewMessage } from "./chatMessages";

type MessagePayload<T extends ChatToWebviewMessage["type"]> = Omit<
	Extract<ChatToWebviewMessage, { type: T }>,
	"type"
>;

export class ChatWebviewBridge {
	private view?: vscode.WebviewView;

	constructor(private readonly onError: (text: string) => void) {}

	attach(view: vscode.WebviewView): void {
		this.view = view;
	}

	detach(view?: vscode.WebviewView): void {
		if (!view || this.view === view) {
			this.view = undefined;
		}
	}

	hasView(): boolean {
		return this.view !== undefined;
	}

	post(message: ChatToWebviewMessage): void {
		if (!this.view) {
			return;
		}
		void this.view.webview.postMessage(message).then(undefined, (error) => {
			const text = error instanceof Error ? error.message : "Unknown webview postMessage error";
			this.onError(text);
		});
	}

	postHydratedState(payload: MessagePayload<"hydrate">): void {
		this.post({ type: "hydrate", ...payload });
	}

	postSessionSummaries(payload: MessagePayload<"sessionsUpdated">): void {
		this.post({ type: "sessionsUpdated", ...payload });
	}

	postLimitsUpdated(payload: MessagePayload<"limitsUpdated">): void {
		this.post({ type: "limitsUpdated", ...payload });
	}

	postAttachmentsUpdated(payload: MessagePayload<"attachmentsUpdated">): void {
		this.post({ type: "attachmentsUpdated", ...payload });
	}

	postPendingEditsUpdated(payload: MessagePayload<"pendingEditsUpdated">): void {
		this.post({ type: "pendingEditsUpdated", ...payload });
	}

	postEditorContext(payload: MessagePayload<"contextUpdate">): void {
		this.post({ type: "contextUpdate", ...payload });
	}
}
