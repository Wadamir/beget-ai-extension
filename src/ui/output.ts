import * as vscode from "vscode";

export class OutputChannel {
	private readonly channel = vscode.window.createOutputChannel("Beget AI");

	logInfo(text: string): void {
		this.channel.appendLine(`[${new Date().toISOString()}] ${text}`);
	}

	logError(text: string): void {
		this.channel.appendLine(`[${new Date().toISOString()}] ${text}`);
		this.channel.show(true);
	}

	appendLine(text: string): void {
		this.channel.appendLine(text);
	}

	start(text: string): void {
		this.channel.appendLine(text);
		this.channel.show(true);
	}

	fail(text: string): void {
		this.channel.appendLine(text);
		this.channel.show(true);
	}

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
