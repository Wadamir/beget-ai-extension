import { randomUUID } from "crypto";
import * as vscode from "vscode";

export interface ChatMessageMetadata {
	timestamp?: string;
	model?: string;
	tokens?: number;
	cost?: string;
	duration?: string;
}

export interface ChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
	createdAt: number;
	metadata?: ChatMessageMetadata;
}

export interface ChatSession {
	id: string;
	title: string;
	titleIsDefault?: boolean;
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
const MAX_SESSIONS = 50;
const MAX_MESSAGES_PER_SESSION = 500;
const MAX_MESSAGE_CHARS = 100_000;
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

	constructor(private readonly memento: vscode.Memento) {
		this.state = this.load();
	}

	get sessions(): readonly ChatSession[] {
		return this.state.sessions.map((session) => ({
			...session,
			messages: session.messages.map((message) => ({ ...message })),
		}));
	}

	get activeSession(): ChatSession | undefined {
		return this.state.sessions.find((item) => item.id === this.state.activeSessionId);
	}

	getOrCreateActive(): ChatSession {
		const existing = this.activeSession;
		if (existing) {
			return existing;
		}
		return this.createNew();
	}

	createNew(): ChatSession {
		if (this.disposed) {
			return (
				this.activeSession ?? {
					id: randomUUID(),
					title: vscode.l10n.t("New chat"),
					titleIsDefault: true,
					createdAt: Date.now(),
					updatedAt: Date.now(),
					messages: [],
				}
			);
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
		return session;
	}

	setActive(sessionId: string): ChatSession | undefined {
		if (this.disposed) {
			return this.activeSession;
		}
		const session = this.state.sessions.find((item) => item.id === sessionId);
		if (!session) {
			return undefined;
		}
		this.state.activeSessionId = sessionId;
		this.scheduleSave();
		return session;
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
			content: message.content.slice(0, MAX_MESSAGE_CHARS),
			createdAt: typeof message.createdAt === "number" ? message.createdAt : Date.now(),
		};
		session.messages.push(normalizedMessage);
		if (session.messages.length > MAX_MESSAGES_PER_SESSION) {
			session.messages.splice(0, session.messages.length - MAX_MESSAGES_PER_SESSION);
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
			this.scheduleSave();
		}
	}

	delete(sessionId: string): ChatSession | undefined {
		if (this.disposed) {
			return this.activeSession;
		}
		this.state.sessions = this.state.sessions.filter((session) => session.id !== sessionId);
		if (this.state.activeSessionId === sessionId) {
			this.state.activeSessionId = this.getMostRecentSession()?.id ?? null;
		}
		this.scheduleSave();
		return this.activeSession;
	}

	clearActiveMessages(): ChatSession {
		const session = this.getOrCreateActive();
		if (this.disposed) {
			return session;
		}
		session.messages = [];
		session.title = vscode.l10n.t("New chat");
		session.titleIsDefault = true;
		session.updatedAt = Date.now();
		this.scheduleSave();
		return session;
	}

	async flush(): Promise<void> {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		try {
			await this.memento.update(STORAGE_KEY, this.state);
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
	}

	dispose(): void {
		this.disposed = true;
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
						content: message.content.slice(0, MAX_MESSAGE_CHARS),
						createdAt: typeof message.createdAt === "number" ? message.createdAt : Date.now(),
					}))
					.slice(-MAX_MESSAGES_PER_SESSION),
			}));

		const uniqueSessions = new Map<string, ChatSession>();
		for (const session of sessions) {
			if (!uniqueSessions.has(session.id)) {
				uniqueSessions.set(session.id, session);
			}
		}
		const sortedSessions = [...uniqueSessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
		const trimmedSessions = sortedSessions.slice(0, MAX_SESSIONS);

		const activeSessionId =
			typeof candidate.activeSessionId === "string" &&
			trimmedSessions.some((session) => session.id === candidate.activeSessionId)
				? candidate.activeSessionId
				: (trimmedSessions[0]?.id ?? null);

		return { version: 1, activeSessionId, sessions: trimmedSessions };
	}

	private getMostRecentSession(): ChatSession | undefined {
		return [...this.state.sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0];
	}

	private createTitle(content: string): string {
		const normalized = content.replace(/\s+/g, " ").trim();
		if (normalized.length <= 60) {
			return normalized || vscode.l10n.t("New chat");
		}
		const truncated = normalized.slice(0, 60);
		const lastSpace = truncated.lastIndexOf(" ");
		const title = (lastSpace >= 30 ? truncated.slice(0, lastSpace) : truncated).trim();
		return `${title}…`;
	}

	private trim(): void {
		if (this.state.sessions.length <= MAX_SESSIONS) {
			return;
		}
		const sorted = [...this.state.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
		this.state.sessions = sorted.slice(0, MAX_SESSIONS);
		if (!this.state.sessions.some((session) => session.id === this.state.activeSessionId)) {
			this.state.activeSessionId = this.getMostRecentSession()?.id ?? null;
		}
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
