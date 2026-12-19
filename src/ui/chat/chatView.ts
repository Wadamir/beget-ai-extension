import * as vscode from "vscode";
import * as path from "path";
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
	buildSmartSessionTitle,
	formatChatMarkdown,
	formatRoubles,
	normalizeChatRules,
	parseSlashCommand,
} from "../../utils/chatPure";

export interface ChatRequest {
	question: string;
}

export type BegetAiServiceFactory = (config: EnvironmentConfig) => BegetAiService;

const SELECTION_DEBOUNCE_MS = 150;
const ATTACHMENT_SCAN_LIMIT = 300;
const MAX_ATTACHMENT_CHARS = 20_000;
const REASONING_EFFORTS: ReasoningEffort[] = ["auto", "low", "medium", "high"];
const BEGET_AI_CONFIG_SECTION = "begetAi";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function makeAttachmentId(kind: "file" | "folder", uri: vscode.Uri): string {
	return `${kind}:${uri.toString()}`;
}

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
	| { type: "exportSession" }
	| { type: "renameSession" }
	| { type: "openAttachmentMenu" }
	| { type: "removeAttachment"; id: string };

export function parseChatWebviewMessage(raw: unknown): ChatWebviewMessage | undefined {
	if (!isRecord(raw) || typeof raw.type !== "string") {
		return undefined;
	}

	switch (raw.type) {
		case "ready":
		case "clear":
		case "newSession":
		case "cancel":
		case "setApiKey":
		case "manageModels":
		case "exportSession":
		case "renameSession":
		case "openAttachmentMenu":
			return { type: raw.type };
		case "send":
			if (isRecord(raw.request) && typeof raw.request.question === "string") {
				return { type: "send", request: { question: raw.request.question } };
			}
			return undefined;
		case "switchSession":
		case "deleteSession":
		case "removeAttachment":
			return typeof raw.id === "string" ? { type: raw.type, id: raw.id } : undefined;
		case "insert":
		case "applyDiff":
			return typeof raw.text === "string" ? { type: raw.type, text: raw.text } : undefined;
		case "switchModel":
			return typeof raw.code === "string" ? { type: "switchModel", code: raw.code } : undefined;
		case "switchReasoningEffort":
			return typeof raw.effort === "string" &&
				REASONING_EFFORTS.includes(raw.effort as ReasoningEffort)
				? { type: "switchReasoningEffort", effort: raw.effort as ReasoningEffort }
				: undefined;
		case "searchSessions":
			return typeof raw.query === "string" ? { type: "searchSessions", query: raw.query } : undefined;
		default:
			return undefined;
	}
}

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
	const settings = vscode.workspace.getConfiguration(BEGET_AI_CONFIG_SECTION);
	const configuredFontFamily = settings.get<string>("chatFontFamily", "").trim();
	const configuredFontSize = settings.get<number>("chatFontSize", 13);
	const configuredWidth = settings.get<number>("chatWidth", 420);
	const fontSize = Number.isFinite(configuredFontSize)
		? Math.min(24, Math.max(10, configuredFontSize))
		: 13;
	const width = Number.isFinite(configuredWidth)
		? Math.min(1200, Math.max(280, configuredWidth))
		: 420;
	return {
		fontSize,
		fontFamily: configuredFontFamily
			? `${configuredFontFamily}, var(--vscode-font-family)`
			: "var(--vscode-font-family)",
		width,
		models: getModels(),
		activeModel: getModel(context),
		reasoningEffort: getReasoningEffort(context),
		locale: getWebviewLocale(),
		i18n: getWebviewTranslations(),
	};
}

