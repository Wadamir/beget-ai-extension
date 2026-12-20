import * as vscode from "vscode";
import { getSystemPrompt } from "../config/settings";
import { OutputChannel } from "../ui/output";
import { createBegetService } from "./system";

export function registerAskCode(
	context: vscode.ExtensionContext,
	output: OutputChannel,
): vscode.Disposable {
	return vscode.commands.registerCommand("beget-ai.askCode", async () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			void vscode.window.showWarningMessage(vscode.l10n.t("Open a text editor first."));
			return;
		}

		const code = editor.selection.isEmpty
			? editor.document.getText()
			: editor.document.getText(editor.selection);
		if (!code.trim()) {
			void vscode.window.showWarningMessage(vscode.l10n.t("No code to send to Beget AI."));
			return;
		}

		const question = await vscode.window.showInputBox({
			prompt: vscode.l10n.t("Ask Beget AI about the code"),
			placeHolder: vscode.l10n.t("What should this code do?"),
		});
		if (question === undefined) {
			return;
		}

		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: vscode.l10n.t("Beget AI is answering..."),
				cancellable: true,
			},
			async (_progress, cancellationToken) => {
				const startedAt = Date.now();
				const controller = new AbortController();
				const subscription = cancellationToken.onCancellationRequested(() => controller.abort());
				try {
					const service = await createBegetService(context, output);
					if (!service) {
						return;
					}
					const language = editor.document.languageId;
					output.logInfo(`Sending ${code.length} characters to Beget AI (${language})`);
					const answer = await service.ask(
						[
							{
								role: "system",
								content: getSystemPrompt(
									"You are a senior software engineer. Explain code clearly and provide precise fixes or improvements.",
								),
							},
							{
								role: "user",
								content: `Language: ${language}\n\nCode:\n\`\`\`${language}\n${code}\n\`\`\`\n\nQuestion: ${question.trim() || "Explain this code."}`,
							},
						],
						controller.signal,
					);
					const usage = service.getLastUsage();
					output.logInfo(
						`Response received in ${Date.now() - startedAt} ms${usage?.totalTokens ? `; tokens: ${usage.totalTokens}` : ""}`,
					);
					output.show(answer);
				} catch (error) {
					const message = error instanceof Error ? error.message : "Unknown Beget AI error";
					if (cancellationToken.isCancellationRequested) {
						output.logInfo(`Request cancelled after ${Date.now() - startedAt} ms`);
						return;
					}
					output.logError(`Request failed after ${Date.now() - startedAt} ms: ${message}`);
					void vscode.window.showErrorMessage(message);
				} finally {
					subscription.dispose();
				}
			},
		);
	});
}
