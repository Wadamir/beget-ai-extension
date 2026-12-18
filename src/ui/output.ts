import * as vscode from "vscode";

export class OutputChannel {
  private readonly channel = vscode.window.createOutputChannel("Beget AI");

  show(answer: string): void {
    this.channel.appendLine(answer);
    this.channel.appendLine("");
    this.channel.appendLine("=".repeat(80));
    this.channel.appendLine("");
    this.channel.show(true);
  }

  dispose(): void {
    this.channel.dispose();
  }
}
