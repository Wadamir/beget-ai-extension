import { randomUUID } from "crypto";
import * as vscode from "vscode";
import { normalizeAgentIterations } from "../utils/chatPure";
import { getWebviewTranslations, isLocalizedDefaultChatTitle } from "../config/localization";
import {
	getMaxChatHistoryChars,
	getMaxChatSessions,
	getMaxMessageChars,
	getMaxMessagesPerSession,
} from "../config/settings";
import type { AgentStep, ChatMessageMetadata } from "./chatTypes";
import {
	pickSessionToEvict,
	pickSessionToShrink,
	selectSessionIdsToDrop,
} from "./sessionRetentionPure";
import { trimAgentStepsForStorage } from "../utils/chatMetadataPure";
import {
	MAX_AGENT_ITERATIONS_SETTING,
	MIN_AGENT_ITERATIONS,
	SAVE_DEBOUNCE_MS,
} from "../config/limits";

export type { ChatMessageMetadata } from "./chatTypes";

export interface ChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
	createdAt: number;
	metadata?: ChatMessageMetadata;
	context?: {
		filePath: string;
		startLine: number;
		endLine: number;
	};
}

export interface ChatSession {
	id: string;
	title: string;
	titleIsDefault?: boolean;
	pinned?: boolean;
	archived?: boolean;
	maxAgentIterations?: number;
	createdAt: number;
	updatedAt: number;
	messages: ChatMessage[];
}

interface PersistedState {
	version: 1;
	activeSessionId: string | null;
	sessions: ChatSession[];
}

const STORAGE_KEY = "begetAi.chat.sessions";
const EMPTY_STATE: PersistedState = {
	version: 1,
	activeSessionId: null,
	sessions: [],
};

export class SessionStore implements vscode.Disposable {
	private state: PersistedState;
	private timer: NodeJS.Timeout | undefined;
	private disposed = false;
	private persistErrorNotified = false;
	private flushQueue: Promise<void> = Promise.resolve();
	private readonly configurationListener: vscode.Disposable;

	constructor(private readonly memento: vscode.Memento) {
		this.state = this.load();
		this.configurationListener = vscode.workspace.onDidChangeConfiguration((event) => {
			if (!event.affectsConfiguration("begetAi.maxChatSessions")) {
				return;
			}
			this.trim();
			this.scheduleSave();
		});
	}

	get sessions(): readonly ChatSession[] {
		return this.state.sessions.map((session) => this.copySession(session));
	}

	get activeSession(): ChatSession | undefined {
		const session = this.state.sessions.find((item) => item.id === this.state.activeSessionId);
		return session ? this.copySession(session) : undefined;
	}

	getOrCreateActive(): ChatSession | undefined {
		if (this.disposed) {
			return undefined;
		}
		const existing = this.activeSession;
		if (existing) {
			return existing;
		}
		return this.createNew();
	}

	createNew(): ChatSession | undefined {
		if (this.disposed) {
			return undefined;
		}
		const now = Date.now();
		const session: ChatSession = {
			id: randomUUID(),
			title: vscode.l10n.t("New chat"),
			titleIsDefault: true,
			createdAt: now,
			updatedAt: now,
			messages: [],
		};
		this.state.sessions.unshift(session);
		this.state.activeSessionId = session.id;
		this.trim();
		this.scheduleSave();
		return this.copySession(session);
	}

	setActive(sessionId: string): ChatSession | undefined {
		if (this.disposed) {
			return undefined;
		}
		const session = this.state.sessions.find((item) => item.id === sessionId);
		if (!session) {
			return undefined;
		}
		this.state.activeSessionId = sessionId;
		this.scheduleSave();
		return this.copySession(session);
	}

	setMaxAgentIterations(
		sessionId: string,
		maxAgentIterations: number | undefined,
	): ChatSession | undefined {
		if (this.disposed) {
			return undefined;
		}
		const session = this.state.sessions.find((item) => item.id === sessionId);
		if (!session) {
			return undefined;
		}
		session.maxAgentIterations = Number.isInteger(maxAgentIterations)
			? normalizeAgentIterations(maxAgentIterations)
			: undefined;
		session.updatedAt = Date.now();
		this.scheduleSave();
		return this.copySession(session);
	}

