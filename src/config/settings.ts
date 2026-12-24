import * as vscode from "vscode";
import { migrateLegacyContextTokens, normalizeAgentIterations } from "../utils/chatPure";
import type { EditConfirmMode } from "../utils/pathPolicy";
import {
	DEFAULT_MAX_AGENT_ITERATIONS,
	DEFAULT_MAX_AGENT_READ_CHARS,
	DEFAULT_MAX_CHAT_HISTORY_CHARS,
	DEFAULT_MAX_CHAT_SESSIONS,
	DEFAULT_MAX_MESSAGE_CHARS,
	DEFAULT_MAX_MESSAGES_PER_SESSION,
	MAX_AGENT_READ_CHARS,
	MAX_AGENT_ITERATIONS_SETTING,
	MAX_MAX_CHAT_HISTORY_CHARS,
	MAX_MAX_MESSAGE_CHARS,
	MIN_AGENT_ITERATIONS,
	MIN_AGENT_READ_CHARS,
	MIN_MAX_CHAT_HISTORY_CHARS,
	MIN_MAX_MESSAGE_CHARS,
	DEFAULT_MAX_TOKENS,
	MIN_MAX_TOKENS,
	MAX_MAX_TOKENS,
	DEFAULT_MAX_CONTEXT_TOKENS,
	MIN_MAX_CONTEXT_TOKENS,
	MAX_MAX_CONTEXT_TOKENS,
	DEFAULT_TIMEOUT_SECONDS,
} from "./limits";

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
	"You are a senior software engineer. Give clear, concise answers and include code when useful.";

function getGlobalSetting<T>(section: string, fallback: T): T {
	const inspected = vscode.workspace.getConfiguration("begetAi").inspect<T>(section);
	if (inspected?.globalValue !== undefined) {
		return inspected.globalValue;
	}
	if (inspected?.defaultValue !== undefined) {
		return inspected.defaultValue;
	}
	return fallback;
}

