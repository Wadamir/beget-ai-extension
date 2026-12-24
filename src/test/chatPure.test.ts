import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	existsSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import * as fsModule from "node:fs";
import * as pathModule from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import type * as vscode from "vscode";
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
import {
	enTranslations,
	joinDurationParts,
	ruTranslations,
	splitDurationSeconds,
} from "../config/localizationPure";
import {
	classifyPath,
	isInsideRealRoot,
	resolveEditApprovalReason,
	shouldConfirmEdit,
	toRealRelativePath,
	validateRealTarget,
} from "../utils/pathPolicy";
import { countLineChanges, SessionPendingEditsStore } from "../agent/pendingEditsPure";
import { formatNotFoundPathHint } from "../utils/chatContextPure";
import {
	addUsage,
	agentIterationNotice,
	appendAnswerChunk,
	applyBudgetIncrease,
	assertToolAllowed,
	countsAgainstCallLimit,
	createBudgetIncreaseToolCall,
	deniedToolResult,
	estimateTokenIncrease,
	isCacheableTool,
	joinAnswerSections,
	limitAgentMessages,
	markTruncatedAnswer,
	normalizeCacheKey,
	normalizeRecentAgentHistory,
	budgetIncreaseThreshold,
	canRequestAgentBudgetIncrease,
	normalizeBudgetIncreaseArgs,
	shouldRetryFinalWithoutTools,
	shouldOfferLimitEscalation,
	toToolFailure,
} from "../services/agentRunnerPure";
import { CHAT_INPUT_LIMITS, parseChatWebviewMessage } from "../ui/chat/chatMessages";
import { ChatWebviewBridge } from "../ui/chat/chatWebviewBridge";
import {
	DEFAULT_MAX_AGENT_ITERATIONS,
	DEFAULT_MAX_AGENT_READ_CHARS,
	DEFAULT_MAX_CHAT_HISTORY_CHARS,
	DEFAULT_MAX_CHAT_SESSIONS,
	DEFAULT_MAX_MESSAGE_CHARS,
	DEFAULT_MAX_MESSAGES_PER_SESSION,
	MAX_AGENT_READ_CHARS,
	MAX_MAX_CHAT_HISTORY_CHARS,
	MAX_MAX_MESSAGE_CHARS,
	MIN_AGENT_ITERATIONS,
	MIN_AGENT_READ_CHARS,
	MIN_MAX_CHAT_HISTORY_CHARS,
	MIN_MAX_MESSAGE_CHARS,
	MAX_AGENT_ITERATIONS_SETTING,
	DEFAULT_MAX_TOKENS,
	MIN_MAX_TOKENS,
	MAX_MAX_TOKENS,
	DEFAULT_MAX_CONTEXT_TOKENS,
	MIN_MAX_CONTEXT_TOKENS,
	MAX_MAX_CONTEXT_TOKENS,
	DEFAULT_TIMEOUT_SECONDS,
	MIN_TIMEOUT_SECONDS,
	MAX_TIMEOUT_SECONDS,
} from "../config/limits";

test("ChatWebviewBridge safely handles unattached and detached views", async () => {
	let errors = 0;
	const posted: unknown[] = [];
	const bridge = new ChatWebviewBridge(() => {
		errors++;
	});

	bridge.post({ type: "loading", loading: true });
	assert.equal(errors, 0);
	assert.equal(bridge.hasView(), false);

	const activeView = {
		webview: {
			postMessage: (message: unknown) => {
				posted.push(message);
				return Promise.resolve(true);
			},
		},
	} as unknown as vscode.WebviewView;
	const otherView = {
		webview: {
			postMessage: () => Promise.resolve(true),
		},
	} as unknown as vscode.WebviewView;

	bridge.attach(activeView);
	bridge.detach(otherView);
	assert.equal(bridge.hasView(), true);
	bridge.post({ type: "loading", loading: false });
	assert.deepEqual(posted, [{ type: "loading", loading: false }]);

	bridge.detach(activeView);
	assert.equal(bridge.hasView(), false);
	bridge.post({ type: "loading", loading: true });
	assert.equal(posted.length, 1);
	assert.equal(errors, 0);

	bridge.attach({
		webview: { postMessage: () => Promise.reject(new Error("boom")) },
	} as unknown as vscode.WebviewView);
	bridge.post({ type: "loading", loading: true });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(errors, 1);
});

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

	const enBundle = JSON.parse(readFileSync("l10n/bundle.l10n.json", "utf8")) as Record<
		string,
		string
	>;
	const ruBundle = JSON.parse(readFileSync("l10n/bundle.l10n.ru.json", "utf8")) as Record<
		string,
		string
	>;
	assert.deepEqual(Object.keys(enBundle).sort(), Object.keys(ruBundle).sort());
});

test("component code does not contain Cyrillic outside localization", () => {
	const collectFiles = (directory: string): string[] =>
		readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) {
				return entry.name === "test" ? [] : collectFiles(path);
			}
			return /\.(ts|js)$/.test(entry.name) ? [path] : [];
		});

	const offenders = [...collectFiles("src"), ...collectFiles("media")].filter(
		(file) =>
			file !== join("src", "config", "localization.ts") &&
			file !== join("src", "config", "localizationPure.ts") &&
			/[А-Яа-яЁё]/u.test(readFileSync(file, "utf8")),
	);
	assert.deepEqual(offenders, []);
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
	assert.equal(classifyPath("tsconfig.json", "write"), "confirm");
	assert.equal(classifyPath("tsconfig.build.json", "write"), "confirm");
	assert.equal(classifyPath("eslint.config.cjs", "write"), "confirm");
	assert.equal(classifyPath(".husky/pre-commit", "write"), "confirm");
	assert.equal(classifyPath(".yarnrc.yml", "write"), "confirm");
});

test("path policy protects sensitive reads and normal writes", () => {
	assert.equal(classifyPath(".vscode/settings.json", "read"), "confirm");
	assert.equal(classifyPath(".github/workflows/ci.yml", "read"), "confirm");
	assert.equal(classifyPath(".husky/pre-commit", "read"), "confirm");
	assert.equal(classifyPath(".githooks/pre-push", "read"), "confirm");
	assert.equal(classifyPath("README.md", "write"), "allow");
	assert.equal(classifyPath("src/index.ts", "read"), "allow");
});

