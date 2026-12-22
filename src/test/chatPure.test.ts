import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	buildSmartSessionTitle,
	calculateRequestCostRoubles,
	formatChatMarkdown,
	formatRoubles,
	normalizeChatRules,
	parseSlashCommand,
	splitThinkTags,
	estimateTextTokens,
	truncateTextByTokens,
	migrateLegacyContextTokens,
	normalizeAgentIterations,
	formatReviewSourceSummary,
	formatReviewAnalysisInstruction,
	extractCodeFromAnswer,
	normalizeApiBaseUrl,
} from "../utils/chatPure";
import {
	isIgnoredByGitIgnore,
	isSensitiveContextPath,
	parseGitIgnoreRules,
	maskGitCredentials,
} from "../utils/contextSecurity";
import { classifyPath } from "../utils/pathPolicy";
import { countLineChanges } from "../agent/pendingEditsPure";
import {
	appendAnswerChunk,
	joinAnswerSections,
	limitAgentMessages,
	markTruncatedAnswer,
	normalizeRecentAgentHistory,
	budgetIncreaseThreshold,
	canRequestAgentBudgetIncrease,
	normalizeBudgetIncreaseArgs,
	shouldRetryFinalWithoutTools,
	shouldOfferLimitEscalation,
	toToolFailure,
} from "../services/agentRunnerPure";

test("markTruncatedAnswer adds a consistent localized marker", () => {
	assert.equal(
		markTruncatedAnswer("Answer", "Ответ обрезан из-за лимита токенов."),
		"Answer\n\n*[Ответ обрезан из-за лимита токенов.]*",
	);
	assert.equal(markTruncatedAnswer(" \n ", "Marker"), "");
	assert.equal(markTruncatedAnswer("Answer  ", "Marker"), "Answer\n\n*[Marker]*");
});

test("l10n bundles contain every vscode l10n key", () => {
	const collectFiles = (directory: string): string[] =>
		readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
			entry.isDirectory()
				? collectFiles(join(directory, entry.name))
				: entry.name.endsWith(".ts")
					? [join(directory, entry.name)]
					: [],
		);

	const keys = new Set<string>();
	for (const file of collectFiles("src")) {
		const source = readFileSync(file, "utf8");
		for (const match of source.matchAll(/vscode\.l10n\.t\(\s*"((?:[^"\\]|\\.)*)"/g)) {
			const raw = match[1];
			keys.add(JSON.parse(`"${raw}"`) as string);
		}
	}

	for (const bundlePath of ["l10n/bundle.l10n.json", "l10n/bundle.l10n.ru.json"]) {
		const bundle = JSON.parse(readFileSync(bundlePath, "utf8")) as Record<string, string>;
		const missing = [...keys].filter((key) => !(key in bundle)).sort();
		assert.deepEqual(missing, [], `${bundlePath} is missing l10n keys`);
	}
});

test("answer chunk and section joins preserve continuation boundaries", () => {
	assert.equal(
		appendAnswerChunk("call `combineAnswerPart", "s(prefix, suffix)` here"),
		"call `combineAnswerParts(prefix, suffix)` here",
	);
	assert.equal(appendAnswerChunk("foo", " bar"), "foo bar");
	assert.equal(joinAnswerSections("First answer", "Second answer"), "First answer\nSecond answer");
});

test("normalizeRecentAgentHistory keeps a valid user-led role sequence", () => {
	const history = normalizeRecentAgentHistory([
		{ role: "assistant", content: "old answer" },
		{ role: "user", content: "question 1" },
		{ role: "user", content: "question 2" },
		{ role: "assistant", content: "answer" },
	]);

	assert.deepEqual(history, [
		{ role: "user", content: "question 1\n\nquestion 2" },
		{ role: "assistant", content: "answer" },
	]);
});

test("limitAgentMessages removes assistant and tool pairs atomically", () => {
	const messages = [
		{ role: "system" as const, content: "SYSTEM" },
		{
			role: "assistant" as const,
			content: null,
			tool_calls: [
				{
					id: "call-1",
					type: "function" as const,
					function: { name: "read_file", arguments: "{}" },
				},
			],
		},
		{ role: "tool" as const, content: "tool result", tool_call_id: "call-1" },
		{ role: "user" as const, content: "Question" },
	];

	limitAgentMessages(messages, 1);

	assert.equal(
		messages.some((message) => message.role === "tool"),
		false,
	);
	assert.equal(
		messages.some(
			(message) =>
				message.role === "assistant" && (message as { tool_calls?: unknown[] }).tool_calls?.length,
		),
		false,
	);
});

