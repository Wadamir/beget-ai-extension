import * as vscode from "vscode";
import { OutputChannel } from "./ui/output";
import { BegetChatViewProvider } from "./ui/chat/chatView";
import { registerCommands } from "./commands";
import { DiffPreviewProvider } from "./ui/diffPreview";
import { SessionStore } from "./chat/sessionStore";

let activeSessionStore: SessionStore | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const output = new OutputChannel();
	const diffPreview = new DiffPreviewProvider();
	context.subscriptions.push(output, diffPreview);
	try {
		context.subscriptions.push(
			vscode.workspace.registerTextDocumentContentProvider(DiffPreviewProvider.scheme, diffPreview),
		);
		const sessionStore = new SessionStore(context.workspaceState);
		activeSessionStore = sessionStore;
		context.subscriptions.push(sessionStore);
		output.logInfo("Beget AI extension activated");
		const chatProvider = new BegetChatViewProvider(context, diffPreview, output, sessionStore);
		context.subscriptions.push(
			vscode.window.registerWebviewViewProvider(BegetChatViewProvider.viewType, chatProvider, {
				// Keep the chat DOM alive when the view is hidden (e.g. switching to
				// another view in the same sidebar container). Without it VS Code
				// destroys the webview, so the unsent draft in the textarea is lost.
				webviewOptions: { retainContextWhenHidden: true },
			}),
			chatProvider,
		);
		registerCommands(context, output, chatProvider, diffPreview);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to activate Beget AI";
		output.logError(`Activation failed: ${message}`);
		void vscode.window.showErrorMessage(message);
	}
}

export async function deactivate(): Promise<void> {
	try {
		await activeSessionStore?.flush();
	} catch (error) {
		const message = error instanceof Error ? error.message : "Unknown session flush error";
		console.error("[Beget AI] Failed to flush chat sessions:", message);
	}
	activeSessionStore = undefined;
}
