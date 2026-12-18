import * as vscode from "vscode";
import { OutputChannel } from "./ui/output";
import { BegetChatViewProvider } from "./ui/chat/chatView";
import { registerCommands } from "./commands";

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const output = new OutputChannel();
	context.subscriptions.push(output);
	try {
		output.start(`[${new Date().toISOString()}] Beget AI extension activated`);
		const chatProvider = new BegetChatViewProvider(context);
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
