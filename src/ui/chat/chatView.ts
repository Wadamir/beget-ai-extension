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
	getMaxAgentReadChars,
	getMaxChatHistoryChars,
	setMaxAgentIterations,
	ReasoningEffort,
} from "../../config/settings";
import { BegetAiService, ChatMessage as ApiChatMessage } from "../../services/begetAi";
import { runAgent } from "../../services/agentRunner";
import {
	contentText,
	normalizeRecentAgentHistory,
	WRITE_TOOL_NAME,
} from "../../services/agentRunnerPure";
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
	buildSmartSessionTitle,
	formatChatMarkdown,
	normalizeChatRules,
	parseSlashCommand,
	truncateTextByTokens,
	truncateStepPayloadText,
	estimateTextTokens,
	formatReviewAnalysisInstruction,
	ReviewSource,
} from "../../utils/chatPure";
import {
	countNonTrailingLines,
	classifyContextBlockReason,
	formatActiveFileBlock,
	buildRequestMessages,
	normalizeWorkspaceSubpath,
	isSupersededRequest,
	type ChatContentPart,
} from "../../utils/chatContextPure";
import { buildAssistantMetadata } from "../../utils/chatMetadataPure";
import { buildSystemPrompt } from "./chatPrompts";
import {
	GitIgnoreRule,
	isIgnoredByGitIgnore,
	isSensitiveContextPath,
	maskSecrets,
	parseGitIgnoreRules,
} from "../../utils/contextSecurity";
import { classifyPath } from "../../utils/pathPolicy";
import { toPosixPath } from "../../utils/paths";
import { toErrorMessage } from "../../utils/errors";
import { chatStrings } from "./chatStrings";
import { EXCLUDED_WORKSPACE_GLOB } from "../../utils/workspaceFiles";
import type { AgentStep, ChatMode } from "../../chat/chatTypes";
import {
	ChatLimits,
	ChatSessionSummary,
	ChatWebviewMessage,
	parseChatWebviewMessage,
} from "./chatMessages";
import { PendingEditsStore } from "../../agent/pendingEdits";
import { SessionPendingEditsStore } from "../../agent/pendingEditsPure";
import { ChatWebviewBridge } from "./chatWebviewBridge";
import { EditorContextTracker } from "./editorContextTracker";
import { appendAttachmentsContext, type ChatAttachment } from "./attachmentsContext";
import { ToolApprovalBroker } from "./toolApprovalBroker";
import {
	MAX_AGENT_ITERATIONS_SETTING,
	MIN_AGENT_ITERATIONS,
	MAX_WEBVIEW_TEXT_CHARS,
	SELECTION_DEBOUNCE_MS,
	ATTACHMENT_SCAN_LIMIT,
	MAX_GITIGNORE_FILES,
	AGENT_STEP_ARGS_MAX_CHARS,
	AGENT_STEP_RESULT_MAX_CHARS,
	DEFAULT_TOOL_CALL_BUDGET,
	MAX_PASTE_IMAGES,
} from "../../config/limits";

export interface ChatRequest {
	question: string;
	mode: ChatMode;
}

export type BegetAiServiceFactory = (config: EnvironmentConfig) => BegetAiService;

const CHAT_LIMITS = {
	selectionDebounceMs: SELECTION_DEBOUNCE_MS,
	attachmentScanLimit: ATTACHMENT_SCAN_LIMIT,
	maxTextChars: MAX_WEBVIEW_TEXT_CHARS,
} as const;
const BEGET_AI_CONFIG_SECTION = "begetAi";

function makeAttachmentId(kind: "file" | "folder", uri: vscode.Uri): string {
	return `${kind}:${uri.toString()}`;
}

/**
 * Files that decide what `npm run <script>` actually executes. Changing any of
 * them invalidates the exact-text approval, because the same command now runs a
 * different program.
 */
const COMMAND_CONFIG_FILE =
	/^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Makefile|tsconfig[^/]*\.json|jsconfig[^/]*\.json|\.eslintrc[^/]*|\.npmrc|\.nvmrc|[^/]*\.config\.[cm]?[jt]s)$/i;

function isCommandConfigFile(uriPath: string): boolean {
	return COMMAND_CONFIG_FILE.test(path.posix.basename(uriPath));
}

// Pasted screenshots have no URI, so they get a synthetic, short id.
let pastedImageSequence = 0;
function makePastedImageId(): string {
	pastedImageSequence += 1;
	return `image:${Date.now().toString(36)}:${pastedImageSequence}`;
}

/**
 * Compact accumulator for the collapsible agent step list.
 *
 * Keeps one entry per tool call id (insertion order is the execution order),
 * bounds the payloads by AGENT_STEP_ARGS_MAX_CHARS / AGENT_STEP_RESULT_MAX_CHARS
 * and drops calls beyond DEFAULT_TOOL_CALL_BUDGET. A repeated id reopens its own
 * step instead of adding one, so retries cost no extra budget. The same step
 * objects feed the live webview events and the persisted assistant message
 * metadata.
 */
class AgentStepTracker {
	private readonly steps: AgentStep[] = [];

	// A call id maps to exactly one step. A repeated call of a finished id reopens
	// that very step, so a retry never takes an extra slot of the budget: it only
	// bumps the attempt counter used by the "retry #N" header.
	private findIndex(id: string): number {
		for (let index = this.steps.length - 1; index >= 0; index -= 1) {
			if (this.steps[index]?.id === id) {
				return index;
			}
		}
		return -1;
	}

	// Frees one slot for a new step: finished steps go first, oldest first, so a
	// failed step survives as long as possible.
	private makeRoom(): void {
		if (this.steps.length < DEFAULT_TOOL_CALL_BUDGET) {
			return;
		}
		let victim = this.steps.findIndex((step) => step.status === "ok");
		if (victim < 0) {
			victim = this.steps.findIndex((step) => step.status !== "running");
		}
		this.steps.splice(victim >= 0 ? victim : 0, 1);
	}

