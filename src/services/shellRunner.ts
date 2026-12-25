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
 * - Builds a reduced child environment (`buildRestrictedEnv`): only an allowlist
 *   of tool-chain variables is forwarded, so one command cannot read CI tokens,
 *   API keys or other secrets that live in the extension host environment.
 *   The allowlist also carries the transport and toolchain locations the guided
 *   workflows need (SSH agent socket, corporate proxies, JVM/Go homes): without
 *   them `git push` over SSH and every proxied registry or build fails.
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

// Variables a shell tool chain genuinely needs: interpreter lookup, temp files,
// locale and the Windows system paths. Everything else is dropped by default.
const ENV_ALLOWED_KEYS = new Set([
	"PATH",
	"Path",
	"HOME",
	"PWD",
	"OLDPWD",
	"USER",
	"LOGNAME",
	"SHELL",
	"SHLVL",
	"TERM",
	"TMPDIR",
	"TMP",
	"TEMP",
	"LANG",
	"LANGUAGE",
	"EDITOR",
	"PAGER",
	"CI",
	"SystemRoot",
	"SystemDrive",
	"windir",
	"ComSpec",
	"PATHEXT",
	"OS",
	"NUMBER_OF_PROCESSORS",
	"PROCESSOR_ARCHITECTURE",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"APPDATA",
	"LOCALAPPDATA",
	"PROGRAMDATA",
	"ProgramFiles",
	"ProgramFiles(x86)",
	"ProgramW6432",
	"CommonProgramFiles",
	"NODE_ENV",
	// Transport and toolchain locations. These are paths and proxy URLs, not
	// credentials: git needs the agent socket for SSH remotes, npm/gradle/maven
	// need the proxy to reach a registry, and the JVM/Go/Node homes keep
	// `javac`, `go build` and `npm i -g` from picking the wrong toolchain.
	// A proxy URL that embeds `user:pass` is still masked by `maskSecrets`
	// when the captured output is shown.
	"SSH_AUTH_SOCK",
	"SSH_AGENT_PID",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"ALL_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"JAVA_HOME",
	"GOPATH",
	"GOROOT",
	"GRADLE_USER_HOME",
	"M2_HOME",
	"NODE_OPTIONS",
]);

// npm passes its configuration (registry, proxy) through these variables.
const ENV_ALLOWED_PREFIXES = ["LC_", "npm_config_"];

// Even an allowlisted variable is dropped when its name looks like a credential:
// `npm_config_//registry.npmjs.org/:_authToken` arrives through the prefix above.
const SECRET_ENV_KEY =
	/(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|APIKEY|API_KEY|_KEY$|^KEY$|AUTH|SESSION|COOKIE|CERT|SALT)/i;

// Deliberate exceptions to the secret-name filter above: their names contain a
// credential word but their values are a socket path / a pid, which is exactly
// what makes agent-based SSH work. Anything that could point at a *program*
// (`GIT_SSH_COMMAND`, `*_ASKPASS`) is never allowlisted, so this stays narrow.
const SECRET_ENV_KEY_EXEMPT = new Set(["SSH_AUTH_SOCK", "SSH_AGENT_PID"]);

export interface RestrictedEnv {
	/** Environment handed to the child process. */
	env: NodeJS.ProcessEnv;
	/** Non-allowlisted inherited variables that were not forwarded. */
	omittedKeys: string[];
	/** Allowlisted variables dropped because their name looks like a secret. */
	droppedSecretKeys: string[];
}

