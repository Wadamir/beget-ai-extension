import * as vscode from "vscode";
import {
	getApiKey,
	getApiUrl,
	getMaxTokens,
	getModel,
	getReasoningEffort,
	getTimeoutSeconds,
	ReasoningEffort,
} from "./settings";

export interface EnvironmentConfig {
	apiKey: string;
	apiUrl: string;
	model: string;
	maxTokens: number;
	timeoutSeconds: number;
	reasoningEffort: ReasoningEffort;
}

export async function loadEnvironment(
	context: vscode.ExtensionContext,
): Promise<EnvironmentConfig | undefined> {
	const apiKey = await getApiKey(context);
	if (!apiKey) {
		return undefined;
	}

	const apiUrl = getApiUrl();
	const model = getModel(context);
	const maxTokens = getMaxTokens();
	const timeoutSeconds = getTimeoutSeconds();
	const reasoningEffort = getReasoningEffort(context);

	if (!apiUrl) {
		throw new Error("begetAi.apiUrl is not set.");
	}
	let apiUrlParsed: URL;
	try {
		apiUrlParsed = new URL(apiUrl);
	} catch {
		throw new Error("begetAi.apiUrl must be a valid absolute URL.");
	}
	if (apiUrlParsed.protocol !== "https:" || apiUrlParsed.username || apiUrlParsed.password) {
		throw new Error("begetAi.apiUrl must use HTTPS and must not contain credentials.");
	}
	if (!model) {
		throw new Error("begetAi.model is not set.");
	}
	if (!Number.isInteger(maxTokens) || maxTokens < 1) {
		throw new Error("begetAi.maxTokens must be a positive integer.");
	}
	if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) {
		throw new Error("begetAi.timeoutSeconds must be an integer from 1 to 300.");
	}

	return { apiKey, apiUrl, model, maxTokens, timeoutSeconds, reasoningEffort };
}
