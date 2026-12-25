import { EnvironmentConfig } from "../config/env";
import OpenAI from "openai";
import { normalizeApiBaseUrl, RequestUsage, splitThinkTags } from "../utils/chatPure";

export type ChatContentPart =
	{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export interface ChatMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | null | ChatContentPart[];
	tool_calls?: ChatToolCall[];
	tool_call_id?: string;
	name?: string;
}

export interface ChatToolCall {
	id: string;
	type: "function";
	function: {
		name: string;
		arguments: string;
	};
}

export interface ChatToolSpec {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
}

export interface ChatWithToolsResult {
	content: string;
	toolCalls: ChatToolCall[];
	finishReason: string;
	usage?: TokenUsage;
}

export interface ChatWithToolsOptions {
	tools?: ChatToolSpec[];
	toolChoice?: "auto" | "none";
	maxTokens?: number;
}

export interface StreamSnapshot {
	answer: string;
	reasoning: string;
}

export interface TokenUsage extends RequestUsage {
	totalTokens: number;
}

export class BegetAiService {
	private readonly client: OpenAI;
	private readonly onRawChunk?: (chunk: unknown) => void;
	private readonly onLog?: (line: string) => void;
	private lastUsage?: TokenUsage;

	constructor(
		private readonly config: EnvironmentConfig,
		onRawChunk?: (chunk: unknown) => void,
		onLog?: (line: string) => void,
	) {
		const baseUrl = normalizeApiBaseUrl(config.apiUrl);
		this.client = new OpenAI({
			apiKey: config.apiKey,
			baseURL: baseUrl,
			timeout: config.timeoutSeconds * 1000,
		});
		this.onRawChunk = onRawChunk;
		this.onLog = onLog;
	}

	async testConnection(): Promise<string> {
		this.log("Testing connection and authorization");
		return this.ask([{ role: "user", content: "Reply with exactly: OK" }]);
	}

