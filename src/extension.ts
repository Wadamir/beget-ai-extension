import * as vscode from "vscode";
import { loadEnvironment } from "./config/env";
import { registerAskCodeCommand } from "./commands/askCode";
import { OutputChannel } from "./ui/output";

export function activate(context: vscode.ExtensionContext): void {
  try {
    const config = loadEnvironment(context);
    const output = new OutputChannel();
    context.subscriptions.push(output);
    output.start(
      `[${new Date().toISOString()}] Beget AI extension activated`,
    );
    registerAskCodeCommand(context, config, output);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to activate Beget AI";
    void vscode.window.showErrorMessage(message);
  }
}

export function deactivate(): void {}
