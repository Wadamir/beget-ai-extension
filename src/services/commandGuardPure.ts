/**
 * Pure helpers for the `run_command` agent tool.
 *
 * SECURITY MODEL — read this before relying on anything below.
 *
 * The real security boundary of `run_command` is the explicit user approval that
 * every call requires (see `ToolApprovalBroker`), plus the reduced child
 * environment built in `./shellRunner`. This module is a *heuristic* layer on top
 * of that approval, not a sandbox:
 *
 * - The command is spawned with `shell: true`, so the "command" is an arbitrary
 *   shell script. Any pattern list can be bypassed by quoting, aliases, `eval`,
 *   `$(...)`, base64 payloads, a script file, a wrapper binary, etc.
 * - A blocklist therefore only stops the obvious copy-paste disasters. It must
 *   never be described as, or relied on as, a containment mechanism.
 * - `assessCommand` adds a second, weaker signal: commands whose binaries are not
 *   on the tool-chain allowlist are still allowed, but the approval card warns
 *   about them, so the user sees that the command is not a routine build step.
 *
 * This module deliberately has no `vscode` dependency so the guard, the timeout
 * clamping and the result formatting can be unit tested.
 */
import {
	DEFAULT_AGENT_COMMAND_TIMEOUT_SECONDS,
	MAX_AGENT_COMMAND_OUTPUT_CHARS,
	MAX_AGENT_COMMAND_TIMEOUT_SECONDS,
	MIN_AGENT_COMMAND_TIMEOUT_SECONDS,
} from "../config/limits";
import { maskSecrets } from "../utils/contextSecurity";
import { truncateTextKeepingTail } from "../utils/textLimits";

export interface ShellCommandResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
}

export interface BlockedCommandRule {
	/** Human readable reason surfaced to the model and to the user. */
	label: string;
	pattern: RegExp;
}

// Obvious destructive commands. This is a convenience guard for the approval
// flow, NOT a security boundary: see the module header.
export const BLOCKED_COMMAND_RULES: readonly BlockedCommandRule[] = [
	{
		label: "recursive delete of the filesystem root or the home directory",
		pattern:
			/\brm\b[^\n;&|]*(?:--no-preserve-root|(?:^|\s)\/(?:\s|$|\*)|(?:^|\s)~\/?(?:\s|$)|(?:^|\s)\$(?:HOME|\{HOME\})(?:\s|$|\/))/,
	},
	{
		// Matches `/sbin/mkfs.ext4` as well as a bare `mkfs`.
		label: "filesystem creation",
		pattern: /(?:^|[\s/;&|])mkfs(?:\.\w+)?\b/,
	},
	{
		label: "raw write to a block device",
		pattern: /\bdd\b[^\n]*\bof=\s*\/dev\/|[>]\s*\/dev\/(?:sd|hd|nvme|disk|mmcblk)/,
	},
	{
		label: "fork bomb",
		pattern: /:\s*\(\s*\)\s*\{[^\n]*:\s*\|\s*:[^\n]*\}/,
	},
	{
		// `--force-with-lease` is the safe variant and must keep working.
		label: "forced git push",
		pattern: /\bgit\s+push\b[^\n]*(?:--force(?!-with-lease)|(?:^|\s)-f(?:\s|$))/,
	},
	{
		label: "piping a download straight into an interpreter",
		pattern:
			/\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|fish|python[0-9.]*|node|perl|ruby|php)\b/,
	},
	{
		label: "recursive permission change on the filesystem root",
		pattern: /\bch(?:mod|own)\b[^\n;&|]*(?:^|\s)\/(?:\s|$)/,
	},
	{
		label: "host shutdown or reboot",
		pattern:
			/(?:^|[;&|]\s*)(?:shutdown|reboot|poweroff|halt)\b|\bsudo\s+(?:shutdown|reboot|poweroff|halt)\b/,
	},
];

// Kept for callers that only need the raw patterns.
export const BLOCKED_COMMAND_PATTERNS: readonly RegExp[] = BLOCKED_COMMAND_RULES.map(
	(rule) => rule.pattern,
);

// Binaries a build/format/lint/test workflow legitimately needs. Anything else is
// allowed but flagged to the user, because the approval is the real gate.
export const ALLOWED_BINARIES: ReadonlySet<string> = new Set([
	"awk",
	"cargo",
	"cat",
	"cd",
	"chmod",
	"chown",
	"cmp",
	"cp",
	"curl",
	"diff",
	"dotnet",
	"du",
	"echo",
	"eslint",
	"find",
	"git",
	"go",
	"grep",
	"head",
	"java",
	"jest",
	"jq",
	"ls",
	"make",
	"mkdir",
	"mocha",
	"mv",
	"node",
	"npm",
	"npx",
	"nvm",
	"pnpm",
	"prettier",
	"printenv",
	"pwd",
	"python",
	"python3",
	"rg",
	"rm",
	"rmdir",
	"rustc",
	"sed",
	"sort",
	"stat",
	"tail",
	"tar",
	"tee",
	"touch",
	"true",
	"tsc",
	"unzip",
	"vitest",
	"wc",
	"wget",
	"which",
	"yarn",
	"zip",
]);

