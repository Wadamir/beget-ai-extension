import * as vscode from "vscode";
import {
	getMaxTokens,
	getMaxContextTokens,
	getModel,
	getModels,
	ModelDefinition,
	saveModels,
	setActiveModel,
	setMaxTokens,
	setMaxContextTokens,
	getMaxAgentIterations,
	setMaxAgentIterations,
} from "../config/settings";
import { ensureConfig } from "../config/ensureConfig";
import { BegetAiService } from "../services/begetAi";
import { OutputChannel } from "../ui/output";
import {
	MAX_AGENT_ITERATIONS_SETTING,
	MIN_AGENT_ITERATIONS,
	MIN_MAX_CONTEXT_TOKENS,
	MAX_MAX_CONTEXT_TOKENS,
} from "../config/limits";

export async function runSetMaxResponseLength(output: OutputChannel): Promise<void> {
	const currentMaxTokens = getMaxTokens();
	const input = await vscode.window.showInputBox({
		prompt: vscode.l10n.t("Maximum response tokens"),
		value: String(currentMaxTokens),
		ignoreFocusOut: true,
		validateInput: (value) => {
			const parsed = Number(value.trim());
			return Number.isInteger(parsed) && parsed >= 1
				? undefined
				: vscode.l10n.t("Enter a positive integer.");
		},
	});
	if (input === undefined) {
		return;
	}

	const maxTokens = Number(input.trim());
	if (!Number.isInteger(maxTokens) || maxTokens < 1) {
		return;
	}

	await setMaxTokens(maxTokens);
	output.logInfo(`Maximum response tokens set to ${maxTokens}`);
	void vscode.window.showInformationMessage(
		vscode.l10n.t("Maximum response length set to {0} tokens.", maxTokens),
	);
}

export async function runSetMaxContextLength(output: OutputChannel): Promise<void> {
	const currentMaxContextTokens = getMaxContextTokens();
	const input = await vscode.window.showInputBox({
		prompt: vscode.l10n.t("Maximum context tokens"),
		value: String(currentMaxContextTokens),
		ignoreFocusOut: true,
		validateInput: (value) => {
			const parsed = Number(value.trim());
			return Number.isInteger(parsed) &&
				parsed >= MIN_MAX_CONTEXT_TOKENS &&
				parsed <= MAX_MAX_CONTEXT_TOKENS
				? undefined
				: vscode.l10n.t(
						"Enter an integer from {0} to {1}.",
						MIN_MAX_CONTEXT_TOKENS,
						MAX_MAX_CONTEXT_TOKENS,
					);
		},
	});
	if (input === undefined) {
		return;
	}

	const maxContextTokens = Number(input.trim());
	if (
		!Number.isInteger(maxContextTokens) ||
		maxContextTokens < MIN_MAX_CONTEXT_TOKENS ||
		maxContextTokens > MAX_MAX_CONTEXT_TOKENS
	) {
		return;
	}

	await setMaxContextTokens(maxContextTokens);
	output.logInfo(`Maximum context length set to ${maxContextTokens} tokens`);
	void vscode.window.showInformationMessage(
		vscode.l10n.t("Maximum context length set to {0} tokens.", maxContextTokens),
	);
}

export async function runSetMaxAgentIterations(output: OutputChannel): Promise<void> {
	const currentMaxIterations = getMaxAgentIterations();
	const input = await vscode.window.showInputBox({
		prompt: vscode.l10n.t("Maximum Agent iterations"),
		value: String(currentMaxIterations),
		ignoreFocusOut: true,
		validateInput: (value) => {
			const parsed = Number(value.trim());
			return Number.isInteger(parsed) &&
				parsed >= MIN_AGENT_ITERATIONS &&
				parsed <= MAX_AGENT_ITERATIONS_SETTING
				? undefined
				: vscode.l10n.t(
						"Enter an integer from {0} to {1}.",
						MIN_AGENT_ITERATIONS,
						MAX_AGENT_ITERATIONS_SETTING,
					);
		},
	});
	if (input === undefined) {
		return;
	}

	const maxIterations = Number(input.trim());
	if (
		!Number.isInteger(maxIterations) ||
		maxIterations < MIN_AGENT_ITERATIONS ||
		maxIterations > MAX_AGENT_ITERATIONS_SETTING
	) {
		return;
	}

	await setMaxAgentIterations(maxIterations);
	output.logInfo(`Maximum Agent iterations set to ${maxIterations}`);
	void vscode.window.showInformationMessage(
		vscode.l10n.t("Maximum Agent iterations set to {0}.", maxIterations),
	);
}

