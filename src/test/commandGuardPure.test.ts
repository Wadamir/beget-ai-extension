import assert from "node:assert/strict";
import test from "node:test";
import * as limits from "../config/limits";
import {
	clampCommandTimeout,
	formatShellCommandResult,
	isBlockedCommand,
	truncateCommandOutput,
	type ShellCommandResult,
} from "../services/commandGuardPure";

// Commands that must be rejected even when the user approves them.
const BLOCKED = [
	"rm -rf --no-preserve-root /",
	"sudo rm -rf --no-preserve-root /",
	"mkfs.ext4 /dev/sda1",
	"dd if=/dev/zero of=/dev/sda bs=1M",
	":(){ :|:& };:",
	"git push --force origin main",
];

// Legitimate commands that must keep working (false positives are as bad as misses).
const ALLOWED = [
	"rm -rf dist",
	"npm run build",
	"npm run format && npm run lint && npm test",
	"git push origin main",
	'grep -r "no-preserve-root" src',
];

test("isBlockedCommand rejects dangerous commands", () => {
	for (const command of BLOCKED) {
		assert.equal(isBlockedCommand(command), true, command);
	}
});

test("isBlockedCommand allows ordinary commands", () => {
	for (const command of ALLOWED) {
		assert.equal(isBlockedCommand(command), false, command);
	}
});

test("clampCommandTimeout bounds model supplied values", () => {
	assert.equal(clampCommandTimeout(undefined), limits.DEFAULT_AGENT_COMMAND_TIMEOUT_SECONDS);
	assert.equal(clampCommandTimeout("30"), limits.DEFAULT_AGENT_COMMAND_TIMEOUT_SECONDS);
	assert.equal(clampCommandTimeout(Number.NaN), limits.DEFAULT_AGENT_COMMAND_TIMEOUT_SECONDS);
	assert.equal(
		clampCommandTimeout(Number.POSITIVE_INFINITY),
		limits.DEFAULT_AGENT_COMMAND_TIMEOUT_SECONDS,
	);
	assert.equal(clampCommandTimeout(-5), limits.MIN_AGENT_COMMAND_TIMEOUT_SECONDS);
	assert.equal(clampCommandTimeout(0), limits.MIN_AGENT_COMMAND_TIMEOUT_SECONDS);
	assert.equal(clampCommandTimeout(10_000), limits.MAX_AGENT_COMMAND_TIMEOUT_SECONDS);
	assert.equal(clampCommandTimeout(12.9), 12);
});

test("truncateCommandOutput marks clipped output", () => {
	const short = truncateCommandOutput("abc", 10);
	assert.equal(short.content, "abc");
	assert.equal(short.charsConsumed, 3);

	const long = truncateCommandOutput("abcdef", 3);
	assert.ok(long.content.startsWith("abc"));
	assert.ok(long.content.includes("…[truncated]"));
});

function result(overrides: Partial<ShellCommandResult> = {}): ShellCommandResult {
	return { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false, ...overrides };
}

test("formatShellCommandResult renders status and streams", () => {
	const ok = formatShellCommandResult("npm test", result({ stdout: "passed\n" }), 30);
	assert.ok(ok.content.includes("$ npm test"));
	assert.ok(ok.content.includes("status: exit code 0"));
	assert.ok(ok.content.includes("stdout:\npassed"));
	assert.ok(!ok.content.includes("stderr:"));

	const failed = formatShellCommandResult("npm test", result({ exitCode: 2, stderr: "boom" }), 30);
	assert.ok(failed.content.includes("status: exit code 2"));
	assert.ok(failed.content.includes("stderr:\nboom"));

	const aborted = formatShellCommandResult("npm test", result({ aborted: true }), 30);
	assert.ok(aborted.content.includes("status: aborted by the user"));

	const timedOut = formatShellCommandResult("npm test", result({ timedOut: true }), 45);
	assert.ok(timedOut.content.includes("status: timed out after 45s"));

	const silent = formatShellCommandResult("true", result(), 30);
	assert.ok(silent.content.includes("no output"));
});

