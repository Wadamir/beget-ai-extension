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

	logRawNetworkChunk(chunk: unknown): void {
		let serialized: string;
		try {
			serialized = JSON.stringify(chunk, (_key, value) => (
				typeof value === "bigint" ? value.toString() : value
			));
		} catch (error) {
			serialized = `[unable to serialize network chunk: ${error instanceof Error ? error.message : "unknown error"}]`;
		}
		this.channel.appendLine(`[Beget AI] RAW network chunk: ${serialized}`);
		this.channel.show(true);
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