test("limitAgentMessages removes old assistant and tool pairs before other messages", () => {
	const messages = [
		{ role: "system" as const, content: "SYSTEM" },
		{
			role: "assistant" as const,
			content: "Calling a tool",
			tool_calls: [
				{
					id: "call-1",
					type: "function" as const,
					function: { name: "read_file", arguments: "{}" },
				},
			],
		},
		{ role: "tool" as const, content: "x".repeat(100), tool_call_id: "call-1" },
		{ role: "user" as const, content: "Question" },
	];

	const trimmed = limitAgentMessages(messages, 20);
	assert.equal(trimmed, false);

	assert.equal(
		messages.some((message) => message.role === "assistant"),
		false,
	);
	assert.equal(
		messages.some((message) => message.role === "tool"),
		false,
	);
	assert.deepEqual(messages, [
		{ role: "system", content: "SYSTEM" },
		{ role: "user", content: "Question" },
	]);
});

test("limitAgentMessages truncates only the initial user message tail after pair removal", () => {
	const messages = [
		{ role: "system" as const, content: "SYSTEM" },
		{ role: "user" as const, content: "0123456789" },
	];

	const trimmed = limitAgentMessages(messages, 12);
	assert.equal(trimmed, true);

	assert.equal(messages[0].content, "SYSTEM");
	assert.equal(messages[1].content, "012345");
});

test("limitAgentMessages keeps a non-empty user marker when no budget remains", () => {
	const messages = [
		{ role: "system" as const, content: "S" },
		{ role: "user" as const, content: "0123456789" },
	];

	const trimmed = limitAgentMessages(messages, 1);
	assert.equal(trimmed, true);

	assert.equal(messages[0].content, "S");
	assert.equal(messages[1].content, "[…context truncated]");
	assert.notEqual(messages[1].content, "");
});

test("limitAgentMessages removes old history before truncating the current question", () => {
	const messages = [
		{ role: "system" as const, content: "SYSTEM" },
		{ role: "user" as const, content: "old question" },
		{ role: "assistant" as const, content: "old answer" },
		{ role: "user" as const, content: "current question" },
	];

	const trimmed = limitAgentMessages(messages, 30);

	assert.equal(trimmed, false);
	assert.deepEqual(messages, [
		{ role: "system", content: "SYSTEM" },
		{ role: "user", content: "current question" },
	]);
});

test("formatReviewSourceSummary lists files and line counts", () => {
	assert.deepEqual(
		formatReviewSourceSummary(
			[
				{
					filePath: "src/chat/chatView.ts",
					lineCount: 1295,
					originalLineCount: 1295,
					characterCount: 38000,
					estimatedTokens: 11000,
					truncated: false,
					kind: "file",
				},
				{
					filePath: "src/utils/chatPure.ts",
					lineCount: 304,
					originalLineCount: 304,
					characterCount: 9000,
					estimatedTokens: 2600,
					truncated: false,
					kind: "file",
				},
			],
			"ru",
		),
		"Оценённый контекст (полный):\n- src/chat/chatView.ts — файл целиком, 1295 строк, 38000 символов, ~11000 токенов\n- src/utils/chatPure.ts — файл целиком, 304 строк, 9000 символов, ~2600 токенов",
	);
	assert.equal(formatReviewSourceSummary([], "en"), "Evaluated context: no code found.");
	assert.equal(
		formatReviewSourceSummary(
			[
				{
					filePath: "src/large.ts",
					lineCount: 100,
					originalLineCount: 500,
					characterCount: 4000,
					estimatedTokens: 1000,
					truncated: true,
					kind: "file",
				},
			],
			"ru",
		).startsWith("Оценённый контекст (частично усечён):"),
		true,
	);
});

test("formatReviewAnalysisInstruction requires the agent to state analyzed files first", () => {
	const instruction = formatReviewAnalysisInstruction(
		[
			{
				filePath: "chat.html",
				lineCount: 100,
				originalLineCount: 100,
				characterCount: 1230,
				estimatedTokens: 400,
				truncated: false,
				kind: "file",
			},
			{
				filePath: "chat.css",
				lineCount: 200,
				originalLineCount: 200,
				characterCount: 3450,
				estimatedTokens: 900,
				truncated: false,
				kind: "file",
			},
		],
		"ru",
	);
	assert.equal(instruction.includes("Начни ответ с одной строки"), true);
	assert.equal(instruction.includes("chat.html"), true);
	assert.equal(instruction.includes("chat.css"), true);
	assert.equal(instruction.includes("1230"), true);
	assert.equal(instruction.includes("3450"), true);
});

