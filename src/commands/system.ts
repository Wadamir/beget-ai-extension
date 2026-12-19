import * as vscode from "vscode";
import { loadEnvironment } from "../config/env";
import { getModels, setApiKey, setActiveModel } from "../config/settings";
import { BegetAiService } from "../services/begetAi";
import { BegetChatViewProvider } from "../ui/chat/chatView";
import { OutputChannel } from "../ui/output";

export async function createBegetService(
	context: vscode.ExtensionContext,
	output: OutputChannel,
): Promise<BegetAiService | undefined> {
	let config = await loadEnvironment(context);
	if (!config) {
		const choice = await vscode.window.showWarningMessage(
			"Beget AI API key is not configured.",
			"Set API key",
		);
		if (choice !== "Set API key" || !(await setApiKey(context))) {
			output.fail(`[${new Date().toISOString()}] API key is not configured.`);
			return undefined;
		}
		config = await loadEnvironment(context);
	}
	return config ? new BegetAiService(config) : undefined;
}

export function registerSystemCommands(
	context: vscode.ExtensionContext,
	output: OutputChannel,
	chatProvider: BegetChatViewProvider,
): vscode.Disposable[] {
	return [
		vscode.commands.registerCommand("beget-ai.setApiKey", async () => {
			await setApiKey(context);
		}),
		vscode.commands.registerCommand("beget-ai.testConnection", async () => {
			output.start(`[${new Date().toISOString()}] Checking Beget AI authorization...`);
			const service = await createBegetService(context, output);
			if (!service) {
				return;
			}
			try {
				const answer = await service.testConnection();
				const usage = service.getLastUsage();
				output.appendLine(
					`[${new Date().toISOString()}] Authorization OK${usage?.totalTokens ? `; tokens: ${usage.totalTokens}` : ""}`,
				);
				output.show(answer);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown Beget AI error";
				output.fail(`[${new Date().toISOString()}] Connection failed: ${message}`);
				void vscode.window.showErrorMessage(message);
			}
		}),
		vscode.commands.registerCommand("beget-ai.selectModel", async () => {
			const selected = await vscode.window.showQuickPick(
				getModels().map((model) => ({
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
			await setActiveModel(selected.code, context);
			await chatProvider.refresh();
			void vscode.window.showInformationMessage(`Beget AI model: ${selected.label}`);
		}),
		vscode.commands.registerCommand("beget-ai.openChat", async () => {
			await chatProvider.open();
		}),
	];
}
