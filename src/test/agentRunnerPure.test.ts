import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import vm from "node:vm";
import * as agentRunnerPureModule from "../services/agentRunnerPure";
import * as limitsModule from "../config/limits";
import { stripRelativePrefix, toPosixPath } from "../utils/paths";
import { MASKED_SECRET_MARKER } from "../utils/contextSecurity";
import {
	applyBudgetIncrease,
	canRequestAgentBudgetIncrease,
	decideNextStep,
	dropExpectedEdit,
	EXPECTED_EDIT_WINDOW_MS,
	expectedEditPath,
	formatAgentToolCallForLog,
	formatAgentToolResultForLog,
	isExpectedEdit,
	MAX_ITERATIONS_CAP,
	pruneExpectedEdits,
	registerExpectedEdit,
} from "../services/agentRunnerPure";

function loadRunAgentForTest(): (options: Record<string, unknown>) => Promise<{
	answer: string;
	transcript: unknown[];
}> {
	const source = fs.readFileSync(path.join(__dirname, "../services/agentRunner.js"), "utf8");
	const module = { exports: {} as Record<string, unknown> };
	const vscodeStub = {
		l10n: { t: (text: string) => text },
	};
	const agentToolsStub = {
		findAgentTool: (name: string) => ({
			spec: { name, description: "", parameters: {} },
			requiresApproval: false,
			execute: async () => ({ ok: true, content: `${name} result` }),
		}),
		getAgentToolSpecs: () => [],
		resolveSafeUri: async () => ({ ok: true, relPath: "src/test.ts" }),
	};
	const customRequire = (id: string): unknown => {
		if (id === "vscode") return vscodeStub;
		if (id === "fs") return fs;
		if (id === "./agentTools") return agentToolsStub;
		if (id === "./agentRunnerPure") return agentRunnerPureModule;
		if (id === "../config/limits") return limitsModule;
		if (id === "../utils/paths") return { stripRelativePrefix, toPosixPath };
		if (id === "../utils/chatContextPure") {
			return {
				normalizeWorkspaceSubpath: (value: unknown) =>
					typeof value === "string"
						? toPosixPath(value)
								.replace(/^\.\/+/, "")
								.replace(/\/+/g, "/")
								.replace(/^\/+|\/+$/g, "")
						: undefined,
			};
		}
		throw new Error(`Unexpected VM require: ${id}`);
	};
	vm.runInNewContext(source, {
		module,
		exports: module.exports,
		require: customRequire,
		console,
		DOMException,
	});
	return module.exports.runAgent as (options: Record<string, unknown>) => Promise<{
		answer: string;
		transcript: unknown[];
	}>;
}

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

test("decideNextStep covers iteration and tool-call transitions", () => {
	const cases = [
		{ callsRemaining: 10, iteration: 1, iterationLimit: 10, used: false, expected: "continue" },
		{
			callsRemaining: 0,
			iteration: 1,
			iterationLimit: 10,
			used: false,
			expected: "escalate_tool_calls",
		},
		{
			callsRemaining: 10,
			iteration: 10,
			iterationLimit: 10,
			used: false,
			expected: "escalate_iterations",
		},
		{
			callsRemaining: 0,
			iteration: 10,
			iterationLimit: 10,
			used: false,
			expected: "escalate_tool_calls",
		},
		{
			callsRemaining: 10,
			iteration: 10,
			iterationLimit: 10,
			used: true,
			expected: "stop_for_summary",
		},
		{
			callsRemaining: 0,
			iteration: 10,
			iterationLimit: 64,
			used: true,
			expected: "stop_for_summary",
		},
		{
			callsRemaining: 10,
			iteration: 64,
			iterationLimit: 64,
			used: false,
			expected: "stop_for_summary",
		},
	] as const;

	for (const entry of cases) {
		assert.equal(
			decideNextStep({
				callsRemaining: entry.callsRemaining,
				iteration: entry.iteration,
				iterationLimit: entry.iterationLimit,
				maxIterationsCap: 64,
				limitEscalationUsed: entry.used,
			}),
			entry.expected,
		);
	}
});

