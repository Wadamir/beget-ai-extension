import * as vscode from "vscode";
import { EnvironmentConfig, loadEnvironment } from "../../config/env";
import {
	getModels,
	getModel,
	getSystemPrompt,
	getBaseSystemPrompt,
	setActiveModel,
	setApiKey,
	getReasoningEffort,
	setReasoningEffort,
	ReasoningEffort,
} from "../../config/settings";
import { BegetAiService, ChatMessage as ApiChatMessage } from "../../services/begetAi";
import { ChatSession, SessionStore } from "../../chat/sessionStore";
import { buildChatHtml } from "./chatHtmlBuilder";
import { DiffPreviewProvider, EditTarget } from "../diffPreview";
import { OutputChannel } from "../output";
import { runManageModels } from "../../commands/manageModels";
import {
	buildSlashCommandPrompt,
	formatLocalizedDuration,
	getWebviewLocale,
	getWebviewTranslations,
	SlashPromptCommand,
} from "../../config/localization";
import {
	calculateRequestCostRoubles,
	formatChatMarkdown,
	formatRoubles,
	normalizeChatRules,
	parseSlashCommand,
} from "../../utils/chatPure";

export interface ChatRequest {
	question: string;
}

export type BegetAiServiceFactory = (config: EnvironmentConfig) => BegetAiService;

export type ChatWebviewMessage =
	| { type: "ready" }
	| { type: "send"; request: ChatRequest }
	| { type: "clear" }
	| { type: "newSession" }
	| { type: "switchSession"; id: string }
	| { type: "deleteSession"; id: string }
	| { type: "cancel" }
	| { type: "insert"; text: string }
	| { type: "applyDiff"; text: string }
	| { type: "setApiKey" }
	| { type: "switchModel"; code: string }
	| { type: "switchReasoningEffort"; effort: ReasoningEffort }
	| { type: "manageModels" }
	| { type: "searchSessions"; query: string }
	| { type: "exportSession" };

export function getChatConfiguration(context: vscode.ExtensionContext): {
	fontSize: number;
	fontFamily: string;
	width: number;
	models: Array<{ name: string; code: string; inputPrice?: number; outputPrice?: number }>;
	activeModel: string;
	reasoningEffort: ReasoningEffort;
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
		reasoningEffort: getReasoningEffort(context),
		locale: getWebviewLocale(),
		i18n: getWebviewTranslations(),
	};
}

