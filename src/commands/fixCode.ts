import * as vscode from "vscode";
import { OutputChannel } from "../ui/output";
import { createBegetService } from "./system";
import { DiffPreviewProvider, EditTarget } from "../ui/diffPreview";
import { extractCodeFromAnswer } from "../utils/chatPure";
import { getSystemPrompt } from "../config/settings";

export { extractCodeFromAnswer } from "../utils/chatPure";

export function registerFixCode(
	context: vscode.ExtensionContext,
	output: OutputChannel,
	diffPreview: DiffPreviewProvider,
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
								content: getSystemPrompt(
									"Fix the selected code. Return only the corrected code without explanations or Markdown fences.",
								),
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
					const target: EditTarget = {
						document: originalDocument,
						selection: originalSelection,
						documentVersion: originalVersion,
					};
					await diffPreview.openDiff(target, codeToInsert);
				} catch (error) {
					const message = error instanceof Error ? error.message : "Unknown Beget AI error";
					if (cancellationToken.isCancellationRequested) {
						output.logInfo(`Fix cancelled after ${Date.now() - startedAt} ms`);
						return;
					}
					output.logError(`Fix failed after ${Date.now() - startedAt} ms: ${message}`);
					void vscode.window.showErrorMessage(message);
				} finally {
					subscription.dispose();
				}
			},
		);
	});
}
