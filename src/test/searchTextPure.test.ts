import assert from "node:assert/strict";
import test from "node:test";
import {
	decodeSearchableText,
	hasBacktrackingRisk,
	MAX_SEARCH_LINE_CHARS,
	searchLinesWithTimeout,
	searchTextPackageWithTimeout,
} from "../utils/searchTextPure";

test("decodeSearchableText rejects oversized and binary files", () => {
	assert.equal(decodeSearchableText(new Uint8Array([65, 0, 66])), undefined);
});

test("decodeSearchableText truncates long lines", () => {
	const lines = decodeSearchableText(
		new TextEncoder().encode("x".repeat(MAX_SEARCH_LINE_CHARS + 100)),
		{ maxLineChars: MAX_SEARCH_LINE_CHARS },
	);
	assert.ok(lines);
	assert.equal(lines.length, 1);
	assert.equal(lines[0].length, MAX_SEARCH_LINE_CHARS);
});

test("decodeSearchableText preserves long lines for read_file", () => {
	const longLine = "x".repeat(MAX_SEARCH_LINE_CHARS + 100);
	const lines = decodeSearchableText(new TextEncoder().encode(longLine), {
		maxLineChars: undefined,
	});
	assert.ok(lines);
	assert.equal(lines[0].length, longLine.length);
});

test("hasBacktrackingRisk flags nested quantifiers", () => {
	assert.equal(hasBacktrackingRisk("(a+)+"), true);
	assert.equal(hasBacktrackingRisk("(.*)*"), true);
	assert.equal(hasBacktrackingRisk("hello.*world"), false);
});

test("hasBacktrackingRisk allows safe quantified groups", () => {
	assert.equal(hasBacktrackingRisk("(get|set)+"), false);
	assert.equal(hasBacktrackingRisk("(v\\d+\\.\\d+)+"), false);
});

// The heuristic is a hint, not a filter: these patterns are reported as safe,
// which is exactly why the worker timeout - not this check - is the guard.
test("hasBacktrackingRisk misses known backtracking shapes", () => {
	assert.equal(hasBacktrackingRisk("(a|aa)+$"), false);
	assert.equal(hasBacktrackingRisk("\\w*\\w*"), false);
});

test("regex worker times out on catastrophic backtracking", async () => {
	const startedAt = Date.now();
	const result = await searchLinesWithTimeout(["a".repeat(40_000) + "!"], {
		query: "(a+)+$",
		isRegex: true,
		timeoutMs: 500,
	});
	const elapsed = Date.now() - startedAt;

	assert.equal(result, "timeout");
	assert.ok(elapsed < 1500, `worker timeout took ${elapsed} ms`);
});

test("batch search uses maxResults across multiple files", async () => {
	const result = await searchTextPackageWithTimeout(
		[
			{ path: "one.txt", lines: ["needle one", "other"] },
			{ path: "two.txt", lines: ["other", "needle two", "needle three"] },
		],
		{
			query: "needle",
			isRegex: false,
			maxResults: 2,
			timeoutMs: 500,
		},
	);

	assert.equal(result.status, "ok");
	assert.deepEqual(result.hits, [
		{ path: "one.txt", lineIndex: 0 },
		{ path: "two.txt", lineIndex: 1 },
	]);
});

test("batch search aborts immediately", async () => {
	const controller = new AbortController();
	const startedAt = Date.now();
	const resultPromise = searchTextPackageWithTimeout(
		[{ path: "one.txt", lines: ["a".repeat(100_000)] }],
		{
			query: "(a+)+$",
			isRegex: true,
			maxResults: 10,
			timeoutMs: 2500,
			signal: controller.signal,
		},
	);
	controller.abort();
	const result = await resultPromise;

	assert.equal(result.status, "aborted");
	assert.equal(result.hits.length, 0);
	assert.ok(Date.now() - startedAt < 500);
});

test("batch search reports a crashing worker as error instead of ok", async () => {
	const startedAt = Date.now();
	const result = await searchTextPackageWithTimeout([{ path: "one.txt", lines: ["needle"] }], {
		query: "needle",
		isRegex: false,
		maxResults: 10,
		// Simulates an OOM kill: the worker dies without message or error event.
		workerSource: "process.exit(3);",
		timeoutMs: 5000,
	});

	assert.equal(result.status, "error");
	assert.equal(result.hits.length, 0);
	assert.ok((result.error ?? "").includes("3"), `unexpected error: ${result.error}`);
	assert.ok(Date.now() - startedAt < 2000, "crash must not wait for the timeout");
});

test("batch search reports a failing worker script as error", async () => {
	const result = await searchTextPackageWithTimeout([{ path: "one.txt", lines: ["needle"] }], {
		query: "(",
		isRegex: true,
		maxResults: 10,
		timeoutMs: 2000,
	});

	assert.equal(result.status, "error");
	assert.ok((result.error ?? "").length > 0, "error detail is required");
});

test("batch search returns ok for an empty file set", async () => {
	const result = await searchTextPackageWithTimeout([], {
		query: "needle",
		isRegex: false,
		maxResults: 10,
		timeoutMs: 500,
	});

	assert.equal(result.status, "ok");
	assert.deepEqual(result.hits, []);
});

test("searchLinesWithTimeout returns literal match indexes", async () => {
	const result = await searchLinesWithTimeout(["alpha", "Beta", "gamma"], {
		query: "beta",
		isRegex: false,
	});

	assert.deepEqual(result, [1]);
});

test("regex worker reuses one compiled pattern without state leakage", async () => {
	// The worker compiles the pattern once and reuses it for every line; a
	// stateful flag must not skip lines after the first match.
	const lines = ["needle 1", "needle 2", "needle 3", "needle 4"];
	const result = await searchTextPackageWithTimeout([{ path: "one.txt", lines }], {
		query: "needle \\d",
		isRegex: true,
		maxResults: 10,
		timeoutMs: 2000,
	});

	assert.equal(result.status, "ok");
	assert.deepEqual(
		result.hits.map((hit) => hit.lineIndex),
		[0, 1, 2, 3],
	);
});

test("searchLinesWithTimeout applies the shared default timeout", async () => {
	// The default deadline comes from config/limits (SEARCH_LINES_TIMEOUT_MS),
	// so a catastrophic pattern must be stopped well before 2.5 s.
	const startedAt = Date.now();
	const result = await searchLinesWithTimeout(["a".repeat(60_000) + "!"], {
		query: "(a+)+$",
		isRegex: true,
	});

	assert.equal(result, "timeout");
	assert.ok(
		Date.now() - startedAt < 2000,
		`default timeout is not the shared short limit: ${Date.now() - startedAt} ms`,
	);
});

test("searchLinesWithTimeout reports worker errors as error", async () => {
	const result = await searchLinesWithTimeout(["alpha"], {
		query: "(",
		isRegex: true,
		timeoutMs: 2000,
	});

	assert.equal(result, "error");
});