export async function runManageModels(
	context: vscode.ExtensionContext,
	output: OutputChannel,
	onUpdated: (models: ModelDefinition[], activeModel: string) => void,
): Promise<void> {
	const action = await vscode.window.showQuickPick(
		[
			{
				id: "sync",
				label: vscode.l10n.t("$(cloud-download) Load models from Beget"),
				description: vscode.l10n.t("Choose models to show in chat"),
			},
			{
				id: "edit",
				label: vscode.l10n.t("$(edit) Edit name and pricing"),
				description: vscode.l10n.t("Set a display name and price per 1M tokens"),
			},
			{
				id: "remove",
				label: vscode.l10n.t("$(trash) Remove model"),
				description: vscode.l10n.t("Remove a model from the chat selector"),
			},
			{
				id: "maxTokens",
				label: vscode.l10n.t("$(symbol-number) Maximum response length"),
				description: vscode.l10n.t("Set the maximum number of response tokens"),
			},
			{
				id: "maxContextTokens",
				label: vscode.l10n.t("$(symbol-number) Maximum context length"),
				description: vscode.l10n.t("Set the maximum number of context tokens"),
			},
			{
				id: "maxAgentIterations",
				label: vscode.l10n.t("$(symbol-number) Maximum Agent iterations"),
				description: vscode.l10n.t("Set the maximum number of Agent model/tool turns"),
			},
		],
		{ placeHolder: vscode.l10n.t("Manage Beget AI settings") },
	);

	if (!action) {
		return;
	}

	const currentModels = getModels();

	if (action.id === "sync") {
		output.logInfo("Loading Beget AI models...");
		const config = await ensureConfig(context);
		if (!config) {
			output.logError("API key is not configured.");
			return;
		}

		let remoteIds: string[];
		try {
			const service = new BegetAiService(config);
			remoteIds = await vscode.window.withProgress(
				{
					location: vscode.ProgressLocation.Notification,
					title: vscode.l10n.t("Loading models from Beget AI..."),
				},
				() => service.fetchAvailableModels((line) => output.logInfo(line)),
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : vscode.l10n.t("Failed to load models.");
			output.logError(`Model loading failed: ${message}`);
			void vscode.window.showErrorMessage(`Beget AI: ${message}`);
			return;
		}

		if (!remoteIds.length) {
			output.logError("Beget AI returned no usable chat models.");
			void vscode.window.showWarningMessage(vscode.l10n.t("Beget AI returned no available models."));
			return;
		}

		const existingMap = new Map(currentModels.map((model) => [model.code, model]));
		const items = remoteIds.map((id) => {
			const saved = existingMap.get(id);
			return {
				label: saved?.name || id,
				description: id,
				detail:
					saved && (saved.inputPrice || saved.outputPrice)
						? vscode.l10n.t(
								"Price: {0} / {1} ₽ per 1M tokens",
								formatPrice(saved.inputPrice ?? 0),
								formatPrice(saved.outputPrice ?? 0),
							)
						: undefined,
				picked: existingMap.has(id),
			};
		});

		const selected = await vscode.window.showQuickPick(items, {
			canPickMany: true,
			placeHolder: vscode.l10n.t("Select the models that should appear in chat"),
		});

		if (!selected) {
			return;
		}
		if (!selected.length) {
			void vscode.window.showWarningMessage(
				vscode.l10n.t("At least one model must remain in the list."),
			);
			return;
		}

		const updated = selected.map((item) => {
			const prev = existingMap.get(item.description);
			return prev ?? { code: item.description, name: item.description };
		});

		await saveModels(updated);
		output.logInfo(`Saved chat models: ${updated.length}`);
		for (const model of updated) {
			output.logInfo(`Saved model: ${model.code}`);
		}

		let active = getModel(context);
		if (!updated.some((model) => model.code === active)) {
			active = updated[0].code;
			await setActiveModel(active, context);
		}

		onUpdated(updated, active);
		return;
	}

	if (action.id === "edit") {
		if (!currentModels.length) {
			return;
		}
		const target = await vscode.window.showQuickPick(
			currentModels.map((model) => ({
				label: model.name,
				description: model.code,
				detail: vscode.l10n.t(
					"Current price: {0} / {1} ₽ per 1M tokens",
					formatPrice(model.inputPrice ?? 0),
					formatPrice(model.outputPrice ?? 0),
				),
				model,
			})),
			{ placeHolder: vscode.l10n.t("Select a model to configure") },
		);
		if (!target) {
			return;
		}

		const newName = await vscode.window.showInputBox({
			prompt: vscode.l10n.t("Display name for the model"),
			value: target.model.name,
			ignoreFocusOut: true,
		});
		if (!newName?.trim()) {
			return;
		}

		const priceInput = await vscode.window.showInputBox({
			prompt: vscode.l10n.t("Price per 1M tokens in ₽ (input/output, for example 150/600)"),
			value: `${target.model.inputPrice ?? 0}/${target.model.outputPrice ?? 0}`,
			ignoreFocusOut: true,
		});
		if (priceInput === undefined) {
			return;
		}

		const [rawInput, rawOutput] = priceInput.split("/");
		const inputPrice = parsePrice(rawInput);
		const outputPrice = parsePrice(rawOutput);
		const updated = currentModels.map((model) =>
			model.code === target.model.code
				? { ...model, name: newName.trim(), inputPrice, outputPrice }
				: model,
		);

		await saveModels(updated);
		onUpdated(updated, getModel(context));
		return;
	}

	if (action.id === "remove") {
		if (currentModels.length <= 1) {
			void vscode.window.showWarningMessage(vscode.l10n.t("The last model cannot be removed."));
			return;
		}
		const target = await vscode.window.showQuickPick(
			currentModels.map((model) => ({ label: model.name, description: model.code })),
			{ placeHolder: vscode.l10n.t("Select a model to remove from chat") },
		);
		if (!target) {
			return;
		}

		const updated = currentModels.filter((model) => model.code !== target.description);
		await saveModels(updated);

		let active = getModel(context);
		if (active === target.description) {
			active = updated[0].code;
			await setActiveModel(active, context);
		}

		onUpdated(updated, active);
	}

	if (action.id === "maxTokens") {
		await runSetMaxResponseLength(output);
	}

	if (action.id === "maxContextTokens") {
		await runSetMaxContextLength(output);
	}

	if (action.id === "maxAgentIterations") {
		await runSetMaxAgentIterations(output);
	}
}

function parsePrice(rawValue: string | undefined): number {
	const parsed = Number(rawValue?.trim().replace(",", "."));
	if (!Number.isFinite(parsed)) {
		return 0;
	}
	const rounded = Math.round((Math.max(0, parsed) + Number.EPSILON) * 100) / 100;
	return Number.isFinite(rounded) ? rounded : 0;
}

function formatPrice(value: number): string {
	const safeValue = Number.isFinite(value) ? value : 0;
	return new Intl.NumberFormat("en-US", {
		useGrouping: false,
		minimumFractionDigits: 0,
		maximumFractionDigits: 2,
	}).format(safeValue);
}
