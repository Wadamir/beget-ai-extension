import assert from "node:assert/strict";
import test from "node:test";
import {
	decodeSearchableText,
	hasCatastrophicBacktracking,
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

test("hasCatastrophicBacktracking rejects nested quantifiers", () => {
	assert.equal(hasCatastrophicBacktracking("(a+)+"), true);
	assert.equal(hasCatastrophicBacktracking("(.*)*"), true);
	assert.equal(hasCatastrophicBacktracking("hello.*world"), false);
});

test("hasCatastrophicBacktracking allows safe quantified groups", () => {
	assert.equal(hasCatastrophicBacktracking("(get|set)+"), false);
	assert.equal(hasCatastrophicBacktracking("(v\\d+\\.\\d+)+"), false);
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