test("context security rejects secret filenames", () => {
	assert.equal(isSensitiveContextPath(".env"), true);
	assert.equal(isSensitiveContextPath(".env.local"), true);
	assert.equal(isSensitiveContextPath("secrets.json"), true);
	assert.equal(isSensitiveContextPath("config/.env.production"), true);
	assert.equal(isSensitiveContextPath("keys/id_rsa"), true);
	assert.equal(isSensitiveContextPath("certs/server.pem"), true);
	assert.equal(isSensitiveContextPath("src/index.ts"), false);
});

test("path policy denies git metadata for reads and writes", () => {
	assert.equal(classifyPath(".git/config", "read"), "deny");
	assert.equal(classifyPath(".git", "read"), "deny");
	assert.equal(classifyPath("project/.git/config", "write"), "deny");
	assert.equal(classifyPath(".hg/data", "read"), "deny");
	assert.equal(classifyPath(".svn/entries", "read"), "deny");
});

test("path policy requires confirmation for protected writes", () => {
	assert.equal(classifyPath(".vscode/tasks.json", "write"), "confirm");
	assert.equal(classifyPath(".github/workflows/ci.yml", "write"), "confirm");
	assert.equal(classifyPath("package.json", "write"), "confirm");
	assert.equal(classifyPath("package-lock.json", "write"), "confirm");
	assert.equal(classifyPath("scripts/deploy.sh", "write"), "confirm");
	assert.equal(classifyPath("Dockerfile.prod", "write"), "confirm");
});

test("path policy keeps protected reads and normal writes separate", () => {
	assert.equal(classifyPath(".vscode/settings.json", "read"), "allow");
	assert.equal(classifyPath("README.md", "write"), "allow");
	assert.equal(classifyPath("src/index.ts", "read"), "allow");
});

test("path policy normalizes case and Windows path tricks", () => {
	assert.equal(classifyPath(".GIT/config", "read"), "deny");
	assert.equal(classifyPath(".Vscode/tasks.json", "write"), "confirm");
	assert.equal(classifyPath(".git./config", "read"), "deny");
	assert.equal(classifyPath(".git /config", "read"), "deny");
	assert.equal(classifyPath("folder\\\\.GITHUB\\\\workflow.yml", "write"), "confirm");
});

test("context credential mask replaces git remote passwords and tokens", () => {
	assert.equal(
		maskGitCredentials("url=https://user:secret-token@example.com/org/repo.git"),
		"url=https://***@example.com/org/repo.git",
	);
	assert.equal(
		maskGitCredentials("url=https://ghp_1234567890abcdef@example.com/org/repo.git"),
		"url=https://***@example.com/org/repo.git",
	);
	assert.equal(
		maskGitCredentials("url=https://oauth2:ghp_1234567890abcdef@example.com/org/repo.git"),
		"url=https://***@example.com/org/repo.git",
	);
	assert.equal(
		maskGitCredentials("url=https://git@example.com/org/repo.git"),
		"url=https://git@example.com/org/repo.git",
	);
	assert.equal(
		maskGitCredentials("url=https://user@example.com/org/repo.git"),
		"url=https://user@example.com/org/repo.git",
	);
	assert.equal(
		maskGitCredentials("url=https://example.com/org/repo.git"),
		"url=https://example.com/org/repo.git",
	);
});

test("path policy recalculates protected targets for symlink-relative paths", () => {
	assert.equal(classifyPath(".git/config", "read"), "deny");
	assert.equal(classifyPath(".vscode/tasks.json", "write"), "confirm");
	assert.equal(classifyPath("package.json", "write"), "confirm");
	assert.equal(classifyPath("docs/config", "read"), "allow");
});

