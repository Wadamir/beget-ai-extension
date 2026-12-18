import * as dotenv from "dotenv";
import * as path from "path";
import * as vscode from "vscode";
import {
	getApiKey as getStoredApiKey,
	getApiUrl,
	getMaxTokens,
	getModel,
	getTimeoutSeconds,
} from "./settings";

export interface EnvironmentConfig {
	apiKey: string;
	apiUrl: string;
	model: string;
	maxTokens: number;
	timeoutSeconds: number;
}

export async function loadEnvironment(
	context: vscode.ExtensionContext,
): Promise<EnvironmentConfig | undefined> {
	dotenv.config({ path: path.join(context.extensionPath, ".env") });

	const apiKey = (await getStoredApiKey(context))?.trim() || process.env.BEGET_AI_API_KEY?.trim();
	if (!apiKey) {
		return undefined;
	}

	const apiUrl = getApiUrl().trim() || process.env.BEGET_AI_API_URL?.trim();
	const model = getModel().trim() || process.env.BEGET_AI_MODEL?.trim();
	const maxTokens = getMaxTokens() || Number(process.env.BEGET_AI_MAX_TOKENS ?? "2000");
	const timeoutSeconds =
		getTimeoutSeconds() || Number(process.env.BEGET_AI_TIMEOUT_SECONDS ?? "300");

	if (!apiUrl) {
		throw new Error("BEGET_AI_API_URL is not set.");
	}
	if (!model) {
		throw new Error("BEGET_AI_MODEL is not set.");
	}
	if (!Number.isInteger(maxTokens) || maxTokens < 1) {
		throw new Error("begetAi.maxTokens must be a positive integer.");
	}
	if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) {
		throw new Error("begetAi.timeoutSeconds must be an integer from 1 to 300.");
	}

	return { apiKey, apiUrl, model, maxTokens, timeoutSeconds };
}
