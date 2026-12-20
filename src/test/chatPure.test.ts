import assert from "node:assert/strict";
import test from "node:test";
import {
	buildSmartSessionTitle,
	calculateRequestCostRoubles,
	formatChatMarkdown,
	formatRoubles,
	normalizeChatRules,
	parseSlashCommand,
	splitThinkTags,
} from "../utils/chatPure";
import {
	isIgnoredByGitIgnore,
	isSensitiveContextPath,
	parseGitIgnoreRules,
} from "../utils/contextSecurity";

test("context security rejects secret filenames", () => {
	assert.equal(isSensitiveContextPath(".env"), true);
	assert.equal(isSensitiveContextPath("config/.env.production"), true);
	assert.equal(isSensitiveContextPath("keys/id_rsa"), true);
	assert.equal(isSensitiveContextPath("certs/server.pem"), true);
	assert.equal(isSensitiveContextPath("src/index.ts"), false);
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
	assert.equal(
		parseChatWebviewMessage({
			type: "send",
			request: { question: "x".repeat(CHAT_INPUT_LIMITS.question) },
		})?.type,
		"send",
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
	assert.equal(buildSmartSessionTitle("/review", "src/chat/chatView.ts"), "/review · chatView.ts");
	assert.equal(
		buildSmartSessionTitle("/review", "src/chat/chatView.ts", 120, 180, true),
		"/review · chatView.ts:120-180",
	);
	assert.equal(
		buildSmartSessionTitle("почему падает?", "begetAi.ts"),
		"begetAi.ts · почему падает?",
	);
	assert.equal(
		buildSmartSessionTitle("/fix исправить ошибку", "C:\\src\\sessionStore.ts"),
		"sessionStore.ts · /fix исправить ошибку",
	);
});

test("normalizeChatRules trims, removes empties and duplicates", () => {
	assert.deepEqual(
		normalizeChatRules(["  Answer briefly ", "", "answer briefly", 42, "Use TypeScript"]),
		["Answer briefly", "Use TypeScript"],
	);
	assert.deepEqual(normalizeChatRules(["Cafe\u0301", "Café"]), ["Cafe\u0301"]);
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
