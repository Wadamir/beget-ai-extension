import * as vscode from "vscode";
import type { EditTarget } from "../diffPreview";
import {
	formatEditorContext,
	type EditorContextBlockReason,
	type EditorContextUpdate,
	resolveEditorContextTarget,
} from "../../utils/chatContextPure";

export class EditorContextTracker {
	private lastTarget?: EditTarget;
	private lastTextTarget?: EditTarget;
	private readonly blockedActiveEditorUris = new Map<string, EditorContextBlockReason>();

	getLastTarget(): EditTarget | undefined {
		if (this.lastTarget && !this.lastTarget.document.isClosed) {
			return this.lastTarget;
		}
		this.lastTarget = undefined;
		return undefined;
	}

	setLastTarget(target: EditTarget | undefined): void {
		this.lastTarget = target;
	}

	clearTargets(): void {
		this.lastTarget = undefined;
		this.lastTextTarget = undefined;
	}

	getLastTextTarget(): EditTarget | undefined {
		if (this.lastTextTarget && !this.lastTextTarget.document.isClosed) {
			return this.lastTextTarget;
		}
		this.lastTextTarget = undefined;
		return undefined;
	}

	resolveSendTarget(): EditTarget | undefined {
		const editor = vscode.window.activeTextEditor;
		const activeTarget =
			editor && editor.document.uri.scheme === "file"
				? {
						document: editor.document,
						selection: editor.selection,
						documentVersion: editor.document.version,
					}
				: undefined;
		const resolved = resolveEditorContextTarget(
			editor?.document.uri.scheme,
			activeTarget,
			this.getLastTextTarget(),
		);
		this.lastTextTarget = resolved.lastTarget;
		return resolved.target;
	}

	isTargetBlocked(target: vscode.TextEditor | EditTarget | undefined): boolean {
		return Boolean(target && this.blockedActiveEditorUris.has(target.document.uri.toString()));
	}

	markBlocked(uri: string, reason: EditorContextBlockReason): void {
		this.blockedActiveEditorUris.set(uri, reason);
	}

	getBlockedReason(uri: string): EditorContextBlockReason | undefined {
		return this.blockedActiveEditorUris.get(uri);
	}

	unmarkBlocked(uri: string): void {
		this.blockedActiveEditorUris.delete(uri);
	}

	clearBlocked(): void {
		this.blockedActiveEditorUris.clear();
	}

	getContextUpdate(): EditorContextUpdate {
		const target = this.resolveSendTarget();
		if (!target) {
			return { label: "", selected: false };
		}
		const relPath = vscode.workspace.asRelativePath(target.document.uri, false);
		const selected = !this.isTargetBlocked(target);
		const sel = target.selection;
		if (sel.isEmpty) {
			return { ...formatEditorContext(relPath), selected };
		}
		const from = sel.start.line + 1;
		const to = sel.end.line + 1;
		return { ...formatEditorContext(relPath, from, to), selected };
	}
}
