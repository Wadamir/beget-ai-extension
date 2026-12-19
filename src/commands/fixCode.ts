import * as vscode from "vscode";
import { OutputChannel } from "../ui/output";
import { createBegetService } from "./system";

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
					const service = await createBegetService(context, output);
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
						.replace(/^```[a-zA-Z]*\s*/, "")
						.replace(/\s*```$/, "")
						.trim();
					const usage = service.getLastUsage();
					output.appendLine(
						`[${new Date().toISOString()}] Fix received in ${Date.now() - startedAt} ms${usage?.totalTokens ? `; tokens: ${usage.totalTokens}` : ""}`,
					);
					output.show(codeToInsert);

					const choice = await vscode.window.showQuickPick(
						[vscode.l10n.t("Replace selection"), vscode.l10n.t("Cancel")],
						{
							title: vscode.l10n.t("Apply Beget AI fix?"),
						},
					);
					if (choice === vscode.l10n.t("Replace selection")) {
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
}
