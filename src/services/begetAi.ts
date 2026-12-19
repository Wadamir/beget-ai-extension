import { EnvironmentConfig } from "../config/env";
import OpenAI from "openai";
import { splitThinkTags } from "../utils/chatPure";

export interface ChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
}

export interface StreamSnapshot {
	answer: string;
	reasoning: string;
}

export class BegetAiService {
	private readonly client: OpenAI;
	private readonly onRawChunk?: (chunk: unknown) => void;
	private lastUsage?: {
		promptTokens: number;
		completionTokens: number;
		totalTokens: number;
		cachedTokens: number;
	};

	constructor(
		private readonly config: EnvironmentConfig,
		onRawChunk?: (chunk: unknown) => void,
	) {
		this.client = new OpenAI({
			apiKey: config.apiKey,
			baseURL: config.apiUrl.replace(/\/$/, ""),
			timeout: config.timeoutSeconds * 1000,
		});
		this.onRawChunk = onRawChunk;
	}

	async testConnection(): Promise<string> {
		console.log("[Beget AI] Testing connection and authorization");
		return this.ask([{ role: "user", content: "Reply with exactly: OK" }]);
	}

	async fetchAvailableModels(onLog?: (line: string) => void): Promise<string[]> {
		const modelsUrl = `${this.config.apiUrl.replace(/\/$/, "")}/models`;
		const controller = new AbortController();
		const timeout = setTimeout(
			() => controller.abort(),
			this.config.timeoutSeconds * 1000,
		);

		const log = (line: string): void => {
			console.log(`[Beget AI] ${line}`);
			onLog?.(line);
		};

		try {
			log(`GET ${modelsUrl}`);
			const response = await fetch(modelsUrl, {
				method: "GET",
				headers: {
					Accept: "application/json",
					Authorization: `Bearer ${this.config.apiKey}`,
				},
				signal: controller.signal,
			});

			log(`HTTP ${response.status} ${response.statusText || ""}`.trim());
			const responseText = await response.text();
			log(`Response body length: ${responseText.length}`);
			log(
				`Response preview: ${responseText.length > 2000
					? `${responseText.slice(0, 2000)}...`
					: responseText || "<empty>"}`,
			);

			let payload: unknown;
			try {
				payload = responseText ? JSON.parse(responseText) as unknown : {};
			} catch {
				payload = responseText;
			}
			if (!response.ok) {
				const message = this.extractApiError(payload);
				log(`Model loading failed: ${message}`);
				throw new Error(message);
			}

			const data = this.extractModelsPayload(payload);
			log(`Parsed model entries: ${data.length}`);
			const ids = data
				.map((item) => item.id)
				.filter((id): id is string => typeof id === "string")
				.filter((id) => id.trim().length > 0)
				.filter((id) => !id.toLowerCase().includes("embedding"));

			const uniqueIds = [...new Set(ids.map((id) => id.trim()))].sort((a, b) =>
				a.localeCompare(b),
			);
			log(`Available chat models: ${uniqueIds.length}`);
			for (const id of uniqueIds) {
				log(`Model: ${id}`);
			}
			return uniqueIds;
		} catch (error) {
			if (error instanceof Error && error.name === "AbortError") {
				const message = "Beget AI model loading timed out.";
				log(message);
				throw new Error(message);
			}
			if (error instanceof Error) {
				log(`Model loading error: ${error.name}: ${error.message}`);
			}
			throw error;
		} finally {
			clearTimeout(timeout);
		}
	}

