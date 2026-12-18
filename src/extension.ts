import * as vscode from "vscode";
import { loadEnvironment } from "./config/env";
import { registerAskCodeCommand } from "./commands/askCode";
import { OutputChannel } from "./ui/output";
import { BegetChatViewProvider } from "./ui/chatView";

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const output = new OutputChannel();
	context.subscriptions.push(output);
	try {
		output.start(`[${new Date().toISOString()}] Beget AI extension activated`);
		await registerAskCodeCommand(context, output);
		const chatProvider = new BegetChatViewProvider(context);
		context.subscriptions.push(
			vscode.window.registerWebviewViewProvider(BegetChatViewProvider.viewType, chatProvider),
		);
		context.subscriptions.push(
			vscode.commands.registerCommand("beget-ai.openChat", async () => {
				await chatProvider.open();
			}),
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to activate Beget AI";
		output.fail(`[${new Date().toISOString()}] Activation failed: ${message}`);
		void vscode.window.showErrorMessage(message);
	}
}

export function deactivate(): void {}
