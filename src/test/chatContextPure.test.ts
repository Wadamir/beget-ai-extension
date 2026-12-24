import test from "node:test";
import assert from "node:assert/strict";
import {
	BINARY_EXTENSIONS,
	buildRequestMessages,
	classifyContextBlockReason,
	countNonTrailingLines,
	applyAppendText,
	applySearchReplaceText,
	formatActiveFileBlock,
	formatAttachmentBlock,
	formatEditorContext,
	isBinaryExtension,
	isSupersededRequest,
	normalizeWorkspaceSubpath,
	parsePathWithLineRange,
	resolveEditorContextTarget,
} from "../utils/chatContextPure";
import {
	buildAssistantMetadata,
	calculateRequestCostRoubles,
	trimAgentStepsForStorage,
} from "../utils/chatMetadataPure";
import {
	AGENT_STEP_PERSISTED_FIELD_MAX_CHARS,
	AGENT_STEPS_PERSISTED_TOTAL_MAX_CHARS,
} from "../config/limits";
import { stripRelativePrefix, toPosixPath } from "../utils/paths";
import {
	AGENT_READONLY_SYSTEM_PROMPT,
	AGENT_SYSTEM_PROMPT,
	ASK_SYSTEM_PROMPT,
	buildSystemPrompt,
} from "../ui/chat/chatPrompts";

test("isSupersededRequest distinguishes current, cancelled and replaced controllers", () => {
	const controller = {};
	const replacement = {};

	assert.equal(isSupersededRequest(controller, controller), false);
	assert.equal(isSupersededRequest(undefined, controller), false);
	assert.equal(isSupersededRequest(replacement, controller), true);
});

test("toPosixPath converts Windows separators", () => {
	assert.equal(toPosixPath("src\\ui\\chatView.ts"), "src/ui/chatView.ts");
});

test("toPosixPath leaves Posix paths unchanged", () => {
	assert.equal(toPosixPath("src/ui/chatView.ts"), "src/ui/chatView.ts");
});

test("stripRelativePrefix normalizes and removes relative prefixes", () => {
	assert.equal(stripRelativePrefix(".\\src\\ui\\chatView.ts"), "src/ui/chatView.ts");
	assert.equal(stripRelativePrefix("././src/a.ts"), "src/a.ts");
});

test("countNonTrailingLines excludes only an empty trailing line", () => {
	assert.equal(countNonTrailingLines("a\nb"), 2);
	assert.equal(countNonTrailingLines("a\nb\n"), 2);
	assert.equal(countNonTrailingLines(""), 0);
	assert.equal(countNonTrailingLines("\n"), 1);
});

test("applyAppendText joins and normalizes appended text safely", () => {
	assert.equal(applyAppendText("const a = 1;", "const b = 2;", "\n"), "const a = 1;\nconst b = 2;");
	assert.equal(
		applyAppendText("const a = 1;\n", "const b = 2;", "\n"),
		"const a = 1;\nconst b = 2;",
	);
	assert.equal(applyAppendText("", "const b = 2;\r\nnext();", "\n"), "const b = 2;\nnext();");
	assert.equal(
		applyAppendText("const a = 1;", "const b = 2;\r\nnext();", "\r\n"),
		"const a = 1;\r\nconst b = 2;\r\nnext();",
	);
});

test("isBinaryExtension uses a constant extension set", () => {
	assert.equal(BINARY_EXTENSIONS.has(".png"), true);
	assert.equal(isBinaryExtension("image.PNG"), true);
	assert.equal(isBinaryExtension(".png"), true);
	assert.equal(isBinaryExtension("src/index.ts"), false);
});

test("classifyContextBlockReason reports the strongest blocking reason", () => {
	assert.equal(
		classifyContextBlockReason({ deniedByPolicy: true, ignored: true, size: 100, maxSize: 10 }),
		"sensitive",
	);
	assert.equal(classifyContextBlockReason({ ignored: true, size: 100, maxSize: 10 }), "ignored");
	assert.equal(classifyContextBlockReason({ size: 100, maxSize: 10 }), "size");
	assert.equal(classifyContextBlockReason({ size: 10, maxSize: 10 }), undefined);
});

