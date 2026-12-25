/**
 * Pure retention rules for stored chat sessions.
 *
 * Every pruning pass in `chat/sessionStore.ts` (load-time truncation, live
 * `trim()` after creating a session, and the serialized-size budget) must agree
 * on one rule: a pinned session - and the session the user is looking at right
 * now - is never removed automatically. Keeping that rule here, instead of in
 * three `if (session.pinned)` branches, makes the contract testable and
 * impossible to forget in one of the passes.
 */

export interface RetentionSession {
	id: string;
	pinned?: boolean;
	archived?: boolean;
	updatedAt: number;
}

export interface RetentionMessageHolder extends RetentionSession {
	messages: readonly unknown[];
}

/**
 * True when automatic pruning must never delete the session: the user pinned it,
 * or it is the chat currently open in the view. Both are explicit user choices
 * that a storage budget must not silently override.
 */
export function isRetentionProtected(
	session: RetentionSession,
	activeSessionId?: string | null,
): boolean {
	return Boolean(session.pinned) || (activeSessionId != null && session.id === activeSessionId);
}

/**
 * Eviction order: protected sessions last, then archived before live ones,
 * then oldest first, then id as a stable tie-breaker.
 */
export function compareRetentionPriority(
	a: RetentionSession,
	b: RetentionSession,
	activeSessionId?: string | null,
): number {
	const protectedDelta =
		Number(isRetentionProtected(a, activeSessionId)) -
		Number(isRetentionProtected(b, activeSessionId));
	if (protectedDelta !== 0) {
		return protectedDelta;
	}
	// Archiving is the user's way of saying "keep, but out of the way", so
	// archived sessions are the first to go when space is really needed.
	const archivedDelta = Number(Boolean(b.archived)) - Number(Boolean(a.archived));
	if (archivedDelta !== 0) {
		return archivedDelta;
	}
	if (a.updatedAt !== b.updatedAt) {
		return a.updatedAt - b.updatedAt;
	}
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function normalizeLimit(maxSessions: number): number {
	return Number.isFinite(maxSessions) && maxSessions > 0 ? Math.floor(maxSessions) : 0;
}

/**
 * Ids that the session-count rotation must drop.
 *
 * Pinned and active sessions do not consume the automatic budget: with
 * `maxSessions = 3`, three pinned sessions plus one old unpinned one drops the
 * unpinned one and keeps four sessions, because the user explicitly asked for
 * the pinned ones.
 */
export function selectSessionIdsToDrop(
	sessions: readonly RetentionSession[],
	maxSessions: number,
	activeSessionId?: string | null,
): string[] {
	const limit = normalizeLimit(maxSessions);
	if (sessions.length <= limit) {
		return [];
	}
	const droppable = sessions
		.filter((session) => !isRetentionProtected(session, activeSessionId))
		.slice()
		.sort((a, b) => compareRetentionPriority(a, b, activeSessionId));
	const protectedCount = sessions.length - droppable.length;
	// max() keeps the overflow non-negative when the user protected more sessions
	// than the limit allows: then only the surplus unprotected ones go away.
	const overflow = sessions.length - Math.max(limit, protectedCount);
	if (overflow <= 0) {
		return [];
	}
	return droppable.slice(0, overflow).map((session) => session.id);
}

/**
 * Session to remove when the serialized state exceeds its character budget.
 *
 * Returns `undefined` when every remaining session is pinned or active, which
 * tells the caller to shrink message history instead of deleting a session the
 * user asked to keep.
 */
export function pickSessionToEvict(
	sessions: readonly RetentionSession[],
	activeSessionId?: string | null,
): string | undefined {
	const candidate = sessions
		.filter((session) => !isRetentionProtected(session, activeSessionId))
		.slice()
		.sort((a, b) => compareRetentionPriority(a, b, activeSessionId))[0];
	return candidate?.id;
}

/**
 * Session whose message history should be halved next.
 *
 * Unpinned sessions are shortened before pinned or active ones, but a protected
 * session is still shrinkable: dropping a few old messages is a far smaller loss
 * than exceeding the storage budget, which would fail the whole persist
 * operation.
 */
export function pickSessionToShrink(
	sessions: readonly RetentionMessageHolder[],
	activeSessionId?: string | null,
): string | undefined {
	const candidate = sessions
		.filter((session) => session.messages.length > 1)
		.slice()
		.sort((a, b) => compareRetentionPriority(a, b, activeSessionId))[0];
	return candidate?.id;
}
