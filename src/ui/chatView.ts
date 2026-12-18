import * as vscode from "vscode";
import { loadEnvironment, setApiKey } from "../config/env";
import { BegetAiService, ChatMessage } from "../services/begetAi";

interface ChatRequest {
	question: string;
	includeSelection: boolean;
}

export class BegetChatViewProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = "begetAi.chatView";
	private view?: vscode.WebviewView;
	private readonly history: ChatMessage[] = [];

	constructor(private readonly context: vscode.ExtensionContext) {}

	resolveWebviewView(
		view: vscode.WebviewView,
		_context: vscode.WebviewViewResolveContext,
		_token: vscode.CancellationToken,
	): void {
		this.view = view;
		view.webview.options = {
			enableScripts: true,
			localResourceRoots: [this.context.extensionUri],
		};
		view.webview.html = this.getHtml(view.webview);
		view.webview.onDidReceiveMessage(
			(message: { type: string; request?: ChatRequest; text?: string }) => this.handleMessage(message),
			undefined,
			this.context.subscriptions,
		);
	}

	async open(): Promise<void> {
		await vscode.commands.executeCommand(`${BegetChatViewProvider.viewType}.focus`);
	}

	private async handleMessage(message: {
		type: string;
		request?: ChatRequest;
		text?: string;
	}): Promise<void> {
		if (message.type === "send" && message.request) {
			await this.sendMessage(message.request);
			return;
		}
		if (message.type === "clear") {
			this.history.length = 0;
			this.post({ type: "history", messages: [] });
			return;
		}
		if (message.type === "insert" && message.text) {
			await this.insertText(message.text);
			return;
		}
		if (message.type === "setApiKey") {
			await setApiKey(this.context);
		}
	}

	private async sendMessage(request: ChatRequest): Promise<void> {
		const question = request.question.trim();
		if (!question) {
			return;
		}

		let config = await loadEnvironment(this.context);
		if (!config) {
			const choice = await vscode.window.showWarningMessage(
				"Beget AI API key is not configured.",
				"Set API key",
			);
			if (choice !== "Set API key" || !(await setApiKey(this.context))) {
				this.post({ type: "error", text: "API key is not configured." });
				return;
			}
			config = await loadEnvironment(this.context);
		}
		if (!config) {
			return;
		}

		let codeContext = "";
		if (request.includeSelection) {
			const editor = vscode.window.activeTextEditor;
			if (editor) {
				const selection = editor.selection;
				const code = selection.isEmpty ? editor.document.getText() : editor.document.getText(selection);
				if (code.trim()) {
					codeContext = `\n\nLanguage: ${editor.document.languageId}\nCode:\n\`\`\`${editor.document.languageId}\n${code}\n\`\`\``;
				}
			}
		}

		this.history.push({ role: "user", content: `${question}${codeContext}` });
		this.post({
			type: "message",
			role: "user",
			text: question,
			loading: false,
		});
		this.post({ type: "loading", loading: true });

		try {
			const service = new BegetAiService(config);
			const answer = await service.ask([
				{
					role: "system",
					content:
						"You are a senior software engineer. Give clear, concise answers and include code when useful.",
				},
				...this.history,
			]);
			this.history.push({ role: "assistant", content: answer });
			this.post({ type: "loading", loading: false });
			this.post({ type: "message", role: "assistant", text: answer, loading: false });
		} catch (error) {
			this.history.pop();
			const text = error instanceof Error ? error.message : "Unknown Beget AI error";
			this.post({ type: "loading", loading: false });
			this.post({ type: "error", text });
		}
	}

	private async insertText(text: string): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			void vscode.window.showWarningMessage("Open a text editor to insert the answer.");
			return;
		}
		await editor.edit((builder) => {
			builder.replace(editor.selection, text);
		});
	}

	private post(message: unknown): void {
		void this.view?.webview.postMessage(message);
	}

	private getHtml(_webview: vscode.Webview): string {
		const nonce = this.createNonce();
		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>Beget AI Chat</title>
	<style>
		:root { color-scheme: light dark; }
		* { box-sizing: border-box; }
		body { margin: 0; height: 100vh; display: flex; flex-direction: column; font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-sideBar-background); }
		header { height: 38px; display: flex; align-items: center; justify-content: space-between; padding: 0 10px; border-bottom: 1px solid var(--vscode-panel-border); }
		header strong { font-size: 12px; }
		#messages { flex: 1; overflow-y: auto; padding: 12px 10px; }
		.message { margin: 0 0 12px; padding: 8px 10px; border-radius: 6px; white-space: pre-wrap; word-break: break-word; font-size: 13px; line-height: 1.45; }
		.user { background: var(--vscode-textBlockQuote-background); border-left: 2px solid var(--vscode-focusBorder); }
		.assistant { background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); }
		.error { background: var(--vscode-inputValidation-errorBackground); border: 1px solid var(--vscode-inputValidation-errorBorder); }
		.actions { display: flex; justify-content: flex-end; margin-top: 6px; }
		button { border: 0; border-radius: 3px; padding: 6px 9px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; }
		button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
		.loading { color: var(--vscode-descriptionForeground); font-size: 12px; display: none; padding: 4px 10px; }
		.composer { border-top: 1px solid var(--vscode-panel-border); padding: 8px; }
		.options { display: flex; align-items: center; gap: 6px; margin-bottom: 7px; font-size: 12px; }
		.input-row { display: flex; gap: 6px; }
		textarea { flex: 1; min-height: 58px; resize: vertical; padding: 7px; border: 1px solid var(--vscode-input-border); color: var(--vscode-input-foreground); background: var(--vscode-input-background); font-family: var(--vscode-editor-font-family); }
		textarea:focus { outline: 1px solid var(--vscode-focusBorder); }
	</style>