test("context formatters preserve attachment and active-file blocks", () => {
	assert.equal(
		formatAttachmentBlock("src/a.ts", "const x = 1"),
		"\n\nAttachment: src/a.ts\nconst x = 1",
	);
	assert.equal(
		formatActiveFileBlock("src/a.ts"),
		"\n\nActive editor: src/a.ts (not loaded; call read_file if needed)",
	);
});

test("editor context formatting normalizes paths and selection ranges", () => {
	assert.equal(toPosixPath("src\\ui/chatView.ts"), "src/ui/chatView.ts");
	assert.deepEqual(formatEditorContext("src\\ui\\chatView.ts"), {
		label: "chatView.ts",
		fileName: "chatView.ts",
		relPath: "src/ui/chatView.ts",
	});
	assert.deepEqual(formatEditorContext("src/ui/chatView.ts", 12, 12), {
		label: "chatView.ts:12",
		fileName: "chatView.ts",
		relPath: "src/ui/chatView.ts",
	});
	assert.deepEqual(formatEditorContext("src/ui/chatView.ts", 12, 15), {
		label: "chatView.ts:12-15",
		fileName: "chatView.ts",
		relPath: "src/ui/chatView.ts",
	});
});

test("resolveSendTarget state preserves panel target and clears non-file targets", () => {
	const fileTarget = { document: "file.ts" };
	const lastTarget = { document: "last.ts" };
	assert.deepEqual(resolveEditorContextTarget("file", fileTarget, lastTarget), {
		target: fileTarget,
		lastTarget: fileTarget,
	});
	assert.deepEqual(resolveEditorContextTarget(undefined, undefined, lastTarget), {
		target: lastTarget,
		lastTarget,
	});
	assert.deepEqual(resolveEditorContextTarget("output", undefined, lastTarget), {
		target: undefined,
		lastTarget: undefined,
	});
});

test("normalizeWorkspaceSubpath removes relative prefixes and duplicate separators", () => {
	assert.equal(normalizeWorkspaceSubpath(".\\src\\\\ui///chatView.ts"), "src/ui/chatView.ts");
	assert.equal(normalizeWorkspaceSubpath("  ./src/a.ts  "), "src/a.ts");
	assert.equal(normalizeWorkspaceSubpath("././a.ts"), "a.ts");
	assert.equal(normalizeWorkspaceSubpath("././/src"), "src");
	assert.equal(normalizeWorkspaceSubpath("src/./ui"), "src/ui");
	assert.equal(normalizeWorkspaceSubpath("/src/a.ts"), undefined);
	assert.equal(normalizeWorkspaceSubpath("C:\\src\\a.ts"), undefined);
	assert.equal(normalizeWorkspaceSubpath("C:/src/a.ts"), undefined);
	assert.equal(normalizeWorkspaceSubpath("\\\\server\\share\\a.ts"), undefined);
	assert.equal(normalizeWorkspaceSubpath("../src/a.ts"), undefined);
	assert.equal(normalizeWorkspaceSubpath("src/../a.ts"), undefined);
});

test("parsePathWithLineRange parses single lines and ranges", () => {
	assert.deepEqual(parsePathWithLineRange("src/a.ts:12"), {
		path: "src/a.ts",
		startLine: 12,
		endLine: 12,
	});
	assert.deepEqual(parsePathWithLineRange("  src/a.ts:12-15  "), {
		path: "src/a.ts",
		startLine: 12,
		endLine: 15,
	});
	assert.deepEqual(parsePathWithLineRange("src/a.ts"), { path: "src/a.ts" });
	assert.deepEqual(parsePathWithLineRange("src/a.ts:0"), {
		path: "src/a.ts",
		startLine: undefined,
		endLine: undefined,
	});
});

test("buildRequestMessages filters history and merges adjacent user messages", () => {
	const result = buildRequestMessages(
		[
			{ role: "user", content: "first", metadata: undefined },
			{ role: "assistant", content: "answer" },
			{ role: "user", content: "second" },
			{ role: "user", content: "/remember secret" },
			{ role: "assistant", content: "   " },
			{ role: "assistant", content: "Context closed." },
		],
		"question",
		"\ncode",
	);
	assert.deepEqual(result, [
		{ role: "user", content: "first" },
		{ role: "assistant", content: "answer" },
		{ role: "user", content: "second" },
		{ role: "user", content: "question\ncode" },
	]);
});

