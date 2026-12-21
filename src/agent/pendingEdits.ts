import * as vscode from "vscode";
import { countLineChanges } from "./pendingEditsPure";

export { countLineChanges } from "./pendingEditsPure";

export interface PendingFileEdit {
	relPath: string;
	uri: vscode.Uri;
	originalContent: string;
	proposedContent: string;
	addedLines: number;
	removedLines: number;
}

export class AgentEditTracker {
	private readonly edits = new Map<string, PendingFileEdit>();

	get(relPath: string): PendingFileEdit | undefined {
		return this.edits.get(relPath);
	}

	getAll(): PendingFileEdit[] {
		return [...this.edits.values()];
	}

	setEdit(
		relPath: string,
		uri: vscode.Uri,
		originalContent: string,
		proposedContent: string,
	): PendingFileEdit {
		const existing = this.edits.get(relPath);
		const counts = countLineChanges(existing?.originalContent ?? originalContent, proposedContent);
		const edit: PendingFileEdit = {
			relPath,
			uri,
			originalContent: existing?.originalContent ?? originalContent,
			proposedContent,
			addedLines: counts.addedLines,
			removedLines: counts.removedLines,
		};
		this.edits.set(relPath, edit);
		return edit;
	}

	async applyWithTracking(
		uri: vscode.Uri,
		relPath: string,
		newContent: string,
	): Promise<PendingFileEdit | undefined> {
		const document = await vscode.workspace.openTextDocument(uri);
		const currentText = document.getText();
		const existing = this.edits.get(relPath);
		if (currentText === newContent) {
			return existing;
		}
		const edit = this.setEdit(relPath, uri, existing?.originalContent ?? currentText, newContent);
		if (currentText !== newContent) {
			const workspaceEdit = new vscode.WorkspaceEdit();
			workspaceEdit.replace(
				uri,
				new vscode.Range(document.positionAt(0), document.positionAt(currentText.length)),
				newContent,
			);
			const applied = await vscode.workspace.applyEdit(workspaceEdit);
			if (!applied) {
				if (existing) {
					this.edits.set(relPath, existing);
				} else {
					this.discard(relPath);
				}
				throw new Error(`Could not apply edit to ${relPath}.`);
			}
		}
		return edit;
	}

	discard(relPath: string): void {
		this.edits.delete(relPath);
	}

	clear(): void {
		this.edits.clear();
	}

	keep(relPath?: string): void {
		if (relPath) {
			this.discard(relPath);
		} else {
			this.clear();
		}
	}

	async revert(relPath?: string): Promise<boolean> {
		if (relPath) {
			const edit = this.edits.get(relPath);
			if (!edit) {
				return true;
			}
			const reverted = await this.revertEdit(edit);
			if (reverted) {
				this.discard(relPath);
			}
			return reverted;
		}

		let allReverted = true;
		for (const edit of this.getAll()) {
			if (!(await this.revertEdit(edit))) {
				allReverted = false;
			} else {
				this.discard(edit.relPath);
			}
		}
		return allReverted;
	}

	private async revertEdit(edit: PendingFileEdit): Promise<boolean> {
		try {
			const document = await vscode.workspace.openTextDocument(edit.uri);
			if (document.getText() !== edit.proposedContent) {
				return false;
			}
			const workspaceEdit = new vscode.WorkspaceEdit();
			workspaceEdit.replace(
				edit.uri,
				new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
				edit.originalContent,
			);
			return await vscode.workspace.applyEdit(workspaceEdit);
		} catch {
			return false;
		}
	}

	getTotals(): { files: number; addedLines: number; removedLines: number } {
		let addedLines = 0;
		let removedLines = 0;
		for (const edit of this.edits.values()) {
			addedLines += edit.addedLines;
			removedLines += edit.removedLines;
		}
		return { files: this.edits.size, addedLines, removedLines };
	}
}

export { AgentEditTracker as PendingEditsStore };
