import * as vscode from "vscode";
import * as path from "path";
import { EnvironmentConfig, loadEnvironment } from "../../config/env";
import {
	getModels,
	getModel,
	getSystemPrompt,
	getBaseSystemPrompt,
	getMaxContextTokens,
	getMaxTokens,
	setActiveModel,
	setApiKey,
	getReasoningEffort,
	setReasoningEffort,
	getMaxAgentIterations,
	setMaxAgentIterations,
	ReasoningEffort,
} from "../../config/settings";
import { BegetAiService, ChatMessage as ApiChatMessage } from "../../services/begetAi";
import { runAgent, AgentApprovalDecision } from "../../services/agentRunner";
import { normalizeRecentAgentHistory } from "../../services/agentRunnerPure";
import { ChatToolCall } from "../../services/begetAi";
import { ChatSession, SessionStore } from "../../chat/sessionStore";
import { buildChatHtml } from "./chatHtmlBuilder";
import { DiffPreviewProvider, EditTarget } from "../diffPreview";
import { OutputChannel } from "../output";
import {
	runManageModels,
	runSetMaxContextLength,
	runSetMaxResponseLength,
} from "../../commands/manageModels";
import {
	buildSlashCommandPrompt,
	formatLocalizedDuration,
	getWebviewLocale,
	getWebviewTranslations,
	SlashPromptCommand,
	WebviewTranslationKey,
} from "../../config/localization";
import {
	calculateRequestCostRoubles,
	buildSmartSessionTitle,
	formatChatMarkdown,
	formatRoubles,
	normalizeChatRules,
	parseSlashCommand,
	truncateTextByTokens,
	estimateTextTokens,
	formatReviewAnalysisInstruction,
	ReviewSource,
} from "../../utils/chatPure";
import {
	GitIgnoreRule,
	isIgnoredByGitIgnore,
	isSensitiveContextPath,
	maskGitCredentials,
	parseGitIgnoreRules,
} from "../../utils/contextSecurity";
import { classifyPath } from "../../utils/pathPolicy";
import { EXCLUDED_WORKSPACE_GLOB } from "../../utils/workspaceFiles";
import { ChatMode, ChatWebviewMessage, parseChatWebviewMessage } from "./chatMessages";
import { PendingEditsStore } from "../../agent/pendingEdits";

export interface ChatRequest {
	question: string;
	mode: ChatMode;
}

export type BegetAiServiceFactory = (config: EnvironmentConfig) => BegetAiService;

const CHAT_LIMITS = {
	selectionDebounceMs: 150,
	attachmentScanLimit: 300,
	maxTextChars: 1_000_000,
	maxHistoryChars: 300_000,
} as const;
const BEGET_AI_CONFIG_SECTION = "begetAi";

function makeAttachmentId(kind: "file" | "folder", uri: vscode.Uri): string {
	return `${kind}:${uri.toString()}`;
}

export { ChatWebviewMessage, parseChatWebviewMessage };

export function getChatConfiguration(
	context: vscode.ExtensionContext,
	models = getModels(),
): {
	fontSize: number;
	fontFamily: string;
	width: number;
	models: Array<{ name: string; code: string; inputPrice?: number; outputPrice?: number }>;
	activeModel: string;
	reasoningEffort: ReasoningEffort;
	maxTokens: number;
	maxContextTokens: number;
	maxAgentIterations: number;
	locale: "ru" | "en";
	i18n: Record<WebviewTranslationKey, string>;
} {
	const settings = vscode.workspace.getConfiguration(BEGET_AI_CONFIG_SECTION);
	const configuredFontFamily = settings.get<string>("chatFontFamily", "").trim();
	const configuredFontSize = settings.get<unknown>("chatFontSize", 13);
	const configuredWidth = settings.get<unknown>("chatWidth", 1200);
	const fontSize =
		typeof configuredFontSize === "number" && Number.isFinite(configuredFontSize)
			? Math.min(24, Math.max(10, configuredFontSize))
			: 13;
	const width =
		typeof configuredWidth === "number" && Number.isFinite(configuredWidth)
			? Math.min(1200, Math.max(280, configuredWidth))
			: 1200;
	return {
		fontSize,
		fontFamily: configuredFontFamily
			? `${configuredFontFamily}, var(--vscode-font-family)`
			: "var(--vscode-font-family)",
		width,
		models,
		activeModel: getModel(context),
		reasoningEffort: getReasoningEffort(context),
		maxTokens: getMaxTokens(),
		maxContextTokens: getMaxContextTokens(),
		maxAgentIterations: getMaxAgentIterations(),
		locale: getWebviewLocale(),
		i18n: getWebviewTranslations(),
	};
}