test("runAgent exits through one tool-free final request when calls reach zero", async () => {
	const runAgent = loadRunAgentForTest();
	const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-budget-test-"));
	let chatCalls = 0;
	let approvalCalls = 0;
	const logs: string[] = [];
	const service = {
		chatWithTools: async (_messages: unknown[], options: { toolChoice?: "auto" | "none" }) => {
			chatCalls += 1;
			if (options.toolChoice === "none") {
				return { content: "Final answer", toolCalls: [], finishReason: "stop" };
			}
			return {
				content: "",
				toolCalls: Array.from({ length: 32 }, (_, index) => ({
					id: `read-${index}`,
					type: "function",
					function: {
						name: "read_file",
						arguments: JSON.stringify({ path: `src/file-${index}.ts` }),
					},
				})),
				finishReason: "tool_calls",
			};
		},
	};

	try {
		const result = await runAgent({
			service,
			systemPrompt: "Test",
			initialUserContent: "Run",
			history: [],
			workspaceFolder: { uri: { fsPath: workspacePath } },
			gitIgnoreRules: [],
			diffPreview: {},
			pendingEdits: {},
			signal: new AbortController().signal,
			maxIterations: 15,
			maxTokens: 4_000,
			maxContextChars: 30_000,
			maxReadChars: 100_000,
			initialContextPaths: [],
			log: (message: string) => logs.push(message),
			onEvent: () => undefined,
			requestApproval: async () => {
				approvalCalls += 1;
				return "deny";
			},
			requestPathApproval: async () => true,
		});

		assert.equal(result.answer, "Final answer");
		assert.equal(chatCalls, 2);
		assert.equal(approvalCalls, 1);
		assert.equal(
			logs.some((message) => message.startsWith("[agent] tool-call budget exhausted (remaining=")),
			true,
		);
	} finally {
		fs.rmSync(workspacePath, { recursive: true, force: true });
	}
});

test("runAgent accumulates usage across every model call of the run", async () => {
	const runAgent = loadRunAgentForTest();
	const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-test-"));
	let chatCalls = 0;
	const toolCallUsage = { promptTokens: 10, completionTokens: 1, totalTokens: 11 };
	const answerUsage = { promptTokens: 7, completionTokens: 3, totalTokens: 10 };
	const service = {
		chatWithTools: async (_messages: unknown[], options: { toolChoice?: "auto" | "none" }) => {
			chatCalls += 1;
			if (options.toolChoice === "auto" && chatCalls === 1) {
				return {
					content: "",
					toolCalls: [
						{
							id: "read-1",
							type: "function",
							function: { name: "read_file", arguments: JSON.stringify({ path: "src/a.ts" }) },
						},
					],
					finishReason: "tool_calls",
					usage: toolCallUsage,
				};
			}
			return {
				content: "Final answer",
				toolCalls: [],
				finishReason: "stop",
				usage: answerUsage,
			};
		},
	};

	try {
		const result = (await runAgent({
			service,
			systemPrompt: "Test",
			initialUserContent: "Run",
			history: [],
			workspaceFolder: { uri: { fsPath: workspacePath } },
			gitIgnoreRules: [],
			diffPreview: {},
			pendingEdits: {},
			signal: new AbortController().signal,
			maxIterations: 3,
			maxTokens: 4_000,
			maxContextChars: 30_000,
			maxReadChars: 100_000,
			initialContextPaths: [],
			log: () => undefined,
			onEvent: () => undefined,
			requestApproval: async () => "allow",
			requestPathApproval: async () => true,
		})) as {
			answer: string;
			usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
		};

		assert.equal(result.answer, "Final answer");
		assert.equal(chatCalls, 2);
		// Both model calls of the run must be accumulated: 10 + 7, 1 + 3, 11 + 10.
		assert.equal(result.usage?.promptTokens, 17);
		assert.equal(result.usage?.completionTokens, 4);
		assert.equal(result.usage?.totalTokens, 21);
	} finally {
		fs.rmSync(workspacePath, { recursive: true, force: true });
	}
});

