import * as vscode from "vscode";

export interface EditTarget {
	document: vscode.TextDocument;
	selection: vscode.Selection;
	documentVersion: number;
}

export class DiffPreviewProvider implements vscode.TextDocumentContentProvider {
	public static readonly scheme = "beget-ai-preview";
	private readonly contents = new Map<string, string>();
	private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
	readonly onDidChange = this.onDidChangeEmitter.event;
	private readonly closeListener: vscode.Disposable;

	constructor() {
		this.closeListener = vscode.workspace.onDidCloseTextDocument((document) => {
			if (document.uri.scheme === DiffPreviewProvider.scheme) {
				this.contents.delete(document.uri.toString());
			}
		});
	}

	dispose(): void {
		this.closeListener.dispose();
		this.onDidChangeEmitter.dispose();
	}

	provideTextDocumentContent(uri: vscode.Uri): string {
		return this.contents.get(uri.toString()) ?? "";
	}

	async openDiff(target: EditTarget, proposedCode: string): Promise<void> {
		const { document, selection } = target;
		const fullOriginalText = document.getText();
		if (document.isClosed) {
			void vscode.window.showWarningMessage(vscode.l10n.t("The document is no longer open."));
			return;
		}

		if (document.version !== target.documentVersion) {
			void vscode.window.showWarningMessage(
				vscode.l10n.t("The document changed while the preview was prepared. Apply the fix again."),
			);
			return;
		}

		// Replace either the saved selection or the entire file.
		const fullNewText = selection.isEmpty
			? proposedCode
			: fullOriginalText.slice(0, document.offsetAt(selection.start)) +
				proposedCode +
				fullOriginalText.slice(document.offsetAt(selection.end));

		const previewUri = vscode.Uri.from({
			scheme: DiffPreviewProvider.scheme,
			authority: document.uri.authority,
			path: document.uri.path,
			query: `ts=${Date.now()}`,
		});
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

		await this.closePreviewTab(previewUri);
		this.contents.delete(previewUri.toString());

		if (choice === vscode.l10n.t("Apply")) {
			if (document.isClosed || document.version !== target.documentVersion) {
				void vscode.window.showWarningMessage(
					vscode.l10n.t("The document changed during preview. Apply the fix again."),
				);
				return;
			}
			const edit = new vscode.WorkspaceEdit();
			const fullRange = new vscode.Range(
				document.positionAt(0),
				document.positionAt(fullOriginalText.length),
			);
			edit.replace(document.uri, fullRange, fullNewText);
			const applied = await vscode.workspace.applyEdit(edit);
			if (!applied) {
				void vscode.window.showWarningMessage(vscode.l10n.t("Could not apply the proposed changes."));
			}
		}
	}

	async openPendingDiff(uri: vscode.Uri, proposedContent: string, title: string): Promise<void> {
		const previewUri = vscode.Uri.from({
			scheme: DiffPreviewProvider.scheme,
			authority: uri.authority,
			path: uri.path,
			query: `ts=${Date.now()}`,
		});
		this.contents.set(previewUri.toString(), proposedContent);
		try {
			await vscode.commands.executeCommand("vscode.diff", uri, previewUri, title);
		} catch (error) {
			this.contents.delete(previewUri.toString());
			throw error;
		}
	}

	async openTrackedDiff(
		uri: vscode.Uri,
		originalContent: string,
		currentContent: string,
		title: string,
	): Promise<void> {
		const timestamp = Date.now();
		const originalUri = vscode.Uri.from({
			scheme: DiffPreviewProvider.scheme,
			authority: uri.authority,
			path: `${uri.path}.original`,
			query: `ts=${timestamp}`,
		});
		const currentUri = vscode.Uri.from({
			scheme: DiffPreviewProvider.scheme,
			authority: uri.authority,
			path: `${uri.path}.current`,
			query: `ts=${timestamp}`,
		});
		this.contents.set(originalUri.toString(), originalContent);
		this.contents.set(currentUri.toString(), currentContent);
		try {
			await vscode.commands.executeCommand("vscode.diff", originalUri, currentUri, title);
		} catch (error) {
			this.contents.delete(originalUri.toString());
			this.contents.delete(currentUri.toString());
			throw error;
		}
	}

	private async closePreviewTab(previewUri: vscode.Uri): Promise<void> {
		for (const tabGroup of vscode.window.tabGroups.all) {
			const tab = tabGroup.tabs.find(
				(item) =>
					item.input instanceof vscode.TabInputTextDiff &&
					item.input.modified.scheme === DiffPreviewProvider.scheme &&
					item.input.modified.toString() === previewUri.toString(),
			);
			if (tab) {
				await vscode.window.tabGroups.close(tab);
				return;
			}
		}
	}
}
