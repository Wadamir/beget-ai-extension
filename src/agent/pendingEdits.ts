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
	created?: boolean;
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
		created = false,
	): PendingFileEdit {
		const edit = this.buildEdit(relPath, uri, originalContent, proposedContent, created);
		this.edits.set(relPath, edit);
		return edit;
	}

	/**
	 * Builds a pending edit record without touching the store. Committing is done
	 * separately so a failed write never leaves a fictitious record behind.
	 */
	private buildEdit(
		relPath: string,
		uri: vscode.Uri,
		originalContent: string,
		proposedContent: string,
		created = false,
	): PendingFileEdit {
		const existing = this.edits.get(relPath);
		const counts = countLineChanges(existing?.originalContent ?? originalContent, proposedContent);
		return {
			relPath,
			uri,
			originalContent: existing?.originalContent ?? originalContent,
			proposedContent,
			addedLines: counts.addedLines,
			removedLines: counts.removedLines,
			created: existing?.created ?? created,
		};
	}

	/** Restores the record that was in the store before a failed apply. */
	private restoreEdit(relPath: string, previous: PendingFileEdit | undefined): void {
		if (previous) {
			this.edits.set(relPath, previous);
		} else {
			this.edits.delete(relPath);
		}
	}

	async applyWithTracking(
		uri: vscode.Uri,
		relPath: string,
		newContent: string,
	): Promise<PendingFileEdit | undefined> {
		const document = await vscode.workspace.openTextDocument(uri);
		if (document.isDirty) {
			throw Object.assign(
				new Error("File has unsaved changes in the editor. Please save it before applying edits."),
				{ reason: "dirty" as const },
			);
		}
		const currentText = document.getText();
		const existing = this.edits.get(relPath);
		if (currentText === newContent) {
			return existing;
		}
		// The record is committed only after the content is actually written.
		const edit = this.buildEdit(relPath, uri, existing?.originalContent ?? currentText, newContent);
		const workspaceEdit = new vscode.WorkspaceEdit();
		workspaceEdit.replace(
			uri,
			new vscode.Range(document.positionAt(0), document.positionAt(currentText.length)),
			newContent,
		);
		const applied = await vscode.workspace.applyEdit(workspaceEdit);
		if (!applied) {
			this.restoreEdit(relPath, existing);
			throw new Error(`Could not apply edit to ${relPath}.`);
		}
		const saved = await document.save();
		if (!saved) {
			await this.rollbackUnsavedEdit(document, currentText);
			// Whatever happened during the rollback, the store must not keep a
			// proposal that is not reflected on disk.
			this.restoreEdit(relPath, existing);
			throw Object.assign(new Error(`Could not save edit to ${relPath}.`), {
				reason: "dirty" as const,
			});
		}
		this.edits.set(relPath, edit);
		return edit;
	}

	/** Best-effort attempt to bring the buffer back to `originalText`. */
	private async rollbackUnsavedEdit(
		document: vscode.TextDocument,
		originalText: string,
	): Promise<boolean> {
		try {
			const rollbackEdit = new vscode.WorkspaceEdit();
			rollbackEdit.replace(
				document.uri,
				new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
				originalText,
			);
			const rolledBack = await vscode.workspace.applyEdit(rollbackEdit);
			if (!rolledBack) {
				return false;
			}
			return await document.save();
		} catch {
			return false;
		}
	}

	discard(relPath: string): void {
		this.edits.delete(relPath);
	}

	clear(): void {
		this.edits.clear();
	}

	async keep(relPath?: string): Promise<boolean> {
		if (relPath) {
			const edit = this.edits.get(relPath);
			if (!edit) {
				return true;
			}
			const document = vscode.workspace.textDocuments.find(
				(doc) => doc.uri.toString() === edit.uri.toString(),
			);
			if (document?.isDirty) {
				const saved = await document.save();
				if (!saved) {
					return false;
				}
			}
			this.discard(relPath);
			return true;
		}

		let allSaved = true;
		for (const edit of this.getAll()) {
			const document = vscode.workspace.textDocuments.find(
				(doc) => doc.uri.toString() === edit.uri.toString(),
			);
			if (document?.isDirty) {
				const saved = await document.save();
				if (!saved) {
					allSaved = false;
					continue;
				}
			}
			this.discard(edit.relPath);
		}
		return allSaved;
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
			if (edit.created) {
				return await this.revertCreatedEdit(edit);
			}
			const document = await vscode.workspace.openTextDocument(edit.uri);
			let matchesProposedContent = document.getText() === edit.proposedContent;
			if (!document.isDirty) {
				const diskBytes = await vscode.workspace.fs.readFile(edit.uri);
				matchesProposedContent = Buffer.from(diskBytes).toString("utf8") === edit.proposedContent;
			}
			if (!matchesProposedContent) {
				return false;
			}
			const workspaceEdit = new vscode.WorkspaceEdit();
			workspaceEdit.replace(
				edit.uri,
				new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
				edit.originalContent,
			);
			const applied = await vscode.workspace.applyEdit(workspaceEdit);
			if (!applied) {
				return false;
			}
			if (!document.isDirty) {
				return true;
			}
			return await document.save();
		} catch {
			return false;
		}
	}

	/**
	 * A file created by the agent is removed only while it still holds exactly
	 * the proposed content. Without the check, anything the user or a formatter
	 * wrote into the new file after creation was deleted without warning.
	 */
	private async revertCreatedEdit(edit: PendingFileEdit): Promise<boolean> {
		try {
			const diskText = await this.readDiskText(edit.uri);
			if (diskText === undefined) {
				// The file is already gone: nothing to undo.
				return true;
			}
			const openDocument = vscode.workspace.textDocuments?.find(
				(document) => document.uri.toString() === edit.uri.toString(),
			);
			if (openDocument?.isDirty && openDocument.getText() !== edit.proposedContent) {
				return false;
			}
			if (diskText !== edit.proposedContent) {
				return false;
			}
			// useTrash keeps an accidental delete recoverable from the OS trash.
			await vscode.workspace.fs.delete(edit.uri, { useTrash: true, recursive: false });
			return true;
		} catch {
			return false;
		}
	}

	private async readDiskText(uri: vscode.Uri): Promise<string | undefined> {
		try {
			const diskBytes = await vscode.workspace.fs.readFile(uri);
			return Buffer.from(diskBytes).toString("utf8");
		} catch {
			return undefined;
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