test("approved edits use direct filesystem save instead of a dirty buffer", () => {
	const source = readFileSync("src/services/agentTools.ts", "utf8");
	assert.match(source, /workspace\.fs\.writeFile\(resolvedUri/);
	assert.doesNotMatch(source.slice(source.indexOf("if (shouldConfirm)")), /showTextDocument/);
});

test("approved edits reject open dirty documents before direct write", () => {
	const source = readFileSync("src/services/agentTools.ts", "utf8");
	assert.match(source, /workspace\.textDocuments\.find/);
	assert.match(source, /openDocumentBeforeApproval\?\.isDirty/);
	assert.match(source, /Please save it before applying edits/);
	assert.match(source, /currentDocument\.isDirty/);
	assert.match(source, /currentDocument\.getText\(\) !== fullText/);
	assert.match(source, /File changed while waiting for approval/);
	assert.match(source, /Disk changes were reverted/);
	assert.match(source, /Disk changes were reverted, but the open editor buffer/);
	assert.match(source, /Saved to disk, but the editor buffer could not be saved automatically/);
});

test("dirty pending edits show Keep or Revert instead of retry guidance", () => {
	const toolsSource = readFileSync("src/services/agentTools.ts", "utf8");
	const runnerSource = readFileSync("src/services/agentRunner.ts", "utf8");
	const chatSource = readFileSync("src/ui/chat/chatView.ts", "utf8");
	assert.match(
		toolsSource,
		/reason: "dirty_pending"[\s\S]*?Saved to disk, but the editor buffer could not be saved automatically/,
	);
	assert.match(
		toolsSource,
		/reason: "dirty",[\r\n\s]+content:[\r\n\s]+"File changed while waiting for approval/,
	);
	assert.match(runnerSource, /statusKind: toolResult\.reason === "dirty_pending" \? "pending" : "blocked"/);
	assert.match(chatSource, /Edit saved; confirm Keep or Revert in the panel/);
});

test("agent runner converts tool exceptions into tool failures", () => {
	const source = readFileSync("src/services/agentRunner.ts", "utf8");
	const executeIndex = source.indexOf("toolResult = await tool.execute(");
	assert.ok(executeIndex > -1);
	const tryIndex = source.lastIndexOf("try {", executeIndex);
	const catchIndex = source.indexOf("} catch (error)", executeIndex);
	const failureIndex = source.indexOf("toolResult = toToolFailure(error)", executeIndex);
	assert.ok(tryIndex > -1);
	assert.ok(catchIndex > executeIndex);
	assert.ok(failureIndex > catchIndex);
	assert.deepEqual(toToolFailure(new Error("https://ghp_1234567890abcdef@example.com failed")), {
		ok: false,
		content: "https://***@example.com failed",
	});
	assert.deepEqual(
		toToolFailure(Object.assign(new Error("Failed to save"), { reason: "dirty" })),
		{ ok: false, content: "Failed to save", reason: "dirty" },
	);
	assert.equal(toToolFailure(new Error("x".repeat(1_200))).content.length, 1_000);
});

test("path access failures have reason-specific public messages", () => {
	const source = readFileSync("src/services/agentTools.ts", "utf8");
	assert.match(source, /the path is outside the workspace/);
	assert.match(source, /this is a sensitive or ignored path/);
	assert.match(source, /this path is protected/);
	assert.match(source, /the path does not exist inside the workspace/);
});

test("revert saves directly after a successful workspace edit", () => {
	const source = readFileSync("src/agent/pendingEdits.ts", "utf8");
	assert.match(source, /if \(!applied\)/);
	assert.match(source, /return await document\.save\(\)/);
	assert.match(source, /document\.isDirty/);
});

test("applyWithTracking rejects dirty buffers and saves successful edits", () => {
	const source = readFileSync("src/agent/pendingEdits.ts", "utf8");
	assert.match(source, /if \(document\.isDirty\)/);
	assert.match(source, /reason: "dirty"/);
	assert.match(source, /const saved = await document\.save\(\)/);
	assert.match(source, /if \(!saved\)/);
});

test("countLineChanges trims unchanged boundaries and counts LCS changes", () => {
	assert.deepEqual(
		countLineChanges("header\nold\nmiddle\nfooter", "header\nnew\nmiddle\nextra\nfooter"),
		{ addedLines: 2, removedLines: 1 },
	);
	assert.deepEqual(countLineChanges("", "line"), { addedLines: 1, removedLines: 0 });
	assert.deepEqual(countLineChanges("line", ""), { addedLines: 0, removedLines: 1 });
});

test("gitignore rules support negation and nested directories", () => {
	const rules = parseGitIgnoreRules("dist/\n*.log\n!important.log", "");
	assert.equal(isIgnoredByGitIgnore("dist/app.js", rules), true);
	assert.equal(isIgnoredByGitIgnore("logs/debug.log", rules), true);
	assert.equal(
		isIgnoredByGitIgnore("important.log", parseGitIgnoreRules("*.log\n!important.log", "")),
		false,
	);
});
import { CHAT_INPUT_LIMITS, parseChatWebviewMessage } from "../ui/chat/chatMessages";

test("parseChatWebviewMessage validates input lengths", () => {
	assert.deepEqual(
		parseChatWebviewMessage({
			type: "send",
			request: { question: "x".repeat(CHAT_INPUT_LIMITS.question), mode: "ask" },
		}),
		{ type: "send", request: { question: "x".repeat(CHAT_INPUT_LIMITS.question), mode: "ask" } },
	);
	assert.deepEqual(
		parseChatWebviewMessage({
			type: "send",
			request: { question: "Проверь код", mode: "agent" },
		}),
		{ type: "send", request: { question: "Проверь код", mode: "agent" } },
	);
	assert.deepEqual(
		parseChatWebviewMessage({
			type: "send",
			request: { question: "Проверь код", mode: "invalid" },
		}),
		{ type: "send", request: { question: "Проверь код", mode: "ask" } },
	);
	assert.equal(
		parseChatWebviewMessage({
			type: "send",
			request: { question: "x".repeat(CHAT_INPUT_LIMITS.question + 1) },
		}),
		undefined,
	);
	assert.equal(
		parseChatWebviewMessage({ type: "insert", text: "x".repeat(CHAT_INPUT_LIMITS.text + 1) }),
		undefined,
	);
	assert.equal(
		parseChatWebviewMessage({
			type: "searchSessions",
			query: "x".repeat(CHAT_INPUT_LIMITS.query + 1),
		}),
		undefined,
	);
	assert.equal(
		parseChatWebviewMessage({
			type: "switchModel",
			code: "x".repeat(CHAT_INPUT_LIMITS.modelCode + 1),
		}),
		undefined,
	);
	assert.equal(
		parseChatWebviewMessage({ type: "switchSession", id: "x".repeat(CHAT_INPUT_LIMITS.id + 1) }),
		undefined,
	);
});

test("parseChatWebviewMessage validates attachment kind", () => {
	assert.deepEqual(parseChatWebviewMessage({ type: "pickAttachment", kind: "file" }), {
		type: "pickAttachment",
		kind: "file",
	});
	assert.equal(parseChatWebviewMessage({ type: "pickAttachment", kind: "other" }), undefined);
});

test("parseChatWebviewMessage validates apply diff target paths", () => {
	assert.deepEqual(
		parseChatWebviewMessage({
			type: "applyDiff",
			text: "const fixed = true;",
			path: "src/bub.js",
		}),
		{
			type: "applyDiff",
			text: "const fixed = true;",
			path: "src/bub.js",
		},
	);
	assert.deepEqual(
		parseChatWebviewMessage({
			type: "applyDiff",
			text: "const fixed = true;",
		}),
		{
			type: "applyDiff",
			text: "const fixed = true;",
		},
	);
	assert.equal(
		parseChatWebviewMessage({
			type: "applyDiff",
			text: "fixed",
			path: "x".repeat(CHAT_INPUT_LIMITS.id + 1),
		}),
		undefined,
	);
});

test("parseChatWebviewMessage accepts direct limit-setting actions", () => {
	assert.deepEqual(parseChatWebviewMessage({ type: "setMaxResponseLength" }), {
		type: "setMaxResponseLength",
	});
	assert.deepEqual(parseChatWebviewMessage({ type: "setMaxContextLength" }), {
		type: "setMaxContextLength",
	});
	assert.deepEqual(parseChatWebviewMessage({ type: "setMaxAgentIterations", scope: "default" }), {
		type: "setMaxAgentIterations",
		scope: "default",
	});
	assert.deepEqual(parseChatWebviewMessage({ type: "setMaxAgentIterations", scope: "session" }), {
		type: "setMaxAgentIterations",
		scope: "session",
	});
	assert.equal(
		parseChatWebviewMessage({ type: "setMaxAgentIterations", scope: "invalid" }),
		undefined,
	);
});

test("parseChatWebviewMessage validates tool permission responses", () => {
	assert.deepEqual(
		parseChatWebviewMessage({
			type: "toolPermissionResponse",
			requestId: "read_file:src/app.ts",
			decision: "allow_all",
		}),
		{
			type: "toolPermissionResponse",
			requestId: "read_file:src/app.ts",
			decision: "allow_all",
		},
	);
	assert.equal(
		parseChatWebviewMessage({
			type: "toolPermissionResponse",
			requestId: "read_file:src/app.ts",
			decision: "maybe",
		}),
		undefined,
	);
});

test("parseChatWebviewMessage validates reasoning effort", () => {
	assert.deepEqual(parseChatWebviewMessage({ type: "switchReasoningEffort", effort: "high" }), {
		type: "switchReasoningEffort",
		effort: "high",
	});
	assert.equal(
		parseChatWebviewMessage({ type: "switchReasoningEffort", effort: "extreme" }),
		undefined,
	);
});

test("chat HTML attributes and configuration states carry reasoning effort directly", () => {
	const builderSource = readFileSync("src/ui/chat/chatHtmlBuilder.ts", "utf8");
	const viewSource = readFileSync("src/ui/chat/chatView.ts", "utf8");

	assert.match(builderSource, /escapeAttribute\(chat\.activeModel\)/);
	assert.match(builderSource, /escapeAttribute\(chat\.reasoningEffort\)/);
	assert.match(
		viewSource,
		/type:\s*"hydrate"[\s\S]*reasoningEffort:\s*getReasoningEffort\(this\.context\)/,
	);
	assert.match(
		viewSource,
		/type:\s*"configurationUpdated"[\s\S]*reasoningEffort:\s*configuration\.reasoningEffort/,
	);
});

test("splitThinkTags separates complete and unfinished think blocks", () => {
	assert.deepEqual(splitThinkTags("Before <think>reasoning</think>answer"), {
		answer: "Before answer",
		reasoning: "reasoning",
	});
	assert.deepEqual(splitThinkTags("Before <thi"), {
		answer: "Before <thi",
		reasoning: "",
	});
	assert.deepEqual(splitThinkTags("Before <think>unfinished reasoning"), {
		answer: "Before ",
		reasoning: "unfinished reasoning",
	});
	assert.deepEqual(splitThinkTags("Before <think>reasoning</thi"), {
		answer: "Before ",
		reasoning: "reasoning</thi",
	});
	assert.deepEqual(splitThinkTags("hello<thi"), {
		answer: "hello<thi",
		reasoning: "",
	});
});

test("splitThinkTags separates analysis and final channel markers", () => {
	assert.deepEqual(
		splitThinkTags(
			"<|channel|>analysis<|message|>We need to inspect this.<|end_of_sentence|><|channel|>final<|message|>Final answer",
		),
		{
			answer: "Final answer",
			reasoning: "We need to inspect this.",
		},
	);
	assert.deepEqual(splitThinkTags("<analysis>reasoning</analysis>answer"), {
		answer: "answer",
		reasoning: "reasoning",
	});
	assert.deepEqual(splitThinkTags('<meta>{"model":"test"}</meta>answer'), {
		answer: "answer",
		reasoning: "",
	});
});

test("parseSlashCommand parses command and argument", () => {
	assert.deepEqual(parseSlashCommand("/FIX  selected code"), {
		command: "fix",
		argument: "selected code",
	});
	assert.equal(parseSlashCommand("ordinary question"), undefined);
	assert.equal(parseSlashCommand("//cmd"), undefined);
	assert.equal(parseSlashCommand("/"), undefined);
	assert.deepEqual(parseSlashCommand("/fix\nline one\nline two"), {
		command: "fix",
		argument: "line one\nline two",
	});
	assert.deepEqual(parseSlashCommand("/исправить selected code"), {
		command: "исправить",
		argument: "selected code",
	});
});

test("buildSmartSessionTitle combines commands, questions, files and selections", () => {
	assert.equal(buildSmartSessionTitle("/review", "src/chat/chatView.ts"), "Review · chatView.ts");
	assert.equal(
		buildSmartSessionTitle("/review", "src/chat/chatView.ts", 120, 180, true),
		"Review · chatView.ts:120-180",
	);
	assert.equal(
		buildSmartSessionTitle("почему падает?", "begetAi.ts"),
		"begetAi.ts · почему падает?",
	);
	assert.equal(
		buildSmartSessionTitle("/fix исправить ошибку", "C:\\src\\sessionStore.ts"),
		"Fix: исправить ошибку · sessionStore.ts",
	);
});

test("extractCodeFromAnswer extracts the first fenced code block", () => {
	assert.equal(
		extractCodeFromAnswer("Before\n```cpp\nint main() { return 0; }\n```\nAfter"),
		"int main() { return 0; }",
	);
	assert.equal(
		extractCodeFromAnswer("```objective-c\n@interface Example : NSObject\n@end\n```"),
		"@interface Example : NSObject\n@end",
	);
	assert.equal(extractCodeFromAnswer("  const fixed = true;  "), "const fixed = true;");
});

test("normalizeApiBaseUrl removes trailing slashes", () => {
	assert.equal(normalizeApiBaseUrl("https://api.example.com/v1"), "https://api.example.com/v1");
	assert.equal(normalizeApiBaseUrl("https://api.example.com/v1///"), "https://api.example.com/v1");
});

test("estimateTextTokens and truncateTextByTokens use token budgets", () => {
	assert.equal(estimateTextTokens("abcd"), 1);
	assert.equal(estimateTextTokens("ab cd"), 2);
	assert.equal(migrateLegacyContextTokens(70_000), 17_500);
	assert.equal(normalizeAgentIterations(-5), 1);
	assert.equal(normalizeAgentIterations(20), 20);
	assert.equal(normalizeAgentIterations(99), 32);
	assert.equal(normalizeAgentIterations("20"), 15);
	const text = "abcdefghijklmnopqrstuvwxyz";
	const truncated = truncateTextByTokens(text, 3);
	assert.ok(estimateTextTokens(truncated) <= 3);
	assert.ok(truncated.endsWith("[truncated]"));
	assert.equal(truncateTextByTokens("abc", 3), "abc");
});

test("normalizeChatRules trims, removes empties and duplicates", () => {
	assert.deepEqual(
		normalizeChatRules(["  Answer briefly ", "", "answer briefly", 42, "Use TypeScript"]),
		["Answer briefly", "Use TypeScript"],
	);
	assert.deepEqual(normalizeChatRules(["Cafe\u0301", "Café"]), ["Cafe\u0301"]);
});

test("canRequestAgentBudgetIncrease enforces the 70% threshold once", () => {
	const base = {
		iterationLimit: 10,
		manualBudgetIncreaseUsed: false,
		budgetIncreaseDenied: false,
		manualIncreaseBlocked: false,
	};
	assert.equal(budgetIncreaseThreshold(10), 7);
	assert.equal(budgetIncreaseThreshold(15), 11);
	assert.equal(budgetIncreaseThreshold(1), 1);
	assert.equal(budgetIncreaseThreshold(2), 1);
	assert.equal(budgetIncreaseThreshold(3), 2);
	assert.equal(canRequestAgentBudgetIncrease({ ...base, currentIteration: 6 }), false);
	assert.equal(canRequestAgentBudgetIncrease({ ...base, currentIteration: 7 }), true);
	assert.equal(
		canRequestAgentBudgetIncrease({ ...base, iterationLimit: 15, currentIteration: 10 }),
		false,
	);
	assert.equal(
		canRequestAgentBudgetIncrease({ ...base, iterationLimit: 15, currentIteration: 11 }),
		true,
	);
	assert.equal(
		canRequestAgentBudgetIncrease({ ...base, currentIteration: 9, manualBudgetIncreaseUsed: true }),
		false,
	);
	assert.equal(
		canRequestAgentBudgetIncrease({ ...base, currentIteration: 9, budgetIncreaseDenied: true }),
		false,
	);
	assert.equal(
		canRequestAgentBudgetIncrease({ ...base, currentIteration: 9, manualIncreaseBlocked: true }),
		false,
	);
	assert.equal(
		canRequestAgentBudgetIncrease({ ...base, iterationLimit: 1, currentIteration: 1 }),
		false,
	);
});

test("shouldRetryFinalWithoutTools only retries supported tool incompatibilities", () => {
	assert.equal(
		shouldRetryFinalWithoutTools("tool_choice is not supported", { aborted: false }),
		true,
	);
	assert.equal(shouldRetryFinalWithoutTools("invalid request body", { aborted: false }), false);
	assert.equal(
		shouldRetryFinalWithoutTools("tool_choice is not supported", { aborted: true }),
		false,
	);
	assert.equal(
		shouldRetryFinalWithoutTools("tools are unsupported", {
			aborted: false,
			isContextOverflow: true,
		}),
		false,
	);
	assert.equal(
		shouldRetryFinalWithoutTools(
			"The selected model does not support tool calling or rejected the agent request.",
			{ aborted: false },
		),
		true,
	);
});

test("shouldOfferLimitEscalation only allows one approved or un-denied hard-limit escalation", () => {
	assert.equal(
		shouldOfferLimitEscalation({
			limitEscalationUsed: false,
			budgetIncreaseDenied: false,
		}),
		true,
	);
	assert.equal(
		shouldOfferLimitEscalation({
			limitEscalationUsed: true,
			budgetIncreaseDenied: false,
		}),
		false,
	);
	assert.equal(
		shouldOfferLimitEscalation({
			limitEscalationUsed: false,
			budgetIncreaseDenied: true,
		}),
		false,
	);
	const runnerSource = readFileSync("src/services/agentRunner.ts", "utf8");
	assert.match(runnerSource, /shouldOfferLimitEscalation\(\{/);
});

test("normalizeBudgetIncreaseArgs clamps and defaults budget values", () => {
	assert.deepEqual(
		normalizeBudgetIncreaseArgs({ additionalIterations: 2.9, additionalResponseTokens: 700 }),
		{ additionalIterations: 2, additionalResponseTokens: 700 },
	);
	assert.deepEqual(
		normalizeBudgetIncreaseArgs({ additionalIterations: 99, additionalResponseTokens: 200 }),
		{ additionalIterations: 32, additionalResponseTokens: 500 },
	);
	assert.deepEqual(normalizeBudgetIncreaseArgs({}), {
		additionalIterations: 5,
		additionalResponseTokens: 2_000,
	});
});

test("budget guard runs before the tool-call quota check and sends an iteration marker", () => {
	const runnerSource = readFileSync("src/services/agentRunner.ts", "utf8");
	const guard = runnerSource.indexOf('call.function.name === "request_budget_increase"');
	const quota = runnerSource.indexOf("context.callsRemaining <= 0");
	assert.ok(guard > -1 && quota > -1 && guard < quota);
	assert.match(runnerSource, /\[agent iteration \$\{iteration \+ 1\}\/\$\{iterationLimit\}/);
	assert.match(runnerSource, /budgetIncreaseThreshold\(iterationLimit\)/);
});

test("deny branch does not emit a duplicate tool_result", () => {
	const runnerSource = readFileSync("src/services/agentRunner.ts", "utf8");
	const requiresApproval = runnerSource.indexOf("if (tool.requiresApproval)");
	const deny = runnerSource.indexOf('decision === "deny"', requiresApproval);
	const approvalEnd = runnerSource.indexOf("} else {", requiresApproval + 1);
	assert.ok(requiresApproval > -1);
	assert.ok(deny > requiresApproval);
	assert.ok(approvalEnd > deny);
	assert.doesNotMatch(runnerSource.slice(deny, approvalEnd), /type: "tool_result"/);
});

test("formatRoubles formats and rounds prices", () => {
	assert.equal(formatRoubles(12.345), "12,35");
	assert.equal(formatRoubles(12), "12");
	assert.equal(formatRoubles(1.005), "1,01");
	assert.equal(formatRoubles(Number.NaN), "0");
	assert.equal(formatRoubles(Number.POSITIVE_INFINITY), "0");
	assert.equal(formatRoubles(1234567.89), "1 234 567,89");
});

test("calculateRequestCostRoubles accounts for cache and output tokens", () => {
	const cost = calculateRequestCostRoubles(
		{ promptTokens: 1_000_000, completionTokens: 100_000, cachedTokens: 400_000 },
		{ inputPrice: 10, cachedInputPrice: 2, outputPrice: 20 },
	);
	assert.equal(cost, 8.8);
});

test("calculateRequestCostRoubles rejects invalid tokens and prices", () => {
	assert.equal(
		calculateRequestCostRoubles(
			{ promptTokens: Number.NaN, completionTokens: 100 },
			{ inputPrice: 10, outputPrice: 20 },
		),
		undefined,
	);
	assert.equal(
		calculateRequestCostRoubles(
			{ promptTokens: 100, completionTokens: -1 },
			{ inputPrice: 10, outputPrice: 20 },
		),
		undefined,
	);
	assert.equal(
		calculateRequestCostRoubles(
			{ promptTokens: 100, completionTokens: 100 },
			{ inputPrice: 10, outputPrice: Number.POSITIVE_INFINITY },
		),
		undefined,
	);
	assert.equal(
		calculateRequestCostRoubles({ promptTokens: 100, completionTokens: 100 }, { inputPrice: 10 }),
		0.001,
	);
	assert.equal(
		calculateRequestCostRoubles({ promptTokens: 100, completionTokens: 100 }, { outputPrice: 20 }),
		0.002,
	);
	assert.equal(
		calculateRequestCostRoubles(
			{ promptTokens: 100.5, completionTokens: 100 },
			{ inputPrice: 10, outputPrice: 20 },
		),
		undefined,
	);
	assert.equal(
		calculateRequestCostRoubles(
			{ promptTokens: Number.MAX_SAFE_INTEGER + 1, completionTokens: 100 },
			{ inputPrice: 10, outputPrice: 20 },
		),
		undefined,
	);
	assert.equal(
		calculateRequestCostRoubles(
			{ promptTokens: 100, completionTokens: 100, cachedTokens: -1 },
			{ inputPrice: 10, outputPrice: 20 },
		),
		undefined,
	);
});

test("calculateRequestCostRoubles clamps cached tokens and rejects overflow", () => {
	assert.equal(
		calculateRequestCostRoubles(
			{ promptTokens: 100_000, completionTokens: 0, cachedTokens: 200_000 },
			{ inputPrice: 10, cachedInputPrice: 2, outputPrice: 20 },
		),
		0.2,
	);
	assert.equal(
		calculateRequestCostRoubles(
			{ promptTokens: 1_000_000, completionTokens: 1_000_000 },
			{ inputPrice: Number.MAX_VALUE, outputPrice: Number.MAX_VALUE },
		),
		undefined,
	);
});

test("formatChatMarkdown formats localized user and assistant sections", () => {
	const messages = [
		{ role: "system" as const, content: "Instructions" },
		{ role: "user" as const, content: "Hello" },
		{ role: "assistant" as const, content: "World" },
	];
	assert.equal(
		formatChatMarkdown("Chat", messages, "User", "Assistant"),
		"# Chat\n\n## User\n\nHello\n\n## Assistant\n\nWorld",
	);
	assert.equal(messages.length, 3);
	assert.equal(
		formatChatMarkdown("Empty", [{ role: "system", content: "Instructions" }], "User", "Assistant"),
		"# Empty",
	);
});
