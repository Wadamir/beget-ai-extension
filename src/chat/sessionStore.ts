import { randomUUID } from "crypto";
import * as vscode from "vscode";
import { normalizeAgentIterations } from "../utils/chatPure";

export interface ChatMessageMetadata {
	timestamp?: string;
	model?: string;
	tokens?: number;
	promptTokens?: number;
	completionTokens?: number;
	cachedTokens?: number;
	cost?: string;
	duration?: string;
	mode?: "ask" | "agent" | "agent-readonly";
	cancelled?: boolean;
	readFiles?: string[];
	editedFiles?: {
		filesCount: number;
		addedLines: number;
		removedLines: number;
		files: Array<{
			relPath: string;
			addedLines: number;
			removedLines: number;
		}>;
	};
}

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
const DEFAULT_MAX_SESSIONS = 50;
const DEFAULT_MAX_MESSAGES_PER_SESSION = 300;
const DEFAULT_MAX_MESSAGE_CHARS = 20_000;
const DEFAULT_MAX_STATE_CHARS = 3_000_000;
const SAVE_DEBOUNCE_MS = 300;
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
			metadata: message.metadata ? { ...message.metadata } : undefined,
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

	markLastMessageCancelled(sessionId: string, role: ChatMessage["role"]): void {
		if (this.disposed) {
			return;
		}
		const session = this.state.sessions.find((item) => item.id === sessionId);
		const message = session?.messages[session.messages.length - 1];
		if (!session || message?.role !== role) {
			return;
		}
		message.metadata = { ...message.metadata, cancelled: true };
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
					void vscode.window.showWarningMessage(
						vscode.l10n.t(
							"Chat history could not be saved. Storage may be full or temporarily unavailable.",
						),
					);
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
						: session.title === "New chat" || session.title === "Новый чат",
				pinned: typeof session.pinned === "boolean" ? session.pinned : false,
				archived: typeof session.archived === "boolean" ? session.archived : false,
				maxAgentIterations:
					typeof session.maxAgentIterations === "number" &&
					Number.isInteger(session.maxAgentIterations) &&
					session.maxAgentIterations >= 1 &&
					session.maxAgentIterations <= 32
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
		const trimmedSessions = sortedSessions.slice(0, this.maxSessions);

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

	private truncateCodePoints(value: string, limit: number): string {
		const points = Array.from(value);
		return points.length > limit ? points.slice(0, limit).join("") : value;
	}

	private copySession(session: ChatSession): ChatSession {
		return {
			...session,
			messages: session.messages.map((message) => ({
				...message,
				metadata: message.metadata ? { ...message.metadata } : undefined,
				context: message.context ? { ...message.context } : undefined,
			})),
		};
	}

	private enforceStateBudget(): void {
		let serializedLength = JSON.stringify(this.state).length;
		while (this.state.sessions.length > 1 && serializedLength > this.maxStateChars) {
			const oldest = [...this.state.sessions].sort((a, b) => a.updatedAt - b.updatedAt)[0];
			this.state.sessions = this.state.sessions.filter((session) => session.id !== oldest.id);
			if (this.state.activeSessionId === oldest.id) {
				this.state.activeSessionId = this.getMostRecentSession()?.id ?? null;
			}
			serializedLength = JSON.stringify(this.state).length;
		}

		while (serializedLength > this.maxStateChars) {
			let removed = false;
			for (const session of this.state.sessions) {
				if (session.messages.length > 1) {
					session.messages.splice(0, Math.ceil(session.messages.length / 2));
					removed = true;
					break;
				}
			}
			if (!removed) {
				break;
			}
			serializedLength = JSON.stringify(this.state).length;
		}
	}

	private trim(): void {
		if (this.state.sessions.length <= this.maxSessions) {
			return;
		}
		const sorted = [...this.state.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
		this.state.sessions = sorted.slice(0, this.maxSessions);
		if (!this.state.sessions.some((session) => session.id === this.state.activeSessionId)) {
			this.state.activeSessionId = this.getMostRecentSession()?.id ?? null;
		}
	}

	private get maxSessions(): number {
		return this.readPositiveSetting("begetAi.maxChatSessions", DEFAULT_MAX_SESSIONS);
	}

	private get maxMessagesPerSession(): number {
		return this.readPositiveSetting(
			"begetAi.maxMessagesPerSession",
			DEFAULT_MAX_MESSAGES_PER_SESSION,
		);
	}

	private get maxMessageChars(): number {
		return this.readPositiveSetting("begetAi.maxMessageChars", DEFAULT_MAX_MESSAGE_CHARS);
	}

	private get maxStateChars(): number {
		return this.readPositiveSetting("begetAi.maxChatHistoryChars", DEFAULT_MAX_STATE_CHARS);
	}

	private readPositiveSetting(key: string, fallback: number): number {
		const value = vscode.workspace.getConfiguration().get<number>(key);
		return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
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
