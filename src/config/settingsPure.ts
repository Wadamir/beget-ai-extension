/**
 * Pure helpers behind `config/settings.ts`.
 *
 * The module must stay free of `vscode` imports (unit tested in
 * src/test/settingsPure.test.ts): settings.ts only forwards the result of
 * `WorkspaceConfiguration.inspect` and applies the value returned here.
 */

export interface ModelDefinition {
	name: string;
	code: string;
	inputPrice?: number;
	outputPrice?: number;
	cachedInputPrice?: number;
}

/**
 * Last-resort model list used when neither the workspace/global value nor the
 * contributed default in package.json yields a usable entry.
 */
export const FALLBACK_MODELS: readonly ModelDefinition[] = [
	{ name: "DeepSeek V4.1 Flash 1017", code: "deepseek-v4.1-flash-1017" },
];

export const DEFAULT_MODEL_CODE = FALLBACK_MODELS[0].code;

/**
 * Structural subset of the object returned by `WorkspaceConfiguration.inspect`,
 * so the resolution order stays testable without a VS Code host.
 */
export interface ConfigurationInspection<T> {
	readonly defaultValue?: T;
	readonly globalValue?: T;
	readonly workspaceValue?: T;
	readonly workspaceFolderValue?: T;
	readonly globalLanguageValue?: T;
	readonly workspaceLanguageValue?: T;
	readonly workspaceFolderLanguageValue?: T;
}

// Most specific first, mirroring the precedence VS Code applies in `get()`.
const EXPLICIT_VALUE_KEYS = [
	"workspaceFolderLanguageValue",
	"workspaceFolderValue",
	"workspaceLanguageValue",
	"workspaceValue",
	"globalLanguageValue",
	"globalValue",
] as const;

/**
 * Returns the explicitly configured value at any level (folder, workspace,
 * global, including language overrides), ignoring the contributed default.
 * Needed where the default must not mask a legacy/migration decision.
 */
export function pickExplicitSettingValue<T>(
	inspection: ConfigurationInspection<T> | undefined,
): T | undefined {
	if (!inspection) {
		return undefined;
	}
	for (const key of EXPLICIT_VALUE_KEYS) {
		const value = inspection[key];
		if (value !== undefined) {
			return value;
		}
	}
	return undefined;
}

/** Explicit value first, then the contributed default from package.json. */
export function pickSettingValue<T>(
	inspection: ConfigurationInspection<T> | undefined,
): T | undefined {
	return pickExplicitSettingValue(inspection) ?? inspection?.defaultValue;
}

/**
 * Keys that can only originate from the user's own profile: global settings
 * (optionally language-scoped). Workspace and workspace-folder values are
 * deliberately reachable from a cloned repository, so they are never read for
 * the settings handled here.
 */
const USER_SCOPE_VALUE_KEYS = ["globalLanguageValue", "globalValue"] as const;

/**
 * Returns the explicitly configured value from the Global level only, ignoring
 * workspace, workspace-folder and language-override values that a repository
 * could ship. Used for settings whose value must not be controllable by the
 * opened workspace (`begetAi.apiUrl`, `begetAi.systemPrompt`): a malicious
 * repository would otherwise be able to redirect requests (and the API key
 * sent with them) to a third-party endpoint.
 */
export function pickUserSettingValue<T>(
	inspection: ConfigurationInspection<T> | undefined,
): T | undefined {
	if (!inspection) {
		return undefined;
	}
	for (const key of USER_SCOPE_VALUE_KEYS) {
		const value = inspection[key];
		if (value !== undefined) {
			return value;
		}
	}
	return undefined;
}

/**
 * True when the workspace or workspace folder overrides the setting while the
 * user-level resolution ignores it. Lets the caller warn about an ignored value
 * instead of silently dropping it.
 */
export function hasWorkspaceScopedOverride<T>(
	inspection: ConfigurationInspection<T> | undefined,
): boolean {
	if (!inspection) {
		return false;
	}
	return (
		inspection.workspaceFolderValue !== undefined ||
		inspection.workspaceValue !== undefined ||
		inspection.workspaceFolderLanguageValue !== undefined ||
		inspection.workspaceLanguageValue !== undefined
	);
}

function toFinitePrice(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Normalizes the `begetAi.models` setting: drops malformed entries, trims
 * text, removes duplicate codes and falls back to FALLBACK_MODELS when nothing
 * usable is left.
 */
export function normalizeModelDefinitions(
	value: unknown,
	fallback: readonly ModelDefinition[] = FALLBACK_MODELS,
): ModelDefinition[] {
	const entries = Array.isArray(value) ? value : [];
	const seenCodes = new Set<string>();
	const models: ModelDefinition[] = [];

	for (const entry of entries) {
		if (!entry || typeof entry !== "object") {
			continue;
		}
		const record = entry as Record<string, unknown>;
		const name = typeof record.name === "string" ? record.name.trim() : "";
		const code = typeof record.code === "string" ? record.code.trim() : "";
		if (!name || !code || seenCodes.has(code)) {
			continue;
		}
		seenCodes.add(code);

		const model: ModelDefinition = { name, code };
		const inputPrice = toFinitePrice(record.inputPrice);
		const outputPrice = toFinitePrice(record.outputPrice);
		const cachedInputPrice = toFinitePrice(record.cachedInputPrice);
		if (inputPrice !== undefined) {
			model.inputPrice = inputPrice;
		}
		if (outputPrice !== undefined) {
			model.outputPrice = outputPrice;
		}
		if (cachedInputPrice !== undefined) {
			model.cachedInputPrice = cachedInputPrice;
		}
		models.push(model);
	}

	if (models.length > 0) {
		return models;
	}
	return fallback.map((model) => ({ ...model }));
}
