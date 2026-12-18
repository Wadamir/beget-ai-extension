import * as vscode from "vscode";
import { BegetAiService } from "../services/begetAi";
import { EnvironmentConfig } from "../config/env";
import { OutputChannel } from "../ui/output";

export function registerAskCodeCommand(
  context: vscode.ExtensionContext,
  config: EnvironmentConfig,
  output: OutputChannel,
): void {
  const service = new BegetAiService(config);

  const disposable = vscode.commands.registerCommand(
    "beget-ai.askCode",
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showWarningMessage("Open a text editor first.");
        return;
      }

      const selection = editor.selection;
      const code = selection.isEmpty
        ? editor.document.getText()
        : editor.document.getText(selection);

      if (!code.trim()) {
        void vscode.window.showWarningMessage("No code to send to Beget AI.");
        return;
      }

      const question = await vscode.window.showInputBox({
        prompt: "Ask Beget AI about the code",
        placeHolder: "What should this code do?",
      });
      if (question === undefined) {
        return;
      }

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Beget AI is answering...",
          cancellable: false,
        },
        async () => {
          const startedAt = Date.now();
          try {
            const language = editor.document.languageId;
            output.appendLine(
              `[${new Date().toISOString()}] Sending ${code.length} characters to Beget AI (${language})`,
            );
            const answer = await service.ask([
              {
                role: "system",
                content:
                  "You are a senior software engineer. Explain code clearly and provide precise fixes or improvements.",
              },
              {
                role: "user",
                content: `Language: ${language}\n\nCode:\n\`\`\`${language}\n${code}\n\`\`\`\n\nQuestion: ${question.trim() || "Explain this code."}`,
              },
            ]);
            output.appendLine(
              `[${new Date().toISOString()}] Response received in ${Date.now() - startedAt} ms`,
            );
            output.show(answer);
          } catch (error) {
            const message =
              error instanceof Error ? error.message : "Unknown Beget AI error";
            output.appendLine(
              `[${new Date().toISOString()}] Request failed after ${Date.now() - startedAt} ms: ${message}`,
            );
            void vscode.window.showErrorMessage(message);
          }
        },
      );
    },
  );

  context.subscriptions.push(disposable);
}