export class BegetChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
	public static readonly viewType = "begetAi.chatView";
	private view?: vscode.WebviewView;
	private activeRequestController?: AbortController;
	private lastTarget?: EditTarget;
	private lastTextTarget?: EditTarget;
	private viewDisposables: vscode.Disposable[] = [];
	private viewDisposeDisposable?: vscode.Disposable;
	private selectionContextTimer?: NodeJS.Timeout;
	private sessionSearchQuery = "";
	private isPickingAttachments = false;
	private readonly chatRulesKey = "begetAi.chatRules";
	private readonly attachments = new Map<
		string,
		{ kind: "file" | "folder"; relPath: string; label: string; uri: string }
	>();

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
		this.resetActiveRequest();
		if (this.selectionContextTimer) {
			clearTimeout(this.selectionContextTimer);
			this.selectionContextTimer = undefined;
		}
		for (const disposable of this.viewDisposables) {
			disposable.dispose();
		}
		this.viewDisposables = [];
		this.viewDisposeDisposable?.dispose();
		this.viewDisposeDisposable = undefined;
		this.view = view;
		view.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")],
		};
		view.webview.html = buildChatHtml(this.context, view.webview);
		const receiveMessageDisposable = view.webview.onDidReceiveMessage((rawMessage: unknown) => {
			const message = parseChatWebviewMessage(rawMessage);
			if (!message) {
				this.output.logError("Rejected invalid chat webview message");
				this.post({ type: "error", text: vscode.l10n.t("Invalid chat message.") });
				return;
			}
			void this.handleMessage(message).catch((error) => {
				const text = error instanceof Error ? error.message : "Unknown chat error";
				const details = error instanceof Error ? `${text}\n${error.stack ?? ""}` : String(error);
				this.output.logError(`Chat action failed: ${details}`);
				this.post({ type: "error", text });
			});
		}, undefined);
		const syncContext = () => this.pushEditorContext();
		const syncSelectionContext = () => {
			if (this.selectionContextTimer) {
				clearTimeout(this.selectionContextTimer);
			}
			this.selectionContextTimer = setTimeout(syncContext, SELECTION_DEBOUNCE_MS);
		};
		this.viewDisposables = [
			receiveMessageDisposable,
			vscode.window.onDidChangeActiveTextEditor(syncContext),
			vscode.window.onDidChangeTextEditorSelection(syncSelectionContext),
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration(BEGET_AI_CONFIG_SECTION)) {
					void this.refresh();
				}
			}),
		];
		this.viewDisposeDisposable = view.onDidDispose(() => {
			this.resetActiveRequest();
			if (this.selectionContextTimer) {
				clearTimeout(this.selectionContextTimer);
				this.selectionContextTimer = undefined;
			}
			for (const disposable of this.viewDisposables) {
				disposable.dispose();
			}
			this.viewDisposables = [];
			this.viewDisposeDisposable = undefined;
			if (this.view === view) {
				this.view = undefined;
			}
		});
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
			this.pushEditorContext();
			this.postAttachmentsUpdated();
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
				this.postAttachmentsUpdated();
				break;
			case "send":
				await this.routeSend(message.request);
				break;
			case "clear":
				this.attachments.clear();
				this.resetSessionState(() => this.sessions.clearActiveMessages());
				this.postAttachmentsUpdated();
				break;
			case "newSession":
				this.attachments.clear();
				this.resetSessionState(() => this.sessions.createNew());
				this.postAttachmentsUpdated();
				break;
			case "switchSession":
				this.attachments.clear();
				this.resetSessionState(() => this.sessions.setActive(message.id));
				this.postAttachmentsUpdated();
				break;
			case "deleteSession":
				this.attachments.clear();
				this.resetSessionState(() => {
					this.sessions.delete(message.id);
					this.sessions.getOrCreateActive();
				});
				this.postAttachmentsUpdated();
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
				await this.refresh();
				break;
			case "switchModel":
				if (message.code && getModels().some((model) => model.code === message.code)) {
					await setActiveModel(message.code, this.context);
					this.post({ type: "modelSelected", code: message.code });
				}
				break;
			case "switchReasoningEffort":
				if (REASONING_EFFORTS.includes(message.effort)) {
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
				this.sessionSearchQuery = message.query;
				this.postSessionSearch(message.query);
				break;
			case "exportSession":
				await this.exportActiveSession();
				break;
			case "renameSession":
				await this.renameActiveSession();
				break;
			case "openAttachmentMenu":
				await this.pickAttachments();
				break;
			case "removeAttachment":
				this.attachments.delete(message.id);
				this.postAttachmentsUpdated();
				break;
			default: {
				const exhaustive: never = message;
				this.output.logError(`Unhandled chat message: ${String(exhaustive)}`);
				break;
			}
		}
	}

	private resetActiveRequest(): void {
		this.activeRequestController?.abort();
		this.activeRequestController = undefined;
	}

	private postAttachmentsUpdated(): void {
		this.post({
			type: "attachmentsUpdated",
			items: Array.from(this.attachments.entries()).map(([id, attachment]) => ({
				id,
				kind: attachment.kind,
				label: attachment.label,
			})),
		});
	}

	private async pickAttachments(): Promise<void> {
		if (this.isPickingAttachments) {
			return;
		}
		this.isPickingAttachments = true;
		try {
			const choice = await vscode.window.showQuickPick<{
				label: string;
				description: string;
				attachmentKind: "file" | "folder";
			}>(
				[
					{
						label: vscode.l10n.t("$(file) Files..."),
						description: vscode.l10n.t("Select files"),
						attachmentKind: "file",
					},
					{
						label: vscode.l10n.t("$(folder) Files and folders..."),
						description: vscode.l10n.t("Select folders"),
						attachmentKind: "folder",
					},
				],
				{ placeHolder: vscode.l10n.t("Add attachment") },
			);
			if (!choice) {
				return;
			}

			const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
			if (!workspaceFolder) {
				void vscode.window.showWarningMessage(vscode.l10n.t("Open a workspace to add attachments."));
				return;
			}

			const files = await vscode.workspace.findFiles(
				"**/*",
				"**/{node_modules,.git,out,dist,.vscode}/**",
				ATTACHMENT_SCAN_LIMIT + 1,
			);
			if (files.length > ATTACHMENT_SCAN_LIMIT) {
				void vscode.window.showWarningMessage(
					vscode.l10n.t(
						"Only the first {0} project files are shown. Some items may be omitted.",
						ATTACHMENT_SCAN_LIMIT,
					),
				);
			}
			const shownFiles = files.slice(0, ATTACHMENT_SCAN_LIMIT);
			if (choice.attachmentKind === "file") {
				const selected = await vscode.window.showQuickPick(
					shownFiles
						.map((uri) => {
							const relPath = vscode.workspace.asRelativePath(uri, true).replace(/\\/g, "/");
							return {
								label: path.posix.basename(relPath),
								description: relPath,
								relPath,
								uri: uri.toString(),
							};
						})
						.sort((a, b) => a.relPath.localeCompare(b.relPath)),
					{
						placeHolder: vscode.l10n.t("Select files"),
						canPickMany: true,
					},
				);
				if (!selected) {
					return;
				}
				for (const item of selected) {
					const uri = vscode.Uri.parse(item.uri);
					try {
						await vscode.workspace.fs.stat(uri);
						const id = makeAttachmentId("file", uri);
						this.attachments.set(id, {
							kind: "file",
							relPath: item.relPath,
							label: item.description,
							uri: item.uri,
						});
					} catch {
						continue;
					}
				}
			} else {
				const directories = new Map<string, vscode.Uri>();
				for (const uri of shownFiles) {
					const relPath = vscode.workspace.asRelativePath(uri, true).replace(/\\/g, "/");
					const directory = path.posix.dirname(relPath);
					if (
						directory !== "." &&
						!directory
							.split("/")
							.some((segment) => ["node_modules", ".git", "out", "dist", ".vscode"].includes(segment))
					) {
						const relParts = relPath.split("/");
						const matchingRoot = (vscode.workspace.workspaceFolders || []).find(
							(root) => relParts[0] === root.name,
						);
						if (matchingRoot) {
							const directoryParts = directory === relParts[0] ? [] : directory.split("/").slice(1);
							directories.set(directory, vscode.Uri.joinPath(matchingRoot.uri, ...directoryParts));
						} else {
							directories.set(
								directory,
								vscode.Uri.joinPath(workspaceFolder.uri, ...directory.split("/")),
							);
						}
					}
				}
				const selected = await vscode.window.showQuickPick(
					Array.from(directories.entries())
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([relPath, uri]) => ({
							label: relPath,
							description: vscode.l10n.t("$(folder)"),
							relPath,
							uri: uri.toString(),
						})),
					{
						placeHolder: vscode.l10n.t("Select folders"),
						canPickMany: true,
					},
				);
				if (!selected) {
					return;
				}
				for (const item of selected) {
					const uri = vscode.Uri.parse(item.uri);
					try {
						await vscode.workspace.fs.stat(uri);
						const id = makeAttachmentId("folder", uri);
						this.attachments.set(id, {
							kind: "folder",
							relPath: item.relPath,
							label: item.relPath,
							uri: item.uri,
						});
					} catch {
						continue;
					}
				}
			}
			this.postAttachmentsUpdated();
		} finally {
			this.isPickingAttachments = false;
		}
	}

	private cancelActiveRequest(): void {
		this.activeRequestController?.abort();
		this.activeRequestController = undefined;
		this.post({ type: "loading", loading: false });
	}

	private resetSessionState(operation: () => unknown): void {
		this.resetActiveRequest();
		this.lastTarget = undefined;
		this.lastTextTarget = undefined;
		try {
			operation();
		} finally {
			this.postHydratedState();
			if (this.sessionSearchQuery) {
				this.postSessionSearch(this.sessionSearchQuery);
			}
			this.post({ type: "loading", loading: false });
		}
	}

	private async routeSend(request: ChatRequest): Promise<void> {
		if (this.activeRequestController) {
			return;
		}
		const handled = await this.handleSlashCommand(request.question);
		if (!handled) {
			await this.sendMessage(request);
		}
	}

	private postSessionSearch(query: string): void {
		const normalized = query.trim().toLowerCase();
		const sessions = this.sessions.sessions
			.filter(
				(session) =>
					!normalized ||
					session.title.toLowerCase().includes(normalized) ||
					session.messages.some((message) => message.content.toLowerCase().includes(normalized)),
			)
			.map((session) => ({
				id: session.id,
				title: session.title,
				updatedAt: session.updatedAt,
			}));
		this.post({
			type: "sessionsUpdated",
			sessions,
			activeSessionId: this.sessions.activeSession?.id,
		});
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

	private async renameActiveSession(): Promise<void> {
		const session = this.sessions.activeSession;
		if (!session) {
			return;
		}
		const title = await vscode.window.showInputBox({
			value: session.title,
			prompt: vscode.l10n.t("Rename chat"),
			placeHolder: vscode.l10n.t("Chat title"),
		});
		if (title === undefined) {
			return;
		}
		this.sessions.rename(session.id, title);
		this.postSessionSummaries();
	}

	private async sendMessage(request: ChatRequest): Promise<void> {
		if (this.activeRequestController) {
			return;
		}
		const displayQuestion = request.question.trim();
		if (!displayQuestion) {
			return;
		}
		this.syncLastTextTargetFromActiveEditor();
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
		if (slashCommand && ["explain", "fix", "tests", "review"].includes(slashCommand.command)) {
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

			const { codeContext, target } = await this.prepareCodeContext();

			const targetSession = this.sessions.sessions.find((item) => item.id === requestSessionId);
			if (!targetSession) {
				return;
			}
			const contextReference =
				target && codeContext
					? {
							filePath: vscode.workspace.asRelativePath(target.document.uri, true),
							startLine: target.selection.isEmpty ? 1 : target.selection.start.line + 1,
							endLine: target.selection.isEmpty
								? target.document.lineCount
								: target.selection.end.line + 1,
						}
					: undefined;
			if (targetSession.messages.length === 0) {
				const smartTitle = buildSmartSessionTitle(
					displayQuestion,
					contextReference?.filePath,
					contextReference?.startLine,
					contextReference?.endLine,
					target !== undefined && !target.selection.isEmpty,
				);
				this.sessions.rename(requestSessionId, smartTitle);
			}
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
				if (this.sessions.activeSession?.id === requestSessionId) {
					this.postHydratedState();
					this.post({ type: "error", text });
				}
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

	private async prepareCodeContext(): Promise<{
		codeContext: string;
		target: EditTarget | undefined;
	}> {
		const target = this.syncLastTextTargetFromActiveEditor();
		let codeContext = "";

		if (target) {
			this.lastTarget = target;
			let code = target.selection.isEmpty
				? target.document.getText()
				: target.document.getText(target.selection);
			const maxCodeContextChars = 12_000;
			if (Array.from(code).length > maxCodeContextChars) {
				code = `${Array.from(code).slice(0, maxCodeContextChars).join("")}\n…${vscode.l10n.t(" [code truncated]")}`;
			}
			if (code.trim()) {
				codeContext += `\n\nLanguage: ${target.document.languageId}\nCode:\n\`\`\`${target.document.languageId}\n${code}\n\`\`\``;
			}
		} else {
			this.lastTarget = undefined;
		}

		const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
		if (workspaceFolder && this.attachments.size > 0) {
			const maxAttachmentChars = MAX_ATTACHMENT_CHARS;
			let attachmentChars = 0;
			let truncated = false;
			const binaryExtensions = new Set([
				".png",
				".jpg",
				".jpeg",
				".gif",
				".webp",
				".bmp",
				".ico",
				".vsix",
				".zip",
				".tar",
				".gz",
				".7z",
				".pdf",
				".exe",
				".dll",
				".so",
				".dylib",
				".lock",
				".class",
				".jar",
			]);
			const processedFiles = new Set<string>();

			for (const attachment of this.attachments.values()) {
				if (attachmentChars >= maxAttachmentChars) {
					truncated = true;
					break;
				}

				const uris: vscode.Uri[] = [];
				if (attachment.kind === "file") {
					try {
						await vscode.workspace.fs.stat(vscode.Uri.parse(attachment.uri));
						uris.push(vscode.Uri.parse(attachment.uri));
					} catch {
						continue;
					}
				} else {
					const folderUri = vscode.Uri.parse(attachment.uri);
					const found = await vscode.workspace.findFiles(
						new vscode.RelativePattern(folderUri, "**/*"),
						"{node_modules,.git,out,dist,.vscode}/**",
						ATTACHMENT_SCAN_LIMIT + 1,
					);
					for (const uri of found) {
						const relPath = vscode.workspace.asRelativePath(uri, true).replace(/\\/g, "/");
						if (
							relPath.startsWith(`${attachment.relPath}/`) &&
							!relPath
								.split("/")
								.some((segment) => ["node_modules", ".git", "out", "dist", ".vscode"].includes(segment))
						) {
							uris.push(uri);
						}
					}
				}

				for (const uri of uris) {
					const relPath = vscode.workspace.asRelativePath(uri, true).replace(/\\/g, "/");
					if (processedFiles.has(relPath)) {
						continue;
					}
					processedFiles.add(relPath);
					const extension = path.posix.extname(relPath).toLowerCase();
					if (binaryExtensions.has(extension)) {
						continue;
					}
					try {
						const bytes = await vscode.workspace.fs.readFile(uri);
						let content = Buffer.from(bytes).toString("utf8");
						if (!content.trim()) {
							continue;
						}
						const remaining = maxAttachmentChars - attachmentChars;
						if (Array.from(content).length > remaining) {
							content = `${Array.from(content).slice(0, Math.max(0, remaining)).join("")}\n[truncated]`;
							truncated = true;
						}
						attachmentChars += Array.from(content).length;
						codeContext += `\n\nAttachment: ${relPath}\n${content}`;
						if (attachmentChars >= maxAttachmentChars) {
							break;
						}
					} catch {
						continue;
					}
				}
			}
			if (truncated) {
				codeContext += "\n\n[attachment context truncated]";
			}
		}

		return { codeContext, target };
	}

	private buildRequestMessages(
		sessionId: string,
		promptQuestion: string,
		codeContext: string,
		fallbackSession: ChatSession,
	): ApiChatMessage[] {
		const session = this.sessions.sessions.find((item) => item.id === sessionId) ?? fallbackSession;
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
			this.attachments.clear();
			this.lastTarget = undefined;
			this.lastTextTarget = undefined;
			const session = this.sessions.clearActiveMessages();
			this.post({ type: "loading", loading: false });
			this.postHydratedState();
			this.postAttachmentsUpdated();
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
		if (text.length > 1_000_000) {
			void vscode.window.showWarningMessage(vscode.l10n.t("The text is too large to insert."));
			return;
		}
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
		if (code.length > 1_000_000) {
			void vscode.window.showWarningMessage(vscode.l10n.t("The proposed code is too large to apply."));
			return;
		}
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
		if (this.sessionSearchQuery) {
			this.postSessionSearch(this.sessionSearchQuery);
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
		const target = this.syncLastTextTargetFromActiveEditor();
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

	private syncLastTextTargetFromActiveEditor(): EditTarget | undefined {
		const editor = vscode.window.activeTextEditor;
		if (editor && editor.document.uri.scheme === "file") {
			this.lastTextTarget = {
				document: editor.document,
				selection: editor.selection,
			};
		}
		return this.getLastTextTarget();
	}

	dispose(): void {
		this.resetActiveRequest();
		if (this.selectionContextTimer) {
			clearTimeout(this.selectionContextTimer);
			this.selectionContextTimer = undefined;
		}
		for (const disposable of this.viewDisposables) {
			disposable.dispose();
		}
		this.viewDisposables = [];
		this.viewDisposeDisposable?.dispose();
		this.viewDisposeDisposable = undefined;
		this.attachments.clear();
		this.lastTarget = undefined;
		this.lastTextTarget = undefined;
		this.view = undefined;
	}
}
