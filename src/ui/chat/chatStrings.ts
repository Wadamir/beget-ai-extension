import * as vscode from "vscode";

/**
 * Single source of truth for chat strings that are shown from several places.
 *
 * Keeping them in one module prevents the same localization string from drifting
 * apart between the message handlers and the slash-command handlers.
 */
export const chatStrings = {
	couldNotSaveAll(): string {
		return vscode.l10n.t(
			"Could not save one or more pending edits. They remain in the Keep or Revert panel.",
		);
	},
	couldNotSave(relPath: string): string {
		return vscode.l10n.t("Could not save {0}. It remains in the Keep or Revert panel.", relPath);
	},
	couldNotRevert(relPath: string): string {
		return vscode.l10n.t(
			"Could not revert {0}. The file was changed or formatted after the agent edit. You can accept it with Save (Keep).",
			relPath,
		);
	},
	couldNotRevertAny(): string {
		return vscode.l10n.t(
			"Could not revert one or more pending edits. Files were changed or formatted after the agent edits. You can accept them with Save (Keep).",
		);
	},
} as const;
