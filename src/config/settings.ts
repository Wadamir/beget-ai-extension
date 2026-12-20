import * as vscode from "vscode";

export interface ModelDefinition {
	name: string;
	code: string;
	inputPrice?: number;
	outputPrice?: number;
	cachedInputPrice?: number;
}

export const REASONING_EFFORTS = ["auto", "low", "medium", "high"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const API_KEY_SECRET = "begetAi.apiKey";

export const BASE_SYSTEM_PROMPT =
	"You are a senior software engineer. Give clear, concise answers and include code when useful. When asked to modify or fix code, return the complete updated code block without placeholders or omitted lines.";

export function getBaseSystemPrompt(): string {
	const configuration = vscode.workspace.getConfiguration("begetAi");
	const inspected = configuration.inspect<string>("systemPrompt");
	const applicationValue = inspected?.globalValue?.trim();
	return applicationValue || BASE_SYSTEM_PROMPT;
}

export function getSystemPrompt(baseInstruction: string): string {
	const uiLang = vscode.env.language || "en";
	const langRule = uiLang.toLowerCase().startsWith("ru")
		? "Always respond in Russian, even if the code or comments are in English."
		: `Always respond in the user's VS Code interface language (locale: ${uiLang}), even if the code is in English.`;

	return `${baseInstruction} ${langRule}`;
}

export function getApiUrl(): string {
	const configuration = vscode.workspace.getConfiguration("begetAi");
	const inspected = configuration.inspect<string>("apiUrl");
	return inspected?.globalValue?.trim() || "https://api-llm.beget.com/v1";
}

export function getModel(context?: vscode.ExtensionContext): string {
	return (
		vscode.workspace.getConfiguration("begetAi").get<string>("model")?.trim() ||
		"deepseek-v4.1-flash-1017"
	);
}

export function getMaxTokens(): number {
	return vscode.workspace.getConfiguration("begetAi").get<number>("maxTokens", 2000);
}

export function getMaxContextChars(): number {
	const value = vscode.workspace
		.getConfiguration("begetAi")
		.get<number>("maxContextChars", 20_000);
	return Number.isInteger(value) ? Math.min(1_000_000, Math.max(1000, value)) : 20_000;
}

export function getReasoningEffort(context?: vscode.ExtensionContext): ReasoningEffort {
	const configured = vscode.workspace
		.getConfiguration("begetAi")
		.get<string>("reasoningEffort", "auto");
	return (REASONING_EFFORTS as readonly string[]).includes(configured)
		? (configured as ReasoningEffort)
		: "auto";
}

export async function setReasoningEffort(
	effort: ReasoningEffort,
	context?: vscode.ExtensionContext,
): Promise<void> {
	await updateGlobalSetting("reasoningEffort", effort);
}

export async function setMaxTokens(maxTokens: number): Promise<void> {
	await updateGlobalSetting("maxTokens", maxTokens);
}

export async function setMaxContextChars(maxContextChars: number): Promise<void> {
	await updateGlobalSetting("maxContextChars", maxContextChars);
}

export function getTimeoutSeconds(): number {
	return vscode.workspace.getConfiguration("begetAi").get<number>("timeoutSeconds", 300);
}

export function getModels(): ModelDefinition[] {
	const configuration = vscode.workspace.getConfiguration("begetAi");
	const inspected = configuration.inspect<ModelDefinition[]>("models");
	return (
		inspected?.globalValue ?? [{ name: "DeepSeek V4.1 Flash 1017", code: "deepseek-v4.1-flash-1017" }]
	);
}

export async function saveModels(models: ModelDefinition[]): Promise<void> {
	await updateGlobalSetting("models", models);
}

export async function getApiKey(context: vscode.ExtensionContext): Promise<string | undefined> {
	return (await context.secrets.get(API_KEY_SECRET))?.trim();
}

export async function setApiKey(context: vscode.ExtensionContext): Promise<boolean> {
	const apiKey = await vscode.window.showInputBox({
		prompt: vscode.l10n.t("Enter your Beget AI API key"),
		password: true,
		ignoreFocusOut: true,
	});
	if (apiKey === undefined) {
		return false;
	}
	const trimmed = apiKey.trim();
	if (!trimmed) {
		void vscode.window.showWarningMessage(vscode.l10n.t("API key cannot be empty."));
		return false;
	}
	await context.secrets.store(API_KEY_SECRET, trimmed);
	void vscode.window.showInformationMessage(vscode.l10n.t("Beget AI API key saved securely."));
	return true;
}

export async function setActiveModel(
	modelCode: string,
	context?: vscode.ExtensionContext,
): Promise<void> {
	await updateGlobalSetting("model", modelCode);
}

async function updateGlobalSetting<T>(key: string, value: T): Promise<void> {
	await vscode.workspace
		.getConfiguration("begetAi")
		.update(key, value, vscode.ConfigurationTarget.Global);
}
