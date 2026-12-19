import * as vscode from "vscode";
import { loadEnvironment } from "../config/env";
import {
	getMaxTokens,
	getModel,
	getModels,
	ModelDefinition,
	saveModels,
	setActiveModel,
	setApiKey,
	setMaxTokens,
} from "../config/settings";
import { BegetAiService } from "../services/begetAi";
import { OutputChannel } from "../ui/output";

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
		],
		{ placeHolder: vscode.l10n.t("Manage Beget AI settings") },
	);

	if (!action) {
		return;
	}

	const currentModels = getModels();

	if (action.id === "sync") {
		output.start(`[${new Date().toISOString()}] Loading Beget AI models...`);
		let config = await loadEnvironment(context);
		if (!config) {
			output.appendLine(`[${new Date().toISOString()}] API key is not configured.`);
			const choice = await vscode.window.showWarningMessage(
				vscode.l10n.t("Set a Beget AI API key first."),
				vscode.l10n.t("Set API key"),
			);
			if (choice !== "Set API key" || !(await setApiKey(context))) {
				return;
			}
			config = await loadEnvironment(context);
		}
		if (!config) {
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
				() => service.fetchAvailableModels((line) =>
					output.appendLine(`[${new Date().toISOString()}] ${line}`),
				),
			);
		} catch (error) {
			const message =
				error instanceof Error ? error.message : vscode.l10n.t("Failed to load models.");
			output.appendLine(`[${new Date().toISOString()}] Model loading failed: ${message}`);
			void vscode.window.showErrorMessage(`Beget AI: ${message}`);
			return;
		}

		if (!remoteIds.length) {
			output.appendLine(`[${new Date().toISOString()}] Beget AI returned no usable chat models.`);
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
			void vscode.window.showWarningMessage(vscode.l10n.t("At least one model must remain in the list."));
			return;
		}

		const updated = selected.map((item) => {
			const prev = existingMap.get(item.description);
			return prev ?? { code: item.description, name: item.description };
		});

		await saveModels(updated);
		output.appendLine(
			`[${new Date().toISOString()}] Saved chat models: ${updated.length}`,
		);
		for (const model of updated) {
			output.appendLine(
				`[${new Date().toISOString()}] Saved model: ${model.code}`,
			);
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
		output.appendLine(
			`[${new Date().toISOString()}] Maximum response tokens set to ${maxTokens}`,
		);
		void vscode.window.showInformationMessage(
			vscode.l10n.t("Maximum response length set to {0} tokens.", maxTokens),
		);
	}
}

function parsePrice(rawValue: string | undefined): number {
	const parsed = Number(rawValue?.trim().replace(",", "."));
	if (!Number.isFinite(parsed)) {
		return 0;
	}
	return Math.round(Math.max(0, parsed) * 100) / 100;
}

function formatPrice(value: number): string {
	const rounded = Math.round(value * 100) / 100;
	return rounded
		.toFixed(2)
		.replace(/\.?0+$/, "");
}
