import assert from "node:assert/strict";
import test from "node:test";
import {
	calculateRequestCostRoubles,
	formatChatMarkdown,
	formatRoubles,
	normalizeChatRules,
	parseSlashCommand,
} from "../utils/chatPure";

test("parseSlashCommand parses command and argument", () => {
	assert.deepEqual(parseSlashCommand("/FIX  selected code"), {
		command: "fix",
		argument: "selected code",
	});
	assert.equal(parseSlashCommand("ordinary question"), undefined);
});

test("normalizeChatRules trims, removes empties and duplicates", () => {
	assert.deepEqual(
		normalizeChatRules(["  Answer briefly ", "", "answer briefly", 42, "Use TypeScript"]),
		["Answer briefly", "Use TypeScript"],
	);
});

test("formatRoubles formats and rounds prices", () => {
	assert.equal(formatRoubles(12.345), "12.35");
	assert.equal(formatRoubles(12), "12");
	assert.equal(formatRoubles(Number.NaN), "0");
});

test("calculateRequestCostRoubles accounts for cache and output tokens", () => {
	const cost = calculateRequestCostRoubles(
		{ promptTokens: 1_000_000, completionTokens: 100_000, cachedTokens: 400_000 },
		{ inputPrice: 10, cachedInputPrice: 2, outputPrice: 20 },
	);
	assert.equal(cost, 8.8);
});

test("formatChatMarkdown formats localized user and assistant sections", () => {
	assert.equal(
		formatChatMarkdown(
			"Chat",
			[
				{ role: "user", content: "Hello" },
				{ role: "assistant", content: "World" },
			],
			"User",
			"Assistant",
		),
		"# Chat\n\n## User\n\nHello\n\n## Assistant\n\nWorld",
	);
});