	onToolCall(id: string, name: string, args: string): AgentStep | undefined {
		const boundedArgs = truncateStepPayloadText(args, AGENT_STEP_ARGS_MAX_CHARS);
		const index = this.findIndex(id);
		if (index >= 0) {
			const existing = this.steps[index];
			const reopened: AgentStep = {
				...existing,
				name,
				args: boundedArgs,
				status: "running",
				attempt: (existing.attempt ?? 1) + 1,
				startedAt: Date.now(),
			};
			// The previous attempt is replaced, so a stale result is never shown next
			// to a running call.
			delete reopened.result;
			delete reopened.finishedAt;
			this.steps[index] = reopened;
			return { ...reopened };
		}
		this.makeRoom();
		const step: AgentStep = {
			id,
			name,
			args: boundedArgs,
			status: "running",
			startedAt: Date.now(),
		};
		this.steps.push(step);
		return { ...step };
	}

	onToolResult(id: string, ok: boolean, content: string): AgentStep | undefined {
		const index = this.findIndex(id);
		const existing = index >= 0 ? this.steps[index] : undefined;
		if (!existing) {
			return undefined;
		}
		const step: AgentStep = {
			...existing,
			status: ok ? "ok" : "error",
			result: truncateStepPayloadText(content, AGENT_STEP_RESULT_MAX_CHARS),
			finishedAt: Date.now(),
		};
		this.steps[index] = step;
		return { ...step };
	}

