import * as vscode from "vscode";
import { OutputChannel } from "./ui/output";
import { BegetChatViewProvider } from "./ui/chat/chatView";
import { registerCommands } from "./commands";
import { DiffPreviewProvider } from "./ui/diffPreview";

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const output = new OutputChannel();
	const diffPreview = new DiffPreviewProvider();
	context.subscriptions.push(output);
	try {
		context.subscriptions.push(
			vscode.workspace.registerTextDocumentContentProvider(DiffPreviewProvider.scheme, diffPreview),
		);
		output.start(`[${new Date().toISOString()}] Beget AI extension activated`);
		const chatProvider = new BegetChatViewProvider(context, diffPreview, output);
		context.subscriptions.push(
			vscode.window.registerWebviewViewProvider(BegetChatViewProvider.viewType, chatProvider),
		);
		registerCommands(context, output, chatProvider);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to activate Beget AI";
		output.fail(`[${new Date().toISOString()}] Activation failed: ${message}`);
		void vscode.window.showErrorMessage(message);
	}
}

export function deactivate(): void {}
