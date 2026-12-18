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

	async refresh(): Promise<void> {
		if (this.view) {
			this.view.webview.html = this.getHtml(this.view.webview);
		}
	}

	private async handleMessage(message: {
		type: string;
		request?: ChatRequest;
		text?: string;
		code?: string;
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
			return;
		}
		if (message.type === "switchModel" && message.code) {
			await vscode.workspace
				.getConfiguration("begetAi")
				.update("model", message.code, vscode.ConfigurationTarget.Global);
			this.post({ type: "modelSelected", code: message.code });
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
		const settings = vscode.workspace.getConfiguration("begetAi");
		const fontSize = settings.get<number>("chatFontSize", 13);
		const configuredFontFamily = settings.get<string>("chatFontFamily", "").trim();
		const fontFamily = configuredFontFamily
			? `${JSON.stringify(configuredFontFamily)}, var(--vscode-font-family)`
			: "var(--vscode-font-family)";
		const preferredWidth = settings.get<number>("chatWidth", 420);
		const modelCatalog = settings.get<Array<{ name: string; code: string }>>("models", [
			{ name: "DeepSeek V4.1 Flash", code: "deepseek-v4.1-flash-1017" },
		]);
		const activeModel = settings.get<string>("model", "deepseek-v4.1-flash-1017");
		const modelsJson = JSON.stringify(modelCatalog).replace(/</g, "\\u003c");
		const activeModelJson = JSON.stringify(activeModel);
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
		body { margin: 0; height: 100vh; max-width: 100%; display: flex; flex-direction: column; font-family: ${fontFamily}; color: var(--vscode-foreground); background: var(--vscode-sideBar-background); }
		header { height: 38px; display: flex; align-items: center; justify-content: space-between; padding: 0 12px; }
		header strong { font-size: ${fontSize}px; font-weight: 600; }
		#messages { flex: 1; overflow-y: auto; padding: 8px 10px 12px; }
		.message { margin: 0 0 12px; padding: 8px 10px; border-radius: 8px; white-space: pre-wrap; word-break: break-word; font-size: ${fontSize}px; line-height: 1.55; }
		.user { background: var(--vscode-textBlockQuote-background); border-left: 2px solid var(--vscode-focusBorder); }
		.assistant { background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); }
		.error { background: var(--vscode-inputValidation-errorBackground); border: 1px solid var(--vscode-inputValidation-errorBorder); }
		.actions { display: flex; justify-content: flex-end; margin-top: 6px; }
		button { border: 0; border-radius: 6px; padding: 6px 9px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; font-size: ${fontSize}px; }
		button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
		.loading { color: var(--vscode-descriptionForeground); font-size: 12px; display: none; padding: 4px 10px; }
		.composer { margin: 0 10px 10px; border: 1px solid var(--vscode-input-border); border-radius: 9px; background: var(--vscode-input-background); box-shadow: 0 2px 10px rgba(0, 0, 0, 0.12); }
		.composer:focus-within { border-color: var(--vscode-focusBorder); }
		textarea { width: 100%; min-height: 62px; max-height: 180px; resize: vertical; padding: 10px 12px 6px; border: 0; outline: 0; color: var(--vscode-input-foreground); background: transparent; font-family: ${fontFamily}; font-size: ${fontSize}px; line-height: 1.45; }
		textarea::placeholder { color: var(--vscode-input-placeholderForeground); }
		.toolbar { min-height: 38px; display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 5px 7px; }
		.left-actions, .right-actions { display: flex; align-items: center; gap: 5px; min-width: 0; }
		.chip { height: 28px; display: inline-flex; align-items: center; gap: 5px; border: 0; border-radius: 14px; padding: 0 9px; color: var(--vscode-descriptionForeground); background: transparent; font-size: 12px; white-space: nowrap; }
		.chip:hover { background: var(--vscode-toolbar-hoverBackground); }
		.plus { width: 28px; height: 28px; border-radius: 50%; padding: 0; color: var(--vscode-descriptionForeground); background: transparent; font-size: 18px; }
		.send { min-width: 34px; height: 28px; border-radius: 14px; padding: 0 10px; }
		.model-select { max-width: 150px; height: 28px; border: 0; border-radius: 14px; padding: 0 24px 0 9px; color: var(--vscode-descriptionForeground); background: var(--vscode-toolbar-hoverBackground); font-size: 12px; }
	</style>
</head>
<body>
	<header>
		<strong>Beget AI Chat</strong>
		<button id="clear" class="secondary" title="Clear chat">Clear</button>
	</header>
	<div id="messages"></div>
	<div id="loading" class="loading">Thinking...</div>
	<div class="composer">
		<textarea id="question" placeholder="Поручите что угодно"></textarea>
		<div class="toolbar">
			<div class="left-actions">
				<button id="add" class="plus" title="Include selected code" aria-label="Include selected code">+</button>
				<label class="chip" title="Include selected code"><input id="selection" type="checkbox" checked> Selected code</label>
				<button class="chip" title="Current editor context">IDE Context</button>
			</div>
			<div class="right-actions">
				<select id="modelSelect" class="model-select" title="Beget AI model"></select>
				<button id="send" class="send" title="Send"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" class="bi bi-arrow-up-circle-fill" viewBox="0 0 16 16">
  <path d="M16 8A8 8 0 1 0 0 8a8 8 0 0 0 16 0m-7.5 3.5a.5.5 0 0 1-1 0V5.707L5.354 7.854a.5.5 0 1 1-.708-.708l3-3a.5.5 0 0 1 .708 0l3 3a.5.5 0 0 1-.708.708L8.5 5.707z"/>
</svg></button>
			</div>
		</div>
	</div>
	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();
		const models = ${modelsJson};
		const modelSelect = document.getElementById('modelSelect');
		let activeModel = ${activeModelJson};
		for (const model of models) {
			const option = document.createElement('option');
			option.value = model.code;
			option.textContent = model.name;
			option.selected = model.code === activeModel;
			modelSelect.appendChild(option);
		}
		modelSelect.addEventListener('change', () => {
			activeModel = modelSelect.value;
			vscode.postMessage({ type: 'switchModel', code: activeModel });
		});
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
		document.getElementById('add').onclick = () => {
			const selection = document.getElementById('selection');
			selection.checked = !selection.checked;
		};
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
