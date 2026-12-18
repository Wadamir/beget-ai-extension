import { EnvironmentConfig } from "../config/env";
import OpenAI from "openai";

export interface ChatMessage {
  role: "system" | "user";
  content: string;
}

export class BegetAiService {
  private readonly client: OpenAI;

  constructor(private readonly config: EnvironmentConfig) {
    this.client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.apiUrl.replace(/\/$/, ""),
      timeout: 30_000,
    });
  }

  async ask(messages: ChatMessage[]): Promise<string> {
    try {
      const response = await this.client.chat.completions.create({
        model: this.config.model,
        messages: messages.map((message) => ({
          role: message.role,
          content: message.content,
        })),
        max_tokens: this.config.maxTokens,
      });

      const answer = response.choices[0]?.message?.content?.trim();
      if (!answer) {
        throw new Error("Beget AI returned an empty response.");
      }
      return answer;
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "status" in error &&
        typeof error.status === "number"
      ) {
        const apiError = error as { status: number; message?: string };
        throw new Error(
          apiError.message ?? `Beget AI request failed (${apiError.status})`,
        );
      }
      if (error instanceof Error) {
        throw error;
      }
      throw new Error("Unknown Beget AI error");
    }
  }
}