	async fetchAvailableModels(onLog?: (line: string) => void): Promise<string[]> {
		const modelsUrl = `${normalizeApiBaseUrl(this.config.apiUrl)}/models`;
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), this.config.timeoutSeconds * 1000);

		const log = (line: string): void => {
			this.log(line);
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
				`Response preview: ${
					responseText.length > 2000 ? `${responseText.slice(0, 2000)}...` : responseText || "<empty>"
				}`,
			);

			let payload: unknown;
			try {
				payload = responseText ? (JSON.parse(responseText) as unknown) : {};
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

			const uniqueIds = [...new Set(ids.map((id) => id.trim()))].sort((a, b) => a.localeCompare(b));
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
		this.lastUsage = undefined;
		this.log("Preparing chat completion request");
		this.log(`Endpoint: ${normalizeApiBaseUrl(this.config.apiUrl)}`);
		this.log(`Model: ${this.config.model}`);
		this.log(`Timeout: ${this.config.timeoutSeconds} seconds`);
		try {
			this.log("Sending request");
			const stream = await this.client.chat.completions.create(
				{
					model: this.config.model,
					messages: messages
						.filter(
							(
								message,
							): message is ChatMessage & {
								role: "system" | "user" | "assistant";
							} => message.role !== "tool",
						)
						.map((message) => ({
							role: message.role,
							content: message.content ?? "",
						})) as never,
					max_tokens: this.config.maxTokens,
					reasoning_effort:
						this.config.reasoningEffort === "auto" ? undefined : this.config.reasoningEffort,
					stream: true,
					stream_options: { include_usage: true },
				},
				{ signal },
			);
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
			this.log("Response received");
			if (!answer) {
				this.log(
					`Response has no usable message content: ${JSON.stringify({
						finishReason,
						refusal: Boolean(refusal),
					})}`,
				);
				if (refusal) {
					throw new Error(`Beget AI refused the request: ${refusal}`);
				}
				if (finishReason === "length") {
					throw new Error("Beget AI returned an empty response because the token limit was reached.");
				}
				throw new Error(`Beget AI returned an empty response (finish_reason: ${finishReason}).`);
			}
			this.log("Message content parsed successfully");
			return answer;
		} catch (error) {
			if (
				typeof error === "object" &&
				error !== null &&
				"status" in error &&
				typeof error.status === "number"
			) {
				const apiError = error as { status: number; message?: string };
				this.log(`API error ${apiError.status}: ${apiError.message ?? "Unknown API error"}`);
				throw new Error(apiError.message ?? `Beget AI request failed (${apiError.status})`);
			}
			if (error instanceof Error) {
				this.log(`Request failed: ${error.name}: ${error.message}`);
				throw error;
			}
			this.log(`Unknown request failure: ${String(error)}`);
			throw new Error("Unknown Beget AI error");
		}
	}

	async chatWithTools(
		messages: ChatMessage[],
		options: ChatWithToolsOptions,
		signal?: AbortSignal,
	): Promise<ChatWithToolsResult> {
		this.lastUsage = undefined;
		this.log("Preparing tool-aware chat completion request");
		try {
			const tools = options.tools?.map((tool) => ({
				type: "function" as const,
				function: {
					name: tool.name,
					description: tool.description,
					parameters: tool.parameters,
				},
			}));
			const response = await this.client.chat.completions.create(
				{
					model: this.config.model,
					messages: messages as never,
					max_tokens: options.maxTokens ?? this.config.maxTokens,
					reasoning_effort:
						this.config.reasoningEffort === "auto" ? undefined : this.config.reasoningEffort,
					stream: false,
					...(tools?.length
						? {
								tools,
								tool_choice: options.toolChoice ?? "auto",
							}
						: {}),
				},
				{ signal },
			);
			const choice = response.choices[0];
			if (!choice?.message) {
				throw new Error("Beget AI returned an empty tool-aware response.");
			}
			const usage = response.usage;
			if (usage) {
				this.lastUsage = {
					promptTokens: usage.prompt_tokens ?? 0,
					completionTokens: usage.completion_tokens ?? 0,
					totalTokens: usage.total_tokens ?? 0,
					cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
				};
			}
			const rawToolCalls = choice.message.tool_calls;
			const toolCalls: ChatToolCall[] = (rawToolCalls ?? [])
				.filter((call) => call.type === "function")
				.map((call) => ({
					id: call.id,
					type: "function",
					function: {
						name: call.function.name,
						arguments: call.function.arguments,
					},
				}));
			const rawContent = typeof choice.message.content === "string" ? choice.message.content : "";
			const content = splitThinkTags(rawContent).answer;
			const finishReason = choice.finish_reason ?? "stop";
			if (finishReason === "length") {
				// Do not throw: the text and the usage are already collected, and the
				// runner decides how to retry. Throwing here lost both the partial
				// answer and the billed tokens of this call.
				this.log(
					`Tool-aware response ended because the token limit was reached (${toolCalls.length} tool call(s), ${content.length} answer char(s)).`,
				);
			}
			return { content, toolCalls, finishReason, usage: this.lastUsage };
		} catch (error) {
			if (
				typeof error === "object" &&
				error !== null &&
				"status" in error &&
				typeof error.status === "number"
			) {
				const apiError = error as { status: number; message?: string };
				this.log(`Tool API error ${apiError.status}: ${apiError.message ?? "Unknown API error"}`);
				if (apiError.status === 400) {
					const details =
						typeof apiError.message === "string" ? apiError.message : JSON.stringify(error);
					const looksLikeContextOverflow =
						/context[_ -]?length|context window|too many (?:input )?tokens|maximum context|token limit|context overflow/i.test(
							details,
						);
					if (looksLikeContextOverflow) {
						throw Object.assign(
							new Error(
								`Beget AI rejected the agent request because the context is too large: ${details}`,
							),
							{ isContextOverflow: true },
						);
					}
					throw new Error(
						"The selected model does not support tool calling or rejected the agent request. Choose a tool-capable model or switch to Ask mode.",
					);
				}
				throw new Error(apiError.message ?? `Beget AI request failed (${apiError.status})`);
			}
			if (error instanceof Error) {
				this.log(`Tool request failed: ${error.name}: ${error.message}`);
				throw error;
			}
			throw new Error("Unknown Beget AI tool-calling error");
		}
	}

	getLastUsage(): TokenUsage | undefined {
		return this.lastUsage;
	}

	private log(line: string): void {
		this.onLog?.(`[Beget AI] ${line}`);
	}

	private extractModelsPayload(payload: unknown): Array<{ id?: unknown }> {
		if (Array.isArray(payload)) {
			return payload.filter(
				(item): item is { id?: unknown } => typeof item === "object" && item !== null,
			);
		}
		if (
			typeof payload === "object" &&
			payload !== null &&
			(("data" in payload && Array.isArray(payload.data)) ||
				("models" in payload && Array.isArray(payload.models)) ||
				("items" in payload && Array.isArray(payload.items)))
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
				(item): item is { id?: unknown } => typeof item === "object" && item !== null,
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
