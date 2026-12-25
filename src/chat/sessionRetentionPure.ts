/**
 * Pure retention rules for stored chat sessions.
 *
 * Every pruning pass in `chat/sessionStore.ts` (load-time truncation, live
 * `trim()` after creating a session, and the serialized-size budget) must agree
 * on one rule: a pinned session is never removed automatically. Keeping that
 * rule here - instead of in three `if (session.pinned)` branches - makes the
 * contract testable and impossible to forget in one of the passes.
 */

export interface RetentionSession {
	id: string;
	pinned?: boolean;
	updatedAt: number;
}

export interface RetentionMessageHolder extends RetentionSession {
	messages: readonly unknown[];
}

/** Eviction order: unpinned first, oldest first, id as a stable tie-breaker. */
export function compareRetentionPriority(a: RetentionSession, b: RetentionSession): number {
	const pinnedDelta = Number(Boolean(a.pinned)) - Number(Boolean(b.pinned));
	if (pinnedDelta !== 0) {
		return pinnedDelta;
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
 * Pinned sessions do not consume the automatic budget: with `maxSessions = 3`,
 * three pinned sessions plus one old unpinned one drops the unpinned one and
 * keeps four sessions, because the user explicitly asked for the pinned ones.
 */
export function selectSessionIdsToDrop(
	sessions: readonly RetentionSession[],
	maxSessions: number,
): string[] {
	const limit = normalizeLimit(maxSessions);
	if (sessions.length <= limit) {
		return [];
	}
	const droppable = sessions
		.filter((session) => !session.pinned)
		.slice()
		.sort(compareRetentionPriority);
	const pinnedCount = sessions.length - droppable.length;
	// max() keeps the overflow non-negative when the user pinned more sessions
	// than the limit allows: then only the surplus unpinned ones go away.
	const overflow = sessions.length - Math.max(limit, pinnedCount);
	if (overflow <= 0) {
		return [];
	}
	return droppable.slice(0, overflow).map((session) => session.id);
}

/**
 * Session to remove when the serialized state exceeds its character budget.
 *
 * Returns `undefined` when every remaining session is pinned, which tells the
 * caller to shrink message history instead of deleting a protected session.
 */
export function pickSessionToEvict(sessions: readonly RetentionSession[]): string | undefined {
	const candidate = sessions
		.filter((session) => !session.pinned)
		.slice()
		.sort(compareRetentionPriority)[0];
	return candidate?.id;
}

/**
 * Session whose message history should be halved next.
 *
 * Unpinned sessions are shortened before pinned ones, but a pinned session is
 * still shrinkable: dropping a few old messages is a far smaller loss than
 * exceeding the storage budget, which would fail the whole persist operation.
 */
export function pickSessionToShrink(
	sessions: readonly RetentionMessageHolder[],
): string | undefined {
	const candidate = sessions
		.filter((session) => session.messages.length > 1)
		.slice()
		.sort(compareRetentionPriority)[0];
	return candidate?.id;
}