test("runAgent keeps the partial answer and bills it when finish_reason is length without tool calls", async () => {
	const runAgent = loadRunAgentForTest();
	const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-length-test-"));
	let chatCalls = 0;
	let approvalCalls = 0;
	const truncatedUsage = { promptTokens: 100, completionTokens: 2_000, totalTokens: 2_100 };
	const finalUsage = { promptTokens: 50, completionTokens: 40, totalTokens: 90 };
	const service = {
		chatWithTools: async () => {
			chatCalls += 1;
			if (chatCalls === 1) {
				// Truncated answer: the text must survive, and the usage must be billed.
				return {
					content: "Partial answer",
					toolCalls: [],
					finishReason: "length",
					usage: truncatedUsage,
				};
			}
			return {
				content: "and the rest of it.",
				toolCalls: [],
				finishReason: "stop",
				usage: finalUsage,
			};
		},
	};

	try {
		const result = (await runAgent({
			service,
			systemPrompt: "Test",
			initialUserContent: "Run",
			history: [],
			workspaceFolder: { uri: { fsPath: workspacePath } },
			gitIgnoreRules: [],
			diffPreview: {},
			pendingEdits: {},
			signal: new AbortController().signal,
			maxIterations: 5,
			maxTokens: 4_000,
			maxContextChars: 30_000,
			maxReadChars: 100_000,
			initialContextPaths: [],
			log: () => undefined,
			onEvent: () => undefined,
			requestApproval: async () => {
				approvalCalls += 1;
				return "allow";
			},
			requestPathApproval: async () => true,
		})) as {
			answer: string;
			usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
		};

		// The truncated text is not dropped: it is kept as a prefix of the answer.
		assert.equal(result.answer.includes("Partial answer"), true);
		assert.equal(result.answer.includes("and the rest of it."), true);
		assert.equal(chatCalls, 2);
		// One token-budget retry is offered, and the truncated call is billed.
		assert.equal(approvalCalls, 1);
		assert.equal(result.usage?.completionTokens, 2_040);
		assert.equal(result.usage?.totalTokens, 2_190);
	} finally {
		fs.rmSync(workspacePath, { recursive: true, force: true });
	}
});

test("runAgent returns the truncated answer instead of throwing when the token retry is denied", async () => {
	const runAgent = loadRunAgentForTest();
	const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-length-deny-test-"));
	let chatCalls = 0;
	const usage = { promptTokens: 10, completionTokens: 2_000, totalTokens: 2_010 };
	const service = {
		chatWithTools: async () => {
			chatCalls += 1;
			return { content: "Truncated only", toolCalls: [], finishReason: "length", usage };
		},
	};

	try {
		const result = (await runAgent({
			service,
			systemPrompt: "Test",
			initialUserContent: "Run",
			history: [],
			workspaceFolder: { uri: { fsPath: workspacePath } },
			gitIgnoreRules: [],
			diffPreview: {},
			pendingEdits: {},
			signal: new AbortController().signal,
			maxIterations: 5,
			maxTokens: 4_000,
			maxContextChars: 30_000,
			maxReadChars: 100_000,
			initialContextPaths: [],
			log: () => undefined,
			onEvent: () => undefined,
			requestApproval: async () => "deny",
			requestPathApproval: async () => true,
		})) as {
			answer: string;
			usage?: { totalTokens?: number };
		};

		assert.equal(result.answer.includes("Truncated only"), true);
		assert.equal(chatCalls, 1);
		assert.equal(result.usage?.totalTokens, 2_010);
	} finally {
		fs.rmSync(workspacePath, { recursive: true, force: true });
	}
});

