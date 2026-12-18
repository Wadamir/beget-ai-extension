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
		context.subscriptions.push(
			vscode.commands.registerCommand("beget-ai.selectModel", async () => {
				const settings = vscode.workspace.getConfiguration("begetAi");
				const models = settings.get<Array<{ name: string; code: string }>>("models", []);
				const activeModel = settings.get<string>("model", "");
				const selected = await vscode.window.showQuickPick(
					models.map((model) => ({
						label: model.name,
						description: model.code,
						code: model.code,
					})),
					{
						placeHolder: "Select Beget AI model",
						title: "Beget AI Model",
						matchOnDescription: true,
					},
				);
				if (!selected) {
					return;
				}
				await settings.update("model", selected.code, vscode.ConfigurationTarget.Global);
				void vscode.window.showInformationMessage(`Beget AI model: ${selected.label}`);
				if (activeModel !== selected.code) {
					await chatProvider.refresh();
				}
			}),
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to activate Beget AI";
		output.fail(`[${new Date().toISOString()}] Activation failed: ${message}`);
		void vscode.window.showErrorMessage(message);
	}
}

export function deactivate(): void {}
