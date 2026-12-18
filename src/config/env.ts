import * as dotenv from "dotenv";
import * as path from "path";
import * as vscode from "vscode";

export interface EnvironmentConfig {
	apiKey: string;
	apiUrl: string;
	model: string;
	maxTokens: number;
	timeoutSeconds: number;
}

export const API_KEY_SECRET = "begetAi.apiKey";

export async function loadEnvironment(
	context: vscode.ExtensionContext,
): Promise<EnvironmentConfig | undefined> {
	dotenv.config({ path: path.join(context.extensionPath, ".env") });

	const settings = vscode.workspace.getConfiguration("begetAi");
	const apiKey =
		(await context.secrets.get(API_KEY_SECRET))?.trim() || process.env.BEGET_AI_API_KEY?.trim();
	const apiUrl =
		settings.get<string>("apiUrl")?.trim() ||
		process.env.BEGET_AI_API_URL?.trim() ||
		"https://api-llm.beget.com/v1";
	const model =
		settings.get<string>("model")?.trim() ||
		process.env.BEGET_AI_MODEL?.trim() ||
		"deepseek-v4.1-flash-1017";
	const maxTokens =
		settings.get<number>("maxTokens") ?? Number(process.env.BEGET_AI_MAX_TOKENS ?? "2000");
	const timeoutSeconds =
		settings.get<number>("timeoutSeconds") ?? Number(process.env.BEGET_AI_TIMEOUT_SECONDS ?? "300");
	if (!apiKey) {
		return undefined;
	}
	if (!apiUrl) {
		throw new Error("BEGET_AI_API_URL is not set.");
	}
	if (!model) {
		throw new Error("BEGET_AI_MODEL is not set.");
	}
	if (!Number.isInteger(maxTokens) || maxTokens < 1) {
		throw new Error("BEGET_AI_MAX_TOKENS must be a positive integer.");
	}
	if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) {
		throw new Error("begetAi.timeoutSeconds must be an integer from 1 to 300.");
	}

	return { apiKey, apiUrl, model, maxTokens, timeoutSeconds };
}

export async function setApiKey(context: vscode.ExtensionContext): Promise<boolean> {
	const apiKey = await vscode.window.showInputBox({
		prompt: "Enter your Beget AI API key",
		password: true,
		ignoreFocusOut: true,
	});
	if (apiKey === undefined) {
		return false;
	}
	const trimmed = apiKey.trim();
	if (!trimmed) {
		void vscode.window.showWarningMessage("API key cannot be empty.");
		return false;
	}
	await context.secrets.store(API_KEY_SECRET, trimmed);
	void vscode.window.showInformationMessage("Beget AI API key saved securely.");
	return true;
}