	snapshot(): AgentStep[] {
		return this.steps.map((step) => ({ ...step }));
	}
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
	private readonly bridge: ChatWebviewBridge;
	private activeRequestController?: AbortController;
	private activeRequestSessionId?: string;
	private readonly editorContext = new EditorContextTracker();
	private viewDisposables: vscode.Disposable[] = [];
	private viewDisposeDisposable?: vscode.Disposable;
	private selectionContextTimer?: ReturnType<typeof setTimeout>;
	private sessionSearchQuery = "";
	private isPickingAttachments = false;
	private readonly sessionPendingEdits = new SessionPendingEditsStore(() => new PendingEditsStore());
	private readonly approvals: ToolApprovalBroker;
	private readonly chatRulesKey = "begetAi.chatRules";
	private readonly chatModeKey = "begetAi.chatMode";
	private gitIgnoreRulesCache?: GitIgnoreRule[];
	private readonly attachments = new Map<string, ChatAttachment>();

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly diffPreview: DiffPreviewProvider,
		private readonly output: OutputChannel,
		private readonly sessions: SessionStore,
		private readonly createService: BegetAiServiceFactory = (config) => new BegetAiService(config),
	) {
		this.bridge = new ChatWebviewBridge((text) => {
			this.output.logError(`postMessage failed: ${text}`);
		});
		this.approvals = new ToolApprovalBroker((message) => this.bridge.post(message));
	}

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
		this.bridge.attach(view);
		view.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")],
		};
		view.webview.html = buildChatHtml(this.context, view.webview);
		const receiveMessageDisposable = view.webview.onDidReceiveMessage((rawMessage: unknown) => {
			const message = parseChatWebviewMessage(rawMessage);
			if (!message) {
				this.output.logError("Rejected invalid chat webview message");
				this.bridge.post({ type: "error", text: vscode.l10n.t("Invalid chat message.") });
				return;
			}
			void this.handleMessage(message).catch((error) => {
				const text = toErrorMessage(error, "Unknown chat error");
				const details = error instanceof Error ? `${text}\n${error.stack ?? ""}` : String(error);
				this.output.logError(`Chat action failed: ${details}`);
				this.bridge.post({ type: "error", text });
			});
		}, undefined);
		const syncContext = () => this.pushEditorContext();
		const syncSelectionContext = () => {
			if (this.selectionContextTimer) {
				clearTimeout(this.selectionContextTimer);
			}
			this.selectionContextTimer = setTimeout(syncContext, CHAT_LIMITS.selectionDebounceMs);
		};
		this.viewDisposables = [
			receiveMessageDisposable,
			vscode.window.onDidChangeActiveTextEditor(syncContext),
			vscode.window.onDidChangeTextEditorSelection(syncSelectionContext),
			this.createGitIgnoreWatcher(),
			this.createCommandConfigWatcher(),
			vscode.workspace.onDidSaveTextDocument((document) => {
				const savedUri = document.uri.toString();
				const isGitIgnore = path.posix.basename(document.uri.path) === ".gitignore";
				if (isGitIgnore) {
					this.invalidateGitIgnoreRules();
				} else if (isCommandConfigFile(document.uri.path)) {
					// The saved file decides what the approved command text runs now.
					this.approvals.clearCommandApprovals();
				} else {
					const reason = this.editorContext.getBlockedReason(savedUri);
					if (reason === "size" || reason === "error") {
						this.editorContext.unmarkBlocked(savedUri);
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
					this.editorContext.clearBlocked();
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
			this.bridge.detach(view);
		});
	}

	async open(): Promise<void> {
		try {
			await vscode.commands.executeCommand(`${BegetChatViewProvider.viewType}.focus`);
		} catch (error) {
			const text = toErrorMessage(error, "Chat command is not registered.");
			this.output.logError(`Failed to open chat: ${text}`);
			void vscode.window.showErrorMessage(vscode.l10n.t("Could not open Beget AI chat."));
		}
	}

	async refresh(): Promise<void> {
		if (this.bridge.hasView()) {
			const models = getModels();
			this.postHydratedState();
			this.pushEditorContext();
			this.postAttachmentsUpdated();
			this.bridge.post({
				type: "modelsUpdated",
				models,
				activeModel: getModel(this.context),
			});
			const configuration = getChatConfiguration(this.context, models);
			this.bridge.post({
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
			case "clear": {
				const sessionId = this.sessions.activeSession?.id;
				if (!(await this.confirmDiscardPendingEdits(sessionId))) {
					break;
				}
				this.attachments.clear();
				this.resetSessionState({
					mutate: () => {
						this.sessions.clearActiveMessages();
						this.getPendingEdits(sessionId).clear();
					},
					resetSearch: true,
					cancelInFlight: sessionId === this.activeRequestSessionId,
					affectedSessionId: sessionId,
				});
				this.postAttachmentsUpdated();
				this.pushEditorContext();
				break;
			}
			case "newSession":
				this.attachments.clear();
				// resetSessionState({ resetSearch: true }) clears the session search query.
				this.resetSessionState({
					mutate: () => this.sessions.createNew(),
					resetSearch: true,
					cancelInFlight: true,
				});
				this.postAttachmentsUpdated();
				this.pushEditorContext();
				break;
			case "switchSession":
				this.resetSessionState({
					mutate: () => this.sessions.setActive(message.id),
					resetSearch: true,
					cancelInFlight: true,
					affectedSessionId: message.id,
				});
				this.pushEditorContext();
				break;
			case "deleteSession":
				if (!(await this.confirmDiscardPendingEdits(message.id))) {
					break;
				}
				this.attachments.clear();
				this.resetSessionState({
					mutate: () => {
						this.sessions.delete(message.id);
						this.sessions.getOrCreateActive();
					},
					resetSearch: true,
					cancelInFlight: message.id === this.activeRequestSessionId,
					affectedSessionId: message.id,
				});
				this.sessionPendingEdits.delete(message.id);
				this.postAttachmentsUpdated();
				this.pushEditorContext();
				break;
			case "pinSession":
				this.sessions.togglePinned(message.id);
				this.postSessionSummaries();
				break;
			case "archiveSession":
				if (!(await this.confirmDiscardPendingEdits(message.id))) {
					break;
				}
				this.sessions.archive(message.id);
				this.resetSessionState({
					mutate: () => this.sessions.getOrCreateActive(),
					resetSearch: true,
					cancelInFlight: message.id === this.activeRequestSessionId,
					affectedSessionId: message.id,
				});
				this.sessionPendingEdits.delete(message.id);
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
					this.bridge.post({ type: "modelSelected", code: message.code });
				} else {
					const text = vscode.l10n.t("The selected model is no longer available.");
					this.output.logError(`Rejected unavailable chat model: ${message.code}`);
					this.bridge.post({ type: "error", text });
				}
				break;
			case "setChatMode":
				await this.context.workspaceState.update(this.chatModeKey, message.mode);
				this.bridge.post({ type: "chatModeSelected", mode: message.mode });
				break;
			case "switchReasoningEffort":
				await setReasoningEffort(message.effort, this.context);
				this.bridge.post({
					type: "reasoningEffortSelected",
					effort: message.effort,
				});
				break;
			case "manageModels":
				await runManageModels(this.context, this.output, (models, activeModel) => {
					this.bridge.post({ type: "modelsUpdated", models, activeModel });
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
			case "pasteImage":
				this.addPastedImage(message);
				break;
			case "toolPermissionResponse":
				this.approvals.resolveResponse(message.requestId, message.decision);
				break;
			case "applyAllEdits":
				if (!(await this.getPendingEdits(this.sessions.activeSession?.id).keep())) {
					void vscode.window.showWarningMessage(chatStrings.couldNotSaveAll());
				}
				this.postPendingEditsUpdated();
				break;
			case "discardAllEdits":
				await this.revertAllPendingEdits();
				this.postPendingEditsUpdated();
				break;
			case "applyPendingEdit":
				if (!(await this.getPendingEdits(this.sessions.activeSession?.id).keep(message.relPath))) {
					void vscode.window.showWarningMessage(chatStrings.couldNotSave(message.relPath));
				}
				this.postPendingEditsUpdated();
				break;
			case "discardPendingEdit": {
				const reverted = await this.getPendingEdits(this.sessions.activeSession?.id).revert(
					message.relPath,
				);
				if (!reverted) {
					void vscode.window.showWarningMessage(chatStrings.couldNotRevert(message.relPath));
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
				return Number.isInteger(parsed) &&
					parsed >= MIN_AGENT_ITERATIONS &&
					parsed <= MAX_AGENT_ITERATIONS_SETTING
					? undefined
					: vscode.l10n.t(
							"Enter an integer from {0} to {1}.",
							MIN_AGENT_ITERATIONS,
							MAX_AGENT_ITERATIONS_SETTING,
						);
			},
		});
		if (input === undefined) {
			return;
		}
		const trimmedInput = input.trim();
		if (scope === "default") {
			const maxIterations = Number(trimmedInput);
			if (
				!Number.isInteger(maxIterations) ||
				maxIterations < MIN_AGENT_ITERATIONS ||
				maxIterations > MAX_AGENT_ITERATIONS_SETTING
			) {
				return;
			}
			await setMaxAgentIterations(maxIterations);
		} else if (activeSession) {
			if (trimmedInput === "") {
				this.sessions.setMaxAgentIterations(activeSession.id, undefined);
			} else {
				const maxIterations = Number(trimmedInput);
				if (
					!Number.isInteger(maxIterations) ||
					maxIterations < MIN_AGENT_ITERATIONS ||
					maxIterations > MAX_AGENT_ITERATIONS_SETTING
				) {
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
		const sessionId = this.activeRequestSessionId;
		this.activeRequestSessionId = undefined;
		if (sessionId !== undefined) {
			this.approvals.denyAllPending(sessionId);
		}
	}

	private disposeViewDisposables(): void {
		for (const disposable of this.viewDisposables) {
			try {
				disposable.dispose();
			} catch (error) {
				this.output.logError(`Chat view disposable failed: ${toErrorMessage(error)}`);
			}
		}
		this.viewDisposables = [];
	}

	private postAttachmentsUpdated(): void {
		this.bridge.postAttachmentsUpdated({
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
			const isFileKind = kind === "file";
			const selected = await vscode.window.showOpenDialog({
				canSelectFiles: isFileKind,
				canSelectFolders: !isFileKind,
				canSelectMany: true,
				defaultUri: workspaceFolder.uri,
				openLabel: vscode.l10n.t("Attach"),
			});
			if (!selected) {
				return;
			}
			for (const uri of selected) {
				try {
					const relPath = toPosixPath(vscode.workspace.asRelativePath(uri, false));
					// Folders are attached as a whole, so per-file filters do not apply.
					if (
						isFileKind &&
						(isSensitiveContextPath(relPath) || isIgnoredByGitIgnore(relPath, gitIgnoreRules))
					) {
						continue;
					}
					await vscode.workspace.fs.stat(uri);
					this.attachments.set(makeAttachmentId(kind, uri), {
						kind,
						relPath,
						label: isFileKind ? path.posix.basename(relPath) : relPath,
						uri: uri.toString(),
					});
				} catch {
					continue;
				}
			}
			this.postAttachmentsUpdated();
		} finally {
			this.isPickingAttachments = false;
		}
	}

	/** Registers a screenshot from the clipboard as an image attachment. */
	private addPastedImage(message: { name: string; mimeType: string; dataUrl: string }): void {
		const imageCount = this.countPastedImages();
		if (imageCount >= MAX_PASTE_IMAGES) {
			void vscode.window.showWarningMessage(
				vscode.l10n.t("At most {0} pasted screenshots can be attached.", MAX_PASTE_IMAGES),
			);
			return;
		}
		this.attachments.set(makePastedImageId(), {
			kind: "image",
			relPath: message.name,
			label: message.name,
			uri: message.dataUrl,
			dataUrl: message.dataUrl,
		});
		this.postAttachmentsUpdated();
	}

	private countPastedImages(): number {
		let count = 0;
		for (const attachment of this.attachments.values()) {
			if (attachment.kind === "image") {
				count += 1;
			}
		}
		return count;
	}

	/** Data URLs of the pending screenshots, in insertion order. */
	private collectPastedImageDataUrls(): string[] {
		const urls: string[] = [];
		for (const attachment of this.attachments.values()) {
			if (attachment.kind === "image" && attachment.dataUrl) {
				urls.push(attachment.dataUrl);
				if (urls.length >= MAX_PASTE_IMAGES) {
					break;
				}
			}
		}
		return urls;
	}

	/**
	 * Drops screenshots after they were sent: images are not persisted with the
	 * session history, so keeping them attached would resend them silently.
	 */
	private clearPastedImages(): void {
		for (const [id, attachment] of this.attachments) {
			if (attachment.kind === "image") {
				this.attachments.delete(id);
			}
		}
	}

	/**
	 * Drops the cached `.gitignore` rules and re-evaluates the current editor
	 * context, so a new rule takes effect without reopening the chat.
	 */
	private invalidateGitIgnoreRules(): void {
		this.gitIgnoreRulesCache = undefined;
		this.editorContext.clearBlocked();
		this.pushEditorContext();
	}

	/**
	 * `.gitignore` files also change without a save event: `git checkout`,
	 * agent edits and terminal commands rewrite them directly on disk, so the
	 * cache is refreshed from a file system watcher instead of only from
	 * `onDidSaveTextDocument`.
	 */
	private createGitIgnoreWatcher(): vscode.Disposable {
		const watcher = vscode.workspace.createFileSystemWatcher("**/.gitignore");
		const invalidate = () => this.invalidateGitIgnoreRules();
		return vscode.Disposable.from(
			watcher,
			watcher.onDidChange(invalidate),
			watcher.onDidCreate(invalidate),
			watcher.onDidDelete(invalidate),
		);
	}

	/**
	 * Config files also change without a save event: `git checkout`, agent edits
	 * and terminal commands rewrite them on disk. The approvals are dropped for
	 * every chat, because a missed reset is a hole and a redundant one is only a
	 * repeat question.
	 */
	private createCommandConfigWatcher(): vscode.Disposable {
		const watcher = vscode.workspace.createFileSystemWatcher(
			"**/{package.json,package-lock.json,pnpm-lock.yaml,yarn.lock,Makefile,tsconfig*.json,jsconfig*.json,.eslintrc*,.npmrc,.nvmrc,*.config.*}",
		);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const invalidate = (uri: vscode.Uri) => {
			if (/(^|\/)(?:node_modules|\.git|dist|out|build)\//.test(uri.path)) {
				return;
			}
			// The glob is broader than the approval set, so keep both checks.
			if (!isCommandConfigFile(uri.path)) {
				return;
			}
			// `npm install` rewrites the lockfile in bursts: coalesce them.
			if (timer) {
				clearTimeout(timer);
			}
			timer = setTimeout(() => this.approvals.clearCommandApprovals(), SELECTION_DEBOUNCE_MS);
		};
		return vscode.Disposable.from(
			watcher,
			watcher.onDidChange(invalidate),
			watcher.onDidCreate(invalidate),
			watcher.onDidDelete(invalidate),
		);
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
			MAX_GITIGNORE_FILES,
		);
		const rules: GitIgnoreRule[] = [];
		for (const uri of gitIgnoreFiles) {
			try {
				const bytes = await vscode.workspace.fs.readFile(uri);
				const relPath = toPosixPath(vscode.workspace.asRelativePath(uri, false));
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
		this.resetActiveRequest();
		this.bridge.post({ type: "loading", loading: false });
	}

	private getPendingEdits(sessionId: string | undefined): PendingEditsStore {
		return this.sessionPendingEdits.get(sessionId);
	}

	/**
	 * Applies a session mutation and then re-posts the resulting state.
	 * `cancelInFlight` aborts the running request instead of merely denying its
	 * pending approvals, which is what `affectedSessionId` alone does.
	 */
	private resetSessionState(options: {
		mutate: () => unknown;
		resetSearch?: boolean;
		cancelInFlight?: boolean;
		affectedSessionId?: string;
	}): void {
		const { mutate, resetSearch = false, cancelInFlight = false, affectedSessionId } = options;
		if (cancelInFlight) {
			this.resetActiveRequest();
		} else if (affectedSessionId !== undefined && affectedSessionId === this.activeRequestSessionId) {
			this.approvals.denyAllPending(affectedSessionId);
		}
		if (affectedSessionId !== undefined) {
			this.approvals.clearSessionApprovals(affectedSessionId);
		}
		this.editorContext.clearTargets();
		if (resetSearch) {
			this.sessionSearchQuery = "";
		}
		try {
			mutate();
		} finally {
			this.postHydratedState();
			if (this.sessionSearchQuery) {
				this.postSessionSearch(this.sessionSearchQuery);
			}
			if (
				this.activeRequestController &&
				this.sessions.activeSession?.id === this.activeRequestSessionId
			) {
				this.bridge.post({ type: "loading", loading: true });
			} else {
				this.bridge.post({ type: "loading", loading: false });
			}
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

	private toSessionSummary(session: ChatSession): ChatSessionSummary {
		return {
			id: session.id,
			title: session.title,
			updatedAt: session.updatedAt,
			pinned: Boolean(session.pinned),
		};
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
			.map((session) => this.toSessionSummary(session));
		this.bridge.postSessionSummaries({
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
			const text = toErrorMessage(error, "Unknown export error");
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
			this.bridge.post({ type: "error", text });
			this.output.logError(text);
			return;
		}
		const sendTarget = this.editorContext.resolveSendTarget();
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
		// Declared outside the try block so the catch path can still persist the
		// steps of an interrupted agent run.
		const agentStepTracker = new AgentStepTracker();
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
					this.bridge.post({ type: "error", text });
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
				this.bridge.post({ type: "error", text });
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
				sendTarget,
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
							filePath: toPosixPath(vscode.workspace.asRelativePath(target.document.uri, false)),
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
			const historyBeforeAppend = [...targetSession.messages];
			this.sessions.appendMessage(targetSession.id, {
				role: "user",
				content: displayQuestion,
				createdAt: requestStartedAt,
				metadata: { timestamp: new Date(requestStartedAt).toISOString() },
				context: contextReference,
			});
			userMessageAdded = true;
			this.postSessionSummaries();
			this.bridge.post({
				type: "message",
				role: "user",
				text: displayQuestion,
				loading: false,
				metadata: { timestamp: new Date(requestStartedAt).toISOString() },
			});
			this.bridge.post({ type: "loading", loading: true });
			this.output.logInfo(`Sending chat request to ${config.model} (${config.apiUrl})`);

			const pastedImageUrls = this.collectPastedImageDataUrls();
			const service = this.createService(config);
			const messagesForRequest = buildRequestMessages(
				historyBeforeAppend,
				promptQuestion,
				codeContext,
				getMaxChatHistoryChars(),
				pastedImageUrls,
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
					agentStepTracker,
				});
				answer = result.answer;
				agentUsage = result.usage;
				agentReadFiles = result.readFiles;
			} else {
				answer = await service.ask(
					[
						{
							role: "system",
							content: getSystemPrompt(
								buildSystemPrompt("ask", getBaseSystemPrompt(), this.getChatRules()),
							),
						},
						...messagesForRequest,
					],
					requestController.signal,
					(_chunk, snapshot) => {
						streamedAnswer = snapshot.answer;
						if (this.sessions.activeSession?.id === requestSessionId) {
							this.bridge.post({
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
					this.bridge.post({ type: "loading", loading: false });
					this.postHydratedState();
					this.bridge.post({ type: "error", text });
				}
				this.output.logError(text);
				return;
			}
			const usage = agentUsage ?? service.getLastUsage();
			const durationMilliseconds = Date.now() - requestStartedAt;
			const modelMeta = getModels().find((model) => model.code === config.model);
			const runEdits = this.getPendingEdits(requestSessionId);
			const totals = request.mode === "agent" ? runEdits.getTotals() : undefined;
			const liveAgentSteps = agentStepTracker.snapshot();
			const assistantMetadata = buildAssistantMetadata({
				now: new Date(),
				durationMilliseconds,
				mode: request.mode,
				modelName: modelMeta?.name || "",
				modelCode: config.model,
				usage,
				pricing: {
					inputPrice: config.inputPrice ?? modelMeta?.inputPrice,
					outputPrice: config.outputPrice ?? modelMeta?.outputPrice,
					cachedInputPrice: config.cachedInputPrice ?? modelMeta?.cachedInputPrice,
				},
				priceNotSetLabel: vscode.l10n.t("Price not set"),
				durationLabel: formatLocalizedDuration(durationMilliseconds),
				editedFiles: totals
					? {
							...totals,
							filesCount: totals.files,
							files: runEdits.getAll().map((edit) => ({
								relPath: edit.relPath,
								addedLines: edit.addedLines,
								removedLines: edit.removedLines,
							})),
						}
					: undefined,
				readFiles: agentReadFiles,
				// The persisted copy is trimmed by buildAssistantMetadata (storage budget),
				// the live webview event below keeps the full step payloads.
				agentSteps: liveAgentSteps,
			});
			this.sessions.appendMessage(requestSessionId, {
				role: "assistant",
				content: answer,
				createdAt: Date.now(),
				metadata: assistantMetadata,
			});
			this.postSessionSummaries();
			if (this.sessions.activeSession?.id === requestSessionId) {
				this.bridge.post({ type: "loading", loading: false });
				this.bridge.post({
					type: "message",
					role: "assistant",
					text: answer,
					loading: false,
					metadata: liveAgentSteps.length
						? { ...assistantMetadata, agentSteps: liveAgentSteps }
						: assistantMetadata,
				});
			}
			this.output.logInfo(
				`Chat response received${usage?.totalTokens ? `; tokens: ${usage.totalTokens}` : ""}` +
					`${usage ? `; in=${usage.promptTokens}, out=${usage.completionTokens}, cached=${usage.cachedTokens ?? 0}` : ""}`,
			);
			// Screenshots are dropped only once the request actually succeeded: on a
			// failure or a cancellation they stay attached, so the user can retry
			// without pasting them again.
			if (pastedImageUrls.length > 0) {
				this.clearPastedImages();
				this.postAttachmentsUpdated();
			}
		} catch (error) {
			if (isSupersededRequest(this.activeRequestController, requestController)) {
				return;
			}
			this.postSessionSummaries();
			const isActiveRequestSession = this.sessions.activeSession?.id === requestSessionId;
			if (isActiveRequestSession) {
				this.bridge.post({ type: "loading", loading: false });
			}
			if (
				requestController.signal.aborted ||
				(error instanceof Error && (error.name === "AbortError" || error.name === "APIUserAbortError"))
			) {
				// Steps executed before the cancellation are kept in the history, but only
				// when the user message they belong to was persisted; otherwise the marker
				// would land on a foreign (previous) message.
				if (userMessageAdded) {
					this.sessions.markLastMessageCancelled(requestSessionId, "user", agentStepTracker.snapshot());
				} else {
					const droppedSteps = agentStepTracker.snapshot();
					if (droppedSteps.length > 0) {
						this.output.logInfo(
							`Dropped ${droppedSteps.length} agent step(s): the request was cancelled before ` +
								`the user message was persisted (session ${requestSessionId}).`,
						);
					}
				}
				this.postSessionSummaries();
				if (isActiveRequestSession) {
					// The webview dropped its live run UI on `loading: false`, so the
					// transcript is re-hydrated to show the steps of the interrupted run
					// from the persisted message metadata instead of an empty bubble.
					this.postHydratedState();
				}
				return;
			}
			if (userMessageAdded) {
				this.sessions.removeLastMessage(requestSessionId, "user");
			}
			this.postSessionSummaries();
			const text = toErrorMessage(error, "Unknown Beget AI error");
			if (!isActiveRequestSession) {
				this.output.logError(`Chat request failed in inactive session ${requestSessionId}: ${text}`);
			}
			if (isActiveRequestSession) {
				this.postHydratedState();
				this.bridge.post({ type: "error", text });
				this.output.logError(`Chat request failed: ${text}`);
			}
		} finally {
			if (this.activeRequestController === requestController) {
				this.activeRequestController = undefined;
				this.activeRequestSessionId = undefined;
			}
		}
	}

	private async appendActiveFileContext(
		mode: ChatMode,
		loadFullActiveFileForReview: boolean,
		sendTarget?: EditTarget,
	): Promise<{
		codeContext: string;
		target: EditTarget | undefined;
		reviewSources: ReviewSource[];
		contextTruncated: boolean;
		contextChanged: boolean;
	}> {
		let target = sendTarget;
		let codeContext = "";
		const reviewSources: ReviewSource[] = [];
		let contextChanged = false;
		let contextTruncated = false;
		let relPath = "";

		if (target) {
			relPath = toPosixPath(vscode.workspace.asRelativePath(target.document.uri, false));
			try {
				const gitIgnoreRules = await this.loadGitIgnoreRules();
				const stat = await vscode.workspace.fs.stat(target.document.uri);
				const reason = classifyContextBlockReason({
					relPath,
					size: stat.size,
					maxSize: CHAT_LIMITS.maxTextChars,
					deniedByPolicy: classifyPath(relPath, "read") === "deny",
					sensitive: isSensitiveContextPath(relPath),
					ignored: isIgnoredByGitIgnore(relPath, gitIgnoreRules),
				});
				contextChanged = true;
				if (reason) {
					this.editorContext.markBlocked(target.document.uri.toString(), reason);
					target = undefined;
				} else {
					this.editorContext.unmarkBlocked(target.document.uri.toString());
				}
			} catch {
				if (target) {
					this.editorContext.markBlocked(target.document.uri.toString(), "error");
				}
				target = undefined;
				contextChanged = true;
			}
		}

		if (!target) {
			return { codeContext, target, reviewSources, contextTruncated, contextChanged };
		}

		this.editorContext.setLastTarget(target);
		const isAgent = mode === "agent" || mode === "agent-readonly";
		const isSelection = !target.selection.isEmpty;
		if (isAgent && !isSelection && !loadFullActiveFileForReview) {
			codeContext += formatActiveFileBlock(relPath);
		}
		let code = isSelection
			? target.document.getText(target.selection)
			: isAgent
				? loadFullActiveFileForReview
					? target.document.getText()
					: ""
				: target.document.getText();
		const originalLineCount = isSelection ? countNonTrailingLines(code) : target.document.lineCount;
		const maxContextTokens = getMaxContextTokens();
		const truncatedCode = truncateTextByTokens(code, maxContextTokens);
		const truncated = truncatedCode !== code;
		contextTruncated = truncated;
		if (truncated) {
			code = truncatedCode;
		}
		if (code.trim()) {
			reviewSources.push({
				filePath: relPath,
				lineCount: countNonTrailingLines(code),
				originalLineCount,
				characterCount: Array.from(code).length,
				estimatedTokens: estimateTextTokens(code),
				truncated,
				kind: isSelection ? "selection" : "file",
			});
			codeContext += `\n\nLanguage: ${target.document.languageId}\nCode:\n\`\`\`${target.document.languageId}\n${maskSecrets(code)}\n\`\`\``;
		}

		return { codeContext, target, reviewSources, contextTruncated, contextChanged };
	}

	private async prepareCodeContext(
		mode: ChatMode,
		loadFullActiveFileForReview = false,
		sendTarget?: EditTarget,
	): Promise<{
		codeContext: string;
		target: EditTarget | undefined;
		reviewSources: ReviewSource[];
		contextTruncated: boolean;
	}> {
		const active = await this.appendActiveFileContext(mode, loadFullActiveFileForReview, sendTarget);
		if (active.contextChanged) {
			this.pushEditorContext();
		}

		const gitIgnoreRules = await this.loadGitIgnoreRules();
		const attachments = await appendAttachmentsContext({
			attachments: this.attachments,
			gitIgnoreRules,
			maxTokens: getMaxContextTokens(),
			maxTextChars: CHAT_LIMITS.maxTextChars,
			attachmentScanLimit: CHAT_LIMITS.attachmentScanLimit,
		});

		return {
			codeContext: active.codeContext + attachments.codeContext,
			target: active.target,
			reviewSources: [...active.reviewSources, ...attachments.reviewSources],
			contextTruncated: active.contextTruncated || attachments.contextTruncated,
		};
	}

	private async handleSlashCommand(question: string): Promise<boolean> {
		const slashCommand = parseSlashCommand(question);
		if (!slashCommand) {
			return false;
		}

		const command = slashCommand.command;
		const argument = slashCommand.argument;
		if (command === "clear") {
			const previousSessionId = this.sessions.activeSession?.id;
			if (!(await this.confirmDiscardPendingEdits(previousSessionId))) {
				return true;
			}
			this.attachments.clear();
			let session: ChatSession | undefined;
			this.resetSessionState({
				mutate: () => {
					session = this.sessions.clearActiveMessages();
					if (session) {
						this.getPendingEdits(session.id).clear();
					}
				},
				resetSearch: true,
				cancelInFlight: true,
				affectedSessionId: previousSessionId,
			});
			this.postAttachmentsUpdated();
			if (session) {
				const text = vscode.l10n.t("Context closed. Starting a new conversation.");
				this.sessions.appendMessage(session.id, {
					role: "assistant",
					content: text,
					createdAt: Date.now(),
					metadata: { service: true },
				});
				this.bridge.post({
					type: "message",
					role: "assistant",
					text,
				});
			}
			return true;
		}
		if (command === "remember") {
			if (!argument) {
				this.bridge.post({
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
				metadata: { timestamp: new Date().toISOString(), service: true },
			});
			this.sessions.appendMessage(session.id, {
				role: "assistant",
				content: vscode.l10n.t("Rule saved."),
				createdAt: Date.now(),
				metadata: { service: true },
			});
			this.postSessionSummaries();
			this.bridge.post({
				type: "message",
				role: "user",
				text: `/remember ${argument}`,
				metadata: { timestamp: new Date().toISOString() },
			});
			this.bridge.post({ type: "message", role: "assistant", text: vscode.l10n.t("Rule saved.") });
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
					metadata: { service: true },
				});
				this.postSessionSummaries();
			}
			this.bridge.post({ type: "message", role: "assistant", text });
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
		if (loadFullActiveFileForReview) {
			const target = this.editorContext.getLastTextTarget();
			if (target && !this.editorContext.isTargetBlocked(target) && target.selection.isEmpty) {
				paths.add(toPosixPath(vscode.workspace.asRelativePath(target.document.uri, false)));
			}
		}
		for (const attachment of this.attachments.values()) {
			if (attachment.kind === "file") {
				paths.add(toPosixPath(attachment.relPath));
			}
		}
		return [...paths];
	}

	private async runAgentMessage(args: {
		service: BegetAiService;
		requestSessionId: string;
		messagesForRequest: ApiChatMessage[];
		requestController: AbortController;
		mode: "agent" | "agent-readonly";
		loadFullActiveFileForReview: boolean;
		contextTruncated: boolean;
		agentStepTracker: AgentStepTracker;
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
		// History is text-only: pasted screenshots belong to the current user turn.
		const history = normalizeRecentAgentHistory(
			args.messagesForRequest.slice(0, -1).map((message) => ({
				role: message.role,
				content: contentText(message.content),
			})),
		);
		const lastRequestContent =
			args.messagesForRequest[args.messagesForRequest.length - 1]?.content ?? "";
		// The last turn may carry image parts, so it is forwarded unchanged.
		const lastUser: string | ChatContentPart[] =
			typeof lastRequestContent === "string" || Array.isArray(lastRequestContent)
				? lastRequestContent
				: "";
		const requestSession = this.sessions.sessions.find(
			(session) => session.id === args.requestSessionId,
		);
		const maxIterations = requestSession?.maxAgentIterations ?? getMaxAgentIterations();
		const maxContextTokens = getMaxContextTokens();
		const maxContextChars = Math.max(4_000, maxContextTokens * 4);
		const runEdits = this.getPendingEdits(args.requestSessionId);

		const result = await runAgent({
			service: args.service,
			readOnly: args.mode === "agent-readonly",
			systemPrompt: getSystemPrompt(
				buildSystemPrompt(args.mode, getBaseSystemPrompt(), this.getChatRules()),
			),
			initialUserContent: lastUser,
			history,
			workspaceFolder,
			gitIgnoreRules,
			diffPreview: this.diffPreview,
			pendingEdits: runEdits,
			signal: args.requestController.signal,
			maxTokens: getMaxTokens(),
			maxContextChars,
			maxIterations,
			maxReadChars: getMaxAgentReadChars(),
			initialContextPaths: this.getInitialAgentContextPaths(
				args.loadFullActiveFileForReview,
				args.contextTruncated,
			),
			log: (message) => this.output.logInfo(`[agent] ${message}`),
			requestApproval: (call, toolArgs) =>
				this.approvals.requestToolApproval(call, toolArgs, args.requestSessionId),
			requestPathApproval: (relPath, reason, diff, toolName) =>
				this.approvals.requestPathApproval(relPath, reason, diff, args.requestSessionId, toolName),
			onEvent: (event) => {
				// Steps are recorded before the active-session guard so a background run
				// still persists its step list with the assistant message.
				if (event.type === "tool_call") {
					args.agentStepTracker.onToolCall(event.id, event.name, event.args);
				} else if (event.type === "tool_result") {
					args.agentStepTracker.onToolResult(event.id, event.ok, event.content);
					// An applied edit can rewrite scripts.test, Makefile or a config: the
					// remembered command text no longer refers to the code the user approved.
					if (event.ok && event.name === WRITE_TOOL_NAME) {
						this.approvals.clearCommandApprovals(args.requestSessionId);
					}
				}
				if (this.sessions.activeSession?.id !== args.requestSessionId) {
					return;
				}
				if (event.type === "iteration") {
					this.bridge.post({
						type: "agentStatus",
						text: vscode.l10n.t("Iteration {0}/{1}", event.index, event.max),
					});
				} else if (event.type === "assistant") {
					this.bridge.post({
						type: "assistantChunk",
						text: event.text,
						loading: !event.isFinal,
					});
				} else if (event.type === "tool_call") {
					this.bridge.post({
						type: "agentTool",
						phase: "call",
						id: event.id,
						name: event.name,
						args: truncateStepPayloadText(event.args, AGENT_STEP_ARGS_MAX_CHARS),
					});
				} else if (event.type === "tool_result") {
					this.bridge.post({
						type: "agentTool",
						phase: "result",
						id: event.id,
						ok: event.ok,
						content: truncateStepPayloadText(event.content, AGENT_STEP_RESULT_MAX_CHARS),
					});
				} else if (event.type === "permission_denied") {
					this.bridge.post({
						type: "agentStatus",
						text: vscode.l10n.t("Tool denied: {0}", event.name),
					});
				} else if (event.type === "dirty") {
					this.bridge.post({
						type: "agentStatus",
						text:
							event.statusKind === "pending"
								? vscode.l10n.t("Edit saved; confirm Keep or Revert in the panel.")
								: vscode.l10n.t("File changed or could not be saved; confirm Keep or Revert in the panel."),
					});
				} else if (event.type === "pendingEditsUpdated") {
					this.postPendingEditsUpdated();
				}
			},
		});
		return { answer: result.answer, usage: result.usage, readFiles: result.readFiles };
	}

	private async insertText(text: string): Promise<void> {
		if (text.length > CHAT_LIMITS.maxTextChars) {
			void vscode.window.showWarningMessage(getWebviewTranslations().largeInsert);
			return;
		}
		const target = this.editorContext.getLastTextTarget();
		const editor = target
			? vscode.window.visibleTextEditors.find(
					(item) => item.document === target.document && item.document.uri.scheme === "file",
				)
			: vscode.window.activeTextEditor?.document.uri.scheme === "file"
				? vscode.window.activeTextEditor
				: undefined;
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
			const normalizedPath = normalizeWorkspaceSubpath(filePath);
			if (normalizedPath) {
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
					const relativePath = toPosixPath(vscode.workspace.asRelativePath(uri));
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
			const lastTarget = this.editorContext.getLastTarget();
			if (
				lastTarget &&
				!lastTarget.document.isClosed &&
				lastTarget.document.uri.toString() === activeEditor.document.uri.toString()
			) {
				return lastTarget;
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

		const lastTarget = this.editorContext.getLastTarget();
		if (lastTarget && !lastTarget.document.isClosed && lastTarget.document.uri.scheme === "file") {
			return lastTarget;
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
		this.editorContext.clearTargets();
		this.pushEditorContext();
		void vscode.window.showWarningMessage(
			vscode.l10n.t("Open a file in the editor and send a message before applying changes."),
		);
	}

	private postPendingEditsUpdated(): void {
		const pendingEdits = this.getPendingEdits(this.sessions.activeSession?.id);
		const totals = pendingEdits.getTotals();
		this.bridge.postPendingEditsUpdated({
			files: pendingEdits.getAll().map((edit) => ({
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
		const edit = this.getPendingEdits(this.sessions.activeSession?.id).get(relPath);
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
		const reverted = await this.getPendingEdits(this.sessions.activeSession?.id).revert();
		if (!reverted) {
			void vscode.window.showWarningMessage(chatStrings.couldNotRevertAny());
		}
	}

	private async confirmDiscardPendingEdits(sessionId: string | undefined): Promise<boolean> {
		const tracker = this.getPendingEdits(sessionId);
		const edits = tracker.getAll();
		if (edits.length === 0) {
			return true;
		}
		const discardLabel = vscode.l10n.t("Revert edits");
		const keepOnDiskLabel = vscode.l10n.t("Keep files on disk");
		const visiblePaths = edits.slice(0, 5).map((item) => item.relPath);
		const filesSummary =
			edits.length > 5 ? `${visiblePaths.join(", ")} (+${edits.length - 5})` : visiblePaths.join(", ");
		const choice = await vscode.window.showWarningMessage(
			vscode.l10n.t(
				"This chat has {0} unapplied file edit(s): {1}. Revert them before closing?",
				edits.length,
				filesSummary,
			),
			{ modal: true },
			discardLabel,
			keepOnDiskLabel,
		);
		if (choice === discardLabel) {
			const reverted = await tracker.revert();
			if (!reverted) {
				void vscode.window.showWarningMessage(chatStrings.couldNotRevertAny());
				return false;
			}
			return true;
		}
		return choice === keepOnDiskLabel;
	}

	private postLimitsUpdated(): void {
		this.bridge.postLimitsUpdated(this.readChatLimits(this.sessions.activeSession));
	}

	/**
	 * Builds the limits payload shared by `limitsUpdated` and `hydrate` so both
	 * events always report the same numbers.
	 */
	private readChatLimits(session?: ChatSession): ChatLimits {
		const maxAgentIterations = getMaxAgentIterations();
		return {
			maxTokens: getMaxTokens(),
			maxContextTokens: getMaxContextTokens(),
			maxAgentIterations,
			sessionMaxAgentIterations: session?.maxAgentIterations ?? maxAgentIterations,
			sessionMaxAgentIterationsOverride: session?.maxAgentIterations,
		};
	}

	private postHydratedState(): void {
		const session = this.sessions.getOrCreateActive();
		if (!session) {
			return;
		}
		this.bridge.postHydratedState({
			...this.readChatLimits(session),
			activeModel: this.activeModelCode,
			reasoningEffort: getReasoningEffort(this.context),
			sessions: this.visibleSessions.map((item) => this.toSessionSummary(item)),
			activeSessionId: session.id,
			messages: session.messages,
			activeChatMode: this.getChatMode(),
		});
		this.postPendingEditsUpdated();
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
		this.bridge.postSessionSummaries({
			sessions: this.visibleSessions.map((item) => this.toSessionSummary(item)),
			activeSessionId: session.id,
		});
	}

	private pushEditorContext(): void {
		this.bridge.postEditorContext(this.editorContext.getContextUpdate());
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
		this.editorContext.clearTargets();
		this.bridge.detach();
	}
}
