import * as vscode from "vscode";
import * as fs from "fs";
import { loadEnvironment } from "../../config/env";
import {
	getModels,
	getModel,
	getSystemPrompt,
	getBaseSystemPrompt,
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
import {
	calculateRequestCostRoubles,
	formatRoubles,
	normalizeChatRules,
	parseSlashCommand,
} from "../../utils/chatPure";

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
		try {
			await vscode.commands.executeCommand(`${BegetChatViewProvider.viewType}.focus`);
		} catch (error) {
			const text = error instanceof Error ? error.message : "Chat command is not registered.";
			this.output.logError(`Failed to open chat: ${text}`);
			void vscode.window.showErrorMessage(vscode.l10n.t("Could not open Beget AI chat."));
		}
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
		query?: string;
	}): Promise<void> {
		switch (message.type) {
			case "ready":
				this.pushEditorContext();
				this.postHydratedState();
				break;
			case "send":
				if (message.request) {
					await this.routeSend(message.request);
				}
				break;
			case "clear":
			case "newSession":
				this.resetActiveRequest();
				this.sessions.createNew();
				this.postHydratedState();
				this.post({ type: "loading", loading: false });
				break;
			case "switchSession":
				if (message.id) {
					this.resetActiveRequest();
					this.sessions.setActive(message.id);
					this.postHydratedState();
					this.post({ type: "loading", loading: false });
				}
				break;
			case "deleteSession":
				if (message.id) {
					this.resetActiveRequest();
					this.sessions.delete(message.id);
					this.sessions.getOrCreateActive();
					this.postHydratedState();
					this.post({ type: "loading", loading: false });
				}
				break;
			case "cancel":
				this.cancelActiveRequest();
				break;
			case "insert":
				if (message.text) {
					await this.insertText(message.text);
				}
				break;
			case "applyDiff":
				if (message.text) {
					await this.applyDiff(message.text);
				}
				break;
			case "setApiKey":
				await setApiKey(this.context);
				break;
			case "switchModel":
				if (message.code) {
					await setActiveModel(message.code, this.context);
					this.activeModelCode = message.code;
					this.post({ type: "modelSelected", code: message.code });
				}
				break;
			case "manageModels":
				await runManageModels(this.context, this.output, (models, activeModel) => {
					this.activeModelCode = activeModel;
					this.post({ type: "modelsUpdated", models, activeModel });
				});
				break;
			case "searchSessions":
				this.postSessionSearch(message.query ?? "");
				break;
			case "exportSession":
				await this.exportActiveSession();
				break;
		}
	}

	private resetActiveRequest(): void {
		this.activeRequestController?.abort();
		this.activeRequestController = undefined;
		this.requestWasCancelled = true;
	}

	private cancelActiveRequest(): void {
		this.activeRequestController?.abort();
		this.requestWasCancelled = true;
	}

	private async routeSend(request: ChatRequest): Promise<void> {
		const handled = await this.handleSlashCommand(request.question);
		if (!handled) {
			await this.sendMessage(request);
		}
	}

	private postSessionSearch(query: string): void {
		const normalized = query.trim().toLowerCase();
		const sessions = this.sessions.sessions
			.filter((session) =>
				!normalized ||
				session.title.toLowerCase().includes(normalized) ||
				session.messages.some((message) => message.content.toLowerCase().includes(normalized)),
			)
			.map((session) => ({
				id: session.id,
				title: session.title,
				updatedAt: session.updatedAt,
			}));
		this.post({ type: "sessionsUpdated", sessions, activeSessionId: this.sessions.activeSession?.id });
	}

	private async exportActiveSession(): Promise<void> {
		const session = this.sessions.activeSession;
		if (!session) {
			return;
		}
		const uri = await vscode.window.showSaveDialog({
			defaultUri: vscode.Uri.file(`beget-chat-${session.id}.md`),
			filters: { Markdown: ["md"], JSON: ["json"] },
		});
		if (!uri) {
			return;
		}
		const content = uri.fsPath.toLowerCase().endsWith(".json")
			? JSON.stringify(session, null, 2)
			: `# ${session.title}\n\n` +
				session.messages
					.filter((message) => message.role === "user" || message.role === "assistant")
					.map((message) => `## ${message.role === "user" ? "User" : "Assistant"}\n\n${message.content}`)
					.join("\n\n");
		try {
			await fs.promises.writeFile(uri.fsPath, content, "utf8");
		} catch (error) {
			const text = error instanceof Error ? error.message : "Unknown export error";
			this.output.logError(`Chat export failed: ${text}`);
			void vscode.window.showErrorMessage(vscode.l10n.t("Could not export the chat."));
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
		const slashCommand = parseSlashCommand(question);
		if (slashCommand && ["explain", "fix", "tests", "review"].includes(slashCommand.command)) {
			const command = slashCommand.command;
			const detail = slashCommand.argument;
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
					? vscode.l10n.t("{0}\n\nAdditional requirement: {1}", baseReviewPrompt, detail)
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
					this.output.logError(text);
					return;
				}
				config = await loadEnvironment(this.context);
			}
			if (!config) {
				const text = "API key could not be loaded.";
				this.post({ type: "error", text });
				this.output.logError(text);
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
			this.output.logInfo(`Sending chat request to ${config.model} (${config.apiUrl})`);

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
			let streamedAnswer = "";
			const answer = await service.ask(
				[
					{
						role: "system",
						content: getSystemPrompt(this.buildSystemPrompt()),
					},
					...messagesForRequest,
				],
				requestController.signal,
				(_chunk, completeAnswer) => {
					streamedAnswer = completeAnswer;
					if (this.sessions.activeSession?.id === requestSessionId) {
						this.post({
							type: "assistantChunk",
							text: streamedAnswer,
							loading: true,
						});
					}
				},
			);
			if (this.activeRequestController === requestController) {
				this.activeRequestController = undefined;
			}
			const usage = service.getLastUsage();
			const durationMilliseconds = Date.now() - requestStartedAt;
			const modelMeta = getModels().find((model) => model.code === config.model);
			let costLabel = "";
			const cost = calculateRequestCostRoubles(usage, modelMeta);
			if (cost !== undefined) {
				costLabel = `${formatRoubles(cost)} ₽`;
			}
			const assistantMetadata = {
				timestamp: new Date().toISOString(),
				model: modelMeta?.name || config.model,
				tokens: usage?.totalTokens ?? 0,
				cost: costLabel,
				duration: formatLocalizedDuration(durationMilliseconds),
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
			this.output.logInfo(
				`Chat response received${usage?.totalTokens ? `; tokens: ${usage.totalTokens}` : ""}`,
			);
		} catch (error) {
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
				this.sessions.markLastMessageCancelled(requestSessionId ?? "", "user");
				this.postSessionSummaries();
				if (isActiveRequestSession) {
					this.post({ type: "loading", loading: false });
				}
				return;
			}
			this.sessions.removeLastMessage(requestSessionId ?? "", "user");
			this.postSessionSummaries();
			const text = error instanceof Error ? error.message : "Unknown Beget AI error";
			if (isActiveRequestSession) {
				this.post({ type: "error", text });
				this.output.logError(`Chat request failed: ${text}`);
			}
		}
	}

	private async handleSlashCommand(question: string): Promise<boolean> {
		const slashCommand = parseSlashCommand(question);
		if (!slashCommand) {
			return false;
		}

		const command = slashCommand.command;
		const argument = slashCommand.argument;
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
		return normalizeChatRules(rules);
	}

	private buildSystemPrompt(): string {
		const rules = this.getChatRules();
		const base = getBaseSystemPrompt();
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
		if (!this.view) {
			return;
		}
		void this.view.webview.postMessage(message).then(undefined, (error) => {
			const text = error instanceof Error ? error.message : "Unknown webview postMessage error";
			this.output.logError(`postMessage failed: ${text}`);
		});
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
