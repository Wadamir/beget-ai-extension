import * as fs from "fs";
import * as vscode from "vscode";
import { getChatConfiguration } from "./chatView";

export function createNonce(): string {
	let text = "";
	const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
	for (let i = 0; i < 32; i++) {
		text += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return text;
}

export function buildChatHtml(context: vscode.ExtensionContext, webview: vscode.Webview): string {
	const templatePath = vscode.Uri.joinPath(context.extensionUri, "media", "chat", "chat.html");
	const cssUri = webview.asWebviewUri(
		vscode.Uri.joinPath(context.extensionUri, "media", "chat", "chat.css"),
	);
	const jsUri = webview.asWebviewUri(
		vscode.Uri.joinPath(context.extensionUri, "media", "chat", "chat.js"),
	);
	const nonce = createNonce();
	const chat = getChatConfiguration(context);
	const escapeAttribute = (value: string): string =>
		value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
	let html = fs.readFileSync(templatePath.fsPath, "utf8");
	html = html
		.replaceAll("{{CSP_IMG}}", webview.cspSource)
		.replaceAll("{{CSP_STYLE}}", `${webview.cspSource} 'nonce-${nonce}' 'unsafe-inline'`)
		.replaceAll("{{CSP_SCRIPT}}", `'nonce-${nonce}'`)
		.replaceAll("{{CSS_URI}}", cssUri.toString())
		.replaceAll("{{JS_URI}}", jsUri.toString())
		.replaceAll("{{NONCE}}", nonce)
		.replaceAll("{{FONT_SIZE}}", String(chat.fontSize))
		.replaceAll("{{FONT_FAMILY}}", escapeAttribute(chat.fontFamily))
		.replaceAll("{{LOCALE}}", chat.locale)
		.replaceAll("{{I18N_JSON}}", escapeAttribute(JSON.stringify(chat.i18n).replace(/</g, "\\u003c")))
		.replaceAll(
			"{{ACTIVE_MODEL}}",
			escapeAttribute(JSON.stringify(chat.activeModel).replace(/</g, "\\u003c")),
		)
		.replaceAll(
			"{{REASONING_EFFORT}}",
			escapeAttribute(JSON.stringify(chat.reasoningEffort).replace(/</g, "\\u003c")),
		)
		.replaceAll(
			"{{MODELS_JSON}}",
			escapeAttribute(JSON.stringify(chat.models).replace(/</g, "\\u003c")),
		);
	return html;
}
