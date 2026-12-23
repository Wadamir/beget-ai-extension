import assert from "node:assert/strict";
import test from "node:test";
import {
	applyBudgetIncrease,
	canRequestAgentBudgetIncrease,
	formatAgentToolCallForLog,
	formatAgentToolResultForLog,
	MAX_ITERATIONS_CAP,
} from "../services/agentRunnerPure";

test("budget increase respects the iteration cap", () => {
	const at63 = applyBudgetIncrease({ iterationLimit: 63 }, 5, 2_000);
	assert.equal(at63.grew, true);
	assert.equal(at63.limits.iterationLimit, 64);

	const at64 = applyBudgetIncrease({ iterationLimit: 64 }, 5, 2_000);
	assert.equal(at64.grew, false);
	assert.equal(at64.limits.iterationLimit, 64);

	assert.equal(
		canRequestAgentBudgetIncrease({
			currentIteration: 64,
			iterationLimit: MAX_ITERATIONS_CAP,
			manualBudgetIncreaseUsed: false,
			budgetIncreaseDenied: false,
			manualIncreaseBlocked: false,
		}),
		false,
	);
});

test("formatAgentToolCallForLog formats read file line ranges", () => {
	assert.equal(
		formatAgentToolCallForLog(
			"read_file",
			JSON.stringify({ path: "src/a.ts", startLine: 10, endLine: 20 }),
		),
		"read_file(src/a.ts:10-20)",
	);
	assert.equal(
		formatAgentToolCallForLog("read_file", JSON.stringify({ path: "src/a.ts", startLine: 10 })),
		"read_file(src/a.ts:10-)",
	);
	assert.equal(
		formatAgentToolCallForLog("read_file", JSON.stringify({ path: "src/a.ts", endLine: 20 })),
		"read_file(src/a.ts:1-20)",
	);
});

test("formatAgentToolCallForLog marks ignored line ranges on edit paths", () => {
	assert.equal(
		formatAgentToolCallForLog(
			"propose_edit",
			JSON.stringify({ path: "src/a.ts:10-20", oldText: "old", newText: "replacement" }),
		),
		'propose_edit(src/a.ts:10-20 (range ignored), "3" -> "11" chars)',
	);
	assert.equal(
		formatAgentToolCallForLog(
			"propose_edit",
			JSON.stringify({ path: "src/a.ts", oldText: "old", newText: "replacement" }),
		),
		'propose_edit(src/a.ts, "3" -> "11" chars)',
	);
});

test("formatAgentToolCallForLog formats search, edit, and budget calls", () => {
	assert.equal(
		formatAgentToolCallForLog(
			"search_text",
			JSON.stringify({ query: "needle", glob: "src/**/*.ts" }),
		),
		'search_text("needle", glob="src/**/*.ts")',
	);
	assert.equal(
		formatAgentToolCallForLog(
			"propose_edit",
			JSON.stringify({ path: "src/a.ts", content: "secret edit body" }),
		),
		"propose_edit(src/a.ts, full rewrite, 16 chars)",
	);
	assert.equal(
		formatAgentToolCallForLog(
			"propose_edit",
			JSON.stringify({ path: "src/a.ts", oldText: "old", newText: "replacement" }),
		),
		'propose_edit(src/a.ts, "3" -> "11" chars)',
	);

	assert.equal(
		formatAgentToolCallForLog(
			"propose_edit",
			JSON.stringify({ path: "src/a.ts", oldText: "old", newText: "replacement" }),
		),
		'propose_edit(src/a.ts, "3" -> "11" chars)',
	);
	assert.equal(
		formatAgentToolCallForLog(
			"request_budget_increase",
			JSON.stringify({ additionalIterations: 3, additionalResponseTokens: 4000 }),
		),
		"request_budget_increase(+3 iter, +4000 tokens)",
	);
});

test("formatAgentToolCallForLog protects invalid arguments", () => {
	const invalidEdit = formatAgentToolCallForLog("propose_edit", '{broken "TOP SECRET"');
	assert.match(invalidEdit, /^propose_edit\(/);
	assert.doesNotMatch(invalidEdit, /TOP SECRET|src\/a\.ts/);

	const invalidSearch = formatAgentToolCallForLog(
		"search_text",
		"https://username:password@github.com/repo",
	);
	assert.doesNotMatch(invalidSearch, /username|password/);
	assert.match(invalidSearch, /\/\/\*\*\*@github\.com/);
});

test("formatAgentToolResultForLog formats success, cache, errors, and budget detail", () => {
	assert.equal(formatAgentToolResultForLog(true, "result"), "ok (6 chars)");
	assert.equal(formatAgentToolResultForLog(true, "result", { cached: true }), "ok (6 chars, cache)");
	assert.equal(
		formatAgentToolResultForLog(false, "Permission denied", { reason: "guard" }),
		"ERROR (guard): Permission denied",
	);
	assert.equal(
		formatAgentToolResultForLog(true, "", {
			detail: "iterLimit=20, maxResponseTokens=4000",
		}),
		"ok -> iterLimit=20, maxResponseTokens=4000",
	);
});
