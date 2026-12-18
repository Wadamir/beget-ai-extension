import * as vscode from "vscode";
import { BegetAiService } from "../services/begetAi";
import { loadEnvironment, setApiKey } from "../config/env";
import { OutputChannel } from "../ui/output";

export function registerAskCodeCommand(
	context: vscode.ExtensionContext,
	output: OutputChannel,
): void {
	const createService = async (): Promise<BegetAiService | undefined> => {
		let config = await loadEnvironment(context);
		if (!config) {
			const choice = await vscode.window.showWarningMessage(
				"Beget AI API key is not configured.",
				"Set API key",
			);
			if (choice !== "Set API key" || !(await setApiKey(context))) {
				return undefined;
			}
			config = await loadEnvironment(context);
		}
		return config ? new BegetAiService(config) : undefined;
	};
	const setApiKeyDisposable = vscode.commands.registerCommand("beget-ai.setApiKey", async () => {
		await setApiKey(context);
	});
	const testConnectionDisposable = vscode.commands.registerCommand(
		"beget-ai.testConnection",
		async () => {
			const startedAt = Date.now();
			console.log("[Beget AI] Test connection command started");
			output.start(`[${new Date().toISOString()}] Checking Beget AI authorization...`);
			try {
				const service = await createService();
				if (!service) {
					return;
				}
				const answer = await service.testConnection();
				console.log(`[Beget AI] Test connection completed in ${Date.now() - startedAt} ms`);
				output.appendLine(
					`[${new Date().toISOString()}] Authorization and connection OK in ${Date.now() - startedAt} ms`,
				);
				output.show(answer);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown Beget AI error";
				console.error(`[Beget AI] Test connection failed: ${message}`);
				output.fail(
					`[${new Date().toISOString()}] Authorization or connection check failed after ${Date.now() - startedAt} ms: ${message}`,
				);
				void vscode.window.showErrorMessage(message);
			}
		},
	);
	const fixCodeDisposable = vscode.commands.registerCommand("beget-ai.fixCode", async () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.selection.isEmpty) {
			void vscode.window.showWarningMessage("Select code to fix first.");
			return;
		}

		const code = editor.document.getText(editor.selection);
		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: "Fixing code with Beget...",
				cancellable: false,
			},
			async () => {
				const startedAt = Date.now();
				try {
					const service = await createService();
					if (!service) {
						return;
					}
					const language = editor.document.languageId;
					output.start(
						`[${new Date().toISOString()}] Fixing ${code.length} characters with Beget AI (${language})`,
					);
					const answer = await service.ask([
						{
							role: "system",
							content:
								"Fix the selected code. Return only the corrected code without explanations or Markdown fences.",
						},
						{
							role: "user",
							content: `Language: ${language}\n\nCode:\n${code}`,
						},
					]);
					const codeToInsert = answer
						.replace(/^```[a-zA-Z0]*\s*/, "")
						.replace(/\s*```$/, "")
						.trim();
					output.appendLine(
						`[${new Date().toISOString()}] Fix received in ${Date.now() - startedAt} ms`,
					);
					output.show(codeToInsert);

					const choice = await vscode.window.showQuickPick(["Replace selection", "Cancel"], {
						title: "Apply Beget AI fix?",
					});
					if (choice === "Replace selection") {
						await editor.edit((editBuilder) => {
							editBuilder.replace(editor.selection, codeToInsert);
						});
					}
				} catch (error) {
					const message = error instanceof Error ? error.message : "Unknown Beget AI error";
					output.fail(
						`[${new Date().toISOString()}] Fix failed after ${Date.now() - startedAt} ms: ${message}`,
					);
					void vscode.window.showErrorMessage(message);
				}
			},
		);
	});

	const disposable = vscode.commands.registerCommand("beget-ai.askCode", async () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			void vscode.window.showWarningMessage("Open a text editor first.");
			return;
		}

		const selection = editor.selection;
		const code = selection.isEmpty ? editor.document.getText() : editor.document.getText(selection);

		if (!code.trim()) {
			void vscode.window.showWarningMessage("No code to send to Beget AI.");
			return;
		}

		const question = await vscode.window.showInputBox({
			prompt: "Ask Beget AI about the code",
			placeHolder: "What should this code do?",
		});
		if (question === undefined) {
			return;
		}

		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: "Beget AI is answering...",
				cancellable: false,
			},
			async () => {
				const startedAt = Date.now();
				console.log("[Beget AI] Code request command started");
				try {
					const service = await createService();
					if (!service) {
						return;
					}
					const language = editor.document.languageId;
					console.log(`[Beget AI] Language: ${language}`);
					console.log(`[Beget AI] Code length: ${code.length} characters`);
					output.start(
						`[${new Date().toISOString()}] Sending ${code.length} characters to Beget AI (${language})`,
					);
					const answer = await service.ask([
						{
							role: "system",
							content:
								"You are a senior software engineer. Explain code clearly and provide precise fixes or improvements.",
						},
						{
							role: "user",
							content: `Language: ${language}\n\nCode:\n\`\`\`${language}\n${code}\n\`\`\`\n\nQuestion: ${question.trim() || "Explain this code."}`,
						},
					]);
					output.appendLine(
						`[${new Date().toISOString()}] Response received in ${Date.now() - startedAt} ms`,
					);
					output.show(answer);
				} catch (error) {
					const message = error instanceof Error ? error.message : "Unknown Beget AI error";
					output.fail(
						`[${new Date().toISOString()}] Request failed after ${Date.now() - startedAt} ms: ${message}`,
					);
					void vscode.window.showErrorMessage(message);
				}
			},
		);
	});

	context.subscriptions.push(disposable);
	context.subscriptions.push(setApiKeyDisposable);
	context.subscriptions.push(testConnectionDisposable);
	context.subscriptions.push(fixCodeDisposable);
}