	async ask(
		messages: ChatMessage[],
		signal?: AbortSignal,
		onChunk?: (chunk: string, snapshot: StreamSnapshot) => void,
	): Promise<string> {
		console.log("[Beget AI] Preparing chat completion request");
		console.log(`[Beget AI] Endpoint: ${this.config.apiUrl.replace(/\/$/, "")}`);
		console.log(`[Beget AI] Model: ${this.config.model}`);
		console.log(`[Beget AI] Timeout: ${this.config.timeoutSeconds} seconds`);
		try {
			console.log("[Beget AI] Sending request");
			const stream = await this.client.chat.completions.create({
				model: this.config.model,
				messages: messages.map((message) => ({
					role: message.role,
					content: message.content,
				})),
				max_tokens: this.config.maxTokens,
				reasoning_effort:
					this.config.reasoningEffort === "auto"
						? undefined
						: this.config.reasoningEffort,
				stream: true,
				stream_options: { include_usage: true },
			}, { signal });
			let answer = "";
			let rawContent = "";
			let rawReasoning = "";
			let finishReason = "unknown";
			let refusal: string | undefined;
			for await (const chunk of stream) {
				this.onRawChunk?.(chunk);
				const usage = chunk.usage as
					| {
							prompt_tokens?: number;
							completion_tokens?: number;
							total_tokens?: number;
							prompt_tokens_details?: { cached_tokens?: number };
					  }
					| undefined;
				if (usage) {
					this.lastUsage = {
						promptTokens: usage.prompt_tokens ?? 0,
						completionTokens: usage.completion_tokens ?? 0,
						totalTokens: usage.total_tokens ?? 0,
						cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
					};
				}
				const choice = chunk.choices[0];
				if (choice?.finish_reason) {
					finishReason = choice.finish_reason;
				}
				const delta = choice?.delta as unknown as
					| ({
							content?: unknown;
							reasoning_content?: unknown;
							reasoning?: unknown;
							refusal?: unknown;
					  } & Record<string, unknown>)
					| undefined;
				const contentPiece = this.extractText(delta?.content);
				const reasoningContentPiece = this.extractText(delta?.reasoning_content);
				const reasoningPiece = this.extractText(delta?.reasoning);
				let legacyPiece: string | undefined;
				if (typeof choice === "object" && choice !== null && "text" in choice) {
					legacyPiece = this.extractText(choice.text);
				}
				if (contentPiece) {
					rawContent += contentPiece;
				}
				if (legacyPiece) {
					rawContent += legacyPiece;
				}
				if (reasoningContentPiece) {
					rawReasoning += reasoningContentPiece;
				}
				if (reasoningPiece) {
					rawReasoning += reasoningPiece;
				}
				if (contentPiece || reasoningContentPiece || reasoningPiece || legacyPiece) {
					const split = splitThinkTags(rawContent);
					answer = split.answer;
					onChunk?.(contentPiece || legacyPiece || "", {
						answer,
						reasoning: rawReasoning + split.reasoning,
					});
				}
				if (typeof delta?.refusal === "string" && delta.refusal.trim()) {
					refusal = delta.refusal.trim();
				}
			}
			console.log("[Beget AI] Response received");
			if (!answer) {
				console.error(
					"[Beget AI] Response has no usable message content",
					JSON.stringify({
						finishReason,
						refusal: Boolean(refusal),
					}),
				);
				if (refusal) {
					throw new Error(`Beget AI refused the request: ${refusal}`);
				}
				if (finishReason === "length") {
					throw new Error(
						"Beget AI returned an empty response because the token limit was reached.",
					);
				}
				throw new Error(`Beget AI returned an empty response (finish_reason: ${finishReason}).`);
			}
			console.log("[Beget AI] Message content parsed successfully");
			return answer;
		} catch (error) {
			if (
				typeof error === "object" &&
				error !== null &&
				"status" in error &&
				typeof error.status === "number"
			) {
				const apiError = error as { status: number; message?: string };
				console.error(
					`[Beget AI] API error ${apiError.status}: ${apiError.message ?? "Unknown API error"}`,
				);
				throw new Error(apiError.message ?? `Beget AI request failed (${apiError.status})`);
			}
			if (error instanceof Error) {
				console.error(`[Beget AI] Request failed: ${error.name}: ${error.message}`);
				throw error;
			}
			console.error("[Beget AI] Unknown request failure", error);
			throw new Error("Unknown Beget AI error");
		}
	}

	getLastUsage():
		{
			promptTokens: number;
			completionTokens: number;
			totalTokens: number;
			cachedTokens: number;
		} | undefined {
		return this.lastUsage;
	}

	private extractModelsPayload(payload: unknown): Array<{ id?: unknown }> {
		if (Array.isArray(payload)) {
			return payload.filter(
				(item): item is { id?: unknown } =>
					typeof item === "object" && item !== null,
			);
		}
		if (
			typeof payload === "object" &&
			payload !== null &&
			(
				("data" in payload && Array.isArray(payload.data)) ||
				("models" in payload && Array.isArray(payload.models)) ||
				("items" in payload && Array.isArray(payload.items))
			)
		) {
			const items =
				"data" in payload && Array.isArray(payload.data)
					? payload.data
					: "models" in payload && Array.isArray(payload.models)
						? payload.models
						: "items" in payload && Array.isArray(payload.items)
							? payload.items
							: [];
			return items.filter(
				(item): item is { id?: unknown } =>
					typeof item === "object" && item !== null,
			);
		}
		return [];
	}

	private extractApiError(payload: unknown): string {
		if (typeof payload === "object" && payload !== null) {
			if ("error" in payload && typeof payload.error === "object" && payload.error !== null) {
				if ("message" in payload.error && typeof payload.error.message === "string") {
					return payload.error.message;
				}
			}
			if ("message" in payload && typeof payload.message === "string") {
				return payload.message;
			}
		}
		return "Failed to load models.";
	}

	static estimateTokens(text: string): number {
		if (!text) {
			return 0;
		}
		return Math.max(1, Math.ceil(text.length / 4));
	}

	private extractText(value: unknown): string | undefined {
		if (typeof value === "string") {
			return value.length > 0 ? value : undefined;
		}

		if (Array.isArray(value)) {
			const text = value
				.map((part) => {
					if (typeof part === "string") {
						return part;
					}
					if (typeof part === "object" && part !== null) {
						if ("text" in part) {
							return this.extractText(part.text);
						}
						if ("content" in part) {
							return this.extractText(part.content);
						}
					}
					return "";
				})
				.filter((part): part is string => Boolean(part))
				.join("\n");
			return text || undefined;
		}

		if (typeof value === "object" && value !== null) {
			if ("text" in value) {
				return this.extractText(value.text);
			}
			if ("content" in value) {
				return this.extractText(value.content);
			}
		}

		return undefined;
	}
}
