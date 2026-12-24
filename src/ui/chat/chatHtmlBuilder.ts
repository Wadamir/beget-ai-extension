import * as fs from "fs";
import * as crypto from "crypto";
import * as vscode from "vscode";
import { getChatConfiguration } from "./chatView";
import {
	AGENT_STEP_ARGS_MAX_CHARS,
	AGENT_STEP_RESULT_MAX_CHARS,
	AGENT_STEPS_TOTAL_MAX_CHARS,
	SEARCH_DEBOUNCE_MS,
} from "../../config/limits";

export function createNonce(): string {
	return crypto
		.randomBytes(24)
		.toString("base64")
		.replace(/[^a-zA-Z0-9]/g, "")
		.slice(0, 32);
}

export function buildChatHtml(context: vscode.ExtensionContext, webview: vscode.Webview): string {
	const templatePath = vscode.Uri.joinPath(context.extensionUri, "media", "chat", "chat.html");
	const cssUri = webview.asWebviewUri(
		vscode.Uri.joinPath(context.extensionUri, "media", "chat", "chat.css"),
	);
	const coreJsUri = webview.asWebviewUri(
		vscode.Uri.joinPath(context.extensionUri, "media", "chat", "chatCore.js"),
	);
	const sessionsJsUri = webview.asWebviewUri(
		vscode.Uri.joinPath(context.extensionUri, "media", "chat", "chatSessions.js"),
	);
	const rendererJsUri = webview.asWebviewUri(
		vscode.Uri.joinPath(context.extensionUri, "media", "chat", "chatRenderer.js"),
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
		.replaceAll("{{CORE_JS_URI}}", coreJsUri.toString())
		.replaceAll("{{SESSIONS_JS_URI}}", sessionsJsUri.toString())
		.replaceAll("{{RENDERER_JS_URI}}", rendererJsUri.toString())
		.replaceAll("{{JS_URI}}", jsUri.toString())
		.replaceAll("{{NONCE}}", nonce)
		.replaceAll("{{FONT_SIZE}}", String(chat.fontSize))
		.replaceAll("{{FONT_FAMILY}}", escapeAttribute(chat.fontFamily))
		.replaceAll("{{CHAT_WIDTH}}", String(chat.width))
		.replaceAll("{{LOCALE}}", chat.locale)
		.replaceAll("{{I18N_JSON}}", escapeAttribute(JSON.stringify(chat.i18n).replace(/</g, "\\u003c")))
		.replaceAll("{{ACTIVE_MODEL}}", escapeAttribute(chat.activeModel))
		.replaceAll("{{REASONING_EFFORT}}", escapeAttribute(chat.reasoningEffort))
		.replaceAll(
			"{{MODELS_JSON}}",
			escapeAttribute(JSON.stringify(chat.models).replace(/</g, "\\u003c")),
		)
		.replaceAll("{{MAX_TOKENS}}", String(chat.maxTokens))
		.replaceAll("{{MAX_CONTEXT_TOKENS}}", String(chat.maxContextTokens))
		.replaceAll("{{MAX_AGENT_ITERATIONS}}", String(chat.maxAgentIterations))
		.replaceAll("{{SEARCH_DEBOUNCE_MS}}", String(SEARCH_DEBOUNCE_MS))
		.replaceAll("{{AGENT_STEP_ARGS_MAX_CHARS}}", String(AGENT_STEP_ARGS_MAX_CHARS))
		.replaceAll("{{AGENT_STEP_RESULT_MAX_CHARS}}", String(AGENT_STEP_RESULT_MAX_CHARS))
		.replaceAll("{{AGENT_STEPS_TOTAL_MAX_CHARS}}", String(AGENT_STEPS_TOTAL_MAX_CHARS));
	return html;
}