test("buildRequestMessages applies history budget and final merge", () => {
	const result = buildRequestMessages(
		[
			{ role: "user", content: "x".repeat(1100) },
			{ role: "assistant", content: "reply" },
			{ role: "user", content: "latest" },
		],
		"question",
		"",
		5,
	);
	assert.deepEqual(result, [
		{ role: "assistant", content: "reply" },
		{ role: "user", content: "latest" },
		{ role: "user", content: "question" },
	]);
});

test("buildRequestMessages adds a pre-append question exactly once", () => {
	const historyBeforeAppend = [
		{ role: "user" as const, content: "previous question" },
		{ role: "assistant" as const, content: "previous answer" },
	];
	const question = "Explain this function";

	const result = buildRequestMessages(historyBeforeAppend, question, "");
	const questionMessages = result.filter(
		(message) => message.role === "user" && message.content === question,
	);

	assert.equal(questionMessages.length, 1);
	assert.equal(result[result.length - 1].content, question);
});

test("buildRequestMessages filters service messages by metadata and legacy localized text", () => {
	const result = buildRequestMessages(
		[
			{ role: "user", content: "/remember secret", metadata: { service: true } },
			{ role: "assistant", content: "Rule saved.", metadata: { service: true } },
			{ role: "user", content: "/rules", metadata: { service: true } },
			{ role: "assistant", content: "Правило сохранено." },
			{ role: "assistant", content: "Сохраненные правила:\n• правило" },
			{ role: "assistant", content: "Сохраненных правил пока нет." },
			{ role: "assistant", content: "Контекст закрыт. Начинаем новый диалог." },
			{
				role: "assistant",
				content: "Context closed. Starting a new conversation.",
				metadata: { service: true },
			},
			{ role: "user", content: "/clear", metadata: { service: true } },
			{ role: "user", content: "real question" },
		],
		"next question",
		"",
	);

	assert.deepEqual(result, [
		{ role: "user", content: "real question" },
		{ role: "user", content: "next question" },
	]);
});

test("buildAssistantMetadata assembles cost, edits and read files", () => {
	const metadata = buildAssistantMetadata({
		now: new Date("2026-01-02T03:04:05.000Z"),
		durationMilliseconds: 1250,
		mode: "agent",
		modelName: "DeepSeek",
		modelCode: "deepseek",
		usage: {
			promptTokens: 1_000_000,
			completionTokens: 100_000,
			cachedTokens: 400_000,
			totalTokens: 1_100_000,
		},
		pricing: { inputPrice: 10, cachedInputPrice: 2, outputPrice: 20 },
		priceNotSetLabel: "Price not set",
		durationLabel: "1.25 s",
		editedFiles: {
			filesCount: 1,
			addedLines: 3,
			removedLines: 1,
			files: [{ relPath: "src/a.ts", addedLines: 3, removedLines: 1 }],
		},
		readFiles: ["src/a.ts"],
	});
	assert.equal(metadata.cost, "8,8 ₽");
	assert.equal(metadata.tokens, 1_100_000);
	assert.equal(metadata.duration, "1.25 s");
	assert.equal(metadata.editedFiles?.filesCount, 1);
	assert.deepEqual(metadata.readFiles, ["src/a.ts"]);
});