</head>
<body>
	<header>
		<strong>Beget AI</strong>
		<button id="clear" class="secondary" title="Clear chat">Clear</button>
	</header>
	<div id="messages"></div>
	<div id="loading" class="loading">Thinking...</div>
	<div class="composer">
		<div class="options"><label><input id="selection" type="checkbox" checked> Include selected code</label></div>
		<div class="input-row">
			<textarea id="question" placeholder="Ask about the code..."></textarea>
			<button id="send">Send</button>
		</div>
	</div>
	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();
		const messages = document.getElementById('messages');
		const question = document.getElementById('question');
		const loading = document.getElementById('loading');
		function escapeHtml(value) {
			return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
		}
		function addMessage(role, text, error) {
			const block = document.createElement('div');
			block.className = 'message ' + (error ? 'error' : role);
			block.innerHTML = escapeHtml(text);
			if (role === 'assistant' && !error) {
				const actions = document.createElement('div');
				actions.className = 'actions';
				const insert = document.createElement('button');
				insert.className = 'secondary';
				insert.textContent = 'Insert';
				insert.onclick = () => vscode.postMessage({ type: 'insert', text });
				actions.appendChild(insert);
				block.appendChild(actions);
			}
			messages.appendChild(block);
			messages.scrollTop = messages.scrollHeight;
		}
		function send() {
			const value = question.value.trim();
			if (!value) return;
			vscode.postMessage({
				type: 'send',
				request: { question: value, includeSelection: document.getElementById('selection').checked }
			});
			question.value = '';
		}
		document.getElementById('send').onclick = send;
		document.getElementById('clear').onclick = () => {
			messages.replaceChildren();
			vscode.postMessage({ type: 'clear' });
		};
		question.addEventListener('keydown', event => {
			if (event.key === 'Enter' && !event.shiftKey) {
				event.preventDefault();
				send();
			}
		});
		window.addEventListener('message', event => {
			const message = event.data;
			if (message.type === 'loading') loading.style.display = message.loading ? 'block' : 'none';
			if (message.type === 'message') addMessage(message.role, message.text, false);
			if (message.type === 'error') addMessage('assistant', message.text, true);
		});
	</script>
</body>
</html>`;
	}

	private createNonce(): string {
		let text = "";
		const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
		for (let i = 0; i < 32; i++) {
			text += chars.charAt(Math.floor(Math.random() * chars.length));
		}
		return text;
	}
}
