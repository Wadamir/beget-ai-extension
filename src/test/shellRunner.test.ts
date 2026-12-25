import assert from "node:assert/strict";
import test from "node:test";
import {
	appendBoundedOutput,
	buildRestrictedEnv,
	planProcessTreeKill,
	runShellCommand,
	shouldSpawnDetached,
	STREAM_TRUNCATION_MARKER,
} from "../services/shellRunner";

function never(): AbortSignal {
	return new AbortController().signal;
}

// A node process that stays alive until it is killed.
const SLEEP = 'node -e "setTimeout(() => {}, 30000)"';

test("planProcessTreeKill targets the POSIX process group", () => {
	assert.deepEqual(planProcessTreeKill(4321, "linux"), { signalTarget: -4321 });
	assert.deepEqual(planProcessTreeKill(4321, "darwin"), { signalTarget: -4321 });
	assert.equal(shouldSpawnDetached("linux"), true);
	assert.equal(shouldSpawnDetached("darwin"), true);
});

test("planProcessTreeKill uses taskkill /T on Windows", () => {
	assert.deepEqual(planProcessTreeKill(4321, "win32"), {
		signalTarget: 4321,
		taskkillArgs: ["/pid", "4321", "/T", "/F"],
	});
	assert.equal(shouldSpawnDetached("win32"), false);
});

// `run_command` bypasses the file policies, so the child environment must not
// carry the extension host secrets: one `printenv` would paste them into the chat.
test("buildRestrictedEnv forwards the allowlist and drops secrets", () => {
	const { env, omittedKeys, droppedSecretKeys } = buildRestrictedEnv({
		PATH: "/usr/bin",
		HOME: "/home/user",
		LANG: "en_US.UTF-8",
		LC_ALL: "en_US.UTF-8",
		npm_config_registry: "https://registry.npmjs.org/",
		GITHUB_TOKEN: "ghp_secret",
		AWS_SECRET_ACCESS_KEY: "aws-secret",
		OPENAI_API_KEY: "sk-secret",
		SOME_UNKNOWN_VARIABLE: "value",
	});

	assert.equal(env.PATH, "/usr/bin");
	assert.equal(env.HOME, "/home/user");
	assert.equal(env.LANG, "en_US.UTF-8");
	assert.equal(env.LC_ALL, "en_US.UTF-8");
	assert.equal(env.npm_config_registry, "https://registry.npmjs.org/");

	assert.equal(env.GITHUB_TOKEN, undefined);
	assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
	assert.equal(env.OPENAI_API_KEY, undefined);
	assert.equal(env.SOME_UNKNOWN_VARIABLE, undefined);

	assert.ok(omittedKeys.includes("SOME_UNKNOWN_VARIABLE"));
	assert.ok(!omittedKeys.includes("PATH"));
	assert.deepEqual(droppedSecretKeys, []);
});

test("buildRestrictedEnv drops allowlisted keys that look like credentials", () => {
	const { env, droppedSecretKeys } = buildRestrictedEnv({
		PATH: "/usr/bin",
		"npm_config_//registry.npmjs.org/:_authToken": "npm-secret",
		ABC_TOKEN: "value",
	});

	assert.equal(env.PATH, "/usr/bin");
	assert.equal(env["npm_config_//registry.npmjs.org/:_authToken"], undefined);
	assert.deepEqual(droppedSecretKeys, ["npm_config_//registry.npmjs.org/:_authToken"]);
});

test("buildRestrictedEnv never mutates the source environment", () => {
	const source = { PATH: "/usr/bin", GITHUB_TOKEN: "secret" };
	buildRestrictedEnv(source);
	assert.equal(source.GITHUB_TOKEN, "secret");
});

// Build and test output puts the failure at the very end, so a clipped capture
// buffer must keep the tail instead of only the first N characters.
test("appendBoundedOutput keeps the head and the tail of a clipped stream", () => {
	const chunk = "0123456789".repeat(100);
	assert.equal(appendBoundedOutput("abc", "", 100), "abc");

	const clipped = appendBoundedOutput("", chunk, 100);
	assert.ok(clipped.length <= 100 + STREAM_TRUNCATION_MARKER.length);
	assert.ok(clipped.startsWith("0"));
	assert.ok(clipped.includes("…[output clipped]…"));
	assert.ok(clipped.endsWith("56789"), clipped.slice(-20));

	// Appending after the cap keeps clipping rather than dropping the new tail.
	const again = appendBoundedOutput(clipped, "TAILMARKER", 100);
	assert.ok(again.endsWith("TAILMARKER"));
	assert.ok(again.length <= 100 + STREAM_TRUNCATION_MARKER.length);
});

test("runShellCommand captures both streams and the exit code", async () => {
	const result = await runShellCommand({
		command: "node -e \"console.log('hello'); console.error('oops')\"",
		cwd: process.cwd(),
		timeoutMs: 20_000,
		signal: never(),
	});
	assert.equal(result.exitCode, 0);
	assert.ok(result.stdout.includes("hello"));
	assert.ok(result.stderr.includes("oops"));
	assert.equal(result.aborted, false);
	assert.equal(result.timedOut, false);
});

test("runShellCommand reports a non-zero exit code", async () => {
	const result = await runShellCommand({
		command: 'node -e "process.exit(3)"',
		cwd: process.cwd(),
		timeoutMs: 20_000,
		signal: never(),
	});
	assert.equal(result.exitCode, 3);
	assert.equal(result.aborted, false);
});

test("runShellCommand kills the process tree on abort", async () => {
	const controller = new AbortController();
	const started = Date.now();
	const pending = runShellCommand({
		command: SLEEP,
		cwd: process.cwd(),
		timeoutMs: 60_000,
		signal: controller.signal,
		killGraceMs: 300,
	});
	setTimeout(() => controller.abort(), 100);
	const result = await pending;
	assert.equal(result.aborted, true);
	assert.equal(result.timedOut, false);
	// The graceful kill must finish the command well before the 30s sleep ends.
	assert.ok(Date.now() - started < 15_000);
});

test("runShellCommand reports a timeout and kills the command", async () => {
	const started = Date.now();
	const result = await runShellCommand({
		command: SLEEP,
		cwd: process.cwd(),
		timeoutMs: 300,
		signal: never(),
		killGraceMs: 300,
	});
	assert.equal(result.timedOut, true);
	assert.equal(result.aborted, false);
	assert.ok(Date.now() - started < 15_000);
});

test("runShellCommand finishes immediately when the signal is already aborted", async () => {
	const controller = new AbortController();
	controller.abort();
	const result = await runShellCommand({
		command: SLEEP,
		cwd: process.cwd(),
		timeoutMs: 20_000,
		signal: controller.signal,
		killGraceMs: 300,
	});
	assert.equal(result.aborted, true);
});
