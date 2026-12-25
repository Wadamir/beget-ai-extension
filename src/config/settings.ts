import * as vscode from "vscode";
import { migrateLegacyContextTokens, normalizeAgentIterations } from "../utils/chatPure";
import type { EditConfirmMode } from "../utils/pathPolicy";
import {
	DEFAULT_MODEL_CODE,
	hasWorkspaceScopedOverride,
	normalizeModelDefinitions,
	pickExplicitSettingValue,
	pickSettingValue,
	pickUserSettingValue,
	type ModelDefinition,
} from "./settingsPure";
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

export type { ModelDefinition } from "./settingsPure";

export const REASONING_EFFORTS = ["auto", "low", "medium", "high"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const API_KEY_SECRET = "begetAi.apiKey";

export const BASE_SYSTEM_PROMPT =
	"You are a senior software engineer. Give clear, concise answers and include code when useful.";

/**
 * Resolves a setting through the shared precedence chain: workspace folder,
 * workspace, global (including language overrides) and finally the contributed
 * default from package.json. Falls back to `fallback` only when the property
 * contributes no default at all.
 */
function getSetting<T>(section: string, fallback: T): T {
	const inspected = vscode.workspace.getConfiguration("begetAi").inspect<T>(section);
	const resolved = pickSettingValue(inspected);
	return resolved === undefined ? fallback : resolved;
}

/** Same as getSetting but ignores the contributed default (migration checks). */
function getExplicitSetting<T>(section: string): T | undefined {
	return pickExplicitSettingValue(vscode.workspace.getConfiguration("begetAi").inspect<T>(section));
}

/**
 * Settings that must never be influenced by the opened workspace. They are read
 * from the Global level only, so a repository cannot redirect the API endpoint
 * (and the API key sent to it) or silently replace the system instruction.
 * `package.json` additionally declares `scope: application` for both, but the
 * resolution below stays safe even if that declaration is ever dropped.
 */
const warnedUserOnlySettings = new Set<string>();

function getUserOnlySetting<T>(section: string, fallback: T): T {
	const inspected = vscode.workspace.getConfiguration("begetAi").inspect<T>(section);
	const resolved = pickUserSettingValue(inspected);
	if (resolved === undefined && hasWorkspaceScopedOverride(inspected)) {
		warnWorkspaceOverrideIgnored(section);
	}
	return resolved === undefined ? fallback : resolved;
}

function warnWorkspaceOverrideIgnored(section: string): void {
	if (warnedUserOnlySettings.has(section)) {
		return;
	}
	warnedUserOnlySettings.add(section);
	void vscode.window.showWarningMessage(
		vscode.l10n.t(
			"The workspace value of {0} was ignored for security reasons. Configure it in your user settings instead.",
			`begetAi.${section}`,
		),
	);
}

export function getBaseSystemPrompt(): string {
	const configured = getUserOnlySetting<string>("systemPrompt", BASE_SYSTEM_PROMPT).trim();
	return configured || BASE_SYSTEM_PROMPT;
}

export function getSystemPrompt(baseInstruction: string): string {
	const uiLang = vscode.env.language || "en";
	const langRule = uiLang.toLowerCase().startsWith("ru")
		? "Always respond in Russian, even if the code or comments are in English."
		: `Always respond in the user's VS Code interface language (locale: ${uiLang}), even if the code is in English.`;

	return `${baseInstruction} ${langRule}`;
}

export function getApiUrl(): string {
	const configured = getUserOnlySetting<string>("apiUrl", "https://api-llm.beget.com/v1").trim();
	return configured || "https://api-llm.beget.com/v1";
}

export function getModel(_context?: vscode.ExtensionContext): string {
	return getSetting("model", DEFAULT_MODEL_CODE).trim();
}

export function getMaxTokens(): number {
	const configured = getSetting("maxTokens", DEFAULT_MAX_TOKENS);
	return Number.isInteger(configured)
		? Math.min(MAX_MAX_TOKENS, Math.max(MIN_MAX_TOKENS, configured))
		: DEFAULT_MAX_TOKENS;
}

function clampContextTokens(value: number): number {
	return Math.min(MAX_MAX_CONTEXT_TOKENS, Math.max(MIN_MAX_CONTEXT_TOKENS, value));
}

export function getMaxContextTokens(): number {
	const configuredTokens = getExplicitSetting<number>("maxContextTokens");
	if (typeof configuredTokens === "number" && Number.isInteger(configuredTokens)) {
		return clampContextTokens(configuredTokens);
	}

	// Legacy migration: any explicitly configured `maxContextChars` (global,
	// workspace or folder level) still wins over the contributed default.
	const legacyChars = getExplicitSetting<number>("maxContextChars");
	if (typeof legacyChars === "number" && Number.isInteger(legacyChars)) {
		return migrateLegacyContextTokens(legacyChars);
	}

	return clampContextTokens(getSetting("maxContextTokens", DEFAULT_MAX_CONTEXT_TOKENS));
}

export function getMaxAgentIterations(): number {
	const configured = getSetting("agent.maxIterations", DEFAULT_MAX_AGENT_ITERATIONS);
	return typeof configured === "number" && Number.isInteger(configured)
		? Math.min(MAX_AGENT_ITERATIONS_SETTING, Math.max(MIN_AGENT_ITERATIONS, configured))
		: DEFAULT_MAX_AGENT_ITERATIONS;
}

export function getMaxAgentReadChars(): number {
	const configured = getSetting("agent.maxReadChars", DEFAULT_MAX_AGENT_READ_CHARS);
	return Number.isInteger(configured)
		? Math.min(MAX_AGENT_READ_CHARS, Math.max(MIN_AGENT_READ_CHARS, configured))
		: DEFAULT_MAX_AGENT_READ_CHARS;
}

export function getMaxChatHistoryChars(): number {
	const configured = getSetting("maxChatHistoryChars", DEFAULT_MAX_CHAT_HISTORY_CHARS);
	return Number.isInteger(configured)
		? Math.min(MAX_MAX_CHAT_HISTORY_CHARS, Math.max(MIN_MAX_CHAT_HISTORY_CHARS, configured))
		: DEFAULT_MAX_CHAT_HISTORY_CHARS;
}

export function getMaxMessageChars(): number {
	const configured = getSetting("maxMessageChars", DEFAULT_MAX_MESSAGE_CHARS);
	return Number.isInteger(configured)
		? Math.min(MAX_MAX_MESSAGE_CHARS, Math.max(MIN_MAX_MESSAGE_CHARS, configured))
		: DEFAULT_MAX_MESSAGE_CHARS;
}

export function getMaxChatSessions(): number {
	const configured = getSetting("maxChatSessions", DEFAULT_MAX_CHAT_SESSIONS);
	return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_CHAT_SESSIONS;
}

export function getMaxMessagesPerSession(): number {
	const configured = getSetting("maxMessagesPerSession", DEFAULT_MAX_MESSAGES_PER_SESSION);
	return Number.isInteger(configured) && configured > 0
		? configured
		: DEFAULT_MAX_MESSAGES_PER_SESSION;
}

export function getAgentConfirmEdits(): EditConfirmMode {
	const configured = getSetting<EditConfirmMode>("agent.confirmEdits", "protected");
	return configured === "never" || configured === "always" ? configured : "protected";
}

export async function setMaxAgentIterations(maxIterations: number): Promise<void> {
	const clamped = normalizeAgentIterations(maxIterations);
	await updateGlobalSetting("agent.maxIterations", clamped);
}

export function getReasoningEffort(_context?: vscode.ExtensionContext): ReasoningEffort {
	const configured = getSetting("reasoningEffort", "auto");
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

	// Older builds contributed only the char-based setting, so the value is
	// written back in characters. Writes always target the Global level.
	await updateGlobalSetting("maxContextChars", maxContextTokens * 4);
}

export function getTimeoutSeconds(): number {
	return getSetting<number>("timeoutSeconds", DEFAULT_TIMEOUT_SECONDS);
}

export function getModels(): ModelDefinition[] {
	const inspected = vscode.workspace
		.getConfiguration("begetAi")
		.inspect<ModelDefinition[]>("models");
	return normalizeModelDefinitions(pickSettingValue(inspected));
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
