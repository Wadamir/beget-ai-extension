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

	constructor(private readonly memento: vscode.Memento) {
		this.state = this.load();
	}

	get sessions(): readonly ChatSession[] {
		return this.state.sessions;
	}

	get activeSession(): ChatSession | undefined {
		return this.state.sessions.find((session) => session.id === this.state.activeSessionId);
	}

	getOrCreateActive(): ChatSession {
		const existing = this.activeSession;
		if (existing) {
			return existing;
		}
		return this.createNew();
	}

	createNew(): ChatSession {
		const now = Date.now();
		const session: ChatSession = {
			id: randomUUID(),
			title: vscode.l10n.t("New chat"),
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
		const session = this.state.sessions.find((item) => item.id === sessionId);
		if (!session) {
			return undefined;
		}
		this.state.activeSessionId = sessionId;
		this.scheduleSave();
		return session;
	}

	appendMessage(sessionId: string, message: ChatMessage): void {
		const session = this.state.sessions.find((item) => item.id === sessionId);
		if (!session) {
			return;
		}
		session.messages.push(message);
		session.updatedAt = Date.now();
		if (session.title === vscode.l10n.t("New chat") && message.role === "user") {
			session.title = message.content.slice(0, 60).trim() || vscode.l10n.t("New chat");
		}
		this.scheduleSave();
	}

	removeLastMessage(sessionId: string, role: ChatMessage["role"]): void {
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
		this.state.sessions = this.state.sessions.filter((session) => session.id !== sessionId);
		if (this.state.activeSessionId === sessionId) {
			this.state.activeSessionId = this.state.sessions[0]?.id ?? null;
		}
		this.scheduleSave();
		return this.activeSession;
	}

	clearActiveMessages(): ChatSession {
		const session = this.getOrCreateActive();
		session.messages = [];
		session.updatedAt = Date.now();
		this.scheduleSave();
		return session;
	}

	async flush(): Promise<void> {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		await this.memento.update(STORAGE_KEY, this.state);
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
						createdAt: typeof message.createdAt === "number" ? message.createdAt : Date.now(),
					})),
			}));

		const activeSessionId =
			typeof candidate.activeSessionId === "string" &&
			sessions.some((session) => session.id === candidate.activeSessionId)
				? candidate.activeSessionId
				: (sessions[0]?.id ?? null);

		return { version: 1, activeSessionId, sessions };
	}

	private trim(): void {
		if (this.state.sessions.length <= MAX_SESSIONS) {
			return;
		}
		const sorted = [...this.state.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
		this.state.sessions = sorted.slice(0, MAX_SESSIONS);
		if (!this.state.sessions.some((session) => session.id === this.state.activeSessionId)) {
			this.state.activeSessionId = this.state.sessions[0]?.id ?? null;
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