test("formatShellCommandResult masks credentials and bounds output", () => {
	const masked = formatShellCommandResult(
		"git clone https://user:secret@example.com/repo.git",
		result({ stdout: "cloned" }),
		30,
	);
	assert.ok(!masked.content.includes("user:secret@"));
	assert.ok(masked.content.includes("//***@"));

	const huge = formatShellCommandResult("cat big", result({ stdout: "x".repeat(50_000) }), 30);
	assert.ok(huge.charsConsumed <= limits.MAX_AGENT_COMMAND_OUTPUT_CHARS + 32);
	assert.ok(huge.content.includes("…[truncated]"));
});

// Command output can echo credentials back (git remote -v, cat of a config file).
test("formatShellCommandResult masks credentials in captured streams", () => {
	const streamed = formatShellCommandResult(
		"git remote -v",
		result({ stdout: "origin https://user:secret@example.com/repo.git (fetch)" }),
		30,
	);
	assert.ok(!streamed.content.includes("user:secret@"));
	assert.ok(streamed.content.includes("//***@"));

	const errStream = formatShellCommandResult(
		"git fetch",
		result({ exitCode: 128, stderr: "fatal: unable https://user:secret@example.com/repo.git" }),
		30,
	);
	assert.ok(!errStream.content.includes("user:secret@"));
	assert.ok(errStream.content.includes("//***@"));
});

// `printenv`, `cat .env` and failing HTTP clients echo bare secrets back.
test("formatShellCommandResult masks secrets that are not part of a URL", () => {
	const printed = formatShellCommandResult(
		"printenv",
		result({
			stdout: [
				"PATH=/usr/bin",
				"GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuv",
				"API_KEY=super-secret-value",
				"AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE",
				"DB_PASSWORD=hunter2hunter2",
			].join("\n"),
		}),
		30,
	);
	assert.ok(printed.content.includes("PATH=/usr/bin"));
	assert.ok(!printed.content.includes("ghp_abcdefghijklmnopqrstuv"));
	assert.ok(!printed.content.includes("super-secret-value"));
	assert.ok(!printed.content.includes("AKIAIOSFODNN7EXAMPLE"));
	assert.ok(!printed.content.includes("hunter2hunter2"));

	const fromEnvFile = formatShellCommandResult(
		"cat .env",
		result({ stdout: "OPENAI_API_KEY=sk-proj-1234567890abcdef\nPORT=3000" }),
		30,
	);
	assert.ok(!fromEnvFile.content.includes("sk-proj-1234567890abcdef"));
	assert.ok(fromEnvFile.content.includes("PORT=3000"));

	const failed = formatShellCommandResult(
		"curl -sS https://example.com",
		result({ exitCode: 22, stderr: "rejected: Authorization: Bearer abcdef0123456789abcdef" }),
		30,
	);
	assert.ok(!failed.content.includes("abcdef0123456789abcdef"));
	assert.ok(failed.content.includes("***"));
});

// Exported credentials come in quoted, spaced and mixed-case flavours.
test("formatShellCommandResult masks mixed-style secret assignments", () => {
	const mixed = formatShellCommandResult(
		"printenv",
		result({
			stdout: [
				"SLACK_BOT_TOKEN=xoxb-1234567890-abcdefghijkl",
				'export NPM_TOKEN="npm_abcdefghijklmnopqrstuv"',
				"DB_PASSWORD: hunter2hunter2",
				"NODE_ENV=production",
			].join("\n"),
		}),
		30,
	);
	assert.ok(!mixed.content.includes("xoxb-1234567890-abcdefghijkl"));
	assert.ok(!mixed.content.includes("npm_abcdefghijklmnopqrstuv"));
	assert.ok(!mixed.content.includes("hunter2hunter2"));
	assert.ok(mixed.content.includes("NODE_ENV=production"));
});