test("buildAssistantMetadata keeps agent steps for both agent modes and bounds the stored payload", () => {
	const longPayload = "x".repeat(AGENT_STEP_PERSISTED_FIELD_MAX_CHARS * 2);
	const steps = [
		{
			id: "call-1",
			name: "read_file",
			args: longPayload,
			result: longPayload,
			status: "ok" as const,
			startedAt: 1,
			finishedAt: 2,
		},
		{
			id: "call-2",
			name: "search_text",
			args: longPayload,
			result: longPayload,
			status: "ok" as const,
			startedAt: 3,
			finishedAt: 4,
		},
	];

	const trimmed = trimAgentStepsForStorage(steps);
	assert.equal(trimmed.length, 2);
	// Single fields are capped first.
	assert.equal(trimmed[0]?.args?.length, AGENT_STEP_PERSISTED_FIELD_MAX_CHARS);
	// The whole list is capped afterwards, oldest payloads are dropped but the
	// step identity, status and timing survive.
	const stored = trimmed.reduce(
		(sum, step) => sum + (step.args?.length ?? 0) + (step.result?.length ?? 0),
		0,
	);
	assert.ok(stored <= AGENT_STEPS_PERSISTED_TOTAL_MAX_CHARS);
	assert.equal(trimmed[0]?.name, "read_file");
	assert.equal(trimmed[0]?.status, "ok");
	// The source steps are never mutated.
	assert.equal(steps[0]?.result, longPayload);

	for (const mode of ["agent", "agent-readonly"] as const) {
		const metadata = buildAssistantMetadata({
			now: new Date("2026-01-02T03:04:05.000Z"),
			durationMilliseconds: 10,
			mode,
			modelName: "DeepSeek",
			modelCode: "deepseek",
			priceNotSetLabel: "Price not set",
			durationLabel: "0.01 s",
			agentSteps: steps,
		});
		assert.equal(metadata.agentSteps?.length, 2);
		assert.equal(metadata.agentSteps?.[0]?.result?.length, AGENT_STEP_PERSISTED_FIELD_MAX_CHARS);
	}

	const withoutSteps = buildAssistantMetadata({
		now: new Date("2026-01-02T03:04:05.000Z"),
		durationMilliseconds: 10,
		mode: "agent",
		modelName: "DeepSeek",
		modelCode: "deepseek",
		priceNotSetLabel: "Price not set",
		durationLabel: "0.01 s",
		agentSteps: [],
	});
	assert.equal("agentSteps" in withoutSteps, false);
});

test("calculateRequestCostRoubles handles missing or invalid pricing", () => {
	assert.equal(calculateRequestCostRoubles(undefined, { inputPrice: 10 }), undefined);
	assert.equal(
		calculateRequestCostRoubles(
			{ promptTokens: 1_000_000, completionTokens: 100_000, cachedTokens: 400_000 },
			{ inputPrice: 10, cachedInputPrice: 2, outputPrice: 20 },
		),
		8.8,
	);
	assert.equal(
		calculateRequestCostRoubles({ promptTokens: -1, completionTokens: 100 }, { inputPrice: 10 }),
		undefined,
	);
});

test("applySearchReplaceText replaces a unique fragment and preserves EOL", () => {
	assert.deepEqual(applySearchReplaceText("first\r\nneedle\r\nlast", "needle", "value", "\r\n"), {
		ok: true,
		text: "first\r\nvalue\r\nlast",
	});
	assert.deepEqual(applySearchReplaceText("first\nneedle\nlast", "needle", "", "\n"), {
		ok: true,
		text: "first\n\nlast",
	});
	assert.deepEqual(applySearchReplaceText("a\r\nb", "missing", "x", "\r\n"), {
		ok: false,
		reason: "text_not_found",
	});
	const ambiguous = applySearchReplaceText("needle one needle", "needle", "x", "\n");
	assert.equal(ambiguous.ok, false);
	if (!ambiguous.ok) {
		assert.equal(ambiguous.reason, "ambiguous");
		assert.equal(ambiguous.count, 2);
	}
	assert.deepEqual(applySearchReplaceText("text", "", "x", "\n"), {
		ok: false,
		reason: "empty_old_text",
	});
});

test("chat prompt constants and builder preserve all modes", () => {
	assert.match(ASK_SYSTEM_PROMPT, /Ask mode/);
	assert.match(AGENT_SYSTEM_PROMPT, /Agent mode/);
	assert.match(AGENT_READONLY_SYSTEM_PROMPT, /read-only Agent mode/);
	assert.match(AGENT_READONLY_SYSTEM_PROMPT, /without a :N or :N-M suffix/);
	assert.match(AGENT_SYSTEM_PROMPT, /oldText \(exact verbatim lines copied from read_file/);
	assert.match(AGENT_SYSTEM_PROMPT, /use append to add text at the end/);
	assert.match(AGENT_SYSTEM_PROMPT, /Use content for creating a new file/);
	assert.match(AGENT_SYSTEM_PROMPT, /never accepts line numbers/);

	const prompt = buildSystemPrompt("agent", "Base", ["Use tabs"]);
	assert.match(prompt, /Base/);
	assert.match(prompt, /Persistent user rules/);
	assert.match(prompt, /Use tabs/);
});
