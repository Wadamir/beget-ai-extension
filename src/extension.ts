import * as vscode from "vscode";
import { loadEnvironment } from "./config/env";
import { registerAskCodeCommand } from "./commands/askCode";
import { OutputChannel } from "./ui/output";

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const output = new OutputChannel();
	context.subscriptions.push(output);
	try {
		output.start(`[${new Date().toISOString()}] Beget AI extension activated`);
		await registerAskCodeCommand(context, output);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to activate Beget AI";
		output.fail(`[${new Date().toISOString()}] Activation failed: ${message}`);
		void vscode.window.showErrorMessage(message);
	}
}

export function deactivate(): void {}
