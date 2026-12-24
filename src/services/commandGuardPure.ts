/**
 * Pure helpers for the `run_command` agent tool.
 *
 * This module intentionally has no `vscode` dependency so the guard, the
 * timeout clamping and the result formatting can be unit tested.
 */
import {
	DEFAULT_AGENT_COMMAND_TIMEOUT_SECONDS,
	MAX_AGENT_COMMAND_OUTPUT_CHARS,
	MAX_AGENT_COMMAND_TIMEOUT_SECONDS,
	MIN_AGENT_COMMAND_TIMEOUT_SECONDS,
} from "../config/limits";
import { maskGitCredentials } from "../utils/contextSecurity";

export interface ShellCommandResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
}

// Commands that must never be executed by the agent, even with approval.
export const BLOCKED_COMMAND_PATTERNS: readonly RegExp[] = [
	/\brm\s+(-[a-z]*\s+)*--no-preserve-root/,
	/\bmkfs\b/,
	/\bdd\s+[^\n]*of=\/dev\//,
	/:\s*\(\s*\)\s*\{[^\n]*\|\s*:\s*&/, // fork bomb
	/\bgit\s+push\b[^\n]*--force/,
];

export function isBlockedCommand(command: string): boolean {
	return BLOCKED_COMMAND_PATTERNS.some((pattern) => pattern.test(command));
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

function truncate(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit)}\n…[truncated]` : text;
}

export function truncateCommandOutput(
	text: string,
	limit: number = MAX_AGENT_COMMAND_OUTPUT_CHARS,
): { content: string; charsConsumed: number } {
	const content = truncate(text, limit);
	return { content, charsConsumed: content.length };
}

// Renders the tool result text fed back to the model for one command run.
export function formatShellCommandResult(
	command: string,
	result: ShellCommandResult,
	timeoutSeconds: number,
): { content: string; charsConsumed: number } {
	const maskedCommand = maskGitCredentials(command);
	const sections = [
		`$ ${maskedCommand}`,
		result.aborted
			? "status: aborted by the user"
			: result.timedOut
				? `status: timed out after ${timeoutSeconds}s`
				: `status: exit code ${result.exitCode ?? "unknown"}`,
	];
	// Captured streams are masked as well: `git remote -v` and similar commands
	// echo credentials back, and that output is fed straight to the model.
	const stdout = maskGitCredentials(result.stdout).trim();
	const stderr = maskGitCredentials(result.stderr).trim();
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
