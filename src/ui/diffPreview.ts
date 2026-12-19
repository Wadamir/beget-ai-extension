import * as vscode from "vscode";

export interface EditTarget {
	document: vscode.TextDocument;
	selection: vscode.Selection;
}

export class DiffPreviewProvider implements vscode.TextDocumentContentProvider {
	public static readonly scheme = "beget-ai-preview";
	private readonly contents = new Map<string, string>();
	private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
	readonly onDidChange = this.onDidChangeEmitter.event;

	provideTextDocumentContent(uri: vscode.Uri): string {
		return this.contents.get(uri.toString()) ?? "";
	}

	async openDiff(target: EditTarget, proposedCode: string): Promise<void> {
		const { document, selection } = target;
		const fullOriginalText = document.getText();

		// Replace either the saved selection or the entire file.
		const fullNewText = selection.isEmpty
			? proposedCode
			: fullOriginalText.slice(0, document.offsetAt(selection.start)) +
				proposedCode +
				fullOriginalText.slice(document.offsetAt(selection.end));

		const previewUri = vscode.Uri.parse(
			`${DiffPreviewProvider.scheme}:${document.fileName}?ts=${Date.now()}`,
		);
		this.contents.set(previewUri.toString(), fullNewText);

		await vscode.commands.executeCommand(
			"vscode.diff",
			document.uri,
			previewUri,
			`Beget AI: ${vscode.workspace.asRelativePath(document.uri)} (Preview)`,
		);

		const choice = await vscode.window.showInformationMessage(
			vscode.l10n.t("Apply the proposed Beget AI changes?"),
			vscode.l10n.t("Apply"),
			vscode.l10n.t("Cancel"),
		);

		// Close the preview tab and release its temporary content.
		await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
		this.contents.delete(previewUri.toString());

		if (choice === vscode.l10n.t("Apply")) {
			const edit = new vscode.WorkspaceEdit();
			const fullRange = new vscode.Range(
				document.positionAt(0),
				document.positionAt(fullOriginalText.length),
			);
			edit.replace(document.uri, fullRange, fullNewText);
			await vscode.workspace.applyEdit(edit);
		}
	}
}
