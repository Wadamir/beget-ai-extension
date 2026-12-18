import { EnvironmentConfig } from "../config/env";
import * as https from "https";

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
    const payload = JSON.stringify({
      model: this.config.model,
      messages,
      max_tokens: this.config.maxTokens,
    });

    return new Promise((resolve, reject) => {
      const request = https.request(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${this.config.apiKey}`,
            "Content-Length": Buffer.byteLength(payload),
          },
          timeout: 30_000,
        },
        (response) => {
          let data = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => {
            data += chunk;
          });
          response.on("end", () => {
            let body: ChatCompletionResponse;
            try {
              body = JSON.parse(data) as ChatCompletionResponse;
            } catch {
              reject(new Error("Beget AI returned an invalid JSON response."));
              return;
            }

            const status = response.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              reject(
                new Error(
                  body.error?.message ?? `Beget AI request failed (${status})`,
                ),
              );
              return;
            }

            const answer = body.choices?.[0]?.message?.content?.trim();
            if (!answer) {
              reject(new Error("Beget AI returned an empty response."));
              return;
            }
            resolve(answer);
          });
        },
      );

      request.on("timeout", () => {
        request.destroy(new Error("Beget AI did not respond within 30 seconds."));
      });
      request.on("error", (error) => {
        reject(error);
      });
      request.end(payload);
    });
  }
}
