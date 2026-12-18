import * as dotenv from "dotenv";
import * as path from "path";
import * as vscode from "vscode";

export interface EnvironmentConfig {
  apiKey: string;
  apiUrl: string;
  model: string;
  maxTokens: number;
}

export function loadEnvironment(context: vscode.ExtensionContext): EnvironmentConfig {
  dotenv.config({ path: path.join(context.extensionPath, ".env") });

  const apiKey = process.env.BEGET_AI_API_KEY?.trim();
  const apiUrl = process.env.BEGET_AI_API_URL?.trim();
  const model = process.env.BEGET_AI_MODEL?.trim();
  const maxTokens = Number(process.env.BEGET_AI_MAX_TOKENS ?? "2000");

  if (!apiKey) {
    throw new Error(
      "BEGET_AI_API_KEY is not set. Copy .env.example to .env and add your API key.",
    );
  }
  if (!apiUrl) {
    throw new Error("BEGET_AI_API_URL is not set.");
  }
  if (!model) {
    throw new Error("BEGET_AI_MODEL is not set.");
  }
  if (!Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new Error("BEGET_AI_MAX_TOKENS must be a positive integer.");
  }

  return { apiKey, apiUrl, model, maxTokens };
}
