/**
 * Pure, side-effect free helpers for building chat message metadata.
 *
 * Main functionality:
 * - Calculates the cost of a request in roubles from token usage and per-model pricing (input, output and cached input tokens), returning undefined when the data is missing or invalid.
 * - Assembles assistant message metadata: timestamp, model, token counters, formatted cost, duration and chat mode.
 * - Attaches agent-mode extras (edited and read files) to the metadata.
 *
 * No VS Code APIs are used here, which keeps the module trivially testable.
 */

import type { AgentStep, ChatMode, ChatMessageMetadata } from "../chat/chatTypes";
import {
	AGENT_STEP_PERSISTED_FIELD_MAX_CHARS,
	AGENT_STEPS_PERSISTED_TOTAL_MAX_CHARS,
} from "../config/limits";

export interface RequestUsage {
	readonly promptTokens: number;
	readonly completionTokens: number;
	readonly cachedTokens?: number;
	readonly totalTokens?: number;
}

export interface ModelPricing {
	readonly inputPrice?: number;
	readonly outputPrice?: number;
	readonly cachedInputPrice?: number;
}

export interface PendingEditedFile {
	readonly relPath: string;
	readonly addedLines: number;
	readonly removedLines: number;
}

export interface AssistantMetadataOptions {
	readonly now: Date;
	readonly durationMilliseconds: number;
	readonly mode: ChatMode;
	readonly modelName: string;
	readonly modelCode: string;
	readonly usage?: RequestUsage;
	readonly pricing?: ModelPricing;
	readonly priceNotSetLabel: string;
	readonly durationLabel: string;
	readonly editedFiles?: {
		readonly filesCount: number;
		readonly addedLines: number;
		readonly removedLines: number;
		readonly files: readonly PendingEditedFile[];
	};
	readonly readFiles?: readonly string[];
	/** Collected tool steps of the agent run (both agent and agent-readonly modes). */
	readonly agentSteps?: readonly AgentStep[];
}

function formatRoubles(value: number): string {
	const safeValue = Number.isFinite(value) ? value : 0;
	return new Intl.NumberFormat("ru-RU", {
		useGrouping: true,
		minimumFractionDigits: 0,
		maximumFractionDigits: 2,
	})
		.format(safeValue)
		.replace(/\u00a0/g, " ");
}

function isValidTokenCount(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0;
}

export function calculateRequestCostRoubles(
	usage: RequestUsage | undefined,
	pricing: ModelPricing | undefined,
): number | undefined {
	if (!usage || !pricing) {
		return undefined;
	}
	if (
		pricing.inputPrice === undefined &&
		pricing.outputPrice === undefined &&
		pricing.cachedInputPrice === undefined
	) {
		return undefined;
	}
	const promptTokens = usage.promptTokens;
	const completionTokens = usage.completionTokens;
	const cachedTokens = usage.cachedTokens ?? 0;
	if (
		!isValidTokenCount(promptTokens) ||
		!isValidTokenCount(completionTokens) ||
		!isValidTokenCount(cachedTokens)
	) {
		return undefined;
	}
	const prices = [pricing.inputPrice, pricing.outputPrice, pricing.cachedInputPrice];
	if (prices.some((price) => price !== undefined && (!Number.isFinite(price) || price < 0))) {
		return undefined;
	}
	const clampedCachedTokens = Math.min(promptTokens, cachedTokens);
	const regularInputTokens = promptTokens - clampedCachedTokens;
	const cost =
		(regularInputTokens / 1_000_000) * (pricing.inputPrice ?? 0) +
		(clampedCachedTokens / 1_000_000) * (pricing.cachedInputPrice ?? pricing.inputPrice ?? 0) +
		(completionTokens / 1_000_000) * (pricing.outputPrice ?? 0);
	return Number.isFinite(cost) ? cost : undefined;
}

function truncateCodePoints(value: string, limit: number): string {
	const points = Array.from(value);
	return points.length > limit ? points.slice(0, limit).join("") : value;
}

function stepPayloadLength(step: AgentStep): number {
	return (step.args?.length ?? 0) + (step.result?.length ?? 0);
}

/**
 * Bounds the tool steps that are written to the chat state.
 *
 * The live webview event keeps the full (already bounded) payloads, while the
 * persisted copy is shortened twice: every `args`/`result` is capped by
 * AGENT_STEP_PERSISTED_FIELD_MAX_CHARS and the whole list by
 * AGENT_STEPS_PERSISTED_TOTAL_MAX_CHARS. When the total budget is exceeded the
 * oldest steps lose their payloads first (results before arguments), but keep
 * name, status and timing, so the step list still renders in the history.
 */
export function trimAgentStepsForStorage(steps: readonly AgentStep[]): AgentStep[] {
	const trimmed = steps.map((step) => {
		const copy: AgentStep = { ...step };
		if (typeof copy.args === "string") {
			copy.args = truncateCodePoints(copy.args, AGENT_STEP_PERSISTED_FIELD_MAX_CHARS);
		}
		if (typeof copy.result === "string") {
			copy.result = truncateCodePoints(copy.result, AGENT_STEP_PERSISTED_FIELD_MAX_CHARS);
		}
		return copy;
	});

	let total = trimmed.reduce((sum, step) => sum + stepPayloadLength(step), 0);
	for (
		let index = 0;
		index < trimmed.length && total > AGENT_STEPS_PERSISTED_TOTAL_MAX_CHARS;
		index += 1
	) {
		const step = trimmed[index];
		if (!step || step.result === undefined) {
			continue;
		}
		total -= step.result.length;
		trimmed[index] = { ...step, result: undefined };
	}
	for (
		let index = 0;
		index < trimmed.length && total > AGENT_STEPS_PERSISTED_TOTAL_MAX_CHARS;
		index += 1
	) {
		const step = trimmed[index];
		if (!step || step.args === undefined) {
			continue;
		}
		total -= step.args.length;
		trimmed[index] = { ...step, args: undefined };
	}
	return trimmed;
}

export function buildAssistantMetadata(options: AssistantMetadataOptions): ChatMessageMetadata {
	const cost = calculateRequestCostRoubles(options.usage, options.pricing);
	const metadata: ChatMessageMetadata = {
		timestamp: options.now.toISOString(),
		model: options.modelName || options.modelCode,
		tokens: options.usage?.totalTokens ?? 0,
		promptTokens: options.usage?.promptTokens,
		completionTokens: options.usage?.completionTokens,
		cachedTokens: options.usage?.cachedTokens,
		cost: cost === undefined ? options.priceNotSetLabel : `${formatRoubles(cost)} ₽`,
		duration: options.durationLabel,
		mode: options.mode,
	};
	if (options.mode === "agent" && options.editedFiles) {
		metadata.editedFiles = {
			filesCount: options.editedFiles.filesCount,
			addedLines: options.editedFiles.addedLines,
			removedLines: options.editedFiles.removedLines,
			files: options.editedFiles.files.map((file) => ({ ...file })),
		};
	}
	if (options.mode === "agent" && options.readFiles?.length) {
		metadata.readFiles = [...options.readFiles];
	}
	// Steps are collected for agent and agent-readonly runs, so the mode is not checked here.
	if (options.agentSteps?.length) {
		metadata.agentSteps = trimAgentStepsForStorage(options.agentSteps);
	}
	return metadata;
}