test("path policy denies build and dependency directories", () => {
	for (const relPath of ["node_modules/pkg/index.js", "out/extension.js", "dist/extension.js"]) {
		assert.equal(classifyPath(relPath, "read"), "deny");
		assert.equal(classifyPath(relPath, "write"), "deny");
	}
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

test("real-root path helpers reject outside and similar-prefix paths", () => {
	assert.equal(isInsideRealRoot("/repo", "/repo/src/file.ts"), true);
	assert.equal(isInsideRealRoot("/repo", "/repo-other/file.ts"), false);
	assert.equal(toRealRelativePath("/repo", "/repo/src\\file.ts"), "src/file.ts");
	assert.equal(toRealRelativePath("/repo", "/repo-other/file.ts"), null);
	assert.equal(toRealRelativePath("/repo", "/repo/src/../file.ts"), "file.ts");
	assert.equal(toRealRelativePath("/repo", "/repo/../../outside/file.ts"), null);
	assert.equal(isInsideRealRoot("C:\\repo", "C:\\repo\\src\\file.ts", "win32"), true);
	assert.equal(isInsideRealRoot("C:\\repo", "C:\\repo-other\\file.ts", "win32"), false);
	assert.equal(toRealRelativePath("C:\\repo", "C:\\repo\\src\\file.ts", "win32"), "src/file.ts");
	assert.equal(isInsideRealRoot("/Users/Repo", "/users/repo/src/file.ts", "darwin"), true);
	assert.equal(
		toRealRelativePath("/Users/Repo", "/users/repo/src/file.ts", "darwin"),
		"src/file.ts",
	);
});

test("validateRealTarget classifies external, sensitive, confirm, and normal targets", () => {
	assert.equal(
		validateRealTarget({
			rootRealPath: "/repo",
			targetRealPath: "/outside/file.ts",
			logicalRelPath: "file.ts",
			mode: "read",
			gitIgnoreRules: [],
			platform: "linux",
		}).classification,
		"outside",
	);
	assert.equal(
		validateRealTarget({
			rootRealPath: "/repo",
			targetRealPath: "/repo/.env",
			logicalRelPath: "notes.txt",
			mode: "read",
			gitIgnoreRules: [],
			platform: "linux",
		}).classification,
		"sensitive",
	);
	assert.equal(
		validateRealTarget({
			rootRealPath: "/repo",
			targetRealPath: "/repo/.vscode/settings.json",
			logicalRelPath: "config.json",
			mode: "read",
			gitIgnoreRules: [],
			platform: "linux",
		}).classification,
		"confirm",
	);
	assert.equal(
		validateRealTarget({
			rootRealPath: "/repo",
			targetRealPath: "/repo/src/file.ts",
			logicalRelPath: "src/file.ts",
			mode: "read",
			gitIgnoreRules: [],
			platform: "linux",
		}).classification,
		"allow",
	);
	assert.equal(
		validateRealTarget({
			rootRealPath: "/repo",
			targetRealPath: "/repo/node_modules/pkg/index.js",
			logicalRelPath: "vendor/lib.js",
			mode: "read",
			gitIgnoreRules: [],
			platform: "darwin",
		}).classification,
		"denied",
	);
});

test("source imports and readFileSync paths match real filesystem casing", () => {
	function getTypeScriptFiles(directory: string): string[] {
		const files: string[] = [];
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const entryPath = join(directory, entry.name);
			if (entry.isDirectory()) {
				files.push(...getTypeScriptFiles(entryPath));
			} else if (entry.isFile() && entry.name.endsWith(".ts")) {
				files.push(entryPath);
			}
		}
		return files;
	}

	function assertExactDiskCase(absPath: string): void {
		const sourceRoot = resolve("src");
		let current = sourceRoot;
		const relativePath = relative(sourceRoot, absPath);
		for (const segment of relativePath.split(/[\\/]/).filter(Boolean)) {
			if (segment === ".") continue;
			const names = readdirSync(current);
			assert.ok(names.includes(segment), `Filesystem case mismatch: ${absPath}`);
			current = join(current, segment);
		}
	}

	for (const file of getTypeScriptFiles(resolve("src"))) {
		const source = readFileSync(file, "utf8");
		for (const match of source.matchAll(/(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g)) {
			const specifier = match[1];
			if (!specifier.startsWith(".")) continue;
			const resolved = resolve(dirname(file), specifier);
			const candidates = [resolved, `${resolved}.ts`, join(resolved, "index.ts")];
			const candidate = candidates.find((item) => existsSync(item));
			assert.ok(candidate, `Unresolved relative import ${specifier} in ${file}`);
			assertExactDiskCase(candidate);
		}
		for (const match of source.matchAll(/readFileSync\(["'](src\/[^"']+)["']/g)) {
			const candidate = resolve(match[1]);
			assert.ok(existsSync(candidate), `Unresolved readFileSync path ${match[1]} in ${file}`);
			assertExactDiskCase(candidate);
		}
	}
});

function loadResolveSafeUriForTest(): typeof import("../services/agentTools").resolveSafeUri {
	const sourcePath = join(__dirname, "../services/agentTools.js");
	const source = readFileSync(sourcePath, "utf8");
	const module = { exports: {} as Record<string, unknown> };
	const serviceDir = dirname(sourcePath);
	const testRequire = createRequire(join(__dirname, "../../package.json"));
	const vscodeStub = {
		l10n: { t: (text: string) => text },
		Uri: {
			file: (fsPath: string) => ({
				scheme: "file",
				fsPath,
				path: fsPath,
				toString: () => `file://${fsPath}`,
			}),
			joinPath: (base: { scheme: string; fsPath: string; path: string }, ...segments: string[]) => ({
				scheme: base.scheme,
				fsPath: join(base.fsPath, ...segments),
				path: join(base.path, ...segments),
				toString: () => `${base.scheme}://${join(base.path, ...segments)}`,
			}),
		},
	};
	const customRequire = (id: string): unknown => {
		if (id === "vscode") return vscodeStub;
		if (id === "path") return pathModule;
		if (id === "fs") return fsModule;
		if (id === "../ui/diffPreview") return { DiffPreviewProvider: class {} };
		if (id === "../agent/pendingEdits") return { PendingEditsStore: class {} };
		if (id === "../config/settings") return { getAgentConfirmEdits: () => "never" };
		if (id === "../utils/workspaceFiles")
			return { EXCLUDED_WORKSPACE_GLOB: "**/{.git,node_modules}/**" };
		if (id.startsWith(".")) return testRequire(resolve(serviceDir, id));
		return testRequire(id);
	};
	vm.runInNewContext(source, {
		require: customRequire,
		module,
		exports: module.exports,
		__dirname: serviceDir,
		__filename: sourcePath,
		console,
		setTimeout,
		clearTimeout,
	});
	return (
		module.exports as { resolveSafeUri: typeof import("../services/agentTools").resolveSafeUri }
	).resolveSafeUri;
}

function loadAgentToolsForTest(
	vscodeStub: Record<string, unknown>,
	confirmMode: "never" | "protected" | "always" = "never",
): typeof import("../services/agentTools").AGENT_TOOLS {
	const sourcePath = join(__dirname, "../services/agentTools.js");
	const source = readFileSync(sourcePath, "utf8");
	const module = { exports: {} as Record<string, unknown> };
	const serviceDir = dirname(sourcePath);
	const testRequire = createRequire(join(__dirname, "../../package.json"));
	const customRequire = (id: string): unknown => {
		if (id === "vscode") return vscodeStub;
		if (id === "path") return pathModule;
		if (id === "fs") return fsModule;
		if (id === "../config/settings") return { getAgentConfirmEdits: () => confirmMode };
		if (id.startsWith(".")) return testRequire(resolve(serviceDir, id));
		return testRequire(id);
	};
	vm.runInNewContext(source, {
		require: customRequire,
		module,
		exports: module.exports,
		__dirname: serviceDir,
		__filename: sourcePath,
		console,
		setTimeout,
		clearTimeout,
		Buffer,
	});
	return (module.exports as typeof import("../services/agentTools")).AGENT_TOOLS;
}

function loadPendingEditsForTest(vscodeStub: Record<string, unknown>): {
	AgentEditTracker: new () => {
		setEdit(
			relPath: string,
			uri: vscode.Uri,
			originalContent: string,
			proposedContent: string,
			created?: boolean,
		): unknown;
		revert(relPath?: string): Promise<boolean>;
	};
} {
	const sourcePath = join(__dirname, "../agent/pendingEdits.js");
	const source = readFileSync(sourcePath, "utf8");
	const module = { exports: {} as Record<string, unknown> };
	const serviceDir = dirname(sourcePath);
	const testRequire = createRequire(join(__dirname, "../../package.json"));
	const customRequire = (id: string): unknown => {
		if (id === "vscode") return vscodeStub;
		if (id.startsWith(".")) return testRequire(resolve(serviceDir, id));
		return testRequire(id);
	};
	vm.runInNewContext(source, {
		require: customRequire,
		module,
		exports: module.exports,
		__dirname: serviceDir,
		__filename: sourcePath,
		console,
		Buffer,
	});
	return module.exports as {
		AgentEditTracker: new () => {
			setEdit(
				relPath: string,
				uri: vscode.Uri,
				originalContent: string,
				proposedContent: string,
				created?: boolean,
			): unknown;
			revert(relPath?: string): Promise<boolean>;
		};
	};
}

test("list_files normalizes dir and rejects outside paths", async () => {
	const base = mkdtempSync(join(tmpdir(), "beget-list-files-dir-"));
	const root = join(base, "root");
	try {
		mkdirSync(join(root, "src", "ui"), { recursive: true });
		writeFileSync(join(root, "src", "ui", "chatView.ts"), "export {};");
		writeFileSync(join(root, "src", "root.ts"), "export {};");

		const uriFile = (fsPath: string) => ({
			scheme: "file",
			fsPath,
			path: fsPath,
			toString: () => `file://${fsPath}`,
		});
		const listedUris = [
			uriFile(join(root, "src", "ui", "chatView.ts")),
			uriFile(join(root, "src", "root.ts")),
		];
		const vscodeStub = {
			RelativePattern: class {
				constructor(
					public base: unknown,
					public pattern: string,
				) {}
			},
			Uri: {
				file: uriFile,
				joinPath: (baseUri: { fsPath: string }, ...segments: string[]) =>
					uriFile(join(baseUri.fsPath, ...segments)),
			},
			workspace: {
				findFiles: async () => listedUris,
				asRelativePath: (uri: { fsPath: string }) =>
					relative(root, uri.fsPath).replace(/\\/g, "/"),
				fs: {},
			},
			FileType: { Directory: 2, File: 1 },
		};
		const tools = loadAgentToolsForTest(vscodeStub, "never");
		const listFiles = tools.find((tool) => tool.spec.name === "list_files")!;
		const context = {
			signal: new AbortController().signal,
			workspaceFolder: { uri: uriFile(root), name: "root", index: 0 },
			rootRealPath: realpathSync(root),
			gitIgnoreRules: [],
			charsRemaining: 1000,
			callsRemaining: 100,
			log: () => {},
			initialContextPaths: new Set<string>(),
			userModifiedPaths: new Set<string>(),
		} as unknown as import("../services/agentTools").AgentToolContext;

		const uiResult = await listFiles.execute({ dir: "src//ui/" }, context, {} as never);
		assert.equal(uiResult.ok, true);
		assert.match(uiResult.content, /src\/ui\/chatView\.ts/);

		const srcResult = await listFiles.execute({ dir: "./src/" }, context, {} as never);
		assert.equal(srcResult.ok, true);
		assert.match(srcResult.content, /src\/ui\/chatView\.ts/);
		assert.match(srcResult.content, /src\/root\.ts/);

		const rootResult = await listFiles.execute({ dir: "./" }, context, {} as never);
		assert.equal(rootResult.ok, true);
		assert.match(rootResult.content, /src\/ui\/chatView\.ts/);
		assert.match(rootResult.content, /src\/root\.ts/);

		const dottedRootResult = await listFiles.execute({ dir: ".//" }, context, {} as never);
		assert.equal(dottedRootResult.ok, true);
		assert.match(dottedRootResult.content, /src\/ui\/chatView\.ts/);
		assert.match(dottedRootResult.content, /src\/root\.ts/);

		const dottedUiResult = await listFiles.execute({ dir: "src/./ui" }, context, {} as never);
		assert.equal(dottedUiResult.ok, true);
		assert.match(dottedUiResult.content, /src\/ui\/chatView\.ts/);
		assert.doesNotMatch(dottedUiResult.content, /src\/root\.ts/);

		const outsideResult = await listFiles.execute({ dir: "../outside" }, context, {} as never);
		assert.equal(outsideResult.ok, false);
		assert.match(outsideResult.content, /Invalid dir/);

		for (const invalidDir of ["/", "//", ".."]) {
			const invalidResult = await listFiles.execute({ dir: invalidDir }, context, {} as never);
			assert.equal(invalidResult.ok, false);
			assert.match(invalidResult.content, /Invalid dir/);
		}
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("resolveSafeUri validates real workspace symlinks and missing paths", async () => {
	const base = mkdtempSync(join(tmpdir(), "beget-agent-tools-"));
	const root = join(base, "root");
	const external = join(base, "external");
	try {
		mkdirSync(root);
		mkdirSync(external);
		writeFileSync(join(root, ".env"), "SECRET=token");
		writeFileSync(join(external, "outside.txt"), "outside");
		symlinkSync(".env", join(root, "notes.txt"));
		symlinkSync(external, join(root, "external-link"));
		const resolveSafeUri = loadResolveSafeUriForTest();
		const workspaceUri = {
			scheme: "file",
			fsPath: root,
			path: root,
			toString: () => `file://${root}`,
		};
		const context = {
			signal: new AbortController().signal,
			workspaceFolder: { uri: workspaceUri, name: "root", index: 0 },
			rootRealPath: realpathSync(root),
			gitIgnoreRules: [],
			charsRemaining: 1000,
			callsRemaining: 100,
			log: () => {},
			initialContextPaths: new Set<string>(),
			userModifiedPaths: new Set<string>(),
		} as unknown as import("../services/agentTools").AgentToolContext;
		const workspaceFs = {
			stat: async (uri: vscode.Uri) => {
				const value = statSync(uri.fsPath);
				return { type: value.isDirectory() ? 2 : 1, size: value.size };
			},
			realpath: async (fsPath: string) => realpathSync(fsPath),
			isDirectory: (stat: { type: number; size: number }) => stat.type === 2,
		};

		const notesResult = await resolveSafeUri("notes.txt", context, "read", {}, workspaceFs);
		assert.equal("reason" in notesResult ? notesResult.reason : undefined, "sensitive");
		const externalResult = await resolveSafeUri("external-link", context, "read", {}, workspaceFs);
		assert.equal("reason" in externalResult ? externalResult.reason : undefined, "outside");
		const traversalResult = await resolveSafeUri("../outside.txt", context, "read", {}, workspaceFs);
		assert.equal("reason" in traversalResult ? traversalResult.reason : undefined, "outside");
		const missingResult = await resolveSafeUri("missing.txt", context, "read", {}, workspaceFs);
		assert.equal("reason" in missingResult ? missingResult.reason : undefined, "not_found");
		const skippedResult = await resolveSafeUri(
			"missing.txt",
			context,
			"read",
			{ skipExistenceCheck: true },
			workspaceFs,
		);
		assert.equal(skippedResult.ok, true);
		const enotdirResult = await resolveSafeUri(".env/child.txt", context, "read", {}, workspaceFs);
		assert.equal("reason" in enotdirResult ? enotdirResult.reason : undefined, "not_found");
		const createResult = await resolveSafeUri(
			"missing.txt",
			context,
			"write",
			{ allowCreate: true },
			workspaceFs,
		);
		assert.equal("reason" in createResult ? createResult.reason : undefined, "needsConfirm");

		const remoteContext = {
			...context,
			workspaceFolder: {
				uri: {
					scheme: "vscode-remote",
					fsPath: root,
					path: root,
					toString: () => `vscode-remote://${root}`,
				},
				name: "root",
				index: 0,
			},
		} as unknown as import("../services/agentTools").AgentToolContext;
		const remoteResult = await resolveSafeUri(".env", remoteContext, "read", {}, workspaceFs);
		assert.equal("reason" in remoteResult ? remoteResult.reason : undefined, "sensitive");
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("propose_edit creates files and records then reverts created edits", async () => {
	const base = mkdtempSync(join(tmpdir(), "beget-propose-create-"));
	const root = join(base, "root");
	mkdirSync(root);
	const target = join(root, "created.txt");
	const writes: Array<{ fsPath: string; text: string }> = [];
	const deletions: string[] = [];
	const uriFile = (fsPath: string) => ({
		scheme: "file",
		fsPath,
		path: fsPath,
		toString: () => `file://${fsPath}`,
	});
	const vscodeStub = {
		FileType: { Directory: 2, File: 1 },
		EndOfLine: { CRLF: 2, LF: 1 },
		Uri: {
			file: uriFile,
			joinPath: (baseUri: { fsPath: string }, ...segments: string[]) =>
				uriFile(join(baseUri.fsPath, ...segments)),
		},
		workspace: {
			textDocuments: [] as unknown[],
			fs: {
				stat: async (uri: { fsPath: string }) => {
					const value = statSync(uri.fsPath);
					return { type: value.isDirectory() ? 2 : 1, size: value.size };
				},
				writeFile: async (uri: { fsPath: string }, bytes: Uint8Array) => {
					const text = Buffer.from(bytes).toString("utf8");
					writeFileSync(uri.fsPath, text);
					writes.push({ fsPath: uri.fsPath, text });
				},
				delete: async (uri: { fsPath: string }) => {
					deletions.push(uri.fsPath);
					rmSync(uri.fsPath, { force: true });
				},
			},
			openTextDocument: async (uri: { fsPath: string }) => {
				if (!existsSync(uri.fsPath)) throw new Error("ENOENT");
				const text = readFileSync(uri.fsPath, "utf8");
				return {
					uri,
					isDirty: false,
					eol: 1,
					getText: () => text,
					positionAt: (offset: number) => ({ line: 0, character: offset }),
					save: async () => true,
				};
			},
		},
		WorkspaceEdit: class {},
		Range: class {},
	};
	const tools = loadAgentToolsForTest(vscodeStub, "always");
	const proposeEdit = tools.find((tool) => tool.spec.name === "propose_edit")!;
	let recordedEdit: Record<string, unknown> | undefined;
	const pendingEdits = {
		get: () => undefined,
		setEdit: (
			relPath: string,
			uri: vscode.Uri,
			originalContent: string,
			proposedContent: string,
			created = false,
		) => {
			recordedEdit = { relPath, uri, originalContent, proposedContent, created };
			return { addedLines: 1, removedLines: 0 };
		},
		applyWithTracking: async (uri: vscode.Uri, relPath: string, proposedContent: string) => {
			recordedEdit = { relPath, uri, originalContent: "", proposedContent, created: true };
			return { addedLines: 1, removedLines: 0 };
		},
	};
	const context = {
		signal: new AbortController().signal,
		workspaceFolder: { uri: uriFile(root), name: "root", index: 0 },
		rootRealPath: realpathSync(root),
		gitIgnoreRules: [],
		charsRemaining: 1000,
		callsRemaining: 100,
		log: () => {},
		initialContextPaths: new Set<string>(),
		userModifiedPaths: new Set<string>(),
	} as unknown as import("../services/agentTools").AgentToolContext;
	const result = await proposeEdit.execute(
		{ path: "created.txt", content: "new content" },
		context,
		{
			pendingEdits: pendingEdits as never,
			onPendingEditsUpdated: () => {},
			requestPathApproval: async () => true,
			diffPreview: {} as never,
		},
	);
	assert.equal(result.ok, true);
	assert.deepEqual(writes, [{ fsPath: target, text: "new content" }]);
	assert.equal(recordedEdit?.created, true);
	assert.equal(recordedEdit?.proposedContent, "new content");

	const { AgentEditTracker } = loadPendingEditsForTest(vscodeStub);
	const tracker = new AgentEditTracker();
	tracker.setEdit("created.txt", uriFile(target) as vscode.Uri, "", "new content", true);
	assert.equal(await tracker.revert("created.txt"), true);
	assert.equal(existsSync(target), false);
	assert.deepEqual(deletions, [target]);
	rmSync(base, { recursive: true, force: true });
});

test("shouldConfirmEdit applies the complete confirmation matrix", () => {
	assert.equal(shouldConfirmEdit(true, "never"), true);
	assert.equal(shouldConfirmEdit(false, "never"), false);
	assert.equal(shouldConfirmEdit(true, "protected"), true);
	assert.equal(shouldConfirmEdit(false, "protected"), false);
	assert.equal(shouldConfirmEdit(true, "always"), true);
	assert.equal(shouldConfirmEdit(false, "always"), true);
});

test("propose_edit appends oldText empty and newText to the end", async () => {
	const base = mkdtempSync(join(tmpdir(), "beget-propose-append-"));
	const root = join(base, "root");
	mkdirSync(root);
	const target = join(root, "append.txt");
	writeFileSync(target, "base");
	let appliedText: string | undefined;
	const uriFile = (fsPath: string) => ({
		scheme: "file",
		fsPath,
		path: fsPath,
		toString: () => `file://${fsPath}`,
	});
	const vscodeStub = {
		FileType: { Directory: 2, File: 1 },
		EndOfLine: { CRLF: 2, LF: 1 },
		Uri: {
			file: uriFile,
			joinPath: (baseUri: { fsPath: string }, ...segments: string[]) =>
				uriFile(join(baseUri.fsPath, ...segments)),
		},
		workspace: {
			textDocuments: [] as unknown[],
			fs: {
				stat: async (uri: { fsPath: string }) => {
					const value = statSync(uri.fsPath);
					return { type: value.isDirectory() ? 2 : 1, size: value.size };
				},
				writeFile: async () => {},
				delete: async () => {},
			},
			openTextDocument: async (uri: { fsPath: string }) => ({
				uri,
				isDirty: false,
				eol: 1,
				getText: () => readFileSync(uri.fsPath, "utf8"),
				positionAt: (offset: number) => ({ line: 0, character: offset }),
				save: async () => true,
			}),
		},
		WorkspaceEdit: class {},
		Range: class {},
	};
	const tools = loadAgentToolsForTest(vscodeStub, "never");
	const proposeEdit = tools.find((tool) => tool.spec.name === "propose_edit")!;
	const context = {
		signal: new AbortController().signal,
		workspaceFolder: { uri: uriFile(root), name: "root", index: 0 },
		rootRealPath: realpathSync(root),
		gitIgnoreRules: [],
		charsRemaining: 1000,
		callsRemaining: 100,
		log: () => {},
		initialContextPaths: new Set<string>(),
		userModifiedPaths: new Set<string>(),
	} as unknown as import("../services/agentTools").AgentToolContext;
	const pendingEdits = {
		get: () => undefined,
		setEdit: (_relPath: string, _uri: vscode.Uri, _original: string, proposed: string) => {
			appliedText = proposed;
			return { addedLines: 1, removedLines: 0 };
		},
		applyWithTracking: async (_uri: vscode.Uri, _relPath: string, proposed: string) => {
			appliedText = proposed;
			return { addedLines: 1, removedLines: 0 };
		},
	};
	const result = await proposeEdit.execute(
		{ path: "append.txt", oldText: "", newText: "tail" },
		context,
		{
			pendingEdits: pendingEdits as never,
			onPendingEditsUpdated: () => {},
			requestPathApproval: async () => true,
			diffPreview: {} as never,
		},
	);
	assert.equal(result.ok, true);
	assert.equal(appliedText, "base\ntail");
	rmSync(base, { recursive: true, force: true });
});

test("resolveEditApprovalReason prioritizes always mode and protected edit reasons", () => {
	assert.equal(
		resolveEditApprovalReason({ creating: false, needsConfirm: true, confirmMode: "always" }),
		"always",
	);
	assert.equal(
		resolveEditApprovalReason({ creating: true, needsConfirm: true, confirmMode: "always" }),
		"always",
	);
	assert.equal(
		resolveEditApprovalReason({ creating: true, needsConfirm: false, confirmMode: "protected" }),
		"create",
	);
	assert.equal(
		resolveEditApprovalReason({ creating: false, needsConfirm: true, confirmMode: "protected" }),
		"protected",
	);
	assert.equal(
		resolveEditApprovalReason({ creating: false, needsConfirm: false, confirmMode: "protected" }),
		"any",
	);
});

test("propose_edit passes always approval reason to requestPathApproval", async () => {
	const base = mkdtempSync(join(tmpdir(), "beget-propose-approval-"));
	const root = join(base, "root");
	mkdirSync(root);
	writeFileSync(join(root, "approved.txt"), "before");
	let approvalArgs: [string, string, string, string] | undefined;
	const uriFile = (fsPath: string) => ({
		scheme: "file",
		fsPath,
		path: fsPath,
		toString: () => `file://${fsPath}`,
	});
	const vscodeStub = {
		FileType: { Directory: 2, File: 1 },
		EndOfLine: { CRLF: 2, LF: 1 },
		Uri: {
			file: uriFile,
			joinPath: (baseUri: { fsPath: string }, ...segments: string[]) =>
				uriFile(join(baseUri.fsPath, ...segments)),
		},
		workspace: {
			textDocuments: [] as unknown[],
			fs: {
				stat: async (uri: { fsPath: string }) => {
					const value = statSync(uri.fsPath);
					return { type: value.isDirectory() ? 2 : 1, size: value.size };
				},
				writeFile: async (uri: { fsPath: string }, bytes: Uint8Array) => {
					writeFileSync(uri.fsPath, Buffer.from(bytes).toString("utf8"));
				},
				delete: async () => {},
			},
			openTextDocument: async (uri: { fsPath: string }) => ({
				uri,
				isDirty: false,
				eol: 1,
				getText: () => readFileSync(uri.fsPath, "utf8"),
				positionAt: (offset: number) => ({ line: 0, character: offset }),
				save: async () => true,
			}),
		},
		WorkspaceEdit: class {},
		Range: class {},
	};
	const tools = loadAgentToolsForTest(vscodeStub, "always");
	const proposeEdit = tools.find((tool) => tool.spec.name === "propose_edit")!;
	const context = {
		signal: new AbortController().signal,
		workspaceFolder: { uri: uriFile(root), name: "root", index: 0 },
		rootRealPath: realpathSync(root),
		gitIgnoreRules: [],
		charsRemaining: 1000,
		callsRemaining: 100,
		log: () => {},
		initialContextPaths: new Set<string>(),
		userModifiedPaths: new Set<string>(),
	} as unknown as import("../services/agentTools").AgentToolContext;
	const pendingEdits = {
		get: () => undefined,
		setEdit: () => ({ addedLines: 1, removedLines: 1 }),
		applyWithTracking: async () => undefined,
	};
	const result = await proposeEdit.execute({ path: "approved.txt", content: "after" }, context, {
		pendingEdits: pendingEdits as never,
		onPendingEditsUpdated: () => {},
		requestPathApproval: async (relPath, reason, diff, toolName) => {
			approvalArgs = [relPath, reason, diff, toolName];
			return true;
		},
		diffPreview: {} as never,
	});
	assert.equal(result.ok, true);
	assert.equal(approvalArgs?.[0], "approved.txt");
	assert.equal(approvalArgs?.[1], "always");
	assert.equal(approvalArgs?.[3], "propose_edit");
	assert.equal(readFileSync(join(root, "approved.txt"), "utf8"), "after");
	rmSync(base, { recursive: true, force: true });
});

test("agent runner invalidates cache and tracks user modifications", () => {
	const source = readFileSync("src/services/agentRunner.ts", "utf8");
	assert.match(source, /const userModifiedPaths/);
	assert.match(source, /onDidChangeTextDocument/);
	assert.match(source, /onDidSaveTextDocument/);
	assert.match(source, /onDidCreateFiles/);
	assert.match(source, /onDidDeleteFiles/);
	assert.match(source, /readCache\.clear\(\)/);
	assert.match(source, /runSubscriptions\.dispose\(\)/);
	assert.match(source, /context\.userModifiedPaths\.delete\(relPath\)/);
	assert.match(source, /applyingEditPath === relPath/);
});

test("read_file reports and consumes user modification state", () => {
	const source = readFileSync("src/services/agentTools.ts", "utf8");
	assert.match(source, /modified in the editor since the run started/);
	assert.match(source, /context\.userModifiedPaths\.delete\(resolved\.relPath\)/);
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
	assert.match(
		runnerSource,
		/statusKind: toolResult\.reason === "dirty_pending" \? "pending" : "blocked"/,
	);
	assert.match(chatSource, /vscode\.l10n\.t\("Edit saved; confirm Keep or Revert in the panel\."\)/);
});

test("keep saves dirty open documents and preserves tracking when save fails", () => {
	const source = readFileSync("src/agent/pendingEdits.ts", "utf8");
	assert.match(source, /async keep\(relPath\?: string\): Promise<boolean>/);
	assert.match(source, /const document = vscode\.workspace\.textDocuments\.find/);
	assert.match(source, /if \(document\?\.isDirty\)/);
	assert.match(source, /const saved = await document\.save\(\)/);
	assert.match(source, /if \(!saved\)/);
	assert.match(source, /allSaved = false/);
	assert.match(source, /this\.discard\(edit\.relPath\)/);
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
	assert.deepEqual(toToolFailure(Object.assign(new Error("Failed to save"), { reason: "dirty" })), {
		ok: false,
		content: "Failed to save",
		reason: "dirty",
	});
	assert.equal(toToolFailure(new Error("x".repeat(1_200))).content.length, 1_000);
});

test("path access failures have reason-specific public messages", () => {
	const source = readFileSync("src/services/agentTools.ts", "utf8");
	assert.match(source, /the path is outside the workspace/);
	assert.match(source, /this is a sensitive or ignored path/);
	assert.match(source, /this path is protected/);
	assert.match(source, /the path does not exist inside the workspace/);
});

test("not found hints include basename search guidance", () => {
	const hint = formatNotFoundPathHint("src/features/missing.ts");
	assert.match(hint, /Call list_files with "\*\*\/missing\.ts"/);

	const source = readFileSync("src/services/agentTools.ts", "utf8");
	const diagnosticsStart = source.indexOf('name: "get_diagnostics"');
	assert.ok(diagnosticsStart >= 0);
	const diagnosticsBlock = source.slice(diagnosticsStart, diagnosticsStart + 1_200);
	assert.match(diagnosticsBlock, /parsePathWithLineRange\(.*\)\.path/s);
	assert.match(diagnosticsBlock, /expectedPath !== undefined && expectedPath\.length > 0/);
});

test("revert saves directly after a successful workspace edit", () => {
	const source = readFileSync("src/agent/pendingEdits.ts", "utf8");
	assert.match(source, /if \(!applied\)/);
	assert.match(source, /return await document\.save\(\)/);
	assert.match(source, /document\.isDirty/);
});

test("pending edits stay isolated across sessions", () => {
	type TestEditStore = {
		edits: string[];
		clear(): void;
		getTotals(): { files: number; addedLines: number; removedLines: number };
		getAll(): string[];
	};
	const createStore = (): TestEditStore => ({
		edits: [],
		clear() {
			this.edits = [];
		},
		getTotals() {
			return { files: this.edits.length, addedLines: this.edits.length * 2, removedLines: 1 };
		},
		getAll() {
			return [...this.edits];
		},
	});
	const stores = new SessionPendingEditsStore<TestEditStore>(createStore);

	const sessionA = stores.get("A");
	sessionA.edits.push("src/a.ts");
	const sessionB = stores.get("B");
	sessionB.clear();

	const restoredA = stores.get("A");
	assert.deepEqual(restoredA.getAll(), ["src/a.ts"]);
	assert.deepEqual(restoredA.getTotals(), { files: 1, addedLines: 2, removedLines: 1 });
	assert.deepEqual(stores.get("B").getAll(), []);
});

test("deleting a session removes only its pending edit store", () => {
	const stores = new SessionPendingEditsStore(() => ({ edits: [] as string[] }));
	stores.get("A").edits.push("src/a.ts");
	stores.get("B").edits.push("src/b.ts");

	stores.delete("A");

	assert.deepEqual(stores.get("A").edits, []);
	assert.deepEqual(stores.get("B").edits, ["src/b.ts"]);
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
		/bridge\.postHydratedState[\s\S]*reasoningEffort:\s*getReasoningEffort\(this\.context\)/,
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

test("splitDurationSeconds normalizes rounded minute and hour boundaries", () => {
	assert.deepEqual(splitDurationSeconds(59600), {
		totalSeconds: 60,
		hours: 0,
		minutes: 1,
		seconds: 0,
	});
	assert.deepEqual(splitDurationSeconds(3599600), {
		totalSeconds: 3600,
		hours: 1,
		minutes: 0,
		seconds: 0,
	});
	assert.deepEqual(splitDurationSeconds(-1000), {
		totalSeconds: 0,
		hours: 0,
		minutes: 0,
		seconds: 0,
	});
});

test("duration formatting stays in parity between TypeScript and Webview", () => {
	const rendererPath = join(__dirname, "..", "..", "media", "chat", "chatRenderer.js");
	const rendererSource = readFileSync(rendererPath, "utf8");
	const context = vm.createContext({
		window: { BegetChat: { constants: {} } },
	});
	vm.runInContext(rendererSource, context);
	const begetChat = (
		context as unknown as {
			window: {
				BegetChat: {
					initRenderer: (deps: unknown) => { formatDuration: (milliseconds: number) => string };
				};
			};
		}
	).window.BegetChat;
	const formatDuration = begetChat.initRenderer({
		elements: {
			pendingEditsToggle: { addEventListener: () => undefined, setAttribute: () => undefined },
			pendingEditsList: {
				classList: { toggle: () => false, add: () => undefined },
				replaceChildren: () => undefined,
			},
			pendingEditsChevron: { textContent: "" },
			applyAllEditsBtn: { addEventListener: () => undefined },
			discardAllEditsBtn: { addEventListener: () => undefined },
		},
		core: {
			MESSAGE_TYPES: {},
			resolveLocale: () => "en",
			postMessage: () => undefined,
			t: (_key: string, fallback: string) => fallback,
			constants: { COPY_FEEDBACK_MS: 1500 },
		},
		callbacks: {
			scrollToBottomIfNear: () => undefined,
			scrollChatToBottom: () => undefined,
		},
	}).formatDuration;

	const labels = { hours: "h", minutes: "min", seconds: "s" };
	for (const milliseconds of [0, 59600, 3665000, -1000, Number.NaN]) {
		const expected = joinDurationParts(splitDurationSeconds(milliseconds), labels);
		assert.equal(formatDuration(milliseconds), expected);
	}

	for (const key of ["hours", "minutes", "seconds"] as const) {
		assert.ok(ruTranslations[key]?.trim());
		assert.ok(enTranslations[key]?.trim());
	}
});

test("create permission reason is localized and edit paths are normalized", () => {
	assert.equal(ruTranslations.permissionReasonCreate, "Создание нового файла");
	assert.equal(enTranslations.permissionReasonCreate, "Creating a new file");
	assert.equal(ruTranslations.permissionReasonLabel, "Причина");
	assert.equal(enTranslations.permissionReasonLabel, "Reason");
	const runnerSource = readFileSync("src/services/agentRunner.ts", "utf8");
	assert.match(runnerSource, /normalizeWorkspaceSubpath\(relative\)/);
	assert.match(runnerSource, /normalizeWorkspaceSubpath\(args\.path\)/);
	const rendererSource = readFileSync("media/chat/chatRenderer.js", "utf8");
	assert.match(rendererSource, /reason === "create"/);
	assert.match(rendererSource, /permissionReasonCreate/);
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
	assert.equal(
		canRequestAgentBudgetIncrease({ ...base, iterationLimit: 64, currentIteration: 64 }),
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

test("applyBudgetIncrease keeps both limits capped", () => {
	assert.deepEqual(
		applyBudgetIncrease({ iterationLimit: 10, responseTokenLimit: 4_000 }, 5, 2_000),
		{
			limits: { iterationLimit: 15, responseTokenLimit: 6_000 },
			grew: true,
		},
	);
	assert.deepEqual(applyBudgetIncrease({ iterationLimit: 60 }, 10, 150_000), {
		limits: { iterationLimit: 64, responseTokenLimit: 150_000 },
		grew: true,
	});
	assert.deepEqual(
		applyBudgetIncrease({ iterationLimit: 60, responseTokenLimit: 190_000 }, 1, 50_000),
		{
			limits: { iterationLimit: 61, responseTokenLimit: 200_000 },
			grew: true,
		},
	);
	assert.deepEqual(
		applyBudgetIncrease(
			{ iterationLimit: Number.NaN, responseTokenLimit: Number.POSITIVE_INFINITY },
			Number.NaN,
			Number.NaN,
		),
		{
			limits: { iterationLimit: 0, responseTokenLimit: undefined },
			grew: false,
		},
	);
	assert.deepEqual(applyBudgetIncrease({ iterationLimit: 64 }, 5, 2_000), {
		limits: { iterationLimit: 64, responseTokenLimit: 2_000 },
		grew: false,
	});
});

test("createBudgetIncreaseToolCall normalizes the synthetic budget request", () => {
	const call = createBudgetIncreaseToolCall({
		id: "budget-3",
		additionalIterations: 2.9,
		additionalResponseTokens: 700,
		reason: "The response reached the token limit.",
	});
	assert.equal(call.id, "budget-3");
	assert.equal(call.function.name, "request_budget_increase");
	assert.deepEqual(JSON.parse(call.function.arguments), {
		additionalIterations: 2,
		additionalResponseTokens: 700,
		reason: "The response reached the token limit.",
	});
});

test("assertToolAllowed enforces quota, unknown tools and the read-only policy", () => {
	const tool = { requiresApproval: false };
	assert.equal(countsAgainstCallLimit("read_file"), true);
	assert.equal(countsAgainstCallLimit("request_budget_increase"), false);
	assert.throws(
		() =>
			assertToolAllowed(
				tool,
				{ function: { name: "read_file" } },
				{ readOnly: false, callsRemaining: 0 },
			),
		/tool-call limit/,
	);
	assert.equal(
		assertToolAllowed(
			tool,
			{ function: { name: "request_budget_increase" } },
			{ readOnly: false, callsRemaining: 0 },
		),
		tool,
	);
	assert.throws(
		() =>
			assertToolAllowed(
				undefined,
				{ function: { name: "nope" } },
				{
					readOnly: false,
					callsRemaining: 5,
				},
			),
		/Unknown tool/,
	);
	assert.throws(
		() =>
			assertToolAllowed(
				tool,
				{ function: { name: "propose_edit" } },
				{ readOnly: true, callsRemaining: 5 },
			),
		/read-only/,
	);
});

test("normalizeCacheKey is insensitive to argument order", () => {
	assert.equal(
		normalizeCacheKey("read_file", { path: "a.ts", startLine: 2 }),
		normalizeCacheKey("read_file", { startLine: 2, path: "a.ts" }),
	);
	assert.equal(
		normalizeCacheKey("search_text", { options: { exact: true, scope: "all" } }),
		normalizeCacheKey("search_text", { options: { scope: "all", exact: true } }),
	);
	assert.notEqual(
		normalizeCacheKey("read_file", { path: "a.ts" }),
		normalizeCacheKey("read_file", { path: "b.ts" }),
	);
});

test("addUsage sums token counters and tolerates missing usage", () => {
	assert.equal(addUsage(undefined, undefined), undefined);
	assert.deepEqual(addUsage(undefined, { promptTokens: 10, completionTokens: 5, totalTokens: 15 }), {
		promptTokens: 10,
		completionTokens: 5,
		totalTokens: 15,
		cachedTokens: 0,
	});
	assert.deepEqual(
		addUsage(
			{ promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 3 },
			{ promptTokens: 1, completionTokens: 2, totalTokens: 3, cachedTokens: 1 },
		),
		{ promptTokens: 11, completionTokens: 7, totalTokens: 18, cachedTokens: 4 },
	);
});

test("estimateTokenIncrease stays inside the retry bounds", () => {
	assert.equal(estimateTokenIncrease(undefined), 2_000);
	assert.equal(estimateTokenIncrease(10_000), 5_000);
	assert.equal(estimateTokenIncrease(400_000), 100_000);
	assert.equal(estimateTokenIncrease(Number.NaN), 2_000);
	assert.equal(estimateTokenIncrease(Number.POSITIVE_INFINITY), 2_000);
});

test("only read-only tools are cacheable and denial answers the same way", () => {
	assert.equal(isCacheableTool("read_file"), true);
	assert.equal(isCacheableTool("search_text"), true);
	assert.equal(isCacheableTool("propose_edit"), false);
	assert.deepEqual(deniedToolResult(), {
		ok: false,
		content: "The user denied this tool request.",
	});
});

test("single invocation path keeps guard, cache and approval order", () => {
	const runnerSource = readFileSync("src/services/agentRunner.ts", "utf8");
	assert.equal(runnerSource.match(/tool\.execute\(/g)?.length, 1);
	assert.equal(runnerSource.match(/tool\.requiresApproval/g)?.length, 1);
	const guard = runnerSource.indexOf("assertToolAllowed");
	const cache = runnerSource.indexOf("readCache.get(cacheKey)");
	const approval = runnerSource.indexOf("tool.requiresApproval");
	const deny = runnerSource.indexOf('if (decision === "deny")');
	const execute = runnerSource.indexOf("tool.execute(");
	assert.ok(guard > -1 && guard < cache && cache < approval && approval < execute);
	// The runner delegates formatting to the pure helpers instead of inlining them.
	assert.match(runnerSource, /agentIterationNotice\(iteration \+ 1, iterationLimit\)/);
	assert.match(runnerSource, /budgetGuardMessage\(guardState\)/);
	assert.equal(
		agentIterationNotice(3, 8),
		"[agent iteration 3/8 — internal metadata, do not reply to this line]",
	);
	assert.doesNotMatch(runnerSource.slice(deny, execute), /type: "tool_result"/);
	// The notice text and the guard explanation moved into the pure module.
	assert.doesNotMatch(runnerSource, /internal metadata, do not reply to this line/);
	assert.doesNotMatch(runnerSource, /budgetIncreaseThreshold\(iterationLimit\)/);
});

test("formatRoubles groups thousands and keeps two decimals", () => {
	assert.equal(formatRoubles(1234567.89), "1 234 567,89");
	assert.equal(formatRoubles(0), "0");
	assert.equal(formatRoubles(Number.NaN), "0");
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

test("package.json configuration limits stay synchronized with limits.ts", () => {
	const pkg = JSON.parse(readFileSync(resolve(__dirname, "../../package.json"), "utf8"));
	const props = pkg.contributes.configuration.properties;

	assert.equal(props["begetAi.maxChatHistoryChars"].default, DEFAULT_MAX_CHAT_HISTORY_CHARS);
	assert.equal(props["begetAi.maxChatHistoryChars"].minimum, MIN_MAX_CHAT_HISTORY_CHARS);
	assert.equal(props["begetAi.maxChatHistoryChars"].maximum, MAX_MAX_CHAT_HISTORY_CHARS);
	assert.equal(props["begetAi.maxChatHistoryChars"].scope, "application");

	assert.equal(props["begetAi.maxMessageChars"].default, DEFAULT_MAX_MESSAGE_CHARS);
	assert.equal(props["begetAi.maxMessageChars"].minimum, MIN_MAX_MESSAGE_CHARS);
	assert.equal(props["begetAi.maxMessageChars"].maximum, MAX_MAX_MESSAGE_CHARS);
	assert.equal(props["begetAi.maxMessageChars"].scope, "application");

	assert.equal(props["begetAi.maxChatSessions"].default, DEFAULT_MAX_CHAT_SESSIONS);
	assert.equal(props["begetAi.maxChatSessions"].scope, "application");
	assert.equal(props["begetAi.maxMessagesPerSession"].default, DEFAULT_MAX_MESSAGES_PER_SESSION);
	assert.equal(props["begetAi.maxMessagesPerSession"].scope, "application");

	assert.equal(props["begetAi.agent.maxReadChars"].default, DEFAULT_MAX_AGENT_READ_CHARS);
	assert.equal(props["begetAi.agent.maxReadChars"].minimum, MIN_AGENT_READ_CHARS);
	assert.equal(props["begetAi.agent.maxReadChars"].maximum, MAX_AGENT_READ_CHARS);
	assert.equal(props["begetAi.agent.maxIterations"].default, DEFAULT_MAX_AGENT_ITERATIONS);
	assert.equal(props["begetAi.agent.maxIterations"].minimum, MIN_AGENT_ITERATIONS);
	assert.equal(props["begetAi.agent.maxIterations"].maximum, MAX_AGENT_ITERATIONS_SETTING);

	assert.equal(props["begetAi.maxTokens"].default, DEFAULT_MAX_TOKENS);
	assert.equal(props["begetAi.maxTokens"].minimum, MIN_MAX_TOKENS);
	assert.equal(props["begetAi.maxTokens"].maximum, MAX_MAX_TOKENS);
	assert.equal(props["begetAi.maxTokens"].scope, "application");

	assert.equal(props["begetAi.maxContextTokens"].default, DEFAULT_MAX_CONTEXT_TOKENS);
	assert.equal(props["begetAi.maxContextTokens"].minimum, MIN_MAX_CONTEXT_TOKENS);
	assert.equal(props["begetAi.maxContextTokens"].maximum, MAX_MAX_CONTEXT_TOKENS);
	assert.equal(props["begetAi.maxContextTokens"].scope, "application");

	assert.equal(props["begetAi.timeoutSeconds"].default, DEFAULT_TIMEOUT_SECONDS);
	assert.equal(props["begetAi.timeoutSeconds"].minimum, MIN_TIMEOUT_SECONDS);
	assert.equal(props["begetAi.timeoutSeconds"].maximum, MAX_TIMEOUT_SECONDS);
	assert.equal(props["begetAi.timeoutSeconds"].scope, "application");
});

test("source files do not reintroduce duplicated limit literals", () => {
	const srcRoot = resolve(__dirname, "../../src");
	const mediaRoot = resolve(__dirname, "../../media/chat");
	const magicLimitPattern =
		/\b(?:1_000_000|300_000|250_000|200_000|100_000|40_000|20_000|150|256|300|500)\b/g;
	const violations: string[] = [];

	const walk = (directory: string, extensions: readonly string[]): void => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const absolute = join(directory, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== "test") {
					walk(absolute, extensions);
				}
			} else if (
				entry.isFile() &&
				extensions.some((extension) => entry.name.endsWith(extension)) &&
				entry.name !== "limits.ts"
			) {
				const source = readFileSync(absolute, "utf8");
				const guardedSource = source
					.split("\n")
					.filter((line, index, lines) => {
						if (/\/\s*1_000_000\b/.test(line)) return false;
						if (/1M tokens.*(?:150|256|300|500)/.test(line)) return false;
						if (
							entry.name === "chatCore.js" &&
							/^\s*:\s*150;\s*$/.test(line) &&
							lines
								.slice(Math.max(0, index - 5), index)
								.some((nearby) => nearby.includes("rawSearchDebounce"))
						)
							return false;
						return true;
					})
					.join("\n");
				if (magicLimitPattern.test(guardedSource)) {
					violations.push(absolute);
				}
				magicLimitPattern.lastIndex = 0;
			}
		}
	};

	walk(srcRoot, [".ts"]);
	walk(mediaRoot, [".js"]);
	assert.deepEqual(violations, []);
});
