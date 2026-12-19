import * as vscode from "vscode";
import { loadEnvironment } from "../../config/env";
import {
	getModels,
	getModel,
	getSystemPrompt,
	setActiveModel,
	setApiKey,
} from "../../config/settings";
import { BegetAiService, ChatMessage as ApiChatMessage } from "../../services/begetAi";
import { SessionStore } from "../../chat/sessionStore";
import { buildChatHtml } from "./chatHtmlBuilder";
import { DiffPreviewProvider, EditTarget } from "../diffPreview";
import { OutputChannel } from "../output";
import { runManageModels } from "../../commands/manageModels";
import {
	formatLocalizedDuration,
	getWebviewLocale,
	getWebviewTranslations,
} from "../../config/localization";

export interface ChatRequest {
	question: string;
}

export function getChatConfiguration(context: vscode.ExtensionContext): {
	fontSize: number;
	fontFamily: string;
	width: number;
	models: Array<{ name: string; code: string; inputPrice?: number; outputPrice?: number }>;
	activeModel: string;
	locale: "ru" | "en";
	i18n: Record<string, string>;
} {
	const settings = vscode.workspace.getConfiguration("begetAi");
	const configuredFontFamily = settings.get<string>("chatFontFamily", "").trim();
	return {
		fontSize: settings.get<number>("chatFontSize", 13),
		fontFamily: configuredFontFamily
			? `${configuredFontFamily}, var(--vscode-font-family)`
			: "var(--vscode-font-family)",
		width: settings.get<number>("chatWidth", 420),
		models: getModels(),
		activeModel: getModel(context),
		locale: getWebviewLocale(),
		i18n: getWebviewTranslations(),
	};
}

function formatRoubles(value: number): string {
	const rounded = Math.round(value * 100) / 100;
	return rounded.toFixed(2).replace(/\.?0+$/, "");
}

