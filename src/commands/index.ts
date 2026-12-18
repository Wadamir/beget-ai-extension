import * as vscode from "vscode";
import { OutputChannel } from "../ui/output";
import { BegetChatViewProvider } from "../ui/chat/chatView";
import { registerAskCode } from "./askCode";
import { registerFixCode } from "./fixCode";
import { registerSystemCommands } from "./system";

export function registerCommands(
	context: vscode.ExtensionContext,
	output: OutputChannel,
	chatProvider: BegetChatViewProvider,
): void {
	context.subscriptions.push(registerAskCode(context, output));
	context.subscriptions.push(registerFixCode(context, output));
	for (const disposable of registerSystemCommands(context, output, chatProvider)) {
		context.subscriptions.push(disposable);
	}
}
