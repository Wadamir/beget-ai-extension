import * as vscode from "vscode";
import { OutputChannel } from "../ui/output";
import { createBegetService } from "./system";

export function extractCodeFromAnswer(answer: string): string {
	const trimmed = answer.trim();
	const fenced = trimmed.match(/```(?:[^\r\n]*)\r?\n([\s\S]*?)\r?\n```/);
	if (fenced?.[1]) {
		return fenced[1].trim();
	}
	const singleFence = trimmed.match(/^```(?:[^\r\n]*)?\r?\n?([\s\S]*?)\r?\n?```$/);
	return (singleFence?.[1] ?? trimmed).trim();
}

export function registerFixCode(
	context: vscode.ExtensionContext,
	output: OutputChannel,
): vscode.Disposable {
	return vscode.commands.registerCommand("beget-ai.fixCode", async () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.selection.isEmpty) {
			void vscode.window.showWarningMessage(vscode.l10n.t("Select code to fix first."));
			return;
		}

		const originalDocument = editor.document;
		const originalSelection = new vscode.Selection(editor.selection.anchor, editor.selection.active);
		const originalVersion = originalDocument.version;
		const code = editor.document.getText(editor.selection);
		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: vscode.l10n.t("Fixing code with Beget..."),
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
					output.logInfo(`Fixing ${code.length} characters with Beget AI (${language})`);
					const answer = await service.ask(
						[
							{
								role: "system",
								content:
									"Fix the selected code. Return only the corrected code without explanations or Markdown fences.",
							},
							{
								role: "user",
								content: `Language: ${language}\n\nCode:\n${code}`,
							},
						],
						controller.signal,
					);
					const codeToInsert = extractCodeFromAnswer(answer);
					const usage = service.getLastUsage();
					output.logInfo(
						`Fix received in ${Date.now() - startedAt} ms${usage?.totalTokens ? `; tokens: ${usage.totalTokens}` : ""}`,
					);
					output.show(codeToInsert);

					const choice = await vscode.window.showQuickPick(
						[vscode.l10n.t("Replace selection"), vscode.l10n.t("Cancel")],
						{
							title: vscode.l10n.t("Apply Beget AI fix?"),
						},
					);
					if (choice === vscode.l10n.t("Replace selection")) {
						if (originalDocument.isClosed || originalDocument.version !== originalVersion) {
							void vscode.window.showWarningMessage(
								vscode.l10n.t("The document changed while Beget AI was answering. Apply the fix again."),
							);
							return;
						}
						const activeEditor = vscode.window.visibleTextEditors.find(
							(item) => item.document.uri.toString() === originalDocument.uri.toString(),
						);
						if (!activeEditor) {
							void vscode.window.showWarningMessage(
								vscode.l10n.t("The original file is no longer visible."),
							);
							return;
						}
						await activeEditor.edit((editBuilder) => {
							editBuilder.replace(originalSelection, codeToInsert);
						});
					}
				} catch (error) {
					const message = error instanceof Error ? error.message : "Unknown Beget AI error";
					output.logError(`Fix failed after ${Date.now() - startedAt} ms: ${message}`);
					void vscode.window.showErrorMessage(message);
				} finally {
					subscription.dispose();
				}
			},
		);
	});
}
