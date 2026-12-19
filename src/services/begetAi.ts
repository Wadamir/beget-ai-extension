import { EnvironmentConfig } from "../config/env";
import OpenAI from "openai";

export interface ChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
}

export class BegetAiService {
	private readonly client: OpenAI;
	private lastUsage?: { promptTokens: number; completionTokens: number; totalTokens: number };

	constructor(private readonly config: EnvironmentConfig) {
		this.client = new OpenAI({
			apiKey: config.apiKey,
			baseURL: config.apiUrl.replace(/\/$/, ""),
			timeout: config.timeoutSeconds * 1000,
		});
	}

	async testConnection(): Promise<string> {
		console.log("[Beget AI] Testing connection and authorization");
		return this.ask([{ role: "user", content: "Reply with exactly: OK" }]);
	}

	async ask(messages: ChatMessage[], signal?: AbortSignal): Promise<string> {
		console.log("[Beget AI] Preparing chat completion request");
		console.log(`[Beget AI] Endpoint: ${this.config.apiUrl.replace(/\/$/, "")}`);
		console.log(`[Beget AI] Model: ${this.config.model}`);
		console.log(`[Beget AI] Timeout: ${this.config.timeoutSeconds} seconds`);
		try {
			console.log("[Beget AI] Sending request");
			const response = await this.client.chat.completions.create(
				{
					model: this.config.model,
					messages: messages.map((message) => ({
						role: message.role,
						content: message.content,
					})),
					max_tokens: this.config.maxTokens,
				},
				{ signal },
			);
			console.log("[Beget AI] Response received");
			this.lastUsage = {
				promptTokens: response.usage?.prompt_tokens ?? 0,
				completionTokens: response.usage?.completion_tokens ?? 0,
				totalTokens: response.usage?.total_tokens ?? 0,
			};

			const answer = response.choices[0]?.message?.content?.trim();
			if (!answer) {
				console.error("[Beget AI] Response has no message content");
				throw new Error("Beget AI returned an empty response.");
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
		{ promptTokens: number; completionTokens: number; totalTokens: number } | undefined {
		return this.lastUsage;
	}

	static estimateTokens(text: string): number {
		if (!text) {
			return 0;
		}
		return Math.max(1, Math.ceil(text.length / 4));
	}
}
