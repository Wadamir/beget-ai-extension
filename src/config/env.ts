import * as vscode from "vscode";
import {
	getApiKey,
	getApiUrl,
	getMaxTokens,
	getModel,
	getModels,
	getReasoningEffort,
	getTimeoutSeconds,
	ReasoningEffort,
} from "./settings";
import { MAX_MAX_TOKENS, MAX_TIMEOUT_SECONDS, MIN_MAX_TOKENS, MIN_TIMEOUT_SECONDS } from "./limits";

export interface EnvironmentConfig {
	apiKey: string;
	apiUrl: string;
	model: string;
	maxTokens: number;
	timeoutSeconds: number;
	reasoningEffort: ReasoningEffort;
	inputPrice?: number;
	outputPrice?: number;
	cachedInputPrice?: number;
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
	const modelMeta = getModels().find((item) => item.code === model);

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
	if (!Number.isInteger(maxTokens) || maxTokens < MIN_MAX_TOKENS || maxTokens > MAX_MAX_TOKENS) {
		throw new Error(
			`begetAi.maxTokens must be an integer from ${MIN_MAX_TOKENS} to ${MAX_MAX_TOKENS}.`,
		);
	}
	if (
		!Number.isInteger(timeoutSeconds) ||
		timeoutSeconds < MIN_TIMEOUT_SECONDS ||
		timeoutSeconds > MAX_TIMEOUT_SECONDS
	) {
		throw new Error(
			`begetAi.timeoutSeconds must be an integer from ${MIN_TIMEOUT_SECONDS} to ${MAX_TIMEOUT_SECONDS}.`,
		);
	}

	return {
		apiKey,
		apiUrl,
		model,
		maxTokens,
		timeoutSeconds,
		reasoningEffort,
		inputPrice: modelMeta?.inputPrice,
		outputPrice: modelMeta?.outputPrice,
		cachedInputPrice: modelMeta?.cachedInputPrice,
	};
}
