import { EnvironmentConfig } from "../config/env";

export interface ChatMessage {
  role: "system" | "user";
  content: string;
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
  error?: {
    message?: string;
  };
}

export class BegetAiService {
  constructor(private readonly config: EnvironmentConfig) {}

  async ask(messages: ChatMessage[]): Promise<string> {
    const url = `${this.config.apiUrl.replace(/\/$/, "")}/chat/completions`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.config.apiKey}`,
      },
      body: JSON.stringify({
        model: this.config.model,
        messages,
        max_tokens: this.config.maxTokens,
      }),
    });

    const body = (await response.json()) as ChatCompletionResponse;
    if (!response.ok) {
      throw new Error(body.error?.message ?? `Beget AI request failed (${response.status})`);
    }

    const answer = body.choices?.[0]?.message?.content?.trim();
    if (!answer) {
      throw new Error("Beget AI returned an empty response.");
    }
    return answer;
  }
}