export class BegetChatViewProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = "begetAi.chatView";
	private view?: vscode.WebviewView;
	private activeRequestController?: AbortController;
	private requestWasCancelled = false;
	private activeModelCode: string;
	private lastTarget?: EditTarget;
	private lastTextTarget?: EditTarget;
	private viewDisposables: vscode.Disposable[] = [];
	private readonly chatRulesKey = "begetAi.chatRules";

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly diffPreview: DiffPreviewProvider,
		private readonly output: OutputChannel,
		private readonly sessions: SessionStore,
	) {
		this.activeModelCode = getModel(context);
	}

	resolveWebviewView(
		view: vscode.WebviewView,
		_context: vscode.WebviewViewResolveContext,
		_token: vscode.CancellationToken,
	): void {
		for (const disposable of this.viewDisposables) {
			disposable.dispose();
		}
		this.viewDisposables = [];
		this.view = view;
		view.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")],
		};
		view.webview.html = buildChatHtml(this.context, view.webview);
		const receiveMessageDisposable = view.webview.onDidReceiveMessage(
			(message: { type: string; request?: ChatRequest; text?: string; code?: string }) =>
				this.handleMessage(message),
			undefined,
		);
		const syncContext = () => this.pushEditorContext();
		this.viewDisposables = [
			receiveMessageDisposable,
			vscode.window.onDidChangeActiveTextEditor(syncContext),
			vscode.window.onDidChangeTextEditorSelection(syncContext),
			view.onDidDispose(() => {
				for (const disposable of this.viewDisposables) {
					disposable.dispose();
				}
				this.viewDisposables = [];
				if (this.view === view) {
					this.view = undefined;
				}
			}),
		];
	}

	async open(): Promise<void> {
		await vscode.commands.executeCommand(`${BegetChatViewProvider.viewType}.focus`);
	}

	async refresh(): Promise<void> {
		this.activeModelCode = getModel(this.context);
		if (this.view) {
			this.view.webview.html = buildChatHtml(this.context, this.view.webview);
		}
	}

	private async handleMessage(message: {
		type: string;
		request?: ChatRequest;
		text?: string;
		code?: string;
		id?: string;
	}): Promise<void> {
		if (message.type === "ready") {
			this.pushEditorContext();
			this.postHydratedState();
		} else if (message.type === "send" && message.request) {
			const handled = await this.handleSlashCommand(message.request.question);
			if (!handled) {
				await this.sendMessage(message.request);
			}
		} else if (message.type === "clear") {
			this.activeRequestController?.abort();
			this.activeRequestController = undefined;
			this.requestWasCancelled = true;
			this.sessions.createNew();
			this.postHydratedState();
			this.post({ type: "loading", loading: false });
		} else if (message.type === "newSession") {
			this.activeRequestController?.abort();
			this.activeRequestController = undefined;
			this.requestWasCancelled = true;
			this.sessions.createNew();
			this.postHydratedState();
			this.post({ type: "loading", loading: false });
		} else if (message.type === "switchSession" && message.id) {
			this.activeRequestController?.abort();
			this.activeRequestController = undefined;
			this.requestWasCancelled = true;
			this.sessions.setActive(message.id);
			this.postHydratedState();
			this.post({ type: "loading", loading: false });
		} else if (message.type === "deleteSession" && message.id) {
			this.activeRequestController?.abort();
			this.activeRequestController = undefined;
			this.requestWasCancelled = true;
			this.sessions.delete(message.id);
			this.sessions.getOrCreateActive();
			this.postHydratedState();
			this.post({ type: "loading", loading: false });
		} else if (message.type === "cancel") {
			this.activeRequestController?.abort();
			this.requestWasCancelled = true;
		} else if (message.type === "insert" && message.text) {
			await this.insertText(message.text);
		} else if (message.type === "applyDiff" && message.text) {
			await this.applyDiff(message.text);
		} else if (message.type === "setApiKey") {
			await setApiKey(this.context);
		} else if (message.type === "switchModel" && message.code) {
			await setActiveModel(message.code, this.context);
			this.activeModelCode = message.code;
			this.post({ type: "modelSelected", code: message.code });
		} else if (message.type === "manageModels") {
			await runManageModels(this.context, this.output, (models, activeModel) => {
				this.activeModelCode = activeModel;
				this.post({ type: "modelsUpdated", models, activeModel });
			});
		}
	}

	private async sendMessage(request: ChatRequest): Promise<void> {
		let question = request.question.trim();
		if (!question) {
			return;
		}
		this.activeModelCode = getModel(this.context);
		let requestSessionId: string | undefined;
		let requestController: AbortController | undefined;
		const slashMatch = /^\/(explain|fix|tests|review)(?:\s+([\s\S]*))?$/i.exec(question);
		if (slashMatch) {
			const command = slashMatch[1].toLowerCase();
			const detail = (slashMatch[2] || "").trim();
			if (command === "explain") {
				question = detail
					? vscode.l10n.t(
							"Explain the selected code or file in detail. Additional question: {0}",
							detail,
						)
					: vscode.l10n.t("Explain the selected code or file in detail.");
			} else if (command === "fix") {
				question = detail
					? vscode.l10n.t(
							"Find and fix errors in the selected code or file. Additional requirement: {0}",
							detail,
						)
					: vscode.l10n.t("Find and fix errors in the selected code or file.");
			} else if (command === "tests") {
				question = detail
					? vscode.l10n.t(
							"Write unit tests for the selected code or file. Additional requirement: {0}",
							detail,
						)
					: vscode.l10n.t("Write unit tests for the selected code or file.");
			} else {
				const baseReviewPrompt = vscode.l10n.t(
					"Review the selected code or file. Do NOT write or rewrite the full code; provide an analytical assessment of what should be improved. Format your response strictly into four numbered sections:\n1. Done well (Сделано верно)\n2. Critical bugs (Критичные ошибки)\n3. Recommended fixes (Желательно исправить)\n4. Possible improvements (Можно улучшить)",
				);
				question = detail
					? `${baseReviewPrompt}\n\nAdditional requirement: ${detail}`
					: baseReviewPrompt;
			}
		}

		const requestStartedAt = Date.now();
		try {
			let config = await loadEnvironment(this.context);
			if (!config) {
				const choice = await vscode.window.showWarningMessage(
					"Beget AI API key is not configured.",
					"Set API key",
				);
				if (choice !== "Set API key" || !(await setApiKey(this.context))) {
					const text = "API key is not configured.";
					this.post({ type: "error", text });
					this.output.fail(`[${new Date().toISOString()}] ${text}`);
					return;
				}
				config = await loadEnvironment(this.context);
			}
			if (!config) {
				const text = "API key could not be loaded.";
				this.post({ type: "error", text });
				this.output.fail(`[${new Date().toISOString()}] ${text}`);
				return;
			}
			config.model = this.activeModelCode;

			let codeContext = "";
			const target = this.getLastTextTarget();
			if (target) {
				this.lastTarget = target;
				const code = target.selection.isEmpty
					? target.document.getText()
					: target.document.getText(target.selection);
				if (code.trim()) {
					codeContext = `\n\nLanguage: ${target.document.languageId}\nCode:\n\`\`\`${target.document.languageId}\n${code}\n\`\`\``;
				}
			} else {
				this.lastTarget = undefined;
			}

			const session = this.sessions.getOrCreateActive();
			if (!session) {
				return;
			}
			requestSessionId = session.id;
			const contextReference =
				target && codeContext
					? {
							filePath: vscode.workspace.asRelativePath(target.document.uri, false),
							startLine: target.selection.isEmpty ? 1 : target.selection.start.line + 1,
							endLine: target.selection.isEmpty
								? target.document.lineCount
								: target.selection.end.line + 1,
						}
					: undefined;
			this.sessions.appendMessage(session.id, {
				role: "user",
				content: question,
				createdAt: requestStartedAt,
				metadata: { timestamp: new Date(requestStartedAt).toISOString() },
				context: contextReference,
			});
			this.postSessionSummaries();
			this.post({
				type: "message",
				role: "user",
				text: question,
				loading: false,
				metadata: { timestamp: new Date(requestStartedAt).toISOString() },
			});
			this.post({ type: "loading", loading: true });
			this.output.start(
				`[${new Date().toISOString()}] Sending chat request to ${config.model} (${config.apiUrl})`,
			);

			this.requestWasCancelled = false;
			const service = new BegetAiService(config);
			requestController = new AbortController();
			this.activeRequestController = requestController;
			const updatedSession = this.sessions.activeSession ?? session;
			const messagesForRequest: ApiChatMessage[] = [...updatedSession.messages].map((message) => ({
				role: message.role,
				content: message.content,
			}));
			if (codeContext) {
				messagesForRequest[messagesForRequest.length - 1] = {
					role: "user",
					content: `${question}${codeContext}`,
				};
			}
			const answer = await service.ask(
				[
					{
						role: "system",
						content: getSystemPrompt(this.buildSystemPrompt()),
					},
					...messagesForRequest,
				],
				requestController.signal,
			);
			if (this.activeRequestController === requestController) {
				this.activeRequestController = undefined;
			}
			const usage = service.getLastUsage();
			const durationMilliseconds = Date.now() - requestStartedAt;
			const modelMeta = getModels().find((model) => model.code === config.model);
			let costLabel = "";
			if (
				usage &&
				modelMeta &&
				(modelMeta.inputPrice !== undefined || modelMeta.outputPrice !== undefined)
			) {
				const cost =
					(usage.promptTokens / 1_000_000) * (modelMeta.inputPrice ?? 0) +
					(usage.completionTokens / 1_000_000) * (modelMeta.outputPrice ?? 0);
				costLabel = `${formatRoubles(cost)} ₽`;
			}
			const assistantMetadata = {
				timestamp: new Date().toISOString(),
				model: modelMeta?.name || config.model,
				tokens: usage?.totalTokens ?? 0,
				cost: costLabel,
				duration: this.formatDuration(durationMilliseconds),
			};
			this.sessions.appendMessage(requestSessionId, {
				role: "assistant",
				content: answer,
				createdAt: Date.now(),
				metadata: assistantMetadata,
			});
			this.postSessionSummaries();
			if (this.sessions.activeSession?.id === requestSessionId) {
				this.post({ type: "loading", loading: false });
				this.post({
					type: "message",
					role: "assistant",
					text: answer,
					loading: false,
					metadata: assistantMetadata,
				});
			}
			this.output.appendLine(
				`[${new Date().toISOString()}] Chat response received${usage?.totalTokens ? `; tokens: ${usage.totalTokens}` : ""}`,
			);
		} catch (error) {
			this.sessions.removeLastMessage(requestSessionId ?? "", "user");
			if (requestController && this.activeRequestController === requestController) {
				this.activeRequestController = undefined;
			}
			this.postSessionSummaries();
			const isActiveRequestSession =
				requestSessionId !== undefined && this.sessions.activeSession?.id === requestSessionId;
			if (isActiveRequestSession) {
				this.post({ type: "loading", loading: false });
			}
			if (
				this.requestWasCancelled ||
				(error instanceof Error && (error.name === "AbortError" || error.name === "APIUserAbortError"))
			) {
				this.requestWasCancelled = false;
				return;
			}
			const text = error instanceof Error ? error.message : "Unknown Beget AI error";
			if (isActiveRequestSession) {
				this.post({ type: "error", text });
				this.output.fail(`[${new Date().toISOString()}] Chat request failed: ${text}`);
			}
		}
	}

	private async handleSlashCommand(question: string): Promise<boolean> {
		const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(question.trim());
		if (!match) {
			return false;
		}

		const command = match[1].toLowerCase();
		const argument = (match[2] || "").trim();
		if (command === "clear") {
			this.activeRequestController?.abort();
			this.activeRequestController = undefined;
			this.requestWasCancelled = true;
			this.sessions.createNew();
			this.post({ type: "loading", loading: false });
			this.postHydratedState();
			this.post({
				type: "message",
				role: "assistant",
				text: vscode.l10n.t("Context closed. Starting a new conversation."),
			});
			return true;
		}
		if (command === "remember") {
			if (!argument) {
				this.post({
					type: "error",
					text: vscode.l10n.t("Specify a rule after the /remember command."),
				});
				return true;
			}
			const rules = this.getChatRules();
			if (!rules.some((rule) => rule.toLowerCase() === argument.toLowerCase())) {
				rules.push(argument);
				await this.context.workspaceState.update(this.chatRulesKey, rules);
			}
			const session = this.sessions.getOrCreateActive();
			if (!session) {
				return true;
			}
			this.sessions.appendMessage(session.id, {
				role: "user",
				content: `/remember ${argument}`,
				createdAt: Date.now(),
				metadata: { timestamp: new Date().toISOString() },
			});
			this.sessions.appendMessage(session.id, {
				role: "assistant",
				content: vscode.l10n.t("Rule saved."),
				createdAt: Date.now(),
			});
			this.postSessionSummaries();
			this.post({
				type: "message",
				role: "user",
				text: `/remember ${argument}`,
				metadata: { timestamp: new Date().toISOString() },
			});
			this.post({ type: "message", role: "assistant", text: vscode.l10n.t("Rule saved.") });
			return true;
		}
		if (command === "rules") {
			const rules = this.getChatRules();
			const text = rules.length
				? vscode.l10n.t("Saved rules:\n{0}", rules.map((rule) => `• ${rule}`).join("\n"))
				: vscode.l10n.t("No saved rules yet.");
			this.post({ type: "message", role: "assistant", text });
			return true;
		}
		return false;
	}

	private getChatRules(): string[] {
		const rules = this.context.workspaceState.get<unknown>(this.chatRulesKey, []);
		return Array.isArray(rules)
			? rules
					.filter((rule): rule is string => typeof rule === "string")
					.map((rule) => rule.trim())
					.filter(Boolean)
			: [];
	}

	private buildSystemPrompt(): string {
		const rules = this.getChatRules();
		const base =
			"You are a senior software engineer. Give clear, concise answers and include code when useful. When asked to modify or fix code, return the complete updated code block without placeholders or omitted lines.";
		if (!rules.length) {
			return base;
		}
		return `${base}\n\nPersistent user rules:\n${rules.map((rule) => `- ${rule}`).join("\n")}`;
	}

	private async insertText(text: string): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			void vscode.window.showWarningMessage(vscode.l10n.t("Open a text editor to insert the answer."));
			return;
		}
		await editor.edit((builder) => {
			builder.replace(editor.selection, text);
		});
	}

	private async applyDiff(code: string): Promise<void> {
		if (this.lastTarget && !this.lastTarget.document.isClosed) {
			await this.diffPreview.openDiff(this.lastTarget, code);
			return;
		}

		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.document.uri.scheme !== "file") {
			void vscode.window.showWarningMessage(
				vscode.l10n.t("Open a file in the editor to apply changes."),
			);
			return;
		}
		await this.diffPreview.openDiff({ document: editor.document, selection: editor.selection }, code);
	}

	private post(message: unknown): void {
		void this.view?.webview.postMessage(message);
	}

	private postHydratedState(): void {
		const session = this.sessions.getOrCreateActive();
		if (!session) {
			return;
		}
		this.activeModelCode = getModel(this.context);
		this.post({
			type: "hydrate",
			activeModel: this.activeModelCode,
			sessions: this.sessions.sessions.map((item) => ({
				id: item.id,
				title: item.title,
				updatedAt: item.updatedAt,
			})),
			activeSessionId: session.id,
			messages: session.messages,
		});
	}

	private postSessionSummaries(): void {
		const session = this.sessions.activeSession;
		if (!session) {
			return;
		}
		this.post({
			type: "sessionsUpdated",
			sessions: this.sessions.sessions.map((item) => ({
				id: item.id,
				title: item.title,
				updatedAt: item.updatedAt,
			})),
			activeSessionId: session.id,
		});
	}

	private formatDuration(milliseconds: number): string {
		return formatLocalizedDuration(milliseconds);
	}

	private pushEditorContext(): void {
		const editor = vscode.window.activeTextEditor;
		if (editor && editor.document.uri.scheme === "file") {
			this.lastTextTarget = {
				document: editor.document,
				selection: editor.selection,
			};
		}

		const target = this.getLastTextTarget();
		if (!target) {
			this.post({ type: "contextUpdate", label: "" });
			return;
		}
		const fileName = target.document.fileName.split(/[\\/]/).pop() ?? "";
		const sel = target.selection;
		if (sel.isEmpty) {
			this.post({ type: "contextUpdate", label: fileName, fileName });
			return;
		}
		const from = sel.start.line + 1;
		const to = sel.end.line + 1;
		const range = from === to ? String(from) : `${from}-${to}`;
		this.post({ type: "contextUpdate", label: `${fileName}:${range}`, fileName });
	}

	private getLastTextTarget(): EditTarget | undefined {
		if (this.lastTextTarget && !this.lastTextTarget.document.isClosed) {
			return this.lastTextTarget;
		}
		this.lastTextTarget = undefined;
		return undefined;
	}
}
