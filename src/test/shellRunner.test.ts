import assert from "node:assert/strict";
import test from "node:test";
import { planProcessTreeKill, runShellCommand, shouldSpawnDetached } from "../services/shellRunner";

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
