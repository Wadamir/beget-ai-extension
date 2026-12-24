/**
 * Shell command execution for the `run_command` agent tool.
 *
 * Main functionality:
 * - `runShellCommand` spawns one command in the workspace root, captures bounded
 *   stdout/stderr and resolves with a `ShellCommandResult` (exit code, timeout
 *   flag, abort flag).
 * - Terminates the *whole* process tree on abort or timeout: the child is
 *   spawned as a process-group leader on POSIX (so `process.kill(-pid)` reaches
 *   grandchildren) and through `taskkill /T /F` on Windows, where Node exposes
 *   no process groups.
 * - Escalates from a graceful `SIGTERM` to a forced `SIGKILL` after
 *   `COMMAND_KILL_GRACE_MS`, so a stuck command cannot outlive the run.
 *
 * This module deliberately has no `vscode` dependency so it can be unit tested
 * with node:test.
 */
import { spawn, spawnSync } from "child_process";
import { COMMAND_KILL_GRACE_MS, MAX_AGENT_COMMAND_OUTPUT_CHARS } from "../config/limits";
import type { ShellCommandResult } from "./commandGuardPure";

export type CommandKillSignal = "SIGTERM" | "SIGKILL";

export interface ProcessTreeKillPlan {
	/** Signal target: the negated pid for a POSIX process group, the pid itself on Windows. */
	signalTarget: number;
	/** `taskkill` arguments used on Windows; undefined on other platforms. */
	taskkillArgs?: string[];
}

// Windows cannot address a process group from Node, so grandchildren are reached
// through `taskkill /T`. Elsewhere the child is spawned detached (group leader)
// and a negative pid signal reaches every process started by the command.
export function planProcessTreeKill(pid: number, platform: NodeJS.Platform): ProcessTreeKillPlan {
	return platform === "win32"
		? { signalTarget: pid, taskkillArgs: ["/pid", String(pid), "/T", "/F"] }
		: { signalTarget: -pid };
}

// Only POSIX children are spawned detached to become process-group leaders.
export function shouldSpawnDetached(platform: NodeJS.Platform): boolean {
	return platform !== "win32";
}

function killProcessTree(pid: number | undefined, signal: CommandKillSignal): void {
	if (pid === undefined) {
		return;
	}
	const plan = planProcessTreeKill(pid, process.platform);
	if (plan.taskkillArgs) {
		spawnSync("taskkill", plan.taskkillArgs, { windowsHide: true });
		return;
	}
	try {
		process.kill(plan.signalTarget, signal);
	} catch {
		// The tree may already be gone (the group leader exited first): ignore.
	}
}

export interface RunShellCommandOptions {
	command: string;
	cwd: string;
	timeoutMs: number;
	signal: AbortSignal;
	/** Overrides `COMMAND_KILL_GRACE_MS`; used by tests to shorten the escalation. */
	killGraceMs?: number;
}

export function runShellCommand(options: RunShellCommandOptions): Promise<ShellCommandResult> {
	const { command, cwd, timeoutMs, signal } = options;
	const killGraceMs = options.killGraceMs ?? COMMAND_KILL_GRACE_MS;
	return new Promise<ShellCommandResult>((resolve) => {
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let aborted = false;
		let settled = false;
		const maxChars = MAX_AGENT_COMMAND_OUTPUT_CHARS * 2;
		const child = spawn(command, {
			cwd,
			shell: true,
			env: process.env,
			windowsHide: true,
			detached: shouldSpawnDetached(process.platform),
		});
		const append = (current: string, chunk: unknown): string =>
			current.length >= maxChars ? current : current + String(chunk);
		let forceKillTimer: NodeJS.Timeout | undefined;
		// Graceful stop first, unconditional kill of the tree after the grace period.
		const terminate = (): void => {
			killProcessTree(child.pid, "SIGTERM");
			if (forceKillTimer) {
				return;
			}
			forceKillTimer = setTimeout(() => killProcessTree(child.pid, "SIGKILL"), killGraceMs);
			forceKillTimer.unref?.();
		};
		const onAbort = (): void => {
			aborted = true;
			terminate();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			terminate();
		}, timeoutMs);
		const finish = (exitCode: number | null): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			if (forceKillTimer) {
				clearTimeout(forceKillTimer);
			}
			signal.removeEventListener("abort", onAbort);
			resolve({ exitCode, stdout, stderr, timedOut, aborted });
		};
		child.stdout?.on("data", (chunk) => {
			stdout = append(stdout, chunk);
		});
		child.stderr?.on("data", (chunk) => {
			stderr = append(stderr, chunk);
		});
		child.on("error", (error) => {
			stderr = append(stderr, error instanceof Error ? error.message : String(error));
			finish(null);
		});
		child.on("close", (code) => finish(code));
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
	});
}