export class BegetChatViewProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = "begetAi.chatView";
	private view?: vscode.WebviewView;
	private activeRequestController?: AbortController;
	private lastTarget?: EditTarget;
	private lastTextTarget?: EditTarget;
	private viewDisposables: vscode.Disposable[] = [];
	private selectionContextTimer?: NodeJS.Timeout;
	private readonly chatRulesKey = "begetAi.chatRules";

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly diffPreview: DiffPreviewProvider,
		private readonly output: OutputChannel,
		private readonly sessions: SessionStore,
		private readonly createService: BegetAiServiceFactory = (config) => new BegetAiService(config),
	) {}

	private get activeModelCode(): string {
		return getModel(this.context);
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
			(message: ChatWebviewMessage) => {
				void this.handleMessage(message).catch((error) => {
					const text = error instanceof Error ? error.message : "Unknown chat error";
					this.output.logError(`Chat action failed: ${text}`);
					this.post({ type: "error", text });
				});
			},
			undefined,
		);
		const syncContext = () => this.pushEditorContext();
		const syncSelectionContext = () => {
			if (this.selectionContextTimer) {
				clearTimeout(this.selectionContextTimer);
			}
			this.selectionContextTimer = setTimeout(syncContext, 150);
		};
		this.viewDisposables = [
			receiveMessageDisposable,
			vscode.window.onDidChangeActiveTextEditor(syncContext),
			vscode.window.onDidChangeTextEditorSelection(syncSelectionContext),
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration("begetAi.model")) {
					this.post({ type: "modelSelected", code: this.activeModelCode });
				}
				if (event.affectsConfiguration("begetAi.reasoningEffort")) {
					this.post({
						type: "reasoningEffortSelected",
						effort: getReasoningEffort(this.context),
					});
				}
			}),
			view.onDidDispose(() => {
				if (this.selectionContextTimer) {
					clearTimeout(this.selectionContextTimer);
					this.selectionContextTimer = undefined;
				}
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
		if (this.view) {
			this.postHydratedState();
			this.post({
				type: "modelsUpdated",
				models: getModels(),
				activeModel: this.activeModelCode,
			});
			const configuration = getChatConfiguration(this.context);
			this.post({
				type: "configurationUpdated",
				fontSize: configuration.fontSize,
				fontFamily: configuration.fontFamily,
				width: configuration.width,
			});
		}
	}

	private async handleMessage(message: ChatWebviewMessage): Promise<void> {
		switch (message.type) {
			case "ready":
				this.pushEditorContext();
				this.postHydratedState();
				break;
			case "send":
				await this.routeSend(message.request);
				break;
			case "clear":
			case "newSession":
				this.resetSessionState(() => this.sessions.createNew());
				break;
			case "switchSession":
				this.resetSessionState(() => this.sessions.setActive(message.id));
				break;
			case "deleteSession":
				this.resetSessionState(() => {
					this.sessions.delete(message.id);
					this.sessions.getOrCreateActive();
				});
				break;
			case "cancel":
				this.cancelActiveRequest();
				break;
			case "insert":
				await this.insertText(message.text);
				break;
			case "applyDiff":
				await this.applyDiff(message.text);
				break;
			case "setApiKey":
				await setApiKey(this.context);
				break;
			case "switchModel":
				if (message.code && getModels().some((model) => model.code === message.code)) {
					await setActiveModel(message.code, this.context);
					this.post({ type: "modelSelected", code: message.code });
				}
				break;
			case "switchReasoningEffort":
				if (
					message.effort === "auto" ||
					message.effort === "low" ||
					message.effort === "medium" ||
					message.effort === "high"
				) {
					await setReasoningEffort(message.effort, this.context);
					this.post({
						type: "reasoningEffortSelected",
						effort: message.effort,
					});
				}
				break;
			case "manageModels":
				await runManageModels(this.context, this.output, (models, activeModel) => {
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
	}

	private cancelActiveRequest(): void {
		this.activeRequestController?.abort();
	}

	private resetSessionState(operation: () => unknown): void {
		this.resetActiveRequest();
		operation();
		this.postHydratedState();
		this.post({ type: "loading", loading: false });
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
		const defaultFileName = `beget-chat-${session.id}.md`;
		const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
		const uri = await vscode.window.showSaveDialog({
			defaultUri: workspaceFolder
				? vscode.Uri.joinPath(workspaceFolder.uri, defaultFileName)
				: vscode.Uri.file(defaultFileName),
			filters: { Markdown: ["md"], JSON: ["json"] },
		});
		if (!uri) {
			return;
		}
		const content = uri.path.toLowerCase().endsWith(".json")
			? JSON.stringify(session, null, 2)
			: formatChatMarkdown(
					session.title,
					session.messages,
					vscode.l10n.t("User"),
					vscode.l10n.t("Assistant"),
				);
		try {
			await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8"));
		} catch (error) {
			const text = error instanceof Error ? error.message : "Unknown export error";
			this.output.logError(`Chat export failed: ${text}`);
			void vscode.window.showErrorMessage(vscode.l10n.t("Could not export the chat."));
		}
	}

	private async sendMessage(request: ChatRequest): Promise<void> {
		if (this.activeRequestController) {
			return;
		}
		const displayQuestion = request.question.trim();
		if (!displayQuestion) {
			return;
		}
		const requestController = new AbortController();
		this.activeRequestController = requestController;
		const session = this.sessions.getOrCreateActive();
		if (!session) {
			this.resetActiveRequest();
			return;
		}
		const requestSessionId = session.id;
		let promptQuestion = displayQuestion;
		const slashCommand = parseSlashCommand(displayQuestion);
		if (
			slashCommand &&
			["explain", "fix", "tests", "review"].includes(slashCommand.command)
		) {
			promptQuestion = buildSlashCommandPrompt(
				slashCommand.command as SlashPromptCommand,
				slashCommand.argument,
			);
		}

		const requestStartedAt = Date.now();
		try {
			let config = await loadEnvironment(this.context);
			if (requestController.signal.aborted) {
				return;
			}
			if (!config) {
				const choice = await vscode.window.showWarningMessage(
					vscode.l10n.t("Beget AI API key is not configured."),
					vscode.l10n.t("Set API key"),
				);
				if (requestController.signal.aborted) {
					return;
				}
				const setApiKeyLabel = vscode.l10n.t("Set API key");
				if (choice !== setApiKeyLabel || !(await setApiKey(this.context))) {
					const text = vscode.l10n.t("API key is not configured.");
					this.post({ type: "error", text });
					this.output.logError(text);
					return;
				}
				if (requestController.signal.aborted) {
					return;
				}
				config = await loadEnvironment(this.context);
			}
			if (requestController.signal.aborted) {
				return;
			}
			if (!config) {
				const text = vscode.l10n.t("API key could not be loaded.");
				this.post({ type: "error", text });
				this.output.logError(text);
				return;
			}
			config.model = this.activeModelCode;

			const { codeContext, target } = this.prepareCodeContext();

			const targetSession = this.sessions.sessions.find((item) => item.id === requestSessionId);
			if (!targetSession) {
				return;
			}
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
				content: displayQuestion,
				createdAt: requestStartedAt,
				metadata: { timestamp: new Date(requestStartedAt).toISOString() },
				context: contextReference,
			});
			this.postSessionSummaries();
			this.post({
				type: "message",
				role: "user",
				text: displayQuestion,
				loading: false,
				metadata: { timestamp: new Date(requestStartedAt).toISOString() },
			});
			this.post({ type: "loading", loading: true });
			this.output.logInfo(`Sending chat request to ${config.model} (${config.apiUrl})`);

			const service = this.createService(config);
			const messagesForRequest = this.buildRequestMessages(
				requestSessionId,
				promptQuestion,
				codeContext,
				targetSession,
			);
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
				(_chunk, snapshot) => {
					streamedAnswer = snapshot.answer;
					if (this.sessions.activeSession?.id === requestSessionId) {
						this.post({
							type: "assistantChunk",
							text: streamedAnswer,
							reasoning: snapshot.reasoning,
							loading: true,
						});
					}
				},
			);
			if (answer.trim().length === 0) {
				const text = vscode.l10n.t("The model returned an empty response.");
				this.sessions.removeLastMessage(requestSessionId, "user");
				this.postHydratedState();
				this.post({ type: "error", text });
				this.output.logError(text);
				return;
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
			this.postSessionSummaries();
			const isActiveRequestSession = this.sessions.activeSession?.id === requestSessionId;
			if (isActiveRequestSession) {
				this.post({ type: "loading", loading: false });
			}
			if (
				requestController.signal.aborted ||
				(error instanceof Error && (error.name === "AbortError" || error.name === "APIUserAbortError"))
			) {
				this.sessions.markLastMessageCancelled(requestSessionId, "user");
				this.postSessionSummaries();
				return;
			}
			this.sessions.removeLastMessage(requestSessionId, "user");
			this.postSessionSummaries();
			const text = error instanceof Error ? error.message : "Unknown Beget AI error";
			if (isActiveRequestSession) {
				this.postHydratedState();
				this.post({ type: "error", text });
				this.output.logError(`Chat request failed: ${text}`);
			}
		} finally {
			if (this.activeRequestController === requestController) {
				this.activeRequestController = undefined;
			}
		}
	}

	private prepareCodeContext(): { codeContext: string; target: EditTarget | undefined } {
		const target = this.getLastTextTarget();
		if (!target) {
			this.lastTarget = undefined;
			return { codeContext: "", target: undefined };
		}
		this.lastTarget = target;
		let code = target.selection.isEmpty
			? target.document.getText()
			: target.document.getText(target.selection);
		const maxCodeContextChars = 12_000;
		if (Array.from(code).length > maxCodeContextChars) {
			code = `${Array.from(code).slice(0, maxCodeContextChars).join("")}\n…${vscode.l10n.t(" [code truncated]")}`;
		}
		if (!code.trim()) {
			return { codeContext: "", target };
		}
		return {
			codeContext: `\n\nLanguage: ${target.document.languageId}\nCode:\n\`\`\`${target.document.languageId}\n${code}\n\`\`\``,
			target,
		};
	}

	private buildRequestMessages(
		sessionId: string,
		promptQuestion: string,
		codeContext: string,
		fallbackSession: ChatSession,
	): ApiChatMessage[] {
		const session =
			this.sessions.sessions.find((item) => item.id === sessionId) ?? fallbackSession;
		const messages: ApiChatMessage[] = session.messages.map((message) => ({
			role: message.role,
			content: message.content,
		}));
		const lastIndex = messages.length - 1;
		if (lastIndex >= 0) {
			messages[lastIndex] = {
				role: "user",
				content: `${promptQuestion}${codeContext}`,
			};
		} else {
			messages.push({ role: "user", content: `${promptQuestion}${codeContext}` });
		}
		return messages;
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
			const session = this.sessions.createNew();
			this.post({ type: "loading", loading: false });
			this.postHydratedState();
			if (session) {
				const text = vscode.l10n.t("Context closed. Starting a new conversation.");
				this.sessions.appendMessage(session.id, {
					role: "assistant",
					content: text,
					createdAt: Date.now(),
				});
				this.post({
					type: "message",
					role: "assistant",
					text,
				});
			}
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
			const session = this.sessions.getOrCreateActive();
			if (session) {
				this.sessions.appendMessage(session.id, {
					role: "assistant",
					content: text,
					createdAt: Date.now(),
				});
				this.postSessionSummaries();
			}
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
		const applied = await editor.edit((builder) => {
			builder.replace(editor.selection, text);
		});
		if (!applied) {
			void vscode.window.showWarningMessage(
				vscode.l10n.t("Could not insert the answer. The editor document may be read-only or changed."),
			);
		}
	}

	private async applyDiff(code: string): Promise<void> {
		if (
			this.lastTarget &&
			!this.lastTarget.document.isClosed &&
			this.lastTarget.document.uri.scheme === "file"
		) {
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