	togglePinned(sessionId: string): ChatSession | undefined {
		if (this.disposed) {
			return undefined;
		}
		const session = this.state.sessions.find((item) => item.id === sessionId);
		if (!session) {
			return undefined;
		}
		session.pinned = !session.pinned;
		session.updatedAt = Date.now();
		this.scheduleSave();
		return this.copySession(session);
	}

	archive(sessionId: string): ChatSession | undefined {
		if (this.disposed) {
			return undefined;
		}
		const session = this.state.sessions.find((item) => item.id === sessionId);
		if (!session) {
			return undefined;
		}
		session.archived = true;
		session.updatedAt = Date.now();
		if (this.state.activeSessionId === sessionId) {
			this.state.activeSessionId = this.state.sessions.find((item) => !item.archived)?.id ?? null;
		}
		this.scheduleSave();
		return this.activeSession;
	}

	rename(sessionId: string, title: string): ChatSession | undefined {
		if (this.disposed) {
			return undefined;
		}
		const session = this.state.sessions.find((item) => item.id === sessionId);
		if (!session) {
			return undefined;
		}
		const normalizedTitle = title.replace(/\s+/g, " ").trim();
		if (!normalizedTitle) {
			return this.copySession(session);
		}
		const titlePoints = Array.from(normalizedTitle);
		session.title =
			titlePoints.length <= 120 ? normalizedTitle : `${titlePoints.slice(0, 119).join("")}…`;
		session.titleIsDefault = false;
		session.updatedAt = Date.now();
		this.scheduleSave();
		return this.copySession(session);
	}

	appendMessage(sessionId: string, message: ChatMessage): void {
		if (this.disposed) {
			return;
		}
		const session = this.state.sessions.find((item) => item.id === sessionId);
		if (!session) {
			return;
		}
		const normalizedMessage: ChatMessage = {
			...message,
			content: this.truncateCodePoints(message.content, this.maxMessageChars),
			createdAt: typeof message.createdAt === "number" ? message.createdAt : Date.now(),
			metadata: this.normalizeMetadata(message.metadata),
			context: message.context ? { ...message.context } : undefined,
		};
		session.messages.push(normalizedMessage);
		if (session.messages.length > this.maxMessagesPerSession) {
			session.messages.splice(0, session.messages.length - this.maxMessagesPerSession);
		}
		session.updatedAt = Date.now();
		if (session.titleIsDefault && normalizedMessage.role === "user") {
			session.title = this.createTitle(normalizedMessage.content);
			session.titleIsDefault = false;
		}
		this.scheduleSave();
	}

	removeLastMessage(sessionId: string, role: ChatMessage["role"]): void {
		if (this.disposed) {
			return;
		}
		const session = this.state.sessions.find((item) => item.id === sessionId);
		if (!session) {
			return;
		}
		if (session.messages[session.messages.length - 1]?.role === role) {
			session.messages.pop();
			session.updatedAt = Date.now();
			if (!session.messages.some((message) => message.role === "user")) {
				session.title = vscode.l10n.t("New chat");
				session.titleIsDefault = true;
			}
			this.scheduleSave();
		}
	}

	markLastMessageCancelled(
		sessionId: string,
		role: ChatMessage["role"],
		agentSteps?: readonly AgentStep[],
	): void {
		if (this.disposed) {
			return;
		}
		const session = this.state.sessions.find((item) => item.id === sessionId);
		const message = session?.messages[session.messages.length - 1];
		if (!session || message?.role !== role) {
			return;
		}
		message.metadata = { ...message.metadata, cancelled: true };
		// An interrupted agent run still keeps the steps it executed, so the
		// history shows them after a reload; the storage budget is re-applied here.
		if (agentSteps?.length) {
			message.metadata.agentSteps = trimAgentStepsForStorage(agentSteps);
		}
		session.updatedAt = Date.now();
		this.scheduleSave();
	}

	delete(sessionId: string): ChatSession | undefined {
		if (this.disposed) {
			return undefined;
		}
		if (!this.state.sessions.some((session) => session.id === sessionId)) {
			return this.activeSession;
		}
		this.state.sessions = this.state.sessions.filter((session) => session.id !== sessionId);
		if (this.state.activeSessionId === sessionId) {
			this.state.activeSessionId = this.getMostRecentSession()?.id ?? null;
		}
		this.scheduleSave();
		return this.activeSession;
	}