test("runAgent at the 64 iteration cap exits after 32 tool calls without approval", async () => {
	const runAgent = loadRunAgentForTest();
	const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cap-test-"));
	let chatCalls = 0;
	let approvalCalls = 0;
	const logs: string[] = [];
	const service = {
		chatWithTools: async (_messages: unknown[], options: { toolChoice?: "auto" | "none" }) => {
			chatCalls += 1;
			if (options.toolChoice === "none") {
				return { content: "Final at cap", toolCalls: [], finishReason: "stop" };
			}
			return {
				content: "",
				toolCalls: Array.from({ length: 32 }, (_, index) => ({
					id: `read-${index}`,
					type: "function",
					function: {
						name: "read_file",
						arguments: JSON.stringify({ path: `src/file-${index}.ts` }),
					},
				})),
				finishReason: "tool_calls",
			};
		},
	};

	try {
		const result = await runAgent({
			service,
			systemPrompt: "Test",
			initialUserContent: "Run",
			history: [],
			workspaceFolder: { uri: { fsPath: workspacePath } },
			gitIgnoreRules: [],
			diffPreview: {},
			pendingEdits: {},
			signal: new AbortController().signal,
			maxIterations: 64,
			maxTokens: 4_000,
			maxContextChars: 30_000,
			maxReadChars: 100_000,
			initialContextPaths: [],
			log: (message: string) => logs.push(message),
			onEvent: () => undefined,
			requestApproval: async () => {
				approvalCalls += 1;
				return "deny";
			},
			requestPathApproval: async () => true,
		});

		assert.equal(result.answer, "Final at cap");
		assert.equal(chatCalls, 2);
		assert.equal(approvalCalls, 0);
		assert.equal(
			logs.some(
				(message) =>
					message.includes("tool-call budget exhausted") &&
					message.includes("remaining=0") &&
					message.includes("iter=1/64"),
			),
			true,
		);
	} finally {
		fs.rmSync(workspacePath, { recursive: true, force: true });
	}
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
	// `maskSecrets` rewrites every mask to the shared marker, so logs and file
	// contents expose the same placeholder.
	assert.ok(invalidSearch.includes(`//${MASKED_SECRET_MARKER}@github.com`));
});

test("expectedEditPath normalizes line ranges and ignores invalid args", () => {
	assert.equal(expectedEditPath({ path: "src/a.ts:10-20" }), "src/a.ts");
	assert.equal(expectedEditPath({ path: "  ./src/a.ts:12  " }), "src/a.ts");
	assert.equal(expectedEditPath({ path: "src/a.ts" }), "src/a.ts");
	assert.equal(expectedEditPath({}), undefined);
	assert.equal(expectedEditPath({ path: 42 }), undefined);
});

test("expected edits are tracked as a time window, not a stack flag", () => {
	const edits = new Map<string, number>();
	const now = 1_000;

	registerExpectedEdit(edits, "src/a.ts", now);
	// Late change events of the agent's own edit must still be swallowed.
	assert.equal(isExpectedEdit(edits, "src/a.ts", now + 10), true);
	assert.equal(isExpectedEdit(edits, "src/a.ts", now + EXPECTED_EDIT_WINDOW_MS), true);
	// Another file is always a user change.
	assert.equal(isExpectedEdit(edits, "src/b.ts", now + 10), false);
	// After the window a change is a user change again and the entry is dropped.
	assert.equal(isExpectedEdit(edits, "src/a.ts", now + EXPECTED_EDIT_WINDOW_MS + 1), false);
	assert.equal(edits.size, 0);
});

test("dropExpectedEdit and pruneExpectedEdits keep the map clean", () => {
	const edits = new Map<string, number>();

	// A denied or failed edit closes its window immediately.
	registerExpectedEdit(edits, "src/a.ts", 1_000);
	dropExpectedEdit(edits, "src/a.ts");
	assert.equal(isExpectedEdit(edits, "src/a.ts", 1_001), false);
	assert.equal(edits.size, 0);

	// Missing paths are ignored instead of crashing the tool loop.
	registerExpectedEdit(edits, undefined, 1_000);
	dropExpectedEdit(edits, undefined);
	assert.equal(edits.size, 0);

	// Only expired windows are pruned, live ones survive.
	registerExpectedEdit(edits, "src/old.ts", 0);
	registerExpectedEdit(edits, "src/new.ts", 5_000);
	pruneExpectedEdits(edits, EXPECTED_EDIT_WINDOW_MS + 1);
	assert.deepEqual([...edits.keys()], ["src/new.ts"]);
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