export class BegetChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
	public static readonly viewType = "begetAi.chatView";
	private view?: vscode.WebviewView;
	private activeRequestController?: AbortController;
	private activeRequestSessionId?: string;
	private lastTarget?: EditTarget;
	private lastTextTarget?: EditTarget;
	private viewDisposables: vscode.Disposable[] = [];
	private viewDisposeDisposable?: vscode.Disposable;
	private selectionContextTimer?: ReturnType<typeof setTimeout>;
	private sessionSearchQuery = "";
	private isPickingAttachments = false;
	private activeEditorContextBlocked = false;
	private readonly blockedActiveEditorUris = new Map<
		string,
		"sensitive" | "ignored" | "size" | "error"
	>();
	private readonly sessionApprovals = new Set<string>();
	private readonly pendingEdits = new PendingEditsStore();
	private readonly pendingToolApprovals = new Map<
		string,
		{ toolName: string; resolve: (decision: AgentApprovalDecision) => void }
	>();
	private readonly chatRulesKey = "begetAi.chatRules";
	private readonly chatModeKey = "begetAi.chatMode";
	private gitIgnoreRulesCache?: GitIgnoreRule[];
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
		this.disposeViewDisposables();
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
		const syncActiveEditorContext = () => this.pushEditorContext();
		const syncSelectionContext = () => {
			if (this.selectionContextTimer) {
				clearTimeout(this.selectionContextTimer);
			}
			this.selectionContextTimer = setTimeout(syncContext, CHAT_LIMITS.selectionDebounceMs);
		};
		this.viewDisposables = [
			receiveMessageDisposable,
			vscode.window.onDidChangeActiveTextEditor(syncActiveEditorContext),
			vscode.window.onDidChangeTextEditorSelection(syncSelectionContext),
			vscode.workspace.onDidSaveTextDocument((document) => {
				const savedUri = document.uri.toString();
				const isGitIgnore = path.posix.basename(document.uri.path) === ".gitignore";
				if (isGitIgnore) {
					this.gitIgnoreRulesCache = undefined;
					this.blockedActiveEditorUris.clear();
					this.pushEditorContext();
				} else {
					const reason = this.blockedActiveEditorUris.get(savedUri);
					if (reason === "size" || reason === "error") {
						this.blockedActiveEditorUris.delete(savedUri);
					}
				}
				const activeUri = vscode.window.activeTextEditor?.document.uri.toString();
				if (!isGitIgnore && activeUri === savedUri) {
					this.pushEditorContext();
				}
			}),
			vscode.workspace.onDidChangeConfiguration((event) => {
				const affectsLimits =
					event.affectsConfiguration("begetAi.maxTokens") ||
					event.affectsConfiguration("begetAi.maxContextTokens") ||
					event.affectsConfiguration("begetAi.agent.maxIterations") ||
					event.affectsConfiguration("begetAi.maxContextChars");
				const affectsChatConfiguration =
					event.affectsConfiguration("begetAi.chatFontSize") ||
					event.affectsConfiguration("begetAi.chatFontFamily") ||
					event.affectsConfiguration("begetAi.chatWidth") ||
					event.affectsConfiguration("begetAi.models") ||
					event.affectsConfiguration("begetAi.model") ||
					event.affectsConfiguration("begetAi.reasoningEffort");
				if (affectsLimits) {
					this.postLimitsUpdated();
					this.blockedActiveEditorUris.clear();
					this.pushEditorContext();
				} else if (affectsChatConfiguration) {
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
			this.disposeViewDisposables();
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
			const models = getModels();
			this.postHydratedState();
			this.pushEditorContext();
			this.postAttachmentsUpdated();
			this.post({
				type: "modelsUpdated",
				models,
				activeModel: getModel(this.context),
			});
			const configuration = getChatConfiguration(this.context, models);
			this.post({
				type: "configurationUpdated",
				fontSize: configuration.fontSize,
				fontFamily: configuration.fontFamily,
				width: configuration.width,
				locale: configuration.locale,
				i18n: configuration.i18n,
				reasoningEffort: configuration.reasoningEffort,
			});
			this.postLimitsUpdated();
		}
	}

	private async handleMessage(message: ChatWebviewMessage): Promise<void> {
		switch (message.type) {
			case "ready":
				this.pushEditorContext();
				this.postHydratedState();
				this.postAttachmentsUpdated();
				this.postPendingEditsUpdated();
				break;
			case "send":
				await this.routeSend(message.request);
				break;
			case "clear":
				this.attachments.clear();
				this.pendingEdits.clear();
				this.postPendingEditsUpdated();
				this.sessionSearchQuery = "";
				this.resetSessionState(
					() => this.sessions.clearActiveMessages(),
					true,
					this.sessions.activeSession?.id === this.activeRequestSessionId,
				);
				this.postAttachmentsUpdated();
				this.pushEditorContext();
				break;
			case "newSession":
				this.attachments.clear();
				this.pendingEdits.clear();
				this.postPendingEditsUpdated();
				this.sessionSearchQuery = "";
				this.resetSessionState(() => this.sessions.createNew(), true, false);
				this.postAttachmentsUpdated();
				this.pushEditorContext();
				break;
			case "switchSession":
				this.sessionSearchQuery = "";
				this.pendingEdits.clear();
				this.postPendingEditsUpdated();
				this.resetSessionState(() => this.sessions.setActive(message.id), true, false);
				this.pushEditorContext();
				break;
			case "deleteSession":
				this.attachments.clear();
				this.resetSessionState(
					() => {
						this.sessions.delete(message.id);
						this.sessions.getOrCreateActive();
					},
					true,
					message.id === this.activeRequestSessionId,
				);
				this.postAttachmentsUpdated();
				this.pushEditorContext();
				break;
			case "pinSession":
				this.sessions.togglePinned(message.id);
				this.postSessionSummaries();
				break;
			case "archiveSession":
				this.sessions.archive(message.id);
				this.resetSessionState(
					() => this.sessions.getOrCreateActive(),
					true,
					message.id === this.activeRequestSessionId,
				);
				this.postAttachmentsUpdated();
				this.pushEditorContext();
				break;
			case "cancel":
				this.cancelActiveRequest();
				break;
			case "insert":
				await this.insertText(message.text);
				break;
			case "applyDiff":
				await this.applyDiff(message.text, message.path);
				break;
			case "setApiKey":
				await setApiKey(this.context);
				await this.refresh();
				break;
			case "switchModel":
				if (message.code && getModels().some((model) => model.code === message.code)) {
					await setActiveModel(message.code, this.context);
					this.post({ type: "modelSelected", code: message.code });
				} else {
					const text = vscode.l10n.t("The selected model is no longer available.");
					this.output.logError(`Rejected unavailable chat model: ${message.code}`);
					this.post({ type: "error", text });
				}
				break;
			case "setChatMode":
				await this.context.workspaceState.update(this.chatModeKey, message.mode);
				this.post({ type: "chatModeSelected", mode: message.mode });
				break;
			case "switchReasoningEffort":
				await setReasoningEffort(message.effort, this.context);
				this.post({
					type: "reasoningEffortSelected",
					effort: message.effort,
				});
				break;
			case "manageModels":
				await runManageModels(this.context, this.output, (models, activeModel) => {
					this.post({ type: "modelsUpdated", models, activeModel });
				});
				break;
			case "setMaxResponseLength":
				await runSetMaxResponseLength(this.output);
				this.postLimitsUpdated();
				break;
			case "setMaxContextLength":
				await runSetMaxContextLength(this.output);
				this.postLimitsUpdated();
				break;
			case "setMaxAgentIterations":
				await this.setMaxAgentIterations(message.scope);
				break;
			case "searchSessions":
				this.sessionSearchQuery = message.query;
				this.postSessionSearch(message.query);
				break;
			case "exportSession":
				await this.exportActiveSession();
				break;
			case "renameSession":
				await this.renameActiveSession(message.id);
				break;
			case "openAttachmentMenu":
				await this.pickAttachments("file");
				break;
			case "pickAttachment":
				await this.pickAttachments(message.kind);
				break;
			case "removeAttachment":
				this.attachments.delete(message.id);
				this.postAttachmentsUpdated();
				break;
			case "toolPermissionResponse":
				if (message.decision === "allow_all") {
					const pending = this.pendingToolApprovals.get(message.requestId);
					if (pending) {
						this.sessionApprovals.add(pending.toolName);
					}
				}
				this.pendingToolApprovals
					.get(message.requestId)
					?.resolve(message.decision === "allow_all" ? "allow" : message.decision);
				this.pendingToolApprovals.delete(message.requestId);
				break;
			case "applyAllEdits":
				this.pendingEdits.keep();
				this.postPendingEditsUpdated();
				break;
			case "discardAllEdits":
				await this.revertAllPendingEdits();
				this.postPendingEditsUpdated();
				break;
			case "applyPendingEdit":
				this.pendingEdits.keep(message.relPath);
				this.postPendingEditsUpdated();
				break;
			case "discardPendingEdit": {
				const reverted = await this.pendingEdits.revert(message.relPath);
				if (!reverted) {
					void vscode.window.showWarningMessage(
						vscode.l10n.t(
							"Could not revert {0}. The file was changed or formatted after the agent edit. You can accept it with Save (Keep).",
							message.relPath,
						),
					);
				}
				this.postPendingEditsUpdated();
				break;
			}
			case "previewPendingEdit":
				await this.previewPendingEdit(message.relPath);
				break;
		}
	}

	private async setMaxAgentIterations(scope: "default" | "session"): Promise<void> {
		const defaultValue = getMaxAgentIterations();
		const activeSession = this.sessions.getOrCreateActive();
		const currentValue =
			scope === "session" ? (activeSession?.maxAgentIterations ?? "") : defaultValue;
		const input = await vscode.window.showInputBox({
			prompt:
				scope === "session"
					? vscode.l10n.t(
							"Maximum Agent iterations for this session. Leave empty to inherit the default.",
						)
					: vscode.l10n.t("Default maximum Agent iterations"),
			value: String(currentValue),
			ignoreFocusOut: true,
			validateInput: (value) => {
				const trimmed = value.trim();
				if (scope === "session" && trimmed === "") {
					return undefined;
				}
				const parsed = Number(trimmed);
				return Number.isInteger(parsed) && parsed >= 1 && parsed <= 32
					? undefined
					: vscode.l10n.t("Enter an integer from 1 to 32.");
			},
		});
		if (input === undefined) {
			return;
		}
		const trimmedInput = input.trim();
		if (scope === "default") {
			const maxIterations = Number(trimmedInput);
			if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 32) {
				return;
			}
			await setMaxAgentIterations(maxIterations);
		} else if (activeSession) {
			if (trimmedInput === "") {
				this.sessions.setMaxAgentIterations(activeSession.id, undefined);
			} else {
				const maxIterations = Number(trimmedInput);
				if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 32) {
					return;
				}
				this.sessions.setMaxAgentIterations(activeSession.id, maxIterations);
			}
		}
		this.postLimitsUpdated();
	}

	private resetActiveRequest(): void {
		this.activeRequestController?.abort();
		this.activeRequestController = undefined;
		this.activeRequestSessionId = undefined;
		for (const pending of this.pendingToolApprovals.values()) {
			pending.resolve("deny");
		}
		this.pendingToolApprovals.clear();
	}

	private disposeViewDisposables(): void {
		for (const disposable of this.viewDisposables) {
			try {
				disposable.dispose();
			} catch (error) {
				const text = error instanceof Error ? error.message : String(error);
				this.output.logError(`Chat view disposable failed: ${text}`);
			}
		}
		this.viewDisposables = [];
	}

	private postAttachmentsUpdated(): void {
		this.post({
			type: "attachmentsUpdated",
			items: Array.from(this.attachments.entries()).map(([id, attachment]) => ({
				id,
				kind: attachment.kind,
				label: attachment.label,
				relPath: attachment.relPath,
			})),
		});
	}

	private async pickAttachments(kind: "file" | "folder"): Promise<void> {
		if (this.isPickingAttachments) {
			return;
		}
		this.isPickingAttachments = true;
		try {
			const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
			if (!workspaceFolder) {
				void vscode.window.showWarningMessage(vscode.l10n.t("Open a workspace to add attachments."));
				return;
			}

			const gitIgnoreRules = await this.loadGitIgnoreRules();
			if (kind === "file") {
				const selected = await vscode.window.showOpenDialog({
					canSelectFiles: true,
					canSelectFolders: false,
					canSelectMany: true,
					defaultUri: workspaceFolder.uri,
					openLabel: vscode.l10n.t("Attach"),
				});
				if (!selected) {
					return;
				}
				for (const uri of selected) {
					try {
						const relPath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, "/");
						if (isSensitiveContextPath(relPath) || isIgnoredByGitIgnore(relPath, gitIgnoreRules)) {
							continue;
						}
						await vscode.workspace.fs.stat(uri);
						const id = makeAttachmentId("file", uri);
						this.attachments.set(id, {
							kind: "file",
							relPath,
							label: path.posix.basename(relPath),
							uri: uri.toString(),
						});
					} catch {
						continue;
					}
				}
			} else {
				const selected = await vscode.window.showOpenDialog({
					canSelectFiles: false,
					canSelectFolders: true,
					canSelectMany: true,
					defaultUri: workspaceFolder.uri,
					openLabel: vscode.l10n.t("Attach"),
				});
				if (!selected) {
					return;
				}
				for (const uri of selected) {
					try {
						const relPath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, "/");
						await vscode.workspace.fs.stat(uri);
						const id = makeAttachmentId("folder", uri);
						this.attachments.set(id, {
							kind: "folder",
							relPath,
							label: relPath,
							uri: uri.toString(),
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

	private async loadGitIgnoreRules(): Promise<GitIgnoreRule[]> {
		if (this.gitIgnoreRulesCache) {
			return this.gitIgnoreRulesCache;
		}
		const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
		if (!workspaceFolder) {
			return [];
		}
		const gitIgnoreFiles = await vscode.workspace.findFiles(
			"**/.gitignore",
			EXCLUDED_WORKSPACE_GLOB,
			300,
		);
		const rules: GitIgnoreRule[] = [];
		for (const uri of gitIgnoreFiles) {
			try {
				const bytes = await vscode.workspace.fs.readFile(uri);
				const relPath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, "/");
				const baseDir = path.posix.dirname(relPath) === "." ? "" : path.posix.dirname(relPath);
				rules.push(...parseGitIgnoreRules(Buffer.from(bytes).toString("utf8"), baseDir));
			} catch {
				continue;
			}
		}
		this.gitIgnoreRulesCache = rules;
		return this.gitIgnoreRulesCache;
	}

	private cancelActiveRequest(): void {
		this.activeRequestController?.abort();
		this.activeRequestController = undefined;
		this.activeRequestSessionId = undefined;
		for (const pending of this.pendingToolApprovals.values()) {
			pending.resolve("deny");
		}
		this.pendingToolApprovals.clear();
		this.post({ type: "loading", loading: false });
	}

	private resetSessionState(
		operation: () => unknown,
		resetSearch = false,
		cancelActiveRequest = false,
	): void {
		if (cancelActiveRequest) {
			this.resetActiveRequest();
		}
		this.sessionApprovals.clear();
		for (const pending of this.pendingToolApprovals.values()) {
			pending.resolve("deny");
		}
		this.pendingToolApprovals.clear();
		this.lastTarget = undefined;
		this.lastTextTarget = undefined;
		this.activeEditorContextBlocked = false;
		if (resetSearch) {
			this.sessionSearchQuery = "";
		}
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

	private get visibleSessions(): readonly ChatSession[] {
		return [...this.sessions.sessions]
			.filter((session) => !session.archived)
			.sort((a, b) => {
				if (Boolean(a.pinned) !== Boolean(b.pinned)) {
					return a.pinned ? -1 : 1;
				}
				return b.updatedAt - a.updatedAt;
			});
	}

	private postSessionSearch(query: string): void {
		const normalized = query.trim().toLowerCase();
		const sessions = this.visibleSessions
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
				pinned: Boolean(session.pinned),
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

	private async renameActiveSession(sessionId?: string): Promise<void> {
		const session = sessionId
			? this.sessions.sessions.find((item) => item.id === sessionId)
			: this.sessions.activeSession;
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
		if (!vscode.workspace.isTrusted) {
			const text = vscode.l10n.t("Beget AI requires a trusted workspace.");
			this.post({ type: "error", text });
			this.output.logError(text);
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
		this.activeRequestSessionId = requestSessionId;
		let promptQuestion = displayQuestion;
		const slashCommand = parseSlashCommand(displayQuestion);
		if (slashCommand && ["explain", "fix", "tests", "review"].includes(slashCommand.command)) {
			promptQuestion = buildSlashCommandPrompt(
				slashCommand.command as SlashPromptCommand,
				slashCommand.argument,
			);
		}

		const requestStartedAt = Date.now();
		let userMessageAdded = false;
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

			const loadFullActiveFileForReview =
				slashCommand?.command === "review" &&
				(request.mode === "agent" || request.mode === "agent-readonly");
			const { codeContext, target, reviewSources, contextTruncated } = await this.prepareCodeContext(
				request.mode,
				loadFullActiveFileForReview,
			);
			if (slashCommand?.command === "review") {
				promptQuestion = `${promptQuestion}\n\n${formatReviewAnalysisInstruction(
					reviewSources,
					getWebviewLocale(),
					contextTruncated,
				)}`;
			}

			const targetSession = this.sessions.sessions.find((item) => item.id === requestSessionId);
			if (!targetSession) {
				return;
			}
			const activeFileWasNotLoaded =
				(request.mode === "agent" || request.mode === "agent-readonly") &&
				target !== undefined &&
				target.selection.isEmpty &&
				!loadFullActiveFileForReview;
			const contextReference =
				target && codeContext && !activeFileWasNotLoaded
					? {
							filePath: vscode.workspace.asRelativePath(target.document.uri, false),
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
			userMessageAdded = true;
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
			let agentUsage: ReturnType<BegetAiService["getLastUsage"]>;
			let agentReadFiles: string[] = [];
			let answer: string;
			if (request.mode === "agent" || request.mode === "agent-readonly") {
				const result = await this.runAgentMessage({
					service,
					requestSessionId,
					messagesForRequest,
					requestController,
					mode: request.mode,
					loadFullActiveFileForReview,
					contextTruncated,
				});
				answer = result.answer;
				agentUsage = result.usage;
				agentReadFiles = result.readFiles;
			} else {
				answer = await service.ask(
					[
						{
							role: "system",
							content: getSystemPrompt(this.buildSystemPrompt("ask")),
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
				agentUsage = undefined;
			}
			if (answer.trim().length === 0) {
				const text = vscode.l10n.t("The model returned an empty response.");
				if (userMessageAdded) {
					this.sessions.removeLastMessage(requestSessionId, "user");
				}
				if (this.sessions.activeSession?.id === requestSessionId) {
					this.post({ type: "loading", loading: false });
					this.postHydratedState();
					this.post({ type: "error", text });
				}
				this.output.logError(text);
				return;
			}
			const usage = agentUsage ?? service.getLastUsage();
			const durationMilliseconds = Date.now() - requestStartedAt;
			const modelMeta = getModels().find((model) => model.code === config.model);
			let costLabel = vscode.l10n.t("Price not set");
			const cost = calculateRequestCostRoubles(usage, {
				inputPrice: config.inputPrice ?? modelMeta?.inputPrice,
				outputPrice: config.outputPrice ?? modelMeta?.outputPrice,
				cachedInputPrice: config.cachedInputPrice ?? modelMeta?.cachedInputPrice,
			});
			if (cost !== undefined) {
				costLabel = `${formatRoubles(cost)} ₽`;
			}
			const assistantMetadata = {
				timestamp: new Date().toISOString(),
				model: modelMeta?.name || config.model,
				tokens: usage?.totalTokens ?? 0,
				promptTokens: usage?.promptTokens,
				completionTokens: usage?.completionTokens,
				cachedTokens: usage?.cachedTokens,
				cost: costLabel,
				duration: formatLocalizedDuration(durationMilliseconds),
				mode: request.mode,
				...(request.mode === "agent"
					? {
							editedFiles: (() => {
								const totals = this.pendingEdits.getTotals();
								return {
									filesCount: totals.files,
									addedLines: totals.addedLines,
									removedLines: totals.removedLines,
									files: this.pendingEdits.getAll().map((edit) => ({
										relPath: edit.relPath,
										addedLines: edit.addedLines,
										removedLines: edit.removedLines,
									})),
								};
							})(),
						}
					: {}),
				...(request.mode === "agent" && agentReadFiles.length ? { readFiles: agentReadFiles } : {}),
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
				`Chat response received${usage?.totalTokens ? `; tokens: ${usage.totalTokens}` : ""}` +
					`${usage ? `; in=${usage.promptTokens}, out=${usage.completionTokens}, cached=${usage.cachedTokens ?? 0}` : ""}`,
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
			if (userMessageAdded) {
				this.sessions.removeLastMessage(requestSessionId, "user");
			}
			this.postSessionSummaries();
			const text = error instanceof Error ? error.message : "Unknown Beget AI error";
			if (!isActiveRequestSession) {
				this.output.logError(`Chat request failed in inactive session ${requestSessionId}: ${text}`);
			}
			if (isActiveRequestSession) {
				this.postHydratedState();
				this.post({ type: "error", text });
				this.output.logError(`Chat request failed: ${text}`);
			}
		} finally {
			if (this.activeRequestController === requestController) {
				this.activeRequestController = undefined;
				this.activeRequestSessionId = undefined;
			}
		}
	}

	private async prepareCodeContext(
		mode: ChatMode,
		loadFullActiveFileForReview = false,
	): Promise<{
		codeContext: string;
		target: EditTarget | undefined;
		reviewSources: ReviewSource[];
		contextTruncated: boolean;
	}> {
		let target = this.syncLastTextTargetFromActiveEditor();
		let codeContext = "";
		const reviewSources: ReviewSource[] = [];
		let contextTruncated = false;

		if (target) {
			try {
				const relPath = vscode.workspace.asRelativePath(target.document.uri, false).replace(/\\/g, "/");
				const gitIgnoreRules = await this.loadGitIgnoreRules();
				const stat = await vscode.workspace.fs.stat(target.document.uri);
				const reason =
					classifyPath(relPath, "read") === "deny"
						? "sensitive"
						: isSensitiveContextPath(relPath)
							? "sensitive"
							: isIgnoredByGitIgnore(relPath, gitIgnoreRules)
								? "ignored"
								: stat.size > CHAT_LIMITS.maxTextChars
									? "size"
									: undefined;
				if (reason) {
					this.activeEditorContextBlocked = true;
					this.blockedActiveEditorUris.set(target.document.uri.toString(), reason);
					target = undefined;
					this.pushEditorContext();
				} else {
					this.activeEditorContextBlocked = false;
					this.blockedActiveEditorUris.delete(target.document.uri.toString());
					this.pushEditorContext();
				}
			} catch {
				this.activeEditorContextBlocked = true;
				if (target) {
					this.blockedActiveEditorUris.set(target.document.uri.toString(), "error");
				}
				target = undefined;
				this.pushEditorContext();
			}
		}

		if (target) {
			this.lastTarget = target;
			const isAgent = mode === "agent" || mode === "agent-readonly";
			const isSelection = !target.selection.isEmpty;
			if (isAgent && !isSelection && !loadFullActiveFileForReview) {
				const relPath = vscode.workspace.asRelativePath(target.document.uri, false).replace(/\\/g, "/");
				codeContext += `\n\nActive editor: ${relPath} (not loaded; call read_file if needed)`;
			}
			let code = isSelection
				? target.document.getText(target.selection)
				: isAgent
					? loadFullActiveFileForReview
						? target.document.getText()
						: ""
					: target.document.getText();
			const originalLineCount = isSelection
				? code
						.split(/\r\n|\r|\n/)
						.filter((line, index, lines) => index < lines.length - 1 || line.length > 0).length
				: target.document.lineCount;
			const relPath = vscode.workspace.asRelativePath(target.document.uri, false).replace(/\\/g, "/");
			const maxContextTokens = getMaxContextTokens();
			const truncatedCode = truncateTextByTokens(code, maxContextTokens);
			const truncated = truncatedCode !== code;
			contextTruncated ||= truncated;
			if (truncatedCode !== code) {
				code = truncatedCode;
			}
			if (code.trim()) {
				reviewSources.push({
					filePath: relPath,
					lineCount: code
						.split(/\r\n|\r|\n/)
						.filter((line, index, lines) => index < lines.length - 1 || line.length > 0).length,
					originalLineCount,
					characterCount: Array.from(code).length,
					estimatedTokens: estimateTextTokens(code),
					truncated,
					kind: isSelection ? "selection" : "file",
				});
				const maskedCode = maskGitCredentials(code);
				codeContext += `\n\nLanguage: ${target.document.languageId}\nCode:\n\`\`\`${target.document.languageId}\n${maskedCode}\n\`\`\``;
			}
		} else {
			this.lastTarget = undefined;
		}

		const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
		if (workspaceFolder && this.attachments.size > 0) {
			const maxAttachmentTokens = getMaxContextTokens();
			let attachmentTokens = 0;
			let truncated = false;
			const gitIgnoreRules = await this.loadGitIgnoreRules();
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
				if (attachmentTokens >= maxAttachmentTokens) {
					truncated = true;
					break;
				}

				const uris: vscode.Uri[] = [];
				if (attachment.kind === "file") {
					try {
						const uri = vscode.Uri.parse(attachment.uri);
						const stat = await vscode.workspace.fs.stat(uri);
						if (stat.size <= CHAT_LIMITS.maxTextChars) {
							uris.push(uri);
						}
					} catch {
						continue;
					}
				} else {
					const folderUri = vscode.Uri.parse(attachment.uri);
					const found = await vscode.workspace.findFiles(
						new vscode.RelativePattern(folderUri, "**/*"),
						EXCLUDED_WORKSPACE_GLOB,
						CHAT_LIMITS.attachmentScanLimit + 1,
					);
					for (const uri of found) {
						const relPath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, "/");
						if (
							relPath.startsWith(`${attachment.relPath}/`) &&
							classifyPath(relPath, "read") !== "deny"
						) {
							uris.push(uri);
						}
					}
				}

				for (const uri of uris) {
					const relPath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, "/");
					if (processedFiles.has(relPath)) {
						continue;
					}
					processedFiles.add(relPath);
					if (
						classifyPath(relPath, "read") === "deny" ||
						isSensitiveContextPath(relPath) ||
						isIgnoredByGitIgnore(relPath, gitIgnoreRules)
					) {
						continue;
					}
					const extension = path.posix.extname(relPath).toLowerCase();
					if (binaryExtensions.has(extension)) {
						continue;
					}
					try {
						const stat = await vscode.workspace.fs.stat(uri);
						if (stat.size > CHAT_LIMITS.maxTextChars) {
							truncated = true;
							continue;
						}
						const bytes = await vscode.workspace.fs.readFile(uri);
						let content = Buffer.from(bytes).toString("utf8");
						if (!content.trim()) {
							continue;
						}
						const originalContent = content;
						const remaining = maxAttachmentTokens - attachmentTokens;
						const truncatedContent = truncateTextByTokens(content, remaining);
						if (truncatedContent !== content) {
							content = truncatedContent;
							truncated = true;
						}
						const attachmentTruncated = truncatedContent !== originalContent;
						attachmentTokens += estimateTextTokens(content);
						codeContext += `\n\nAttachment: ${relPath}\n${maskGitCredentials(content)}`;
						const attachmentLineCount = content
							.split(/\r\n|\r|\n/)
							.filter((line, index, lines) => index < lines.length - 1 || line.length > 0).length;
						const originalAttachmentLineCount = originalContent
							.split(/\r\n|\r|\n/)
							.filter((line, index, lines) => index < lines.length - 1 || line.length > 0).length;
						reviewSources.push({
							filePath: relPath,
							lineCount: attachmentLineCount,
							originalLineCount: originalAttachmentLineCount,
							characterCount: Array.from(content).length,
							estimatedTokens: estimateTextTokens(content),
							truncated: attachmentTruncated,
							kind: "attachment",
						});
						if (attachmentTokens >= maxAttachmentTokens) {
							break;
						}
					} catch {
						continue;
					}
				}
			}
			if (truncated) {
				codeContext += "\n\n[attachment context truncated]";
				contextTruncated = true;
			}
		}

		return { codeContext, target, reviewSources, contextTruncated };
	}

	private buildRequestMessages(
		sessionId: string,
		promptQuestion: string,
		codeContext: string,
		fallbackSession: ChatSession,
	): ApiChatMessage[] {
		const session = this.sessions.sessions.find((item) => item.id === sessionId) ?? fallbackSession;
		const filtered = session.messages.filter((message) => {
			if (message.metadata?.cancelled) {
				return false;
			}
			const normalized = message.content.trim();
			if (!normalized) {
				return false;
			}
			if (normalized.startsWith("/remember ") || normalized.startsWith("/rules ")) {
				return false;
			}
			return !["Context closed.", "Context closed. Starting a new conversation."].includes(normalized);
		});

		const messages: ApiChatMessage[] = [];
		let historyChars = 0;
		const historyBudget = vscode.workspace
			.getConfiguration(BEGET_AI_CONFIG_SECTION)
			.get<number>("maxChatHistoryChars", CHAT_LIMITS.maxHistoryChars);
		const safeHistoryBudget = Number.isInteger(historyBudget)
			? Math.max(1000, Math.min(historyBudget, CHAT_LIMITS.maxHistoryChars))
			: CHAT_LIMITS.maxHistoryChars;
		for (let index = filtered.length - 1; index >= 0; index -= 1) {
			const message = filtered[index];
			const content = message.content;
			if (historyChars + Array.from(content).length > safeHistoryBudget) {
				break;
			}
			historyChars += Array.from(content).length;
			messages.unshift({ role: message.role, content });
		}

		for (let index = messages.length - 1; index > 0; index -= 1) {
			if (messages[index].role === "user" && messages[index - 1].role === "user") {
				messages[index - 1] = {
					role: "user",
					content: `${messages[index - 1].content}\n\n${messages[index].content}`,
				};
				messages.splice(index, 1);
			}
		}
		messages.push({
			role: "user",
			content: `${promptQuestion}${codeContext}`,
		});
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

	private getChatMode(): ChatMode {
		const mode = this.context.workspaceState.get<unknown>(this.chatModeKey, "ask");
		return mode === "agent" || mode === "agent-readonly" ? mode : "ask";
	}

	private getInitialAgentContextPaths(
		loadFullActiveFileForReview = false,
		contextTruncated = false,
	): string[] {
		if (contextTruncated) {
			return [];
		}
		const paths = new Set<string>();
		if (loadFullActiveFileForReview && !this.activeEditorContextBlocked && !contextTruncated) {
			const target = this.lastTextTarget ?? this.syncLastTextTargetFromActiveEditor();
			if (target && target.selection.isEmpty) {
				paths.add(vscode.workspace.asRelativePath(target.document.uri, false).replace(/\\/g, "/"));
			}
		}
		for (const attachment of this.attachments.values()) {
			if (attachment.kind === "file") {
				paths.add(attachment.relPath.replace(/\\/g, "/"));
			}
		}
		return [...paths];
	}

	private async requestToolApproval(
		call: ChatToolCall,
		args: Record<string, unknown>,
	): Promise<AgentApprovalDecision> {
		const path =
			typeof args.path === "string" ? args.path.replace(/\\/g, "/").replace(/^\.\/+/, "") : "";
		const approvalKey = `${call.function.name}:${path}`;
		if (this.sessionApprovals.has(call.function.name) || this.sessionApprovals.has("*")) {
			return "allow";
		}
		return await new Promise<AgentApprovalDecision>((resolve) => {
			this.pendingToolApprovals.set(approvalKey, {
				toolName: call.function.name,
				resolve,
			});
			this.post({
				type: "toolPermissionRequest",
				requestId: approvalKey,
				name: call.function.name,
				path,
				arguments: call.function.arguments,
			});
		});
	}

	private async requestPathApproval(
		relPath: string,
		reason: string,
		diff: string,
	): Promise<boolean> {
		const approvalKey = `propose_edit:${relPath}`;
		const decision = await new Promise<AgentApprovalDecision>((resolve) => {
			this.pendingToolApprovals.set(approvalKey, {
				toolName: "propose_edit",
				resolve,
			});
			this.post({
				type: "toolPermissionRequest",
				requestId: approvalKey,
				name: "propose_edit",
				path: relPath,
				arguments: JSON.stringify({ reason, diff }),
			});
		});
		return decision === "allow";
	}

	private async runAgentMessage(args: {
		service: BegetAiService;
		requestSessionId: string;
		messagesForRequest: ApiChatMessage[];
		requestController: AbortController;
		mode: "agent" | "agent-readonly";
		loadFullActiveFileForReview: boolean;
		contextTruncated: boolean;
	}): Promise<{
		answer: string;
		usage?: ReturnType<BegetAiService["getLastUsage"]>;
		readFiles: string[];
	}> {
		const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
		if (!workspaceFolder) {
			throw new Error(vscode.l10n.t("Agent mode requires an open workspace."));
		}
		const gitIgnoreRules = await this.loadGitIgnoreRules();
		const history = normalizeRecentAgentHistory(
			args.messagesForRequest.slice(0, -1).map((message) => ({
				role: message.role,
				content: message.content,
			})) as ApiChatMessage[],
		);
		const lastUser = args.messagesForRequest[args.messagesForRequest.length - 1]?.content ?? "";
		const requestSession = this.sessions.sessions.find(
			(session) => session.id === args.requestSessionId,
		);
		const maxIterations = requestSession?.maxAgentIterations ?? getMaxAgentIterations();
		const maxReadChars = vscode.workspace
			.getConfiguration(BEGET_AI_CONFIG_SECTION)
			.get<number>("agent.maxReadChars", 200_000);
		const maxContextTokens = getMaxContextTokens();
		const maxContextChars = Math.max(4_000, maxContextTokens * 4);

		const result = await runAgent({
			service: args.service,
			readOnly: args.mode === "agent-readonly",
			systemPrompt: getSystemPrompt(this.buildSystemPrompt(args.mode)),
			initialUserContent: lastUser,
			history,
			workspaceFolder,
			gitIgnoreRules,
			diffPreview: this.diffPreview,
			pendingEdits: this.pendingEdits,
			signal: args.requestController.signal,
			maxTokens: getMaxTokens(),
			maxContextChars,
			maxIterations: Number.isInteger(maxIterations) ? Math.min(32, Math.max(1, maxIterations)) : 15,
			maxReadChars: Number.isInteger(maxReadChars)
				? Math.min(1_000_000, Math.max(1000, maxReadChars))
				: 200_000,
			initialContextPaths: this.getInitialAgentContextPaths(
				args.loadFullActiveFileForReview,
				args.contextTruncated,
			),
			log: (message) => this.output.logInfo(`[agent] ${message}`),
			requestApproval: (call, toolArgs) => this.requestToolApproval(call, toolArgs),
			requestPathApproval: (relPath, reason, diff) => this.requestPathApproval(relPath, reason, diff),
			onEvent: (event) => {
				if (this.sessions.activeSession?.id !== args.requestSessionId) {
					return;
				}
				if (event.type === "iteration") {
					this.post({
						type: "agentStatus",
						text: `Iteration ${event.index}/${event.max}`,
					});
				} else if (event.type === "assistant") {
					this.post({
						type: "assistantChunk",
						text: event.text,
						loading: !event.isFinal,
					});
				} else if (event.type === "tool_call") {
					this.post({
						type: "agentTool",
						phase: "call",
						id: event.id,
						name: event.name,
						args: truncateTextByTokens(event.args, 120),
					});
				} else if (event.type === "tool_result") {
					this.post({
						type: "agentTool",
						phase: "result",
						id: event.id,
						ok: event.ok,
						content: truncateTextByTokens(event.content, 200),
					});
				} else if (event.type === "permission_denied") {
					this.post({
						type: "agentStatus",
						text: `Tool denied: ${event.name}`,
					});
				} else if (event.type === "dirty") {
					this.post({
						type: "agentStatus",
						text:
							event.statusKind === "pending"
								? "Edit saved; confirm Keep or Revert in the panel."
								: "File changed or could not be saved. Please save or close the file and retry.",
					});
				} else if (event.type === "pendingEditsUpdated") {
					this.postPendingEditsUpdated();
				}
			},
		});
		return { answer: result.answer, usage: result.usage, readFiles: result.readFiles };
	}

	private buildSystemPrompt(mode: ChatMode): string {
		const rules = this.getChatRules();
		const base = getBaseSystemPrompt();
		const batchingRules =
			mode === "agent" || mode === "agent-readonly"
				? [
						"TURN BUDGET & BATCHING RULES:",
						"- You have a strict limit of turns. Every extra turn re-sends the conversation history.",
						"- ALWAYS batch independent tool calls into a SINGLE response: call read_file on 2-3 small files or up to 2 large files (~30k chars total per turn), and batch search_text + get_diagnostics when useful.",
						'- Read up to ~350-400 lines (or ~15,000 chars) per read_file call instead of tiny 50-line chunks. If the output ends with "...[truncated]", read the remaining line range explicitly.',
					].join("\n")
				: "";
		const budgetRules =
			mode === "agent" || mode === "agent-readonly"
				? [
						"Call `request_budget_increase` only when the trailing `[agent iteration X/Y]` marker shows at least 70% of iterations used (ceil(Y * 0.7)), and only if genuinely needed; it can be approved at most once per run.",
						"For the request, provide `additionalIterations` and `additionalResponseTokens` with conservative estimates (for example 1 iteration per remaining tool batch).",
					].join("\n")
				: "";
		const modeInstruction =
			mode === "agent-readonly"
				? [
						"You are working autonomously in read-only Agent mode inside VS Code.",
						"You can use read_file, list_files, search_text, and get_diagnostics.",
						"Write tools are unavailable. NEVER call propose_edit or attempt to modify workspace files.",
						"Analyze the workspace, explain findings clearly, and give a concise final answer.",
						"Do not include modified-code blocks or claim that files were changed.",
					].join("\n")
				: mode === "agent"
					? [
							"You are working autonomously in Agent mode inside VS Code.",
							"You can use read_file, list_files, search_text, get_diagnostics, and propose_edit.",
							"- When modifying multiple files, batch independent propose_edit calls in a single turn.",
							"Stop calling tools once edits are applied and enough facts are collected; do not spend extra turns over-verifying small files.",
							"When the user asks to modify, fix, or create code in a workspace file, ALWAYS call propose_edit instead of returning the code only in a text response.",
							"For edits, call propose_edit with the complete new file content. The tool applies the change immediately and records an undo snapshot.",
							"Pass the exact workspace-relative path to propose_edit; never infer a patch target from the previously opened file.",
							"For code blocks that only cite existing code, do not present them as proposed patches.",
							"Never invent file contents or claim that a change was applied.",
							"When you have applied changes using `propose_edit`, DO NOT repeat the modified code blocks in your final message.",
							"Give only a concise bullet-point summary (3–5 short bullets) of what was changed and in which files.",
						].join("\n")
					: "You are working in Ask mode: provide precise code consultation and explanations, and do not rewrite entire files unless directly asked.";
		const agentRules = [modeInstruction, budgetRules, batchingRules].filter(Boolean).join("\n\n");
		const withMode = agentRules ? `${base}\n\n${agentRules}` : `${base}\n\n${modeInstruction}`;
		if (!rules.length) {
			return withMode;
		}
		return `${withMode}\n\nPersistent user rules:\n${rules.map((rule) => `- ${rule}`).join("\n")}`;
	}

	private async insertText(text: string): Promise<void> {
		if (text.length > CHAT_LIMITS.maxTextChars) {
			void vscode.window.showWarningMessage(getWebviewTranslations().largeInsert);
			return;
		}
		const target = this.getLastTextTarget();
		const editor = target
			? vscode.window.visibleTextEditors.find((item) => item.document === target.document)
			: vscode.window.activeTextEditor;
		if (!editor) {
			void vscode.window.showWarningMessage(vscode.l10n.t("Open a text editor to insert the answer."));
			return;
		}
		if (editor.document.isClosed) {
			void vscode.window.showWarningMessage(
				vscode.l10n.t("The target document is no longer available."),
			);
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

	private async resolveApplyDiffTarget(filePath?: string): Promise<EditTarget | undefined> {
		if (filePath) {
			const normalizedPath = filePath
				.replace(/\\/g, "/")
				.replace(/^\.\/+/, "")
				.replace(/\/+/g, "/")
				.trim();
			if (
				normalizedPath &&
				!path.posix.isAbsolute(normalizedPath) &&
				!normalizedPath.split("/").includes("..")
			) {
				for (const folder of vscode.workspace.workspaceFolders ?? []) {
					const exactUri = vscode.Uri.joinPath(folder.uri, ...normalizedPath.split("/"));
					try {
						await vscode.workspace.fs.stat(exactUri);
						const document = await vscode.workspace.openTextDocument(exactUri);
						return {
							document,
							selection: new vscode.Selection(document.positionAt(0), document.positionAt(0)),
							documentVersion: document.version,
						};
					} catch {
						// Try workspace suffix matching below.
					}
				}

				const matches = await vscode.workspace.findFiles(
					`**/${path.posix.basename(normalizedPath)}`,
					EXCLUDED_WORKSPACE_GLOB,
					50,
				);
				const suffix = `/${normalizedPath}`;
				for (const uri of matches) {
					const relativePath = vscode.workspace.asRelativePath(uri).replace(/\\/g, "/");
					if (relativePath === normalizedPath || `/${relativePath}`.endsWith(suffix)) {
						try {
							const document = await vscode.workspace.openTextDocument(uri);
							return {
								document,
								selection: new vscode.Selection(document.positionAt(0), document.positionAt(0)),
								documentVersion: document.version,
							};
						} catch {
							// Continue to the next matching file.
						}
					}
				}
			}
		}

		const activeEditor = vscode.window.activeTextEditor;
		if (activeEditor && activeEditor.document.uri.scheme === "file") {
			if (
				this.lastTarget &&
				!this.lastTarget.document.isClosed &&
				this.lastTarget.document.uri.toString() === activeEditor.document.uri.toString()
			) {
				return this.lastTarget;
			}
			return {
				document: activeEditor.document,
				selection: new vscode.Selection(
					activeEditor.document.positionAt(0),
					activeEditor.document.positionAt(0),
				),
				documentVersion: activeEditor.document.version,
			};
		}

		if (
			this.lastTarget &&
			!this.lastTarget.document.isClosed &&
			this.lastTarget.document.uri.scheme === "file"
		) {
			return this.lastTarget;
		}
		return undefined;
	}

	private async applyDiff(code: string, filePath?: string): Promise<void> {
		if (code.length > CHAT_LIMITS.maxTextChars) {
			void vscode.window.showWarningMessage(getWebviewTranslations().largeDiff);
			return;
		}
		const target = await this.resolveApplyDiffTarget(filePath);
		if (target) {
			await this.diffPreview.openDiff(target, code);
			return;
		}
		this.lastTarget = undefined;
		void vscode.window.showWarningMessage(
			vscode.l10n.t("Open a file in the editor and send a message before applying changes."),
		);
	}

	private postPendingEditsUpdated(): void {
		const totals = this.pendingEdits.getTotals();
		this.post({
			type: "pendingEditsUpdated",
			files: this.pendingEdits.getAll().map((edit) => ({
				relPath: edit.relPath,
				addedLines: edit.addedLines,
				removedLines: edit.removedLines,
			})),
			filesCount: totals.files,
			addedLines: totals.addedLines,
			removedLines: totals.removedLines,
		});
	}

	private async previewPendingEdit(relPath: string): Promise<void> {
		const edit = this.pendingEdits.get(relPath);
		if (!edit) {
			return;
		}
		await this.diffPreview.openTrackedDiff(
			edit.uri,
			edit.originalContent,
			edit.proposedContent,
			`Beget AI: ${edit.relPath}`,
		);
	}

	private async revertAllPendingEdits(): Promise<void> {
		const reverted = await this.pendingEdits.revert();
		if (!reverted) {
			void vscode.window.showWarningMessage(
				vscode.l10n.t(
					"Could not revert one or more pending edits. Files were changed or formatted after the agent edits. You can accept them with Save (Keep).",
				),
			);
		}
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

	private postLimitsUpdated(): void {
		const session = this.sessions.activeSession;
		this.post({
			type: "limitsUpdated",
			maxTokens: getMaxTokens(),
			maxContextTokens: getMaxContextTokens(),
			maxAgentIterations: getMaxAgentIterations(),
			sessionMaxAgentIterations: session?.maxAgentIterations ?? getMaxAgentIterations(),
			sessionMaxAgentIterationsOverride: session?.maxAgentIterations,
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
			reasoningEffort: getReasoningEffort(this.context),
			maxTokens: getMaxTokens(),
			maxContextTokens: getMaxContextTokens(),
			maxAgentIterations: getMaxAgentIterations(),
			sessionMaxAgentIterations: session.maxAgentIterations ?? getMaxAgentIterations(),
			sessionMaxAgentIterationsOverride: session.maxAgentIterations,
			sessions: this.visibleSessions.map((item) => ({
				id: item.id,
				title: item.title,
				updatedAt: item.updatedAt,
				pinned: Boolean(item.pinned),
			})),
			activeSessionId: session.id,
			messages: session.messages,
			activeChatMode: this.getChatMode(),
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
			sessions: this.visibleSessions.map((item) => ({
				id: item.id,
				title: item.title,
				updatedAt: item.updatedAt,
				pinned: Boolean(item.pinned),
			})),
			activeSessionId: session.id,
		});
	}

	private pushEditorContext(): void {
		const target = this.syncLastTextTargetFromActiveEditor();
		if (!target) {
			this.post({ type: "contextUpdate", label: "", selected: false });
			return;
		}
		const fileName = target.document.fileName.split(/[\\/]/).pop() ?? "";
		const relPath = vscode.workspace.asRelativePath(target.document.uri, false).replace(/\\/g, "/");
		const selected = !this.activeEditorContextBlocked;
		const sel = target.selection;
		if (sel.isEmpty) {
			this.post({
				type: "contextUpdate",
				label: fileName,
				fileName,
				relPath,
				selected,
			});
			return;
		}
		const from = sel.start.line + 1;
		const to = sel.end.line + 1;
		const range = from === to ? String(from) : `${from}-${to}`;
		this.post({
			type: "contextUpdate",
			label: `${fileName}:${range}`,
			fileName,
			relPath,
			selected,
		});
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
				documentVersion: editor.document.version,
			};
		} else if (!editor) {
			return undefined;
		}
		const fallback = this.getLastTextTarget();
		this.activeEditorContextBlocked = fallback
			? this.blockedActiveEditorUris.has(fallback.document.uri.toString())
			: false;
		return fallback;
	}

	dispose(): void {
		this.resetActiveRequest();
		if (this.selectionContextTimer) {
			clearTimeout(this.selectionContextTimer);
			this.selectionContextTimer = undefined;
		}
		this.disposeViewDisposables();
		this.viewDisposables = [];
		this.viewDisposeDisposable?.dispose();
		this.viewDisposeDisposable = undefined;
		this.attachments.clear();
		this.lastTarget = undefined;
		this.lastTextTarget = undefined;
		this.view = undefined;
	}
}