	clearActiveMessages(): ChatSession | undefined {
		if (this.disposed) {
			return undefined;
		}
		const session = this.state.sessions.find((item) => item.id === this.state.activeSessionId);
		if (!session) {
			return undefined;
		}
		session.messages = [];
		session.title = vscode.l10n.t("New chat");
		session.titleIsDefault = true;
		session.updatedAt = Date.now();
		this.scheduleSave();
		return this.copySession(session);
	}

	async flush(): Promise<void> {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		const write = async (): Promise<void> => {
			try {
				this.enforceStateBudget();
				await this.memento.update(STORAGE_KEY, this.state);
				this.persistErrorNotified = false;
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown storage error";
				console.error("[Beget AI] Failed to persist chat sessions:", message);
				if (!this.persistErrorNotified) {
					this.persistErrorNotified = true;
					void vscode.window.showWarningMessage(getWebviewTranslations().sessionPersistWarning);
				}
			}
		};
		const current = this.flushQueue.then(write, write);
		this.flushQueue = current;
		await current;
	}

	dispose(): void {
		this.disposed = true;
		this.configurationListener.dispose();
		void this.flush();
	}

	private load(): PersistedState {
		const raw = this.memento.get<unknown>(STORAGE_KEY);
		if (!raw || typeof raw !== "object") {
			return { ...EMPTY_STATE, sessions: [] };
		}

		const candidate = raw as Partial<PersistedState>;
		if (candidate.version !== undefined && candidate.version !== 1) {
			return { ...EMPTY_STATE, sessions: [] };
		}
		if (!Array.isArray(candidate.sessions)) {
			return { ...EMPTY_STATE, sessions: [] };
		}

		const sessions = candidate.sessions
			.filter(
				(session): session is ChatSession =>
					typeof session === "object" &&
					session !== null &&
					typeof session.id === "string" &&
					typeof session.title === "string" &&
					Array.isArray(session.messages),
			)
			.map((session) => ({
				...session,
				titleIsDefault:
					typeof session.titleIsDefault === "boolean"
						? session.titleIsDefault
						: isLocalizedDefaultChatTitle(session.title),
				pinned: typeof session.pinned === "boolean" ? session.pinned : false,
				archived: typeof session.archived === "boolean" ? session.archived : false,
				maxAgentIterations:
					typeof session.maxAgentIterations === "number" &&
					Number.isInteger(session.maxAgentIterations) &&
					session.maxAgentIterations >= MIN_AGENT_ITERATIONS &&
					session.maxAgentIterations <= MAX_AGENT_ITERATIONS_SETTING
						? session.maxAgentIterations
						: undefined,
				createdAt: typeof session.createdAt === "number" ? session.createdAt : Date.now(),
				updatedAt: typeof session.updatedAt === "number" ? session.updatedAt : Date.now(),
				messages: session.messages
					.filter(
						(message): message is ChatMessage =>
							typeof message === "object" &&
							message !== null &&
							(message.role === "user" || message.role === "assistant" || message.role === "system") &&
							typeof message.content === "string",
					)
					.map((message) => ({
						...message,
						content: this.truncateCodePoints(message.content, this.maxMessageChars),
						createdAt: typeof message.createdAt === "number" ? message.createdAt : Date.now(),
						context:
							message.context &&
							typeof message.context.filePath === "string" &&
							typeof message.context.startLine === "number" &&
							typeof message.context.endLine === "number"
								? { ...message.context }
								: undefined,
					}))
					.slice(-this.maxMessagesPerSession),
			}));

		const uniqueSessions = new Map<string, ChatSession>();
		for (const session of sessions) {
			if (!uniqueSessions.has(session.id)) {
				uniqueSessions.set(session.id, session);
			}
		}
		const sortedSessions = [...uniqueSessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
		// Pinned sessions survive load-time rotation; only unpinned overflow is dropped.
		const droppedIds = new Set(selectSessionIdsToDrop(sortedSessions, this.maxSessions));
		const trimmedSessions = sortedSessions.filter((session) => !droppedIds.has(session.id));

		const activeSessionId =
			typeof candidate.activeSessionId === "string" &&
			trimmedSessions.some((session) => session.id === candidate.activeSessionId && !session.archived)
				? candidate.activeSessionId
				: (trimmedSessions.find((session) => !session.archived)?.id ?? null);

		return { version: 1, activeSessionId, sessions: trimmedSessions };
	}

	private getMostRecentSession(): ChatSession | undefined {
		let newest: ChatSession | undefined;
		for (const session of this.state.sessions) {
			if (!session.archived && (!newest || session.updatedAt > newest.updatedAt)) {
				newest = session;
			}
		}
		return newest;
	}

	private createTitle(content: string): string {
		const normalized = content.replace(/\s+/g, " ").trim();
		const points = Array.from(normalized);
		if (points.length <= 60) {
			return normalized || vscode.l10n.t("New chat");
		}
		const truncated = points.slice(0, 60).join("");
		const lastSpace = truncated.lastIndexOf(" ");
		const title = (lastSpace >= 30 ? truncated.slice(0, lastSpace) : truncated).trim();
		return `${title}…`;
	}

	/**
	 * Copies message metadata and re-applies the agent step storage budget.
	 * New assistant messages are already trimmed by buildAssistantMetadata, but
	 * legacy sessions may still carry unbounded payloads.
	 */
	private normalizeMetadata(metadata?: ChatMessageMetadata): ChatMessageMetadata | undefined {
		if (!metadata) {
			return undefined;
		}
		const copy: ChatMessageMetadata = { ...metadata };
		if (copy.agentSteps?.length) {
			copy.agentSteps = trimAgentStepsForStorage(copy.agentSteps);
		}
		return copy;
	}

	private truncateCodePoints(value: string, limit: number): string {
		const points = Array.from(value);
		return points.length > limit ? points.slice(0, limit).join("") : value;
	}

	private copySession(session: ChatSession): ChatSession {
		return {
			...session,
			messages: session.messages.map((message) => ({
				...message,
				metadata: this.normalizeMetadata(message.metadata),
				context: message.context ? { ...message.context } : undefined,
			})),
		};
	}

	private enforceStateBudget(): void {
		let serializedLength = JSON.stringify(this.state).length;
		// Deletion order comes from the shared retention rule: unpinned sessions
		// first, pinned ones only when nothing else is left to shrink.
		while (this.state.sessions.length > 1 && serializedLength > this.maxStateChars) {
			// Pinned and active sessions are protected: when nothing is left to
			// delete, the loop falls through to message-history shrinking.
			const victimId = pickSessionToEvict(this.state.sessions, this.state.activeSessionId);
			if (victimId === undefined) {
				break;
			}
			this.state.sessions = this.state.sessions.filter((session) => session.id !== victimId);
			if (this.state.activeSessionId === victimId) {
				this.state.activeSessionId = this.getMostRecentSession()?.id ?? null;
			}
			serializedLength = JSON.stringify(this.state).length;
		}

		while (serializedLength > this.maxStateChars) {
			const shrinkId = pickSessionToShrink(this.state.sessions, this.state.activeSessionId);
			const session = shrinkId ? this.state.sessions.find((item) => item.id === shrinkId) : undefined;
			if (!session) {
				break;
			}
			session.messages.splice(0, Math.ceil(session.messages.length / 2));
			serializedLength = JSON.stringify(this.state).length;
		}
	}

	private trim(): void {
		if (this.state.sessions.length <= this.maxSessions) {
			return;
		}
		const droppedIds = new Set(
			selectSessionIdsToDrop(this.state.sessions, this.maxSessions, this.state.activeSessionId),
		);
		if (droppedIds.size === 0) {
			return;
		}
		this.state.sessions = this.state.sessions.filter((session) => !droppedIds.has(session.id));
		if (!this.state.sessions.some((session) => session.id === this.state.activeSessionId)) {
			this.state.activeSessionId = this.getMostRecentSession()?.id ?? null;
		}
	}

	private get maxSessions(): number {
		return getMaxChatSessions();
	}

	private get maxMessagesPerSession(): number {
		return getMaxMessagesPerSession();
	}

	private get maxMessageChars(): number {
		return getMaxMessageChars();
	}

	private get maxStateChars(): number {
		return getMaxChatHistoryChars();
	}

	private scheduleSave(): void {
		if (this.disposed) {
			return;
		}
		if (this.timer) {
			clearTimeout(this.timer);
		}
		this.timer = setTimeout(() => void this.flush(), SAVE_DEBOUNCE_MS);
	}
}
