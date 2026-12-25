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
 * - The third signal lists destructive *subcommands* (`rm -r`, `git clean -fdx`,
 *   `git reset --hard`, archive extraction, bare network downloads). They are
 *   warned about, never blocked: blocking them would break ordinary workflows,
 *   and the approval prompt stays the only real gate.
 * - The rules match raw text, so `assessCommand` first strips git's global
 *   options (`git -C dir`, `git -c k=v`, `git --no-pager`). Without that a single
 *   option hid the subcommand from every `git <subcommand>` rule, force pushes
 *   included.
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
		// `$HOME` is matched with optional surrounding quotes, so `rm -rf "$HOME"`
		// is caught as well as the unquoted flavour.
		label: "recursive delete of the filesystem root or the home directory",
		pattern:
			/\brm\b[^\n;&|]*(?:--no-preserve-root|(?:^|[\s"'])\/(?:[\s"']|$|\*)|(?:^|[\s"'])~\/?(?:[\s"']|$)|(?:^|[\s"'])\$(?:HOME|\{HOME\})[\s"']*(?:$|\/))/,
	},
	{
		// Deleting the directory the command runs in wipes the workspace itself.
		// `rm -rf ./dist` and `rm -rf .next` stay allowed: the dot must stand alone.
		label: "recursive delete of the current working directory",
		pattern: /\brm\b[^\n;&|]*(?:^|\s)["']?\.{1,2}\/?["']?(?:\s|$)/,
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
		// `--force-with-lease` is the safe variant and must keep working. The `+`
		// prefix on a refspec (`git push origin +main`) is a force push too.
		label: "forced git push",
		pattern: /\bgit\s+push\b[^\n]*(?:--force(?!-with-lease)|(?:^|\s)-f(?:\s|$)|(?:^|\s)\+[^\s]+)/,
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

// Destructive but legitimate commands. Blocking them would break ordinary
// workflows (`rm -rf dist` before a build is routine), so they only add a warning
// to the approval card. The user approves them explicitly, one command at a time.
export const DESTRUCTIVE_COMMAND_RULES: readonly BlockedCommandRule[] = [
	{
		// `rm -rf *` deletes every entry of the directory the command runs in, so it
		// is checked before the generic recursive-delete rule to keep its label.
		label: "wildcard delete (rm)",
		pattern: /\brm\b[^\n;&|]*(?:^|[\s"'])\*+(?:[\s"']|$)/,
	},
	{
		label: "recursive or forced delete (rm)",
		pattern:
			/\brm\b[^\n;&|]*(?:\s-[a-zA-Z]*[rR][a-zA-Z]*\b|\s-[a-zA-Z]*f[a-zA-Z]*\b|\s--recursive\b|\s--force\b)/,
	},
	{
		label: "git clean removes untracked files",
		pattern: /\bgit\s+clean\b[^\n;&|]*(?:\s-{1,2}[a-zA-Z-]*f|\s--force\b)/,
	},
	{
		label: "git reset --hard discards commits and working tree changes",
		pattern: /\bgit\s+reset\b[^\n;&|]*--hard\b/,
	},
	{
		label: "discarding local changes",
		pattern: /\bgit\s+(?:checkout|restore)\b[^\n;&|]*(?:\s--\s|(?:^|\s)["']?\.{1,2}["']?(?:\s|$))/,
	},
	{
		// A download on its own is not destructive, but it reaches the network with
		// the extension's credentials in reach, so the card says so.
		label: "network download (curl/wget)",
		pattern: /\b(?:curl|wget)\b/,
	},
	{
		label: "archive extraction overwrites existing files",
		pattern: /\b(?:tar\b[^\n;&|]*\s-[a-zA-Z]*x|unzip\b)/,
	},
	{
		label: "recursive permission change",
		pattern: /\bch(?:mod|own)\b[^\n;&|]*\s-[a-zA-Z]*R\b/,
	},
];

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

/** Why a command landed in `warn`; the approval card renders each case differently. */
export type CommandWarningKind = "destructive_command" | "unlisted_binary";

export interface CommandAssessment {
	verdict: CommandVerdict;
	/** Matched rule label for `block`, or the warning source for `warn`. */
	reason?: string;
	/** Set only for `warn`: which signal produced the warning. */
	warning?: CommandWarningKind;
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

// A single global git option that may sit between the binary and the subcommand.
// The value of `-C` / `-c` / `--git-dir` may be quoted or attached to the flag,
// so both flavours are covered.
const GIT_GLOBAL_OPTION_SOURCE = String.raw`(?:\s+(?:-[Cc]\s*(?:"[^"]*"|'[^']*'|\S+)|--(?:git-dir|work-tree|namespace|exec-path)(?:=\S+|\s+(?:"[^"]*"|'[^']*'|\S+))|--(?:no-pager|paginate|no-optional-locks|literal-pathspecs|no-replace-objects|version|help)))`;

const GIT_GLOBAL_OPTIONS = new RegExp(String.raw`\bgit\b(?:${GIT_GLOBAL_OPTION_SOURCE})*`, "g");

/**
 * Removes git's global options so the subcommand rules can see the subcommand.
 *
 * Git accepts options between the binary and the subcommand (`git -C dir clean
 * -fdx`, `git -c core.pager=cat push --force`, `git --no-pager push origin
 * +main`). Every rule below matches `git` immediately followed by its
 * subcommand, so before this normalization a single global option silently
 * downgraded the rule: `git -c ... push --force` was not even a warning, it was
 * a plain `allow`. The result is only used for matching, never executed.
 */
export function stripGitGlobalOptions(command: string): string {
	return command.replace(GIT_GLOBAL_OPTIONS, "git");
}

// Classifies a command: `block` for the destructive patterns above, `warn` for a
// destructive-but-legitimate subcommand or a binary outside the tool-chain
// allowlist, `allow` otherwise.
export function assessCommand(command: string): CommandAssessment {
	// The pattern tables are anchored on `git <subcommand>`, so the git global
	// options are dropped once here instead of teaching every rule about them.
	const normalized = stripGitGlobalOptions(command);
	for (const rule of BLOCKED_COMMAND_RULES) {
		if (rule.pattern.test(normalized)) {
			return { verdict: "block", reason: rule.label };
		}
	}
	for (const rule of DESTRUCTIVE_COMMAND_RULES) {
		if (rule.pattern.test(normalized)) {
			return { verdict: "warn", reason: rule.label, warning: "destructive_command" };
		}
	}
	for (const segment of commandSegments(command)) {
		const binary = segmentBinary(segment);
		if (binary && !ALLOWED_BINARIES.has(binary)) {
			return { verdict: "warn", reason: binary, warning: "unlisted_binary" };
		}
	}
	return { verdict: "allow" };
}

export function isBlockedCommand(command: string): boolean {
	return assessCommand(command).verdict === "block";
}

/** Tool arguments `run_command` accepts; anything else is a protocol mistake. */
export const RUN_COMMAND_ARG_NAMES: readonly string[] = ["command", "timeoutSeconds"];

/**
 * Keys the model sent that the tool does not declare.
 *
 * The approval card renders `args.command`, so a stray `path` argument is
 * invisible in the prompt while the command still runs. Rejecting unknown keys
 * keeps "what the user approves" and "what executes" the same object, and tells
 * the model to put the whole script into `command`.
 */
export function unsupportedCommandArgs(args: Record<string, unknown>): string[] {
	return Object.keys(args).filter((key) => !RUN_COMMAND_ARG_NAMES.includes(key));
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
