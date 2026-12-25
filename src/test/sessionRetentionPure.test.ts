import assert from "node:assert/strict";
import test from "node:test";
import {
	compareRetentionPriority,
	isRetentionProtected,
	pickSessionToEvict,
	pickSessionToShrink,
	selectSessionIdsToDrop,
	type RetentionMessageHolder,
	type RetentionSession,
} from "../chat/sessionRetentionPure";

function session(
	id: string,
	updatedAt: number,
	pinned = false,
	archived = false,
): RetentionSession {
	return { id, updatedAt, pinned, archived };
}

function holder(
	id: string,
	updatedAt: number,
	messageCount: number,
	pinned = false,
): RetentionMessageHolder {
	return {
		id,
		updatedAt,
		pinned,
		messages: Array.from({ length: messageCount }, (_, index) => ({ index })),
	};
}

test("compareRetentionPriority evicts unpinned first, then oldest, then by id", () => {
	const pinnedNew = session("a-pinned-new", 900, true);
	const pinnedOld = session("a-pinned-old", 100, true);
	const unpinnedNew = session("unpinned-new", 800);
	const unpinnedOld = session("unpinned-old", 200);

	assert.ok(compareRetentionPriority(unpinnedOld, pinnedOld) < 0);
	assert.ok(compareRetentionPriority(pinnedNew, unpinnedNew) > 0);

	const sorted = [pinnedNew, unpinnedNew, pinnedOld, unpinnedOld].sort(compareRetentionPriority);
	assert.deepEqual(
		sorted.map((item) => item.id),
		["unpinned-old", "unpinned-new", "a-pinned-old", "a-pinned-new"],
	);

	// Identical timestamps fall back to the id, keeping the order deterministic.
	assert.ok(compareRetentionPriority(session("a", 5), session("b", 5)) < 0);
	assert.equal(compareRetentionPriority(session("same", 5), session("same", 5)), 0);
});

test("selectSessionIdsToDrop keeps everything while the count fits", () => {
	const sessions = [session("s1", 3), session("s2", 2), session("s3", 1)];
	assert.deepEqual(selectSessionIdsToDrop(sessions, 3), []);
	assert.deepEqual(selectSessionIdsToDrop(sessions, 10), []);
	// Non-positive or non-finite limits never crash the rotation.
	assert.deepEqual(selectSessionIdsToDrop([], 0), []);
	assert.deepEqual(selectSessionIdsToDrop([], Number.NaN), []);
});

test("selectSessionIdsToDrop removes the oldest unpinned sessions first", () => {
	const sessions = [session("newest", 300), session("oldest", 100), session("middle", 200)];
	assert.deepEqual(selectSessionIdsToDrop(sessions, 2), ["oldest"]);
	assert.deepEqual(selectSessionIdsToDrop(sessions, 1), ["oldest", "middle"]);
});

test("selectSessionIdsToDrop never drops pinned sessions for unpinned overflow", () => {
	const sessions = [session("pinned", 1, true), session("a", 900), session("b", 800)];
	// The pinned session does not consume the automatic budget: dropping "b"
	// keeps three sessions, which is the documented behaviour.
	assert.deepEqual(selectSessionIdsToDrop(sessions, 2), ["b"]);
	assert.deepEqual(selectSessionIdsToDrop(sessions, 1), ["b", "a"]);
});

test("selectSessionIdsToDrop keeps all pinned sessions above the limit", () => {
	const sessions = [
		session("p1", 1, true),
		session("p2", 2, true),
		session("p3", 3, true),
		session("loose", 4),
	];
	assert.deepEqual(selectSessionIdsToDrop(sessions, 2), ["loose"]);
	assert.deepEqual(selectSessionIdsToDrop(sessions.slice(0, 3), 2), []);
});

test("pickSessionToEvict returns undefined when every session is pinned", () => {
	assert.equal(pickSessionToEvict([session("p1", 1, true), session("p2", 2, true)]), undefined);
	assert.equal(pickSessionToEvict([]), undefined);
	assert.equal(pickSessionToEvict([session("pinned", 1, true), session("loose", 5)]), "loose");
});

test("pickSessionToShrink prefers unpinned sessions but can shrink a pinned one", () => {
	const candidates = [holder("pinned", 1, 10, true), holder("loose", 900, 10)];
	assert.equal(pickSessionToShrink(candidates), "loose");
	// Nothing else left: a pinned session still shrinks rather than failing the write.
	assert.equal(pickSessionToShrink([holder("pinned", 1, 10, true)]), "pinned");
	// Single-message sessions have nothing to drop and are skipped.
	assert.equal(pickSessionToShrink([holder("single", 1, 1, true)]), undefined);
	assert.equal(pickSessionToShrink([]), undefined);
});

test("isRetentionProtected covers pinned sessions and the active session", () => {
	assert.equal(isRetentionProtected(session("a", 1, true)), true);
	assert.equal(isRetentionProtected(session("a", 1), "a"), true);
	assert.equal(isRetentionProtected(session("a", 1), "b"), false);
	assert.equal(isRetentionProtected(session("a", 1), null), false);
});

test("unpinned active session is never evicted automatically", () => {
	// The active chat is the oldest one: without the guard it would be the victim.
	const sessions = [session("active", 100), session("other", 900)];
	assert.equal(pickSessionToEvict(sessions), "active");
	assert.equal(pickSessionToEvict(sessions, "active"), "other");
	assert.deepEqual(selectSessionIdsToDrop(sessions, 1), ["active"]);
	assert.deepEqual(selectSessionIdsToDrop(sessions, 1, "active"), ["other"]);
	// Everything protected: the caller must shrink history instead of deleting.
	assert.equal(pickSessionToEvict([session("active", 100)], "active"), undefined);
});

test("archived sessions are evicted before live ones", () => {
	const sessions = [
		session("live-old", 100),
		session("live-new", 300),
		session("archived-new", 900, false, true),
	];
	assert.deepEqual(selectSessionIdsToDrop(sessions, 2), ["archived-new"]);
	assert.equal(pickSessionToEvict(sessions), "archived-new");
	// The active session keeps its protection even when it is archived.
	assert.equal(pickSessionToEvict(sessions, "archived-new"), "live-old");
});

test("pickSessionToShrink protects the active session while others can shrink", () => {
	const candidates = [holder("active", 1, 10), holder("other", 900, 10)];
	assert.equal(pickSessionToShrink(candidates), "active");
	assert.equal(pickSessionToShrink(candidates, "active"), "other");
});

test("a full rotation cycle keeps pinned sessions and the active pick valid", () => {
	const sessions = [
		session("active-pinned", 100, true),
		session("recent", 400),
		session("older", 300),
		session("oldest", 200),
	];
	const dropped = new Set(selectSessionIdsToDrop(sessions, 2));
	const kept = sessions.filter((item) => !dropped.has(item.id));
	assert.deepEqual(kept.map((item) => item.id).sort(), ["active-pinned", "recent"]);
	// The evicted ids never include pinned ones, so an active pinned session
	// keeps references that point at it alive.
	assert.equal(dropped.has("active-pinned"), false);
});