export type CommandVerdict = "allow" | "warn" | "block";

export interface CommandAssessment {
	verdict: CommandVerdict;
	/** Matched rule label for `block`, or the first unlisted binary for `warn`. */
	reason?: string;
}

// Splits a shell script into the segments a shell would run, so each binary can
// be inspected. Redirections are dropped first: `2>&1` is not a command.
function commandSegments(command: string): string[] {
	return command
		.replace(/\d*>&\d*/g, " ")
		.replace(/\d*>>?\s*[^\s|&;]+/g, " ")
		.split(/\|\||&&|[;|&\n]/)
		.map((segment) => segment.trim())
		.filter((segment) => segment.length > 0);
}

// Extracts the binary a segment runs, skipping `VAR=value` prefixes and wrappers
// such as `sudo npm test`.
function segmentBinary(segment: string): string | undefined {
	let rest = segment.replace(/^[({]\s*/, "").trim();
	for (;;) {
		const assignment = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/.exec(rest);
		if (assignment) {
			rest = rest.slice(assignment[0].length).trim();
			continue;
		}
		const wrapper = /^(?:sudo|env|time|nohup|command|exec)\s+(?:-\S+\s+)*/.exec(rest);
		if (wrapper) {
			rest = rest.slice(wrapper[0].length).trim();
			continue;
		}
		break;
	}
	const token = /^[^\s]+/.exec(rest)?.[0];
	if (!token) {
		return undefined;
	}
	return token.split("/").pop()?.toLowerCase();
}

// Classifies a command: `block` for the destructive patterns above, `warn` when a
// segment runs a binary outside the tool-chain allowlist, `allow` otherwise.
export function assessCommand(command: string): CommandAssessment {
	for (const rule of BLOCKED_COMMAND_RULES) {
		if (rule.pattern.test(command)) {
			return { verdict: "block", reason: rule.label };
		}
	}
	for (const segment of commandSegments(command)) {
		const binary = segmentBinary(segment);
		if (binary && !ALLOWED_BINARIES.has(binary)) {
			return { verdict: "warn", reason: binary };
		}
	}
	return { verdict: "allow" };
}

export function isBlockedCommand(command: string): boolean {
	return assessCommand(command).verdict === "block";
}

// Clamps a model supplied timeout (seconds) into the configured bounds.
export function clampCommandTimeout(input: unknown): number {
	return typeof input === "number" && Number.isFinite(input)
		? Math.min(
				MAX_AGENT_COMMAND_TIMEOUT_SECONDS,
				Math.max(MIN_AGENT_COMMAND_TIMEOUT_SECONDS, Math.floor(input)),
			)
		: DEFAULT_AGENT_COMMAND_TIMEOUT_SECONDS;
}

// Command output keeps its tail: the failure of a build or a test run is printed
// last, so a head-only cut would hide the only lines that explain the result.
export function truncateCommandOutput(
	text: string,
	limit: number = MAX_AGENT_COMMAND_OUTPUT_CHARS,
): { content: string; charsConsumed: number } {
	const content = truncateTextKeepingTail(text, limit);
	return { content, charsConsumed: content.length };
}

// Renders the tool result text fed back to the model for one command run.
export function formatShellCommandResult(
	command: string,
	result: ShellCommandResult,
	timeoutSeconds: number,
): { content: string; charsConsumed: number } {
	const maskedCommand = maskSecrets(command);
	const sections = [
		`$ ${maskedCommand}`,
		result.aborted
			? "status: aborted by the user"
			: result.timedOut
				? `status: timed out after ${timeoutSeconds}s`
				: `status: exit code ${result.exitCode ?? "unknown"}`,
	];
	// Captured streams are masked as well: `git remote -v`, `cat .env` and
	// `printenv` echo credentials back, and that output is fed straight to the model.
	const stdout = maskSecrets(result.stdout).trim();
	const stderr = maskSecrets(result.stderr).trim();
	if (stdout) {
		sections.push("stdout:", stdout);
	}
	if (stderr) {
		sections.push("stderr:", stderr);
	}
	if (!stdout && !stderr) {
		sections.push("no output");
	}
	return truncateCommandOutput(sections.join("\n"), MAX_AGENT_COMMAND_OUTPUT_CHARS);
}
