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
	truncateStepPayloadText,
	STEP_PAYLOAD_TRUNCATION_MARKER,
	formatReviewSourceSummary,
	formatReviewAnalysisInstruction,
	extractCodeFromAnswer,
	normalizeApiBaseUrl,
} from "../utils/chatPure";
import {
	isConfigLikeContextPath,
	isIgnoredByGitIgnore,
	isSensitiveContextPath,
	MASKED_SECRET_MARKER,
	maskFileContent,
	maskGitCredentials,
	parseGitIgnoreRules,
	wouldWriteMaskedPlaceholder,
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
	normalizePolicyPath,
	resolveEditApprovalReason,
	shouldConfirmEdit,
	shouldConfirmFileCreation,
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
	MAX_ITERATIONS_CAP,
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
	AGENT_STEPS_TOTAL_MAX_CHARS,
	AGENT_STEP_ARGS_MAX_CHARS,
	AGENT_STEP_RESULT_MAX_CHARS,
	AGENT_STEP_PERSISTED_FIELD_MAX_CHARS,
	AGENT_STEPS_PERSISTED_TOTAL_MAX_CHARS,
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

test("context security rejects stored credential files", () => {
	assert.equal(isSensitiveContextPath(".git-credentials"), true);
	assert.equal(isSensitiveContextPath(".aws/credentials"), true);
	assert.equal(isSensitiveContextPath("home/.aws/credentials"), true);
	assert.equal(isSensitiveContextPath(".docker/config.json"), true);
	assert.equal(isSensitiveContextPath(".kube/config"), true);
	assert.equal(isSensitiveContextPath("deploy/prod.tfvars"), true);
	assert.equal(isSensitiveContextPath("infra/vars.tfvars.json"), true);
	assert.equal(isSensitiveContextPath("k8s/secrets.yaml"), true);
	assert.equal(isSensitiveContextPath("secret.yml"), true);
	assert.equal(isSensitiveContextPath(".config/gcloud/application_default_credentials.json"), true);
	assert.equal(isSensitiveContextPath(".config/gh/hosts.yml"), true);
	// Bare names stay readable: only the credential directories are flagged.
	assert.equal(isSensitiveContextPath("src/config.ts"), false);
	assert.equal(isSensitiveContextPath("aws/config.example.ts"), false);
	assert.equal(isSensitiveContextPath("docs/secrets.md"), false);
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

test("path policy protects CI, IDE and MCP configuration writes", () => {
	assert.equal(classifyPath(".gitlab-ci.yml", "write"), "confirm");
	assert.equal(classifyPath("Jenkinsfile", "write"), "confirm");
	assert.equal(classifyPath("Jenkinsfile.release", "write"), "confirm");
	assert.equal(classifyPath(".eslintrc.js", "write"), "confirm");
	assert.equal(classifyPath(".eslintrc", "write"), "confirm");
	assert.equal(classifyPath(".babelrc.json", "write"), "confirm");
	assert.equal(classifyPath(".prettierrc", "write"), "confirm");
	assert.equal(classifyPath(".idea/workspace.xml", "write"), "confirm");
	assert.equal(classifyPath(".cursor/mcp.json", "write"), "confirm");
	assert.equal(classifyPath(".mcp.json", "write"), "confirm");
	assert.equal(classifyPath("build.gradle", "write"), "confirm");
	assert.equal(classifyPath("app/build.gradle.kts", "write"), "confirm");
	assert.equal(classifyPath("settings.gradle", "write"), "confirm");
	// Unrelated files inside a project stay writable without a prompt.
	assert.equal(classifyPath("src/eslintrc.ts", "write"), "allow");
	assert.equal(classifyPath("docs/gitlab-ci.md", "write"), "allow");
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

// Anything read from the workspace or printed by a command can reach the API.
test("context credential mask covers non-URL secrets", () => {
	const cases: Array<[string, string]> = [
		["Authorization: Bearer abcdef0123456789abcdef", "Bearer ***"],
		["key=ghp_abcdefghijklmnopqrstuv", "***"],
		["key=github_pat_11ABCDEFG0123456789", "***"],
		["key=sk-proj-1234567890abcdef", "***"],
		["key=AKIAIOSFODNN7EXAMPLE", "***"],
		["key=xoxb-1234567890-abcdefghijkl", "***"],
		["key=AIzaSyD-1234567890abcdefghijklmnop", "***"],
		["key=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefghijklmnop", "***"],
		["export API_TOKEN=abc123def456", "API_TOKEN=***"],
		['apiKey: "abc123def456"', 'apiKey: "***"'],
		["password: 'hunter2hunter2'", "password: '***'"],
		["-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----", "***"],
	];
	for (const [input, expected] of cases) {
		const masked = maskGitCredentials(input);
		assert.ok(masked.includes(expected), `${input} -> ${masked}`);
	}

	// References and innocent identifiers must stay readable.
	const source = [
		"const key = process.env.API_KEY;",
		"this.passwordHash = hash;",
		"const tokenizer = createTokenizer();",
		"const author = 'Ada';",
	].join("\n");
	assert.equal(maskGitCredentials(source), source);
});

// File contents need a placeholder that cannot be written back and a stable line count.
test("maskFileContent uses a unique marker and keeps source code readable", () => {
	const code = [
		"const token expiration is handled below",
		"MAX_TOKEN: number;",
		"API_KEY = config.apiKey;",
		"const literal = 'ghp_aaaaaaaaaaaaaaaaaaaa';",
	].join("\n");
	const masked = maskFileContent(code);
	assert.equal(masked.maskedCount, 1);
	// Code keeps identifiers and types; only the exact token shape is masked.
	assert.ok(masked.text.includes("token expiration"));
	assert.ok(masked.text.includes("MAX_TOKEN: number"));
	assert.ok(masked.text.includes("API_KEY = config.apiKey"));
	assert.ok(masked.text.includes(MASKED_SECRET_MARKER));
	assert.ok(!masked.text.includes("ghp_aaaaaaaaaaaaaaaaaaaa"));
	assert.ok(!masked.text.includes("***"));

	// The loose `NAME = value` rules still apply to config-like files.
	const env = maskFileContent("GITHUB_TOKEN=ghp_aaaaaaaaaaaaaaaaaaaa\nPORT=3000", {
		configLike: true,
	});
	assert.ok(env.text.includes(`${MASKED_SECRET_MARKER}`));
	assert.ok(env.text.includes("PORT=3000"));

	// Lowercase names are masked in config files too.
	const lower = maskFileContent("password=hunter2secret", { configLike: true });
	assert.ok(!lower.text.includes("hunter2secret"));
	assert.equal(lower.maskedCount, 1);
});

test("maskFileContent keeps the line count of multi-line blocks", () => {
	const pem = [
		"before",
		"-----BEGIN RSA PRIVATE KEY-----",
		"AAAA",
		"BBBB",
		"-----END RSA PRIVATE KEY-----",
		"after",
	].join("\n");
	const masked = maskFileContent(pem).text;
	assert.equal(masked.split("\n").length, pem.split("\n").length);
	assert.ok(masked.startsWith("before\n"));
	assert.ok(masked.trimEnd().endsWith("after"));
});

test("maskFileContent is idempotent and never counts an existing marker twice", () => {
	const once = maskFileContent("GITHUB_TOKEN=ghp_aaaaaaaaaaaaaaaaaaaa", { configLike: true });
	const twice = maskFileContent(once.text, { configLike: true });
	assert.equal(twice.text, once.text);
	assert.equal(wouldWriteMaskedPlaceholder(once.text, twice.text), false);
	assert.equal(wouldWriteMaskedPlaceholder("", once.text), true);
	assert.equal(wouldWriteMaskedPlaceholder(once.text, "GITHUB_TOKEN="), false);
});

test("context paths decide whether the loose assignment rules apply", () => {
	for (const relPath of [
		".env",
		".env.local",
		"config/settings.json",
		"docker-compose.yml",
		"Dockerfile",
	]) {
		assert.equal(isConfigLikeContextPath(relPath), true, relPath);
	}
	for (const relPath of ["src/App.ts", "src/utils/contextSecurity.ts", "README.md", "index.js"]) {
		assert.equal(isConfigLikeContextPath(relPath), false, relPath);
	}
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
	// Case folding is a comparison detail only: the returned path must keep the real
	// on-disk casing, otherwise `list_files` reports `src/ui/chatview.ts`.
	assert.equal(
		toRealRelativePath("/Users/xdomus/repo", "/Users/xdomus/repo/src/ui/chatView.ts", "darwin"),
		"src/ui/chatView.ts",
	);
	assert.equal(
		toRealRelativePath("/Users/Repo", "/users/repo/src/UI/ChatView.ts", "darwin"),
		"src/UI/ChatView.ts",
	);
	assert.equal(
		toRealRelativePath("C:\\Repo", "c:\\repo\\src\\ChatView.ts", "win32"),
		"src/ChatView.ts",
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

type PendingEditsTrackerLike = {
	setEdit(
		relPath: string,
		uri: vscode.Uri,
		originalContent: string,
		proposedContent: string,
		created?: boolean,
	): { proposedContent: string; originalContent: string } | undefined;
	applyWithTracking(
		uri: vscode.Uri,
		relPath: string,
		newContent: string,
	): Promise<{ proposedContent: string; originalContent: string } | undefined>;
	get(relPath: string): { proposedContent: string; originalContent: string } | undefined;
	getAll(): { relPath: string }[];
	discard(relPath: string): void;
	revert(relPath?: string): Promise<boolean>;
};

function loadPendingEditsForTest(vscodeStub: Record<string, unknown>): {
	AgentEditTracker: new () => PendingEditsTrackerLike;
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
	return module.exports as { AgentEditTracker: new () => PendingEditsTrackerLike };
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
		// Every glob handed to RelativePattern is recorded to assert the normalization.
		const relativePatterns: string[] = [];
		// The search base matters too: a `dir` argument must scope the search itself
		// instead of being filtered afterwards on a workspace-wide result window.
		const relativePatternBases: string[] = [];
		const vscodeStub = {
			RelativePattern: class {
				constructor(
					public base: unknown,
					public pattern: string,
				) {
					relativePatterns.push(pattern);
					const fsPath = (base as { fsPath?: string } | undefined)?.fsPath;
					relativePatternBases.push(fsPath ?? "");
				}
			},
			Uri: {
				file: uriFile,
				joinPath: (baseUri: { fsPath: string }, ...segments: string[]) =>
					uriFile(join(baseUri.fsPath, ...segments)),
			},
			workspace: {
				findFiles: async () => listedUris,
				asRelativePath: (uri: { fsPath: string }) => relative(root, uri.fsPath).replace(/\\/g, "/"),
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
		// `dir` narrows the search root, so a broad glob cannot push the requested
		// folder out of the result window.
		assert.equal(relativePatternBases.at(-1), join(root, "src", "ui"));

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

		// Glob arguments are normalized before they reach RelativePattern.
		relativePatterns.length = 0;
		const normalizedGlobResult = await listFiles.execute({ glob: "./src//**" }, context, {} as never);
		assert.equal(normalizedGlobResult.ok, true);
		assert.deepEqual(relativePatterns, ["src/**"]);

		const backslashGlobResult = await listFiles.execute(
			{ glob: "src\\ui\\*.ts" },
			context,
			{} as never,
		);
		assert.equal(backslashGlobResult.ok, true);
		assert.deepEqual(relativePatterns.at(-1), "src/ui/*.ts");

		const defaultGlobResult = await listFiles.execute({}, context, {} as never);
		assert.equal(defaultGlobResult.ok, true);
		assert.deepEqual(relativePatterns.at(-1), "**/*");

		for (const invalidGlob of ["../outside/**", "/abs/**", "C:/abs/**", "src/../../etc/**"]) {
			relativePatterns.length = 0;
			const invalidGlobResult = await listFiles.execute({ glob: invalidGlob }, context, {} as never);
			assert.equal(invalidGlobResult.ok, false, `glob ${invalidGlob} must be rejected`);
			assert.match(invalidGlobResult.content, /Invalid glob/);
			assert.deepEqual(relativePatterns, []);
		}

		const nonStringGlobResult = await listFiles.execute({ glob: 42 }, context, {} as never);
		assert.equal(nonStringGlobResult.ok, false);
		assert.match(nonStringGlobResult.content, /Invalid glob/);

		const oversizedGlobResult = await listFiles.execute(
			{ glob: `${"a/".repeat(150)}*.ts` },
			context,
			{} as never,
		);
		assert.equal(oversizedGlobResult.ok, false);
		assert.match(oversizedGlobResult.content, /Invalid glob/);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("search_text reports mode-aware length errors and validates glob", async () => {
	const root = mkdtempSync(join(tmpdir(), "beget-search-text-"));
	try {
		const uriFile = (fsPath: string) => ({
			scheme: "file",
			fsPath,
			path: fsPath,
			toString: () => `file://${fsPath}`,
		});
		const relativePatterns: string[] = [];
		const vscodeStub = {
			RelativePattern: class {
				constructor(
					public base: unknown,
					public pattern: string,
				) {
					relativePatterns.push(pattern);
				}
			},
			Uri: {
				file: uriFile,
				joinPath: (baseUri: { fsPath: string }, ...segments: string[]) =>
					uriFile(join(baseUri.fsPath, ...segments)),
			},
			workspace: {
				findFiles: async () => [],
				asRelativePath: (uri: { fsPath: string }) => relative(root, uri.fsPath).replace(/\\/g, "/"),
				fs: {},
			},
			FileType: { Directory: 2, File: 1 },
		};
		const tools = loadAgentToolsForTest(vscodeStub, "never");
		const searchText = tools.find((tool) => tool.spec.name === "search_text")!;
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

		const longQuery = "a".repeat(201);
		const literalTooLong = await searchText.execute({ query: longQuery }, context, {} as never);
		assert.equal(literalTooLong.ok, false);
		assert.match(literalTooLong.content, /The search query is too long/);
		assert.doesNotMatch(literalTooLong.content, /regular expression/i);

		const regexTooLong = await searchText.execute(
			{ query: longQuery, isRegex: true },
			context,
			{} as never,
		);
		assert.equal(regexTooLong.ok, false);
		assert.match(regexTooLong.content, /The regular expression is too long/);

		const invalidRegex = await searchText.execute(
			{ query: "(unclosed", isRegex: true },
			context,
			{} as never,
		);
		assert.equal(invalidRegex.ok, false);
		assert.match(invalidRegex.content, /Invalid regular expression/);

		// A risky-looking pattern is no longer rejected: the heuristic only adds
		// an advisory note and the worker timeout stays the actual guard.
		const riskyPattern = await searchText.execute(
			{ query: "(a+)+", isRegex: true },
			context,
			{} as never,
		);
		assert.equal(riskyPattern.ok, true);
		assert.match(riskyPattern.content, /nested quantifiers/);

		for (const invalidGlob of ["../outside/**", "/abs/**"]) {
			relativePatterns.length = 0;
			const invalidGlobResult = await searchText.execute(
				{ query: "needle", glob: invalidGlob },
				context,
				{} as never,
			);
			assert.equal(invalidGlobResult.ok, false, `glob ${invalidGlob} must be rejected`);
			assert.match(invalidGlobResult.content, /Invalid glob/);
			assert.deepEqual(relativePatterns, []);
		}

		relativePatterns.length = 0;
		const normalizedGlob = await searchText.execute(
			{ query: "needle", glob: "./src//**" },
			context,
			{} as never,
		);
		assert.equal(normalizedGlob.ok, true);
		assert.deepEqual(relativePatterns, ["src/**"]);

		relativePatterns.length = 0;
		const defaultGlob = await searchText.execute({ query: "needle" }, context, {} as never);
		assert.equal(defaultGlob.ok, true);
		assert.deepEqual(relativePatterns, ["**/*"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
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
		// `skipExistenceCheck` serves enumerated entries, but it must not become a
		// bypass for the realpath check: the symlink still resolves outside.
		const lenientExternalResult = await resolveSafeUri(
			"external-link",
			context,
			"read",
			{ skipExistenceCheck: true },
			workspaceFs,
		);
		assert.equal(
			"reason" in lenientExternalResult ? lenientExternalResult.reason : undefined,
			"outside",
		);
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
	const deleteOptions: Array<{ useTrash?: boolean; recursive?: boolean } | undefined> = [];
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
				readFile: async (uri: { fsPath: string }) =>
					Buffer.from(readFileSync(uri.fsPath, "utf8"), "utf8"),
				delete: async (uri: { fsPath: string }, options?: { useTrash?: boolean }) => {
					deletions.push(uri.fsPath);
					deleteOptions.push(options);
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
	assert.equal(deleteOptions.length, 1);
	// Fields are compared one by one: the options object comes from the test
	// sandbox realm, so a deep equality check would compare prototypes too.
	assert.equal(deleteOptions[0]?.useTrash, true);
	assert.equal(deleteOptions[0]?.recursive, false);

	// A created file that no longer holds the proposed content (formatter, user
	// edit) is not deleted: the revert must fail instead of destroying work.
	const editedTarget = join(root, "edited.txt");
	writeFileSync(editedTarget, "new content");
	const editedTracker = new AgentEditTracker();
	editedTracker.setEdit("edited.txt", uriFile(editedTarget) as vscode.Uri, "", "new content", true);
	writeFileSync(editedTarget, "content changed by the user");
	assert.equal(await editedTracker.revert("edited.txt"), false);
	assert.equal(existsSync(editedTarget), true);
	assert.equal(readFileSync(editedTarget, "utf8"), "content changed by the user");
	assert.equal(deletions.length, 1);

	// A file that disappeared on its own counts as already reverted.
	const goneTarget = join(root, "gone.txt");
	const goneTracker = new AgentEditTracker();
	goneTracker.setEdit("gone.txt", uriFile(goneTarget) as vscode.Uri, "", "new content", true);
	assert.equal(await goneTracker.revert("gone.txt"), true);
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

test("propose_edit rejects an empty oldText and appends only through append", async () => {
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
	const extra = {
		pendingEdits: pendingEdits as never,
		onPendingEditsUpdated: () => {},
		requestPathApproval: async () => true,
		diffPreview: {} as never,
	};
	// An empty oldText is never reinterpreted as an append or as an insertion
	// at the start of the file.
	const emptyOldText = await proposeEdit.execute(
		{ path: "append.txt", oldText: "", newText: "tail" },
		context,
		extra,
	);
	assert.equal(emptyOldText.ok, false);
	assert.match(emptyOldText.content, /oldText must not be empty/);
	assert.equal(appliedText, undefined);
	assert.equal(readFileSync(target, "utf8"), "base");

	const appended = await proposeEdit.execute({ path: "append.txt", append: "tail" }, context, extra);
	assert.equal(appended.ok, true);
	assert.equal(appliedText, "base\ntail");

	const conflicting = await proposeEdit.execute(
		{ path: "append.txt", append: "tail", content: "rewrite" },
		context,
		extra,
	);
	assert.equal(conflicting.ok, false);
	assert.match(conflicting.content, /cannot be combined with content/);

	const properties = proposeEdit.spec.parameters.properties as Record<
		string,
		{ description: string }
	>;
	assert.match(properties.oldText.description, /must not be empty/);
	assert.match(properties.append.description, /Cannot be combined with oldText\/newText or content/);
	rmSync(base, { recursive: true, force: true });
});

test("propose_edit rebases on the file text instead of the stale proposal", () => {
	const source = readFileSync("src/services/agentTools.ts", "utf8");
	// External changes (formatter, user) between two agent edits must not be
	// silently reverted by writing on top of the previous proposal.
	assert.doesNotMatch(source, /existing\?\.proposedContent \?\? fullText/);
	assert.match(source, /let proposedText = fullText;/);
	const rebaseIndex = source.indexOf("existing.proposedContent !== fullText");
	assert.ok(rebaseIndex > -1, "a stale proposal must be detected against the file text");
	const rebaseBlock = source.slice(rebaseIndex, rebaseIndex + 900);
	// The stale record is dropped and the panel refreshed. It must not be
	// re-synchronised in place: `revert` would then overwrite the external edit
	// with the pre-agent text, which is exactly the data loss being fixed here.
	assert.match(rebaseBlock, /pendingEdits\.discard\(resolvedRelPath\)/);
	assert.match(rebaseBlock, /onPendingEditsUpdated\(\)/);
	assert.doesNotMatch(rebaseBlock, /setEdit\(/);
	assert.doesNotMatch(rebaseBlock, /existing\.originalContent/);
	// Dropping the record keeps `applyWithTracking` honest: with no previous
	// record it uses the current text as the revert base.
	const applySource = readFileSync("src/agent/pendingEdits.ts", "utf8");
	assert.match(applySource, /existing\?\.originalContent \?\? currentText/);
	// Rebasing is pointless (and wrong) for a file the agent is creating.
	assert.match(source, /if \(existing && !creating && existing\.proposedContent !== fullText\)/);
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
	// `never` does not turn creation itself into a prompt: only a protected
	// target still asks (and is labelled as such), everything else is silent.
	assert.equal(
		resolveEditApprovalReason({ creating: true, needsConfirm: false, confirmMode: "never" }),
		"any",
	);
	assert.equal(
		resolveEditApprovalReason({ creating: true, needsConfirm: true, confirmMode: "never" }),
		"protected",
	);
	assert.equal(
		resolveEditApprovalReason({ creating: false, needsConfirm: true, confirmMode: "never" }),
		"protected",
	);
});

test("shouldConfirmFileCreation keeps protected targets confirmed in never mode", () => {
	assert.equal(shouldConfirmFileCreation(false, "never"), false);
	assert.equal(shouldConfirmFileCreation(true, "never"), true);
	assert.equal(shouldConfirmFileCreation(false, "protected"), true);
	assert.equal(shouldConfirmFileCreation(true, "protected"), true);
	assert.equal(shouldConfirmFileCreation(false, "always"), true);
	assert.equal(shouldConfirmFileCreation(true, "always"), true);
});

test("propose_edit creates a file inside a missing directory in never mode", async () => {
	const base = mkdtempSync(join(tmpdir(), "beget-propose-newdir-"));
	const root = join(base, "root");
	mkdirSync(root);
	const uriFile = (fsPath: string) => ({
		scheme: "file",
		fsPath,
		path: fsPath,
		toString: () => `file://${fsPath}`,
		with: (change: { path?: string }) => uriFile(change.path ?? fsPath),
	});
	let approvalCalls = 0;
	const vscodeStub = {
		FileType: { Directory: 2, File: 1 },
		EndOfLine: { CRLF: 2, LF: 1 },
		Uri: {
			file: uriFile,
			joinPath: (baseUri: { fsPath: string }, ...segments: string[]) =>
				uriFile(pathModule.join(baseUri.fsPath, ...segments)),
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
				createDirectory: async (uri: { fsPath: string }) => {
					mkdirSync(uri.fsPath, { recursive: true });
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
		setEdit: () => ({ addedLines: 1, removedLines: 0 }),
		applyWithTracking: async () => ({ addedLines: 1, removedLines: 0 }),
	};
	const result = await proposeEdit.execute(
		{ path: "nested/dir/file.ts", content: "export const value = 1;\n" },
		context,
		{
			pendingEdits: pendingEdits as never,
			onPendingEditsUpdated: () => {},
			requestPathApproval: async () => {
				approvalCalls += 1;
				return true;
			},
			diffPreview: {} as never,
		},
	);
	assert.equal(result.ok, true);
	// In `never` mode an ordinary new file is written without a prompt.
	assert.equal(approvalCalls, 0);
	// The intermediate directories are created, otherwise the write cannot happen.
	assert.equal(
		readFileSync(join(root, "nested", "dir", "file.ts"), "utf8"),
		"export const value = 1;\n",
	);
	rmSync(base, { recursive: true, force: true });
});

test("propose_edit confirms a protected new file even in never mode", async () => {
	const base = mkdtempSync(join(tmpdir(), "beget-propose-protected-create-"));
	const root = join(base, "root");
	mkdirSync(root);
	const uriFile = (fsPath: string) => ({
		scheme: "file",
		fsPath,
		path: fsPath,
		toString: () => `file://${fsPath}`,
		with: (change: { path?: string }) => uriFile(change.path ?? fsPath),
	});
	let approvalReason: string | undefined;
	let approvalCalls = 0;
	const vscodeStub = {
		FileType: { Directory: 2, File: 1 },
		EndOfLine: { CRLF: 2, LF: 1 },
		Uri: {
			file: uriFile,
			joinPath: (baseUri: { fsPath: string }, ...segments: string[]) =>
				uriFile(pathModule.join(baseUri.fsPath, ...segments)),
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
				createDirectory: async (uri: { fsPath: string }) => {
					mkdirSync(uri.fsPath, { recursive: true });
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
		setEdit: () => ({ addedLines: 1, removedLines: 0 }),
		applyWithTracking: async () => ({ addedLines: 1, removedLines: 0 }),
	};
	const result = await proposeEdit.execute(
		{ path: ".vscode/settings.json", content: "{}\n" },
		context,
		{
			pendingEdits: pendingEdits as never,
			onPendingEditsUpdated: () => {},
			requestPathApproval: async (_relPath: string, reason: string) => {
				approvalCalls += 1;
				approvalReason = reason;
				return true;
			},
			diffPreview: {} as never,
		},
	);
	assert.equal(result.ok, true);
	// `never` silences ordinary edits only; protected paths stay confirmed.
	assert.equal(approvalCalls, 1);
	assert.equal(approvalReason, "protected");
	assert.equal(readFileSync(join(root, ".vscode", "settings.json"), "utf8"), "{}\n");
	rmSync(base, { recursive: true, force: true });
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
		// The approved flow for existing files goes through the same tracked
		// write path as the immediate flow.
		applyWithTracking: async (_uri: unknown, relPath: string, nextText: string) => {
			writeFileSync(join(root, relPath), nextText);
			return { addedLines: 1, removedLines: 1 };
		},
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

test("propose_edit rejects edits computed before a concurrent change", async () => {
	const base = mkdtempSync(join(tmpdir(), "beget-propose-stale-"));
	const root = join(base, "root");
	mkdirSync(root);
	const target = join(root, "stale.txt");
	writeFileSync(target, "before");
	const uriFile = (fsPath: string) => ({
		scheme: "file",
		fsPath,
		path: fsPath,
		toString: () => `file://${fsPath}`,
	});
	let applied = false;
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
		applyWithTracking: async () => {
			applied = true;
			return { addedLines: 1, removedLines: 1 };
		},
	};
	const result = await proposeEdit.execute({ path: "stale.txt", content: "after" }, context, {
		pendingEdits: pendingEdits as never,
		onPendingEditsUpdated: () => {},
		requestPathApproval: async () => {
			// The user edits the file while the approval prompt is open.
			writeFileSync(target, "user edit");
			return true;
		},
		diffPreview: {} as never,
	});
	assert.equal(result.ok, false);
	assert.equal(result.reason, "dirty");
	assert.equal(applied, false);
	assert.equal(readFileSync(target, "utf8"), "user edit");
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
	assert.match(source, /registerExpectedEdit\(expectedEdits, expectedEditPath\(args\)/);
	assert.match(source, /isExpectedEdit\(expectedEdits, relPath, Date\.now\(\)\)/);
	assert.match(source, /dropExpectedEdit\(expectedEdits, expectedEditPath\(args\)\)/);
	assert.doesNotMatch(source, /applyingEditPath/);
});

test("read_file reports and consumes user modification state", () => {
	const source = readFileSync("src/services/agentTools.ts", "utf8");
	assert.match(source, /modified in the editor since the run started/);
	assert.match(source, /context\.userModifiedPaths\.delete\(resolved\.relPath\)/);
});

test("approved edits reject open dirty documents and reuse the tracked write path", () => {
	const source = readFileSync("src/services/agentTools.ts", "utf8");
	assert.match(source, /workspace\.textDocuments\.find/);
	assert.match(source, /openDocumentBeforeApproval\?\.isDirty/);
	assert.match(source, /Please save it before applying edits/);
	assert.match(source, /currentDocument\.isDirty/);
	assert.match(source, /File changed while waiting for approval/);
	// Changes made while the approval was pending are detected by re-reading
	// the file, not only by inspecting already open documents.
	assert.match(source, /textAfterApproval !== fullText/);
	// The approval flow must not re-implement writing: existing files go through
	// the same tracked path as the immediate flow, and creation state is
	// re-checked after the approval round trip.
	assert.match(
		source,
		/const creatingAfterApproval = completeContentMode && !\(await pathExists\(resolvedUri\)\)/,
	);
	const approvalIndex = source.indexOf("const approved = await extra.requestPathApproval(");
	const applyIndex = source.indexOf("applyWithTracking(", approvalIndex);
	const writeIndex = source.indexOf("workspace.fs.writeFile(", approvalIndex);
	assert.ok(applyIndex > approvalIndex, "approval flow must reuse applyWithTracking");
	assert.ok(
		writeIndex === -1 || writeIndex > applyIndex,
		"direct write only allowed for files that still do not exist",
	);
});

test("dirty pending edits show Keep or Revert instead of retry guidance", () => {
	const toolsSource = readFileSync("src/services/agentTools.ts", "utf8");
	const runnerSource = readFileSync("src/services/agentRunner.ts", "utf8");
	const chatSource = readFileSync("src/ui/chat/chatView.ts", "utf8");
	// propose_edit no longer has a second write path that could leave a
	// "dirty_pending" record behind: saving goes through applyWithTracking.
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
		content: `https://${MASKED_SECRET_MARKER}@example.com failed`,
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
	// The record must be committed only after the content reached the disk.
	const applySource = source.slice(source.indexOf("async applyWithTracking("));
	const saveIndex = applySource.indexOf("const saved = await document.save()");
	const commitIndex = applySource.indexOf("this.edits.set(relPath, edit);");
	assert.ok(saveIndex >= 0 && commitIndex > saveIndex, "record must be committed after save");
	assert.doesNotMatch(
		applySource.slice(0, saveIndex),
		/this\.edits\.set\(relPath, edit\)/,
		"applyWithTracking must not commit the record before the save",
	);
});

test("applyWithTracking keeps no fictitious record when saving fails", async () => {
	const uriFile = (fsPath: string) => ({
		scheme: "file",
		fsPath,
		path: fsPath,
		toString: () => `file://${fsPath}`,
	});
	const targetUri = uriFile("/virtual/file.ts");

	const createHarness = (saveResults: boolean[]) => {
		const state = { text: "original", disk: "original", saves: 0 };
		const document = {
			uri: targetUri,
			get isDirty() {
				return state.text !== state.disk;
			},
			getText: () => state.text,
			positionAt: (offset: number) => ({ offset }),
			save: async () => {
				const result = saveResults[state.saves] ?? false;
				state.saves += 1;
				if (result) {
					state.disk = state.text;
				}
				return result;
			},
		};
		let pendingReplace: { text: string } | undefined;
		const vscodeStub = {
			Range: class {
				constructor(
					public start: unknown,
					public end: unknown,
				) {}
			},
			WorkspaceEdit: class {
				replace(_uri: unknown, _range: unknown, text: string) {
					pendingReplace = { text };
				}
			},
			workspace: {
				textDocuments: [document],
				openTextDocument: async () => document,
				applyEdit: async () => {
					if (!pendingReplace) {
						return false;
					}
					state.text = pendingReplace.text;
					pendingReplace = undefined;
					return true;
				},
				fs: { delete: async () => {}, readFile: async () => Buffer.from(state.disk, "utf8") },
			},
		};
		const { AgentEditTracker } = loadPendingEditsForTest(vscodeStub);
		return { tracker: new AgentEditTracker(), state };
	};

	// No previous record: a failed save must not leave anything behind.
	const fresh = createHarness([false, false]);
	await assert.rejects(fresh.tracker.applyWithTracking(targetUri as never, "file.ts", "next"), {
		message: /Could not save edit to file\.ts\./,
	});
	assert.equal((await fresh.tracker.getAll()).length, 0);
	assert.equal(fresh.state.text, "original");
	assert.equal(fresh.state.disk, "original");

	// Failed rollback save as well: the store still must stay clean.
	const brokenRollback = createHarness([false, false, false]);
	await assert.rejects(
		brokenRollback.tracker.applyWithTracking(targetUri as never, "file.ts", "next"),
	);
	assert.equal(brokenRollback.tracker.get("file.ts"), undefined);

	// Existing record: the previous entry is restored, not overwritten by the failed one.
	const withPrevious = createHarness([false, false]);
	withPrevious.tracker.setEdit("file.ts", targetUri as never, "original", "previous proposal");
	await assert.rejects(
		withPrevious.tracker.applyWithTracking(targetUri as never, "file.ts", "next"),
	);
	assert.equal(withPrevious.tracker.get("file.ts")?.proposedContent, "previous proposal");
	assert.equal(withPrevious.state.disk, "original");

	// Success path still commits the record and writes the content.
	const success = createHarness([true]);
	const committed = await success.tracker.applyWithTracking(targetUri as never, "file.ts", "next");
	assert.equal(committed?.proposedContent, "next");
	assert.equal(success.tracker.get("file.ts")?.proposedContent, "next");
	assert.equal(success.tracker.get("file.ts")?.originalContent, "original");
	assert.equal(success.state.disk, "next");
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

// The .gitignore guard is a safety net, so it must stay close to git syntax:
// escaped markers, anchored patterns, character classes and `**`.
test("gitignore rules follow git syntax for escapes, anchors and classes", () => {
	const escaped = parseGitIgnoreRules("\\#notes.md\n\\!keep.md", "");
	assert.equal(isIgnoredByGitIgnore("#notes.md", escaped), true);
	assert.equal(isIgnoredByGitIgnore("!keep.md", escaped), true);
	assert.equal(isIgnoredByGitIgnore("notes.md", escaped), false);

	// A leading slash anchors the pattern to the .gitignore directory.
	const anchored = parseGitIgnoreRules("/build", "");
	assert.equal(isIgnoredByGitIgnore("build/app.js", anchored), true);
	assert.equal(isIgnoredByGitIgnore("src/build/app.js", anchored), false);
	// A slash inside the pattern anchors it as well; a bare name matches at any depth.
	assert.equal(isIgnoredByGitIgnore("src/gen/a.ts", parseGitIgnoreRules("src/gen", "")), true);
	assert.equal(isIgnoredByGitIgnore("nested/gen/a.ts", parseGitIgnoreRules("gen", "")), true);

	const classes = parseGitIgnoreRules("file[0-9].log\n[abc].txt", "");
	assert.equal(isIgnoredByGitIgnore("file7.log", classes), true);
	assert.equal(isIgnoredByGitIgnore("fileX.log", classes), false);
	assert.equal(isIgnoredByGitIgnore("b.txt", classes), true);
	assert.equal(isIgnoredByGitIgnore("d.txt", classes), false);

	const globstar = parseGitIgnoreRules("**/temp\nlogs/**", "");
	assert.equal(isIgnoredByGitIgnore("temp/a.txt", globstar), true);
	assert.equal(isIgnoredByGitIgnore("a/b/temp/a.txt", globstar), true);
	assert.equal(isIgnoredByGitIgnore("logs/deep/a.txt", globstar), true);

	// Nested .gitignore files only apply inside their own directory.
	const nestedRules = parseGitIgnoreRules("*.tmp", "packages/app");
	assert.equal(isIgnoredByGitIgnore("packages/app/x.tmp", nestedRules), true);
	assert.equal(isIgnoredByGitIgnore("packages/other/x.tmp", nestedRules), false);
});

test("path policy folds case and trailing dots on every platform on purpose", () => {
	assert.equal(normalizePolicyPath("A.TS"), "a.ts");
	assert.equal(normalizePolicyPath("./src/File.TS "), "src/file.ts");
	assert.equal(normalizePolicyPath("Folder./Inner"), "folder/inner");
	// Class is shared between case variants even on a case-sensitive file system:
	// a policy may be stricter than the file system, never looser.
	assert.equal(classifyPath("PACKAGE.JSON", "write"), "confirm");
	assert.equal(classifyPath("Scripts/DEPLOY.SH", "write"), "confirm");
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

// `run_command` is not covered by the file policies, the approval card must say so.
test("run_command approval card warns about the unrestricted shell", () => {
	assert.ok(ruTranslations.permissionCommandWarning?.trim());
	assert.ok(enTranslations.permissionCommandWarning?.trim());
	assert.match(ruTranslations.permissionCommandWarning ?? "", /НЕ ограничена/);
	assert.match(ruTranslations.permissionCommandWarning ?? "", /allowlist/);
	assert.match(enTranslations.permissionCommandWarning ?? "", /NOT limited/);
	// The approval is the real gate: the card must not sell the pattern list as one.
	assert.match(ruTranslations.permissionCommandWarning ?? "", /эвристика/);
	assert.match(enTranslations.permissionCommandWarning ?? "", /heuristic/);
	assert.ok(ruTranslations.permissionUnlistedBinaryWarning?.trim());
	assert.ok(enTranslations.permissionUnlistedBinaryWarning?.trim());

	const rendererSource = readFileSync("media/chat/chatRenderer.js", "utf8");
	assert.match(rendererSource, /permissionCommandWarning/);
	assert.match(rendererSource, /permissionUnlistedBinaryWarning/);
	assert.match(rendererSource, /unlistedBinary/);
	assert.match(rendererSource, /permissionDestructiveCommandWarning/);
	assert.match(rendererSource, /destructiveCommand/);
	assert.match(rendererSource, /unrestricted_shell/);
	assert.match(rendererSource, /tool-permission-notice/);

	const brokerSource = readFileSync("src/ui/chat/toolApprovalBroker.ts", "utf8");
	assert.match(brokerSource, /unrestricted_shell/);

	const cssSource = readFileSync("media/chat/chat.css", "utf8");
	assert.match(cssSource, /\.tool-permission-notice/);
});

// "Allow all" must not become a permanent shell channel for run_command: only a
// plain, unflagged command may be remembered, and the card has to say which of
// the two cases it is showing.
test("run_command approval offers session caching only when replayable", () => {
	assert.ok(ruTranslations.permissionCommandOneTime?.trim());
	assert.ok(enTranslations.permissionCommandOneTime?.trim());
	assert.ok(ruTranslations.permissionCommandSessionApproved?.trim());
	assert.ok(enTranslations.permissionCommandSessionApproved?.trim());
	assert.ok(ruTranslations.permissionCommandSessionNotice?.trim());
	assert.ok(enTranslations.permissionCommandSessionNotice?.trim());

	const rendererSource = readFileSync("media/chat/chatRenderer.js", "utf8");
	assert.match(rendererSource, /permissionCommandOneTime/);
	assert.match(rendererSource, /permissionCommandSessionNotice/);
	assert.match(rendererSource, /message\.name === "run_command" && !message\.sessionApprovable/);
	assert.match(rendererSource, /message\.name !== "request_budget_increase" && !oneTimeOnly/);
	// The card must not offer "allow for this chat" for a command the broker would
	// only remember for one call: the main process decides, the renderer follows.
	assert.match(
		rendererSource,
		/else if \(message\.name === "run_command" && message\.sessionApprovable\)/,
	);
	// The one-time notice belongs to the `if (oneTimeOnly)` branch alone, so a
	// future edit cannot make it render for a cacheable command.
	assert.equal(rendererSource.match(/permissionCommandOneTime/g)?.length, 1);
	assert.match(
		rendererSource,
		/if \(oneTimeOnly\) \{[\s\S]*?permissionCommandOneTime[\s\S]*?\}/,
		"the one-time notice must stay inside the if (oneTimeOnly) branch",
	);
	// The two notices are mutually exclusive branches, so they cannot both render.
	assert.match(
		rendererSource,
		/if \(oneTimeOnly\) \{[\s\S]*permissionCommandOneTime[\s\S]*\} else if \(message\.name === "run_command" && message\.sessionApprovable\) \{[\s\S]*permissionCommandSessionNotice/,
	);
	// No ternary in the notice text: a single expression could render a mixed message.
	assert.doesNotMatch(
		rendererSource,
		/notice\.textContent\s*=\s*oneTimeOnly\s*\?/,
		"the command notices must be separate branches, not one conditional expression",
	);

	const brokerSource = readFileSync("src/ui/chat/toolApprovalBroker.ts", "utf8");
	// The set no longer holds `run_command`: the decision moved to
	// `isReplayableCommand`, and only the budget tool stays one-time by definition.
	const oneTimeSet = /const ONE_TIME_APPROVAL_TOOLS = new Set<string>\(\[([\s\S]*?)\]\);/.exec(
		brokerSource,
	);
	assert.ok(oneTimeSet, "the one-time tool set must exist");
	const oneTimeMembers = oneTimeSet[1] ?? "";
	assert.match(oneTimeMembers, /BUDGET_INCREASE_TOOL_NAME/);
	assert.doesNotMatch(oneTimeMembers, /RUN_COMMAND_TOOL_NAME/);
	assert.match(brokerSource, /cacheInSession/);
	// Raw text goes to the predicate, the normalized text is the approval key.
	assert.match(brokerSource, /isReplayableCommand\(args\.command\)/);
	assert.match(brokerSource, /normalizeCommandText\(args\.command\)/);
	assert.match(brokerSource, /sessionApprovable/);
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
	// A single increment is bounded by the hard run cap, not by the setting maximum.
	assert.deepEqual(
		normalizeBudgetIncreaseArgs({ additionalIterations: 99, additionalResponseTokens: 200 }),
		{ additionalIterations: MAX_ITERATIONS_CAP, additionalResponseTokens: 500 },
	);
	assert.ok(MAX_ITERATIONS_CAP > MAX_AGENT_ITERATIONS_SETTING);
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

test("agent step localization keys exist and the renderer wires the step list", () => {
	for (const key of [
		"agentSteps",
		"agentStepArgs",
		"agentStepResult",
		"agentStepRunning",
		"agentStepOk",
		"agentStepError",
	] as const) {
		assert.ok(ruTranslations[key]?.trim());
		assert.ok(enTranslations[key]?.trim());
	}
	assert.equal(ruTranslations.agentSteps, "Шаги агента");
	assert.equal(enTranslations.agentSteps, "Agent steps");

	// Tool names are implementation details: the step header leads with a
	// localized action title and keeps the raw name as a secondary label.
	for (const key of [
		"toolReadFile",
		"toolProposeEdit",
		"toolGetDiagnostics",
		"toolListFiles",
		"toolSearchText",
		"toolRequestBudgetIncrease",
		"toolHintWorkspace",
		"toolHintEditReplace",
		"toolHintEditAppend",
		"toolHintEditFull",
		"toolRunCommand",
	] as const) {
		assert.ok(ruTranslations[key]?.trim());
		assert.ok(enTranslations[key]?.trim());
	}

	const rendererSource = readFileSync("media/chat/chatRenderer.js", "utf8");
	assert.match(rendererSource, /function renderAgentSteps\(metadata\)/);
	assert.match(rendererSource, /const AGENT_TOOL_LABELS = \{/);
	assert.match(rendererSource, /read_file: \["toolReadFile", "Reading file"\]/);
	assert.match(rendererSource, /propose_edit: \["toolProposeEdit", "Editing file"\]/);
	assert.match(rendererSource, /get_diagnostics: \["toolGetDiagnostics", "Checking diagnostics"\]/);
	assert.match(rendererSource, /run_command: \["toolRunCommand", "Running command"\]/);
	assert.match(rendererSource, /function resolveToolLabel\(toolName\)/);
	assert.match(rendererSource, /name\.textContent = tool\.label;/);
	// The raw tool name is not a header label any more: it lives in its own
	// collapsed "Command" payload block placed before the arguments.
	assert.doesNotMatch(rendererSource, /className = "agent-step-tool"/);
	assert.match(rendererSource, /const commandText = readFileTarget/);
	assert.match(rendererSource, /"agentStepCommand",\s*"Command",\s*commandText,/);
	assert.match(rendererSource, /"agentStepCopyCommand",\s*"Copy command",/);
	assert.ok(ruTranslations.agentStepCommand?.trim());
	assert.ok(enTranslations.agentStepCommand?.trim());
	assert.ok(ruTranslations.agentStepCopyCommand?.trim());
	assert.ok(enTranslations.agentStepCopyCommand?.trim());
	assert.match(rendererSource, /className = "agent-steps"/);
	assert.match(rendererSource, /renderAgentSteps\(metadata\)/);
	assert.match(rendererSource, /renderAgentSteps,/);

	// In an assistant bubble the step list comes before the answer text, matching
	// the slot order of the streaming bubble (status, thinking, steps, text).
	assert.match(
		rendererSource,
		/const agentSteps = renderAgentSteps\(metadata\);[\s\S]*?bubble\.appendChild\(agentSteps\);[\s\S]*?const codePattern = /,
	);
	// Exactly one insertion point for the steps of an assistant message.
	assert.equal(rendererSource.match(/bubble\.appendChild\(agentSteps\);/g)?.length, 1);

	// Every finished step shows how long the tool call took; the duration is
	// derived from startedAt/finishedAt and reuses the existing formatDuration.
	assert.match(rendererSource, /className = "agent-step-duration"/);
	assert.match(rendererSource, /duration\.textContent = formatDuration\(finishedAt - startedAt\);/);
	assert.match(
		rendererSource,
		/Number\.isFinite\(startedAt\) && Number\.isFinite\(finishedAt\) && finishedAt >= startedAt/,
	);

	// Collapsed headers expose a short hint taken from the tool arguments, so a
	// step stays identified without opening the payload blocks.
	assert.match(rendererSource, /function extractStepHint\(args\)/);
	assert.match(rendererSource, /const AGENT_STEP_HINT_MAX_CHARS = 80;/);
	assert.match(rendererSource, /className = "agent-step-hint"/);
	assert.match(rendererSource, /hint\.textContent = hintText;/);
	// A read_file hint shows the bare file name plus the line range, while the
	// hover title and the "Command" block keep the full workspace path.
	assert.match(rendererSource, /function resolveReadFileTarget\(args\)/);
	assert.match(rendererSource, /function formatReadFileTarget\(target\)/);
	assert.match(rendererSource, /function formatReadFileHint\(target\)/);
	assert.match(rendererSource, /function fileNameOf\(path\)/);
	assert.match(rendererSource, /const name = fileNameOf\(target\.path\);/);
	assert.match(rendererSource, /return `\$\{name\} \$\{from\} \.\.\. \$\{end\}`;/);
	// propose_edit hides both the snippet and the workspace path: the hint names
	// the file and the edit shape only ("OldText -> NewText", "Full").
	assert.match(rendererSource, /function resolveProposeEditTarget\(args\)/);
	assert.match(rendererSource, /function formatProposeEditHint\(target\)/);
	assert.match(rendererSource, /const PROPOSE_EDIT_MODE_KEYS = \{/);
	assert.match(rendererSource, /replace: \["toolHintEditReplace", "OldText -> NewText"\]/);
	assert.match(rendererSource, /full: \["toolHintEditFull", "Full"\]/);
	assert.match(rendererSource, /hintText = formatProposeEditHint\(editTarget\);/);
	assert.match(rendererSource, /hintTitle = formatReadFileTarget\(readFileTarget\);/);
	assert.match(rendererSource, /hint\.title = hintTitle;/);
	assert.match(rendererSource, /const commandText = readFileTarget/);
	// The hint is derived from whitelisted argument keys and never from markup.
	assert.match(rendererSource, /for \(const key of AGENT_STEP_HINT_KEYS\)/);
	// The fallback keeps the first line of a non JSON payload and returns both the
	// shortened label and the full value used as hover title.
	assert.match(rendererSource, /const firstLine = text\.split\(\/\\r\?\\n\/, 1\)\[0\];/);
	assert.match(rendererSource, /return \{ text: shortenStepHint\(firstLine\), title: firstLine \};/);
	// Every tool hint shows the bare file name, never the full workspace path:
	// path-like argument keys go through fileNameOf and keep the full value only
	// in the hover title of the hint.
	assert.match(
		rendererSource,
		/const AGENT_STEP_PATH_KEYS = new Set\(\["path", "relPath", "file", "targetFile"\]\);/,
	);
	assert.match(rendererSource, /const genericHint = extractStepHint\(step\.args\);/);
	assert.match(rendererSource, /let hintText = genericHint\.text;/);
	assert.match(rendererSource, /let hintTitle = genericHint\.title;/);
	assert.match(
		rendererSource,
		/AGENT_STEP_PATH_KEYS\.has\(key\)[\s\S]*?shortenStepHint\(fileNameOf\(value\)\)/,
	);
	assert.doesNotMatch(rendererSource, /hint\.innerHTML/);

	// The summary shows the run aggregates: total count always, failed and
	// running counts only when they exist.
	assert.ok(ruTranslations.agentStepsFailed?.trim());
	assert.ok(enTranslations.agentStepsFailed?.trim());
	assert.ok(ruTranslations.agentStepsRunning?.trim());
	assert.ok(enTranslations.agentStepsRunning?.trim());
	assert.match(rendererSource, /function createAgentStepsSummary\(steps\)/);
	assert.match(rendererSource, /className = "agent-steps-failed"/);
	assert.match(rendererSource, /className = "agent-steps-running"/);
	assert.match(rendererSource, /if \(step\?\.status === "error"\) failed \+= 1;/);
	assert.match(rendererSource, /summary\.appendChild\(createAgentStepsSummary\(steps\)\);/);
	assert.doesNotMatch(rendererSource, /summary\.innerHTML/);

	const cssSource = readFileSync("media/chat/chat.css", "utf8");
	assert.match(cssSource, /\.agent-steps-summary \{/);
	assert.match(cssSource, /\.agent-step-title \{/);
	assert.match(cssSource, /\.agent-step-hint \{/);
	assert.match(cssSource, /\.agent-steps \{/);
	assert.match(cssSource, /\.agent-step-payload\s*>\s*pre \{/);
	assert.match(cssSource, /\.agent-step-duration \{/);

	// Only the newest steps are rendered up front; the older ones sit behind a
	// single "show earlier steps" button with the exact hidden count.
	assert.ok(ruTranslations.agentStepsShowMore?.trim());
	assert.ok(enTranslations.agentStepsShowMore?.trim());
	assert.match(rendererSource, /const AGENT_STEPS_VISIBLE_MAX = 20;/);
	assert.match(rendererSource, /function createStepRow\(step\)/);
	assert.match(rendererSource, /for \(const step of steps\.slice\(hiddenCount\)\)/);
	assert.match(rendererSource, /className = "agent-steps-more"/);
	assert.match(rendererSource, /agentStepsShowMore/);
	assert.match(rendererSource, /list\.insertBefore\(fragment, list\.firstChild\);/);
	assert.match(rendererSource, /more\.remove\(\);/);
	assert.doesNotMatch(rendererSource, /more\.innerHTML/);
	assert.match(cssSource, /\.agent-steps-more \{/);

	// Step payloads are copyable, and copying must not toggle the collapsible
	// block: the copy button stops both the click and the default summary action.
	assert.match(
		rendererSource,
		/function createStepPayload\(titleKey, fallback, text, copyLabelKey, copyFallbackLabel\)/,
	);
	assert.match(rendererSource, /createCopyButton\(text, copyLabelKey, copyFallbackLabel\)/);
	assert.match(rendererSource, /copy\.addEventListener\("click", \(event\) => \{/);
	assert.match(rendererSource, /event\.preventDefault\(\);\n\s*event\.stopPropagation\(\);/);
	assert.match(rendererSource, /"agentStepCopyArgs", "Copy arguments"/);
	assert.match(rendererSource, /"agentStepCopyResult", "Copy result"/);
	assert.ok(ruTranslations.agentStepCopyArgs?.trim());
	assert.ok(enTranslations.agentStepCopyArgs?.trim());
	assert.ok(ruTranslations.agentStepCopyResult?.trim());
	assert.ok(enTranslations.agentStepCopyResult?.trim());
	assert.match(cssSource, /\.agent-step-payload\s*>\s*summary \{/);
	assert.match(cssSource, /\.agent-step-payload\s*>\s*summary \.copy-btn \{/);

	// Steps collapse individually: the row itself is a <details> whose summary is
	// the header, and only running or failed steps start expanded.
	assert.match(rendererSource, /const row = document\.createElement\("details"\);/);
	assert.match(rendererSource, /row\.open = status !== "ok";/);
	assert.match(rendererSource, /const header = document\.createElement\("summary"\);/);
	assert.match(cssSource, /\.agent-step>summary \{/);
	assert.match(cssSource, /\.agent-step>summary::before \{/);
	assert.match(cssSource, /\.agent-step\[open\]>summary::before \{/);
	// Status is conveyed by an icon plus the localized label; the icon is purely
	// decorative and never built from markup.
	assert.match(rendererSource, /const AGENT_STEP_STATUS_ICONS = \{/);
	assert.match(rendererSource, /className = "agent-step-status-icon"/);
	assert.match(rendererSource, /statusIcon\.setAttribute\("aria-hidden", "true"\);/);
	assert.match(rendererSource, /statusLabel\.append\(statusIcon, statusText\);/);
	assert.doesNotMatch(rendererSource, /statusIcon\.innerHTML/);

	// The live step list is bounded by a total character budget mirrored through
	// the webview template payload.
	assert.equal(AGENT_STEPS_TOTAL_MAX_CHARS, 32_000);
	const htmlSource = readFileSync("media/chat/chat.html", "utf8");
	assert.match(htmlSource, /data-agent-steps-total-max-chars="\{\{AGENT_STEPS_TOTAL_MAX_CHARS\}\}"/);
	const builderSource = readFileSync("src/ui/chat/chatHtmlBuilder.ts", "utf8");
	assert.match(builderSource, /\{\{AGENT_STEPS_TOTAL_MAX_CHARS\}\}/);
	const coreSource = readFileSync("media/chat/chatCore.js", "utf8");
	assert.match(coreSource, /AGENT_STEPS_TOTAL_MAX_CHARS/);
	const chatSource = readFileSync("media/chat/chat.js", "utf8");
	assert.match(chatSource, /function trimLiveAgentSteps\(keepId\)/);
	assert.match(chatSource, /AGENT_STEPS_TOTAL_MAX_CHARS/);
	// Successful steps are evicted first, so the errors of a run stay visible.
	assert.match(chatSource, /const leftRank = left\.step\.status === "ok" \? 0 : 1;/);
	assert.match(chatSource, /if \(step\.id === keepId\) continue;/);

	// A retried call id reopens its own step instead of adding another one, so a
	// retry costs no extra slot of the budget; only the attempt counter grows and
	// the header labels it as a retry.
	assert.match(chatSource, /function findLiveStepIndex\(id\)/);
	assert.match(chatSource, /step\.attempt = \(Number\(step\.attempt\) \|\| 1\) \+ 1;/);
	assert.doesNotMatch(chatSource, /liveAgentSteps\.filter\(\(step\) => step\.id === id\)/);
	assert.match(rendererSource, /className = "agent-step-retry"/);
	assert.match(rendererSource, /t\("agentStepRetry", "Retry"\)/);
	assert.ok(ruTranslations.agentStepRetry?.trim());
	assert.ok(enTranslations.agentStepRetry?.trim());
	assert.match(cssSource, /\.agent-step-retry \{/);
	// The host tracker reopens the step of the same id as well.
	const viewSourceForRetry = readFileSync("src/ui/chat/chatView.ts", "utf8");
	assert.match(viewSourceForRetry, /private findIndex\(id: string\): number \{/);
	assert.match(viewSourceForRetry, /attempt: \(existing\.attempt \?\? 1\) \+ 1,/);
	assert.match(
		viewSourceForRetry,
		/let victim = this\.steps\.findIndex\(\(step\) => step\.status === "ok"\);/,
	);

	// The transient status line must be reset together with the live step list,
	// otherwise a stale label survives the request that produced it.
	assert.match(chatSource, /function clearAgentStatus\(\)/);
	assert.match(chatSource, /function getAgentStatusElement\(\)/);
	assert.match(
		chatSource,
		/function resetLiveAgentSteps\(\) \{[\s\S]*?clearAgentStatus\(\);[\s\S]*?\}/,
	);
	// Both branches of the loading event drop the transient run UI, so neither a
	// cancelled nor a finished request leaves a stale live step list behind.
	assert.match(
		chatSource,
		/message\.type === "loading"\) \{[\s\S]{0,400}?stopLoadingIndicator\(\);[\s\S]{0,400}?resetLiveAgentSteps\(\);/,
	);
	assert.doesNotMatch(chatSource, /agentStatusElement\.textContent/);
});

test("persisted agent step budget is defined once and applied on save", () => {
	// The storage budget is independent from the webview (presentation) budget:
	// the session keeps every step but shortens payloads.
	assert.equal(AGENT_STEP_PERSISTED_FIELD_MAX_CHARS, 1_000);
	assert.equal(AGENT_STEPS_PERSISTED_TOTAL_MAX_CHARS, 8_000);
	assert.ok(AGENT_STEPS_PERSISTED_TOTAL_MAX_CHARS < AGENT_STEPS_TOTAL_MAX_CHARS);

	const metadataSource = readFileSync("src/utils/chatMetadataPure.ts", "utf8");
	assert.match(metadataSource, /export function trimAgentStepsForStorage\(/);
	assert.match(
		metadataSource,
		/if \(options\.agentSteps\?\.length\) \{[\s\S]*?metadata\.agentSteps = trimAgentStepsForStorage\(options\.agentSteps\);/,
	);

	// Legacy sessions are normalized on append and on copy as well.
	const storeSource = readFileSync("src/chat/sessionStore.ts", "utf8");
	assert.match(storeSource, /private normalizeMetadata\(/);
	assert.match(storeSource, /copy\.agentSteps = trimAgentStepsForStorage\(copy\.agentSteps\);/);
	// The declaration plus the append and copy call sites must all be present.
	const normalizeCallSites = storeSource.match(/normalizeMetadata\(/g)?.length ?? 0;
	assert.ok(
		normalizeCallSites >= 3,
		`expected >= 3 normalizeMetadata usages, got ${normalizeCallSites}`,
	);

	// The live webview payload must stay independent from the stored copy, so the
	// chat view posts the full snapshot while the session stores the trimmed one.
	const viewSource = readFileSync("src/ui/chat/chatView.ts", "utf8");
	assert.match(viewSource, /const liveAgentSteps = agentStepTracker\.snapshot\(\);/);
	assert.match(viewSource, /metadata: liveAgentSteps\.length/);
});

test("cancelled agent runs keep their collected steps in the history", () => {
	const storeSource = readFileSync("src/chat/sessionStore.ts", "utf8");
	// The cancellation marker accepts the executed steps and re-applies the budget.
	assert.match(
		storeSource,
		/markLastMessageCancelled\(\s*sessionId: string,\s*role: ChatMessage\["role"\],\s*agentSteps\?: readonly AgentStep\[\],?\s*\)/,
	);
	assert.match(
		storeSource,
		/if \(agentSteps\?\.length\) \{[\s\S]*?message\.metadata\.agentSteps = trimAgentStepsForStorage\(agentSteps\);/,
	);

	// The tracker lives outside the try block so the catch path can read it.
	const viewSource = readFileSync("src/ui/chat/chatView.ts", "utf8");
	assert.match(
		viewSource,
		/let userMessageAdded = false;[\s\S]*?const agentStepTracker = new AgentStepTracker\(\);[\s\S]*?try \{/,
	);
	assert.match(
		viewSource,
		// Whitespace-tolerant: the call may be inlined or wrapped by Prettier, and a
		// trailing comma is added only in the wrapped form.
		/markLastMessageCancelled\(\s*requestSessionId,\s*"user",\s*agentStepTracker\.snapshot\(\),?\s*\);/,
	);
	// A cancellation before the user message was persisted must not attach the steps
	// to a foreign message; the dropped payload is logged instead.
	assert.match(
		viewSource,
		/if \(userMessageAdded\) \{[\s\S]*?markLastMessageCancelled\([\s\S]*?\} else \{[\s\S]*?Dropped \$\{droppedSteps\.length\} agent step\(s\)/,
	);
	// The cancelled transcript is re-hydrated for the active session, so the steps
	// of the interrupted run are rendered from the stored metadata.
	// Anchored without a character budget: the `postSessionSummaries()` call that
	// precedes the cancel branch must be the one directly followed by the
	// `isActiveRequestSession` guard, comments in between are tolerated.
	assert.match(
		viewSource,
		/this\.postSessionSummaries\(\);\s*if \(isActiveRequestSession\) \{\s*(?:\/\/[^\n]*\n\s*)*this\.postHydratedState\(\);\s*\}\s*return;/,
	);
	// Exactly one tracker per request: no shadowing declaration inside the try block.
	assert.equal(viewSource.match(/new AgentStepTracker\(\)/g)?.length, 1);

	// The renderer shows the steps of a non-assistant (cancelled) message too.
	const rendererSource = readFileSync("media/chat/chatRenderer.js", "utf8");
	assert.match(
		rendererSource,
		/const cancelledSteps = renderAgentSteps\(metadata\);[\s\S]*?if \(cancelledSteps\) bubble\.appendChild\(cancelledSteps\);/,
	);
});

test("a tool step is reported once and transient run UI never outlives the request", () => {
	const chatSource = readFileSync("media/chat/chat.js", "utf8");

	// The live step list renders the call and its state, so the agentTool handler
	// must not duplicate the same call in the status line.
	const agentToolHandler = chatSource.match(
		/if \(message\.type === "agentTool"\) \{[\s\S]*?\n {8}\}/,
	)?.[0];
	assert.ok(agentToolHandler, "expected an agentTool handler");
	assert.match(agentToolHandler, /appendLiveAgentStep\(message\);/);
	assert.doesNotMatch(agentToolHandler, /getAgentStatusElement\(\)/);

	// The status line is re-anchored into the status slot of the streaming bubble,
	// with the transcript as the only fallback.
	assert.match(chatSource, /if \(!agentStatusElement\.isConnected\)/);
	assert.match(
		chatSource,
		/const slot = rendererApi\.getStreamingSlot\("agent-status-slot"\);[\s\S]*?slot\.replaceChildren\(agentStatusElement\);[\s\S]*?messages\.appendChild\(agentStatusElement\);/,
	);
	// The renderer builds a fresh list element per tool event, so the collapsed
	// state is carried over from the previous list; only the first list of a run
	// is expanded automatically.
	assert.match(
		chatSource,
		/if \(liveAgentStepsElement\) \{\s*details\.open = liveAgentStepsElement\.open;\s*\} else \{\s*details\.open = true;\s*\}/,
	);
	// The live step list is rendered into the steps slot of the same bubble.
	assert.match(chatSource, /function anchorLiveAgentSteps\(details\)/);
	assert.match(
		chatSource,
		/const slot = rendererApi\.getStreamingSlot\("agent-steps-slot"\);[\s\S]*?slot\.replaceChildren\(details\);/,
	);
	// The slots are created together with the streaming bubble and the already
	// created transient run UI is moved into them right away.
	const rendererSlotSource = readFileSync("media/chat/chatRenderer.js", "utf8");
	assert.match(rendererSlotSource, /function getStreamingSlot\(name\)/);
	assert.match(
		rendererSlotSource,
		/bubble\.innerHTML =\s*`<div class="agent-status-slot"><\/div>` \+/,
	);
	assert.match(
		rendererSlotSource,
		/onStreamingAssistantCreated\(\);[\s\S]*?scrollChatToBottom\(\);/,
	);
	assert.match(chatSource, /onStreamingAssistantCreated: reanchorLiveRunUi,/);
	// The old transcript-level anchoring is gone.
	assert.doesNotMatch(chatSource, /liveAgentStepsElement\.before\(agentStatusElement\);/);

	// A reference to a streaming bubble that the transcript no longer contains
	// (hydration, session switch, removed row) must be dropped, otherwise the
	// chunks and the transient run UI are written into a detached node.
	assert.match(
		rendererSlotSource,
		/function dropDetachedStreamingAssistant\(\) \{\s*if \(streamingAssistantRow && !streamingAssistantRow\.isConnected\) \{\s*streamingAssistantRow = null;/,
	);
	assert.match(
		rendererSlotSource,
		/function getStreamingSlot\(name\) \{\s*[\s\S]*?dropDetachedStreamingAssistant\(\);/,
	);
	assert.match(
		rendererSlotSource,
		/function updateStreamingAssistantChunk\(message\) \{\s*dropDetachedStreamingAssistant\(\);/,
	);
	// A lazily created slot is placed at its canonical position instead of being
	// appended after the answer text: order is status, thinking, steps, text.
	assert.match(
		rendererSlotSource,
		/const STREAMING_SLOT_ORDER = \["agent-status-slot", "thinking-container", "agent-steps-slot", "stream-text"\];/,
	);
	assert.match(
		rendererSlotSource,
		/function insertStreamingSlot\(bubble, slot\) \{[\s\S]*?const nextSibling = Array\.from\(bubble\.children\)\.find\(\(child\) => \{[\s\S]*?bubble\.insertBefore\(slot, nextSibling\);/,
	);
	assert.match(
		rendererSlotSource,
		/insertStreamingSlot\(bubble, slot\);\s*\n\s*\}\s*\n\s*return slot;/,
	);
	// The old "append after the text" placement is gone.
	assert.doesNotMatch(rendererSlotSource, /bubble\.insertBefore\(slot, textElement\);/);
	// Hydration rebuilds the transcript and clears the stale streaming bubble first.
	assert.match(
		chatSource,
		/resetLiveAgentSteps\(\);\s*(?:\/\/[^\n]*\n\s*)*rendererApi\.clearStreamingAssistant\(\);\s*messages\.replaceChildren\(\);/,
	);

	// A failed request clears the live run UI and the partially streamed bubble
	// before the error bubble is added.
	assert.match(
		chatSource,
		/if \(message\.type === "error"\) \{[\s\S]*?resetLiveAgentSteps\(\);[\s\S]*?rendererApi\.clearStreamingAssistant\(\);[\s\S]*?rendererApi\.addMessage\("assistant", message\.text, true\);/,
	);
});

test("the streaming bubble factory cannot re-enter itself", () => {
	const chatSource = readFileSync("media/chat/chat.js", "utf8");
	const rendererSource = readFileSync("media/chat/chatRenderer.js", "utf8");

	// A single factory builds the streaming row and its slots.
	assert.equal(rendererSource.match(/function createStreamingAssistantRow\(\)/g)?.length, 1);
	// The chunk path reuses that factory instead of assembling the bubble inline.
	assert.match(
		rendererSource,
		/function updateStreamingAssistantChunk\(message\) \{\s*dropDetachedStreamingAssistant\(\);\s*if \(!streamingAssistantRow\) createStreamingAssistantRow\(\);/,
	);

	// The callback fired from inside the factory needs a lookup that never
	// creates a bubble, otherwise slot access re-enters the factory forever.
	assert.match(rendererSource, /getExistingStreamingSlot,/);
	const existingSlotFn = rendererSource.match(
		/function getExistingStreamingSlot\(name\) \{[\s\S]*?\n {8}\}/,
	)?.[0];
	assert.ok(existingSlotFn, "expected getExistingStreamingSlot");
	assert.doesNotMatch(existingSlotFn, /createStreamingAssistantRow/);
	assert.match(existingSlotFn, /if \(!streamingAssistantRow\) return null;/);

	const reanchorFn = chatSource.match(/function reanchorLiveRunUi\(\) \{[\s\S]*?\n {4}\}/)?.[0];
	assert.ok(reanchorFn, "expected reanchorLiveRunUi");
	assert.match(reanchorFn, /rendererApi\.getExistingStreamingSlot\("agent-status-slot"\)/);
	assert.match(reanchorFn, /rendererApi\.getExistingStreamingSlot\("agent-steps-slot"\)/);
	// getStreamingSlot() implicitly creates the bubble, so it must not be used here.
	assert.doesNotMatch(reanchorFn, /rendererApi\.getStreamingSlot\(/);
});

test("agent step payloads stay identical when truncated twice", () => {
	// The host bounds every payload before posting it to the webview and the
	// webview bounds it again on receipt. The marker is part of the character
	// budget and the cut uses code points, so the second pass is a no-op and the
	// marker is never appended twice.
	assert.equal(STEP_PAYLOAD_TRUNCATION_MARKER, "\n[truncated]");

	const longArgs = "x".repeat(AGENT_STEP_ARGS_MAX_CHARS * 2);
	const argsOnce = truncateStepPayloadText(longArgs, AGENT_STEP_ARGS_MAX_CHARS);
	assert.ok(argsOnce.endsWith(STEP_PAYLOAD_TRUNCATION_MARKER));
	assert.ok(Array.from(argsOnce).length <= AGENT_STEP_ARGS_MAX_CHARS);
	assert.equal(argsOnce.match(/\[truncated\]/g)?.length, 1);
	// Re-applying the same limit produces the exact same string.
	assert.equal(truncateStepPayloadText(argsOnce, AGENT_STEP_ARGS_MAX_CHARS), argsOnce);

	// Payloads that fit are passed through untouched.
	const shortArgs = '{"path":"src/ui/chat/chatView.ts"}';
	assert.equal(truncateStepPayloadText(shortArgs, AGENT_STEP_ARGS_MAX_CHARS), shortArgs);
	assert.equal(
		truncateStepPayloadText(shortArgs, AGENT_STEP_ARGS_MAX_CHARS).includes("[truncated]"),
		false,
	);

	// The result limit is independent from the args limit and is idempotent too.
	const longResult = "y".repeat(AGENT_STEP_RESULT_MAX_CHARS + 10);
	const resultOnce = truncateStepPayloadText(longResult, AGENT_STEP_RESULT_MAX_CHARS);
	assert.ok(resultOnce.endsWith(STEP_PAYLOAD_TRUNCATION_MARKER));
	assert.ok(Array.from(resultOnce).length <= AGENT_STEP_RESULT_MAX_CHARS);
	assert.equal(truncateStepPayloadText(resultOnce, AGENT_STEP_RESULT_MAX_CHARS), resultOnce);
	assert.equal(
		truncateStepPayloadText(resultOnce, AGENT_STEP_RESULT_MAX_CHARS).match(/\[truncated\]/g)?.length,
		1,
	);

	// Multi-byte payloads are cut by code points: the budget holds and no lone
	// surrogate is produced, so re-truncating cannot change the string.
	const emojiPayload = "🙂".repeat(AGENT_STEP_ARGS_MAX_CHARS);
	const emojiOnce = truncateStepPayloadText(emojiPayload, AGENT_STEP_ARGS_MAX_CHARS);
	assert.ok(Array.from(emojiOnce).length <= AGENT_STEP_ARGS_MAX_CHARS);
	assert.doesNotMatch(emojiOnce, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
	assert.doesNotMatch(emojiOnce, /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
	assert.equal(truncateStepPayloadText(emojiOnce, AGENT_STEP_ARGS_MAX_CHARS), emojiOnce);

	// The webview mirrors the helper and the host does not keep a second copy.
	const chatSource = readFileSync("media/chat/chat.js", "utf8");
	const webviewHelper = chatSource.match(
		/function truncateLiveStepText\(text, maxChars\) \{[\s\S]*?\n {4}\}/,
	)?.[0];
	assert.ok(webviewHelper, "expected a truncateLiveStepText helper");
	assert.match(webviewHelper, /const characters = Array\.from\(text\);/);
	assert.match(webviewHelper, /if \(characters\.length <= maxChars\) return text;/);
	assert.match(webviewHelper, /const marker = "\\n\[truncated\]";/);
	assert.match(webviewHelper, /maxChars - marker\.length/);

	const viewSource = readFileSync("src/ui/chat/chatView.ts", "utf8");
	assert.match(viewSource, /truncateStepPayloadText/);
	assert.doesNotMatch(viewSource, /function truncateStepText\(/);

	// The webview helper behaves exactly like the host one, so the payload that
	// arrives already bounded is rendered unchanged.
	const webviewTruncate = vm.runInNewContext(`${webviewHelper}\ntruncateLiveStepText;`, {}) as (
		text: string,
		maxChars: number,
	) => string;
	assert.equal(webviewTruncate(argsOnce, AGENT_STEP_ARGS_MAX_CHARS), argsOnce);
	assert.equal(webviewTruncate(shortArgs, AGENT_STEP_ARGS_MAX_CHARS), shortArgs);
	assert.equal(webviewTruncate(resultOnce, AGENT_STEP_RESULT_MAX_CHARS), resultOnce);
	assert.equal(webviewTruncate(emojiOnce, AGENT_STEP_ARGS_MAX_CHARS), emojiOnce);
	// A host -> webview -> host round trip stays stable and keeps one marker.
	const roundTrip = truncateStepPayloadText(
		webviewTruncate(longArgs, AGENT_STEP_ARGS_MAX_CHARS),
		AGENT_STEP_ARGS_MAX_CHARS,
	);
	assert.equal(roundTrip.match(/\[truncated\]/g)?.length, 1);
	assert.equal(webviewTruncate(roundTrip, AGENT_STEP_ARGS_MAX_CHARS), roundTrip);
	// Non-string payloads never leak "undefined" into the step list.
	assert.equal(webviewTruncate(undefined as unknown as string, 10), "");
});

test("read_file treats a single startLine as an open range", async () => {
	const base = mkdtempSync(join(tmpdir(), "beget-read-file-range-"));
	const root = join(base, "root");
	mkdirSync(root);
	const fileLines = Array.from({ length: 40 }, (_value, index) => `line-${index + 1}`);
	writeFileSync(join(root, "big.txt"), fileLines.join("\n"));
	const uriFile = (fsPath: string) => ({
		scheme: "file",
		fsPath,
		path: fsPath,
		toString: () => `file://${fsPath}`,
	});
	// Path resolution always stats the target, so guard tests count content reads instead.
	let readCalls = 0;
	const vscodeStub = {
		FileType: { Directory: 2, File: 1 },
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
				readFile: async (uri: { fsPath: string }) => {
					readCalls += 1;
					return readFileSync(uri.fsPath);
				},
			},
		},
	};
	try {
		const tools = loadAgentToolsForTest(vscodeStub, "never");
		const readFileTool = tools.find((tool) => tool.spec.name === "read_file")!;
		const context = {
			signal: new AbortController().signal,
			workspaceFolder: { uri: uriFile(root), name: "root", index: 0 },
			rootRealPath: realpathSync(root),
			gitIgnoreRules: [],
			charsRemaining: 10_000,
			callsRemaining: 100,
			log: () => {},
			initialContextPaths: new Set<string>(),
			userModifiedPaths: new Set<string>(),
		} as unknown as import("../services/agentTools").AgentToolContext;

		const openRange = await readFileTool.execute(
			{ path: "big.txt", startLine: 35 },
			context,
			{} as never,
		);
		assert.equal(openRange.ok, true);
		assert.match(openRange.content, /^35 \| line-35$/m);
		assert.match(openRange.content, /^40 \| line-40$/m);
		assert.doesNotMatch(openRange.content, /line-41/);
		assert.equal(openRange.charsConsumed, openRange.content.length);

		const closedRange = await readFileTool.execute(
			{ path: "big.txt", startLine: 2, endLine: 4 },
			context,
			{} as never,
		);
		assert.equal(closedRange.ok, true);
		assert.match(closedRange.content, /^2 \| line-2$/m);
		assert.match(closedRange.content, /^4 \| line-4$/m);
		assert.doesNotMatch(closedRange.content, /^5 \| line-5$/m);

		const readsBeforeInvalid = readCalls;
		const inverted = await readFileTool.execute(
			{ path: "big.txt", startLine: 9, endLine: 3 },
			context,
			{} as never,
		);
		assert.equal(inverted.ok, false);
		assert.match(inverted.content, /endLine 3 is before startLine 9/);
		assert.equal(inverted.charsConsumed, undefined);

		const exhaustedContext = { ...context, charsRemaining: 0 };
		const exhausted = await readFileTool.execute(
			{ path: "big.txt", startLine: 1 },
			exhaustedContext,
			{} as never,
		);
		assert.equal(exhausted.ok, false);
		assert.match(exhausted.content, /budget has been exhausted/);
		// Both guards must reject before the file contents are read.
		assert.equal(readCalls, readsBeforeInvalid);

		const pastEnd = await readFileTool.execute(
			{ path: "big.txt", startLine: 41 },
			context,
			{} as never,
		);
		assert.equal(pastEnd.ok, false);
		assert.match(pastEnd.content, /past the end of the file \(40 lines\)/);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("propose_edit rebases a second edit on the formatted file text", async () => {
	const base = mkdtempSync(join(tmpdir(), "beget-propose-rebase-"));
	const root = join(base, "root");
	mkdirSync(root);
	const target = join(root, "raw.txt");
	writeFileSync(target, "line one\nline two\n");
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
	let discarded = 0;
	const pendingEdits = {
		// Stale record: a formatter rewrote the file after the first edit, so the
		// previous proposal no longer matches the on-disk text.
		get: () => ({
			originalContent: "line one\nline two\n",
			proposedContent: "line one\nline two\nline three\n",
		}),
		discard: () => {
			discarded += 1;
		},
		setEdit: () => ({ addedLines: 1, removedLines: 0 }),
		applyWithTracking: async (_uri: unknown, relPath: string, nextText: string) => {
			writeFileSync(join(root, relPath), nextText);
			return { addedLines: 1, removedLines: 0 };
		},
	};
	const result = await proposeEdit.execute(
		{ path: "raw.txt", oldText: "line two", newText: "line 2" },
		context,
		{
			pendingEdits: pendingEdits as never,
			onPendingEditsUpdated: () => {},
			requestPathApproval: async () => true,
			diffPreview: {} as never,
		},
	);
	assert.equal(result.ok, true);
	// The axis is the current file: the formatter output survives and the stale
	// proposal (`line three`) is never written back.
	assert.equal(readFileSync(target, "utf8"), "line one\nline 2\n");
	assert.equal(discarded, 1);
	rmSync(base, { recursive: true, force: true });
});

test("case-insensitive roots keep the on-disk casing in the relative path", () => {
	// darwin: the root is written with different casing than the resolved target
	// (a symlinked or differently-cased user directory), including a trailing
	// separator. Containment is decided case-insensitively, the result is not.
	assert.equal(
		toRealRelativePath("/Users/Repo/", "/users/repo/src/ChatView.ts", "darwin"),
		"src/ChatView.ts",
	);
	assert.equal(isInsideRealRoot("/Users/Repo/", "/users/repo/src/ChatView.ts", "darwin"), true);
	assert.equal(isInsideRealRoot("/Users/Repo/", "/users/repository/x.ts", "darwin"), false);
	// win32: same contract, and the separators are converted to posix.
	assert.equal(toRealRelativePath("C:\\Repo\\", "c:\\repo\\src\\App.ts", "win32"), "src/App.ts");
	assert.equal(isInsideRealRoot("C:\\Repo\\", "C:\\Repo2\\App.ts", "win32"), false);
	// Linux is case-sensitive: the same pair is outside the root, not merely folded.
	assert.equal(isInsideRealRoot("/Users/Repo", "/users/repo/src/ChatView.ts", "linux"), false);

	// End to end through the policy: the logical path only drives the policy class,
	// the returned real path keeps the casing that exists on disk.
	const darwinTarget = validateRealTarget({
		rootRealPath: "/Users/Repo",
		targetRealPath: "/users/repo/src/UI/ChatView.ts",
		logicalRelPath: "src/ui/chatview.ts",
		mode: "read",
		gitIgnoreRules: [],
		platform: "darwin",
	});
	assert.equal(darwinTarget.classification, "allow");
	assert.equal(
		darwinTarget.classification === "allow" && darwinTarget.realRelPath,
		"src/UI/ChatView.ts",
	);

	const win32Target = validateRealTarget({
		rootRealPath: "C:\\Repo",
		targetRealPath: "c:\\repo\\src\\App.ts",
		logicalRelPath: "src/app.ts",
		mode: "read",
		gitIgnoreRules: [],
		platform: "win32",
	});
	assert.equal(win32Target.classification, "allow");
	assert.equal(win32Target.classification === "allow" && win32Target.realRelPath, "src/App.ts");
});

test("search_text skips a symlink that resolves outside the workspace", async () => {
	const base = mkdtempSync(join(tmpdir(), "beget-search-symlink-"));
	const root = join(base, "root");
	const external = join(base, "external");
	mkdirSync(root);
	mkdirSync(external);
	writeFileSync(join(root, "inside.txt"), "needle inside\n");
	writeFileSync(join(external, "outside.txt"), "needle outside\n");
	symlinkSync(join(external, "outside.txt"), join(root, "link.txt"));
	const uriFile = (fsPath: string) => ({
		scheme: "file",
		fsPath,
		path: fsPath,
		toString: () => `file://${fsPath}`,
	});
	const listedUris = [uriFile(join(root, "inside.txt")), uriFile(join(root, "link.txt"))];
	const vscodeStub = {
		FileType: { Directory: 2, File: 1 },
		EndOfLine: { CRLF: 2, LF: 1 },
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
			asRelativePath: (uri: { fsPath: string }) => relative(root, uri.fsPath).replace(/\\/g, "/"),
			fs: {
				stat: async (uri: { fsPath: string }) => {
					const value = statSync(uri.fsPath);
					return { type: value.isDirectory() ? 2 : 1, size: value.size };
				},
				readFile: async (uri: { fsPath: string }) =>
					Buffer.from(readFileSync(uri.fsPath, "utf8"), "utf8"),
			},
		},
		WorkspaceEdit: class {},
		Range: class {},
	};
	const tools = loadAgentToolsForTest(vscodeStub, "never");
	const searchText = tools.find((tool) => tool.spec.name === "search_text")!;
	const context = {
		signal: new AbortController().signal,
		workspaceFolder: { uri: uriFile(root), name: "root", index: 0 },
		rootRealPath: realpathSync(root),
		gitIgnoreRules: [],
		charsRemaining: 10_000,
		callsRemaining: 100,
		log: () => {},
		initialContextPaths: new Set<string>(),
		userModifiedPaths: new Set<string>(),
	} as unknown as import("../services/agentTools").AgentToolContext;

	const result = await searchText.execute({ query: "needle" }, context, {} as never);
	assert.equal(result.ok, true);
	assert.match(result.content, /inside\.txt:1: needle inside/);
	// The lenient realpath path of `skipExistenceCheck` must not turn a symlink to
	// an out-of-workspace file into a search hit.
	assert.doesNotMatch(result.content, /link\.txt/);
	assert.doesNotMatch(result.content, /needle outside/);
	rmSync(base, { recursive: true, force: true });
});

test(".gitignore rule cache is invalidated by saved files and by disk changes", () => {
	const viewSource = readFileSync("src/ui/chat/chatView.ts", "utf8");
	// The cache is stored behind a single invalidation helper so both the save
	// event and the watcher reset the same state.
	assert.match(
		viewSource,
		/private invalidateGitIgnoreRules\(\): void \{[\s\S]*?this\.gitIgnoreRulesCache = undefined;/,
	);
	assert.match(viewSource, /this\.invalidateGitIgnoreRules\(\);/);
	// `git checkout`, agent edits and terminal commands rewrite `.gitignore`
	// without triggering onDidSaveTextDocument, so a watcher is required.
	assert.match(viewSource, /createFileSystemWatcher\("\*\*\/\.gitignore"\)/);
	assert.match(viewSource, /watcher\.onDidChange\(invalidate\)/);
	assert.match(viewSource, /watcher\.onDidCreate\(invalidate\)/);
	assert.match(viewSource, /watcher\.onDidDelete\(invalidate\)/);
	assert.match(viewSource, /this\.createGitIgnoreWatcher\(\),/);
	// The watcher is part of the view disposables, so it dies with the webview.
	assert.match(viewSource, /private createGitIgnoreWatcher\(\): vscode\.Disposable/);
});

// A remembered command approval is bound to the exact text, not to the program the
// text runs: rewriting package.json, a lockfile or tsconfig makes the same string
// execute something else, so those approvals must be dropped from disk changes too.
test("command approvals are invalidated by config files on save and on disk", () => {
	const viewSource = readFileSync("src/ui/chat/chatView.ts", "utf8");

	// Save event: the config branch sits next to the .gitignore branch and resets
	// the command approvals instead of the editor context.
	assert.match(
		viewSource,
		/\} else if \(isCommandConfigFile\(document\.uri\.path\)\) \{[\s\S]*?this\.approvals\.clearCommandApprovals\(\);/,
	);

	// Disk changes need a watcher: `git checkout` rewrites files without a save.
	assert.match(viewSource, /this\.createCommandConfigWatcher\(\),/);
	assert.match(viewSource, /private createCommandConfigWatcher\(\): vscode\.Disposable/);
	assert.match(
		viewSource,
		/private createCommandConfigWatcher\(\): vscode\.Disposable[\s\S]*?clearCommandApprovals/,
	);
	const watcherGlob = /createFileSystemWatcher\(\s*"\*\*\/\{[^}]*\}"\s*,?\s*\)/g;
	const globs = [...viewSource.matchAll(watcherGlob)].map((match) => match[0]);
	const commandGlob = globs.find((glob) => glob.includes("package.json")) ?? "";
	assert.ok(commandGlob, "the command config watcher must exist");
	assert.ok(commandGlob.includes("tsconfig*.json"), commandGlob);
	assert.ok(commandGlob.includes(".eslintrc*"), commandGlob);
	assert.ok(commandGlob.includes("pnpm-lock.yaml"), commandGlob);
	assert.ok(commandGlob.includes("Makefile"), commandGlob);
});

// The reset filter is the file name, shared by the save event and the watcher.
test("isCommandConfigFile covers the files that decide what a script runs", () => {
	const viewSource = readFileSync("src/ui/chat/chatView.ts", "utf8");
	const basenameFilter = /const COMMAND_CONFIG_FILE =\s*(\/\^[\s\S]*?\/i);/.exec(viewSource);
	assert.ok(basenameFilter, "the config file pattern must exist");
	const pattern = basenameFilter[1] ?? "";
	assert.match(pattern, /package\\\.json/);
	assert.match(pattern, /pnpm-lock\\\.yaml/);
	assert.match(pattern, /Makefile/);
	assert.match(pattern, /tsconfig/);
	assert.match(pattern, /\\\.eslintrc/);
	assert.match(viewSource, /function isCommandConfigFile\(uriPath: string\): boolean \{/);
	assert.match(viewSource, /path\.posix\.basename\(uriPath\)/);
});

// The saved file decides what the approved command text runs now, so the reset
// must happen for a background chat too - before the active-session guard.
test("applied edits drop command approvals before the active-session guard", () => {
	const viewSource = readFileSync("src/ui/chat/chatView.ts", "utf8");
	assert.match(viewSource, /clearCommandApprovals/);
	const reset = viewSource.indexOf("this.approvals.clearCommandApprovals(args.requestSessionId)");
	const activeGuard = viewSource.indexOf(
		"this.sessions.activeSession?.id !== args.requestSessionId",
	);
	assert.ok(reset > -1, "an applied edit must reset the command approvals");
	assert.ok(reset < activeGuard, "a background run must reset its own approvals too");
});