export function getBaseSystemPrompt(): string {
	const globalValue = getGlobalSetting<string>("systemPrompt", BASE_SYSTEM_PROMPT).trim();
	return globalValue || BASE_SYSTEM_PROMPT;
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

export function getModel(_context?: vscode.ExtensionContext): string {
	return getGlobalSetting("model", "deepseek-v4.1-flash-1017").trim();
}

export function getMaxTokens(): number {
	const configured = getGlobalSetting("maxTokens", DEFAULT_MAX_TOKENS);
	return Number.isInteger(configured)
		? Math.min(MAX_MAX_TOKENS, Math.max(MIN_MAX_TOKENS, configured))
		: DEFAULT_MAX_TOKENS;
}

export function getMaxContextTokens(): number {
	const configuration = vscode.workspace.getConfiguration("begetAi");
	const contextTokensInspection = configuration.inspect<number>("maxContextTokens");
	const configuredTokens = contextTokensInspection?.globalValue;
	if (Number.isInteger(configuredTokens) && configuredTokens !== undefined) {
		return Math.min(MAX_MAX_CONTEXT_TOKENS, Math.max(MIN_MAX_CONTEXT_TOKENS, configuredTokens));
	}

	const legacyInspection = configuration.inspect<number>("maxContextChars");
	const legacyChars = legacyInspection?.globalValue;
	if (Number.isInteger(legacyChars) && legacyChars !== undefined) {
		return migrateLegacyContextTokens(legacyChars);
	}

	return getGlobalSetting("maxContextTokens", DEFAULT_MAX_CONTEXT_TOKENS);
}

export function getMaxAgentIterations(): number {
	const configured = getGlobalSetting("agent.maxIterations", DEFAULT_MAX_AGENT_ITERATIONS);
	return typeof configured === "number" && Number.isInteger(configured)
		? Math.min(MAX_AGENT_ITERATIONS_SETTING, Math.max(MIN_AGENT_ITERATIONS, configured))
		: DEFAULT_MAX_AGENT_ITERATIONS;
}

export function getMaxAgentReadChars(): number {
	const configured = getGlobalSetting("agent.maxReadChars", DEFAULT_MAX_AGENT_READ_CHARS);
	return Number.isInteger(configured)
		? Math.min(MAX_AGENT_READ_CHARS, Math.max(MIN_AGENT_READ_CHARS, configured))
		: DEFAULT_MAX_AGENT_READ_CHARS;
}

export function getMaxChatHistoryChars(): number {
	const configured = getGlobalSetting("maxChatHistoryChars", DEFAULT_MAX_CHAT_HISTORY_CHARS);
	return Number.isInteger(configured)
		? Math.min(MAX_MAX_CHAT_HISTORY_CHARS, Math.max(MIN_MAX_CHAT_HISTORY_CHARS, configured))
		: DEFAULT_MAX_CHAT_HISTORY_CHARS;
}

export function getMaxMessageChars(): number {
	const configured = getGlobalSetting("maxMessageChars", DEFAULT_MAX_MESSAGE_CHARS);
	return Number.isInteger(configured)
		? Math.min(MAX_MAX_MESSAGE_CHARS, Math.max(MIN_MAX_MESSAGE_CHARS, configured))
		: DEFAULT_MAX_MESSAGE_CHARS;
}

export function getMaxChatSessions(): number {
	const configured = getGlobalSetting("maxChatSessions", DEFAULT_MAX_CHAT_SESSIONS);
	return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_CHAT_SESSIONS;
}

export function getMaxMessagesPerSession(): number {
	const configured = getGlobalSetting("maxMessagesPerSession", DEFAULT_MAX_MESSAGES_PER_SESSION);
	return Number.isInteger(configured) && configured > 0
		? configured
		: DEFAULT_MAX_MESSAGES_PER_SESSION;
}

export function getAgentConfirmEdits(): EditConfirmMode {
	const configured = getGlobalSetting<EditConfirmMode>("agent.confirmEdits", "protected");
	return configured === "never" || configured === "always" ? configured : "protected";
}

export async function setMaxAgentIterations(maxIterations: number): Promise<void> {
	const clamped = normalizeAgentIterations(maxIterations);
	await updateGlobalSetting("agent.maxIterations", clamped);
}

export function getReasoningEffort(_context?: vscode.ExtensionContext): ReasoningEffort {
	const configured = getGlobalSetting("reasoningEffort", "auto");
	return (REASONING_EFFORTS as readonly string[]).includes(configured)
		? (configured as ReasoningEffort)
		: "auto";
}

export async function setReasoningEffort(
	effort: ReasoningEffort,
	_context?: vscode.ExtensionContext,
): Promise<void> {
	await updateGlobalSetting("reasoningEffort", effort);
}

export async function setMaxTokens(maxTokens: number): Promise<void> {
	await updateGlobalSetting("maxTokens", maxTokens);
}

export async function setMaxContextTokens(maxContextTokens: number): Promise<void> {
	const configuration = vscode.workspace.getConfiguration("begetAi");
	const isNewSettingRegistered = configuration.inspect<number>("maxContextTokens") !== undefined;

	if (isNewSettingRegistered) {
		await updateGlobalSetting("maxContextTokens", maxContextTokens);
		return;
	}

	await updateGlobalSetting("maxContextChars", maxContextTokens * 4);
}

export function getTimeoutSeconds(): number {
	return vscode.workspace
		.getConfiguration("begetAi")
		.get<number>("timeoutSeconds", DEFAULT_TIMEOUT_SECONDS);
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
	_context?: vscode.ExtensionContext,
): Promise<void> {
	await updateGlobalSetting("model", modelCode);
}

async function updateGlobalSetting<T>(key: string, value: T): Promise<void> {
	await vscode.workspace
		.getConfiguration("begetAi")
		.update(key, value, vscode.ConfigurationTarget.Global);
}
