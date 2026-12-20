import * as vscode from "vscode";
import { EnvironmentConfig, loadEnvironment } from "./env";
import { setApiKey } from "./settings";

export async function ensureConfig(
	context: vscode.ExtensionContext,
): Promise<EnvironmentConfig | undefined> {
	const config = await loadEnvironment(context);
	if (config) {
		return config;
	}

	const setApiKeyLabel = vscode.l10n.t("Set API key");
	const choice = await vscode.window.showWarningMessage(
		vscode.l10n.t("Beget AI API key is not configured."),
		setApiKeyLabel,
	);
	if (choice !== setApiKeyLabel || !(await setApiKey(context))) {
		return undefined;
	}
	return loadEnvironment(context);
}