// Builds the child environment: allowlist first, then a secret-name filter.
// Without this a single `printenv`/`env` call would leak every secret the
// extension host inherited (CI tokens, cloud keys), and `maskSecrets`
// would not catch them.
export function buildRestrictedEnv(source: NodeJS.ProcessEnv = process.env): RestrictedEnv {
	const env: NodeJS.ProcessEnv = {};
	const omittedKeys: string[] = [];
	const droppedSecretKeys: string[] = [];
	for (const [key, value] of Object.entries(source)) {
		if (value === undefined) {
			continue;
		}
		const allowlisted =
			ENV_ALLOWED_KEYS.has(key) || ENV_ALLOWED_PREFIXES.some((prefix) => key.startsWith(prefix));
		if (!allowlisted) {
			omittedKeys.push(key);
			continue;
		}
		if (!SECRET_ENV_KEY_EXEMPT.has(key) && SECRET_ENV_KEY.test(key)) {
			droppedSecretKeys.push(key);
			continue;
		}
		env[key] = value;
	}
	return { env, omittedKeys: omittedKeys.sort(), droppedSecretKeys: droppedSecretKeys.sort() };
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

/** Marker inserted when a captured stream is clipped in the middle. */
export const STREAM_TRUNCATION_MARKER = "\n…[output clipped]…\n";

/** Share of the cap kept from the start of a stream; the rest keeps the tail. */
const STREAM_HEAD_SHARE = 0.25;

/**
 * Appends a chunk to a bounded capture buffer, keeping the head and the tail.
 *
 * Command output is not uniform: the head shows what started, the tail holds the
 * failure. Dropping the tail (the old behaviour) hid the reason a build or a test
 * run failed, which is the most useful part of the result.
 */
export function appendBoundedOutput(current: string, chunk: string, maxChars: number): string {
	const next = current + chunk;
	if (next.length <= maxChars) {
		return next;
	}
	const headChars = Math.floor(maxChars * STREAM_HEAD_SHARE);
	const tailChars = Math.max(0, maxChars - headChars - STREAM_TRUNCATION_MARKER.length);
	return `${next.slice(0, headChars)}${STREAM_TRUNCATION_MARKER}${tailChars > 0 ? next.slice(-tailChars) : ""}`;
}

export interface RunShellCommandOptions {
	command: string;
	cwd: string;
	timeoutMs: number;
	signal: AbortSignal;
	/** Overrides `COMMAND_KILL_GRACE_MS`; used by tests to shorten the escalation. */
	killGraceMs?: number;
	/** Child environment; defaults to `buildRestrictedEnv().env`, never `process.env`. */
	env?: NodeJS.ProcessEnv;
}

export function runShellCommand(options: RunShellCommandOptions): Promise<ShellCommandResult> {
	const { command, cwd, timeoutMs, signal } = options;
	const killGraceMs = options.killGraceMs ?? COMMAND_KILL_GRACE_MS;
	const env = options.env ?? buildRestrictedEnv().env;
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
			env,
			windowsHide: true,
			detached: shouldSpawnDetached(process.platform),
		});
		// `String(chunk)` is deliberately not used here: chunks arrive as Buffers,
		// and decoding each chunk on its own cuts multi-byte UTF-8 characters that
		// straddle a chunk boundary. `setEncoding("utf8")` makes the stream
		// reassemble whole characters before they reach this callback.
		const append = (current: string, chunk: string): string =>
			appendBoundedOutput(current, chunk, maxChars);
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		let forceKillTimer: NodeJS.Timeout | undefined;
		let forceFinishTimer: NodeJS.Timeout | undefined;
		// Graceful stop first, unconditional kill of the tree after the grace period.
		const terminate = (): void => {
			killProcessTree(child.pid, "SIGTERM");
			if (forceKillTimer) {
				return;
			}
			forceKillTimer = setTimeout(() => {
				killProcessTree(child.pid, "SIGKILL");
				// A grandchild may still hold the stdout/stderr pipes open after the
				// tree was killed, so `close` never fires. Resolve on our own instead
				// of leaving the tool call (and the run) waiting forever.
				forceFinishTimer = setTimeout(() => finish(null), killGraceMs);
				forceFinishTimer.unref?.();
			}, killGraceMs);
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
			if (forceFinishTimer) {
				clearTimeout(forceFinishTimer);
			}
			signal.removeEventListener("abort", onAbort);
			// Release the pipes so a leaked grandchild cannot keep the extension host busy.
			child.stdout?.destroy();
			child.stderr?.destroy();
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
