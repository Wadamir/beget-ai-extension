/**
 * Agent tool registry and implementations.
 *
 * Main functionality:
 * - Describes the tool contract used by the agent runtime: `AgentToolSpec` (name/description/JSON schema), `AgentToolContext` (per-run workspace, abort signal, budget counters, gitignore rules, logger) and `AgentToolExtra` (diff preview, pending-edits store, path approval callback).
 * - Provides `resolveSafeUri`, which validates and normalizes user/model supplied paths: blocks paths outside the workspace, sensitive paths, gitignored files and missing files, and returns a ready-to-use `vscode.Uri`.
 * - Implements the individual tools exposed to the model: `read_file`, `list_files`, `search_text`, `get_diagnostics`, `request_budget_increase` and `propose_edit` (with full-file rewrite, targeted search/replace edits, optional diff preview and approval flow).
 * - Enforces run-level limits such as the per-run read cache and the remaining character/call budget, and reports failures via a typed `reason` field.
 * - Exposes the tool collection through `AGENT_TOOLS`, `getAgentToolSpecs` (optionally read-only) and `findAgentTool`.
 */
// Files are validated and opened by canonical real path, but reported by workspace-relative logical path.
import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { spawn } from "child_process";
import { DiffPreviewProvider } from "../ui/diffPreview";
import {
	MAX_BUDGET_INCREASE_ITERATIONS,
	MAX_BUDGET_INCREASE_TOKENS,
	MIN_BUDGET_INCREASE_TOKENS,
	AGENT_FIND_FILES_LIMIT,
	DEFAULT_AGENT_COMMAND_TIMEOUT_SECONDS,
	MAX_AGENT_COMMAND_CHARS,
	MAX_AGENT_COMMAND_OUTPUT_CHARS,
	MAX_AGENT_COMMAND_TIMEOUT_SECONDS,
	MIN_AGENT_COMMAND_TIMEOUT_SECONDS,
} from "../config/limits";
import {
	GitIgnoreRule,
	isIgnoredByGitIgnore,
	isSensitiveContextPath,
	maskGitCredentials,
} from "../utils/contextSecurity";
import {
	classifyPath,
	PathAccessMode,
	resolveEditApprovalReason,
	shouldConfirmEdit,
	validateRealTarget,
} from "../utils/pathPolicy";
import { stripRelativePrefix, toPosixPath } from "../utils/paths";
import { EXCLUDED_WORKSPACE_GLOB } from "../utils/workspaceFiles";
import { PendingEditsStore } from "../agent/pendingEdits";
import {
	isToolForbiddenInReadOnlyMode,
	normalizeBudgetIncreaseArgs,
	toToolFailure,
} from "./agentRunnerPure";
import { getAgentConfirmEdits } from "../config/settings";
import {
	decodeSearchableText,
	hasCatastrophicBacktracking,
	MAX_READ_FILE_BYTES,
	MAX_SEARCH_FILE_BYTES,
	searchTextPackageWithTimeout,
	type SearchTextPackage,
} from "../utils/searchTextPure";
import {
	applyAppendText,
	applySearchReplaceText,
	formatNotFoundPathHint,
	normalizeWorkspaceSubpath,
	parsePathWithLineRange,
} from "../utils/chatContextPure";

export interface AgentToolSpec {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
}

export interface AgentToolContext {
	signal: AbortSignal;
	workspaceFolder: vscode.WorkspaceFolder;
	rootRealPath: string;
	gitIgnoreRules: GitIgnoreRule[];
	charsRemaining: number;
	callsRemaining: number;
	log: (message: string) => void;
	initialContextPaths: Set<string>;
	userModifiedPaths: Set<string>;
}

export interface AgentToolExtra {
	diffPreview: DiffPreviewProvider;
	pendingEdits: PendingEditsStore;
	onPendingEditsUpdated: () => void;
	requestPathApproval: (
		relPath: string,
		reason: string,
		diff: string,
		toolName: "read_file" | "propose_edit",
	) => Promise<boolean>;
}

interface ResolveSafeUriOptions {
	skipExistenceCheck?: boolean;
	allowCreate?: boolean;
}

export interface WorkspaceFsLike {
	stat(uri: vscode.Uri): Promise<{ type: number; size: number }>;
	realpath(fsPath: string): Promise<string>;
	isDirectory(stat: { type: number; size: number }): boolean;
}

const defaultWorkspaceFs: WorkspaceFsLike = {
	stat: async (uri) => await vscode.workspace.fs.stat(uri),
	realpath: (fsPath) => fs.promises.realpath(fsPath),
	isDirectory: (stat) => stat.type === vscode.FileType.Directory,
};

function uriJoinWorkspace(workspaceUri: vscode.Uri, relPath: string): vscode.Uri {
	const segments = relPath.split("/").filter(Boolean);
	if (workspaceUri.scheme === "file") {
		return vscode.Uri.file(path.join(workspaceUri.fsPath, ...segments));
	}
	return vscode.Uri.joinPath(workspaceUri, ...segments);
}

export type ResolveSafeUriResult = Awaited<ReturnType<typeof resolveSafeUri>>;

export interface AgentToolResult {
	ok: boolean;
	content: string;
	charsConsumed?: number;
	/** True when the result is replayed from the per-run read cache. */
	cached?: boolean;
	reason?:
		| "outside"
		| "sensitive"
		| "denied"
		| "not_found"
		| "dirty"
		| "dirty_pending"
		| "permission_denied"
		| "ambiguous"
		| "text_not_found"
		| "empty_old_text"
		| "needsConfirm";
}

export interface AgentTool {
	spec: AgentToolSpec;
	requiresApproval: boolean;
	execute: (
		args: Record<string, unknown>,
		context: AgentToolContext,
		extra: AgentToolExtra,
	) => Promise<AgentToolResult>;
}

export async function resolveSafeUri(
	value: unknown,
	context: AgentToolContext,
	mode: PathAccessMode = "read",
	options: ResolveSafeUriOptions = {},
	workspaceFs: WorkspaceFsLike = defaultWorkspaceFs,
): Promise<
	| { ok: true; uri: vscode.Uri; relPath: string }
	| {
			ok: false;
			reason: "outside" | "sensitive" | "denied" | "not_found" | "needsConfirm";
			uri?: vscode.Uri;
			relPath?: string;
	  }
> {
	const relPath = normalizeWorkspaceSubpath(value);
	if (!relPath) {
		return { ok: false, reason: "outside" };
	}
	const initialClassification = classifyPath(relPath, mode);
	if (initialClassification === "deny") {
		return { ok: false, reason: "denied" };
	}
	let resolvedRelPath = relPath;
	let resolvedUri = uriJoinWorkspace(context.workspaceFolder.uri, resolvedRelPath);
	let exists = options.skipExistenceCheck ? true : await pathExists(resolvedUri, workspaceFs);
	if (!options.skipExistenceCheck) {
		const workspaceName = path.posix.basename(context.workspaceFolder.uri.path);
		if (!exists && resolvedRelPath.startsWith(`${workspaceName}/`)) {
			const stripped = resolvedRelPath.slice(workspaceName.length + 1);
			const strippedUri = uriJoinWorkspace(context.workspaceFolder.uri, stripped);
			const strippedExists = await pathExists(strippedUri, workspaceFs);
			if (strippedExists) {
				resolvedRelPath = stripped;
				resolvedUri = strippedUri;
				exists = true;
			}
		}
	}
	if (!exists) {
		if (mode === "write" && options.allowCreate) {
			const resolvedClassification = classifyPath(resolvedRelPath, mode);
			if (
				resolvedClassification === "deny" ||
				isSensitiveContextPath(resolvedRelPath) ||
				isIgnoredByGitIgnore(resolvedRelPath, context.gitIgnoreRules)
			) {
				return { ok: false, reason: "sensitive", relPath: resolvedRelPath };
			}
			const parentRelPath = path.posix.dirname(resolvedRelPath);
			const parentUri =
				parentRelPath === "." || parentRelPath === ""
					? context.workspaceFolder.uri
					: uriJoinWorkspace(context.workspaceFolder.uri, parentRelPath);
			try {
				const parentStat = await workspaceFs.stat(parentUri);
				if (!workspaceFs.isDirectory(parentStat)) {
					return { ok: false, reason: "not_found", relPath: resolvedRelPath };
				}
				if (parentUri.scheme === "file") {
					const parentRealPath = await workspaceFs.realpath(parentUri.fsPath);
					const validation = validateRealTarget({
						rootRealPath: context.rootRealPath,
						targetRealPath: parentRealPath,
						logicalRelPath: parentRelPath,
						mode,
						gitIgnoreRules: context.gitIgnoreRules,
					});
					if (validation.classification === "outside") {
						return { ok: false, reason: "outside", relPath: resolvedRelPath };
					}
					if (validation.classification === "sensitive") {
						return { ok: false, reason: "sensitive", relPath: resolvedRelPath };
					}
					if (validation.classification === "denied") {
						return { ok: false, reason: "denied", relPath: resolvedRelPath };
					}
				}
			} catch (error) {
				const code =
					error && typeof error === "object" && "code" in error
						? String((error as { code?: unknown }).code)
						: "";
				return {
					ok: false,
					reason: code === "ENOENT" || code === "ENOTDIR" ? "not_found" : "denied",
					relPath: resolvedRelPath,
				};
			}
			return {
				ok: false,
				reason: "needsConfirm",
				uri: resolvedUri,
				relPath: resolvedRelPath,
			};
		}
		return { ok: false, reason: "not_found", relPath: resolvedRelPath };
	}
	const resolvedClassification = classifyPath(resolvedRelPath, mode);
	if (resolvedClassification === "deny") {
		return { ok: false, reason: "denied" };
	}
	if (
		isSensitiveContextPath(resolvedRelPath) ||
		isIgnoredByGitIgnore(resolvedRelPath, context.gitIgnoreRules)
	) {
		return { ok: false, reason: "sensitive" };
	}
	if (options.skipExistenceCheck) {
		return {
			ok: true,
			uri: resolvedUri,
			relPath: resolvedRelPath,
		};
	}
	let realUri = resolvedUri;
	let canonicalRelPath = resolvedRelPath;
	if (resolvedUri.scheme === "file") {
		try {
			const targetRealPath = await workspaceFs.realpath(resolvedUri.fsPath);
			const validation = validateRealTarget({
				rootRealPath: context.rootRealPath,
				targetRealPath,
				logicalRelPath: resolvedRelPath,
				mode,
				gitIgnoreRules: context.gitIgnoreRules,
			});
			if (validation.classification === "outside") {
				return { ok: false, reason: "outside" };
			}
			if (validation.classification === "sensitive") {
				return { ok: false, reason: "sensitive" };
			}
			if (validation.classification === "denied") {
				return { ok: false, reason: "denied" };
			}
			if (validation.classification === "confirm") {
				canonicalRelPath = validation.realRelPath;
				realUri = vscode.Uri.file(targetRealPath);
				return {
					ok: false,
					reason: "needsConfirm",
					uri: realUri,
					relPath: canonicalRelPath,
				};
			}
			if (validation.classification === "allow") {
				canonicalRelPath = validation.realRelPath;
			}
			realUri = vscode.Uri.file(targetRealPath);
		} catch (error) {
			const code =
				error && typeof error === "object" && "code" in error
					? String((error as { code?: unknown }).code)
					: "";
			return { ok: false, reason: code === "ENOENT" || code === "ENOTDIR" ? "not_found" : "denied" };
		}
	}
	if (initialClassification === "confirm" || resolvedClassification === "confirm") {
		return { ok: false, reason: "needsConfirm", uri: realUri, relPath: canonicalRelPath };
	}
	return {
		ok: true,
		uri: realUri,
		relPath: canonicalRelPath,
	};
}

function truncate(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit)}\n…[truncated]` : text;
}

function accessDeniedResult(
	reason: "outside" | "sensitive" | "denied" | "not_found" | "needsConfirm",
	charsConsumed?: number,
	resolvedRelPath?: string,
): AgentToolResult {
	const content =
		reason === "outside"
			? "Access denied: the path is outside the workspace."
			: reason === "sensitive"
				? "Access denied: this is a sensitive or ignored path."
				: reason === "not_found"
					? resolvedRelPath
						? formatNotFoundPathHint(resolvedRelPath)
						: "File not found: the path does not exist inside the workspace."
					: reason === "needsConfirm"
						? "Access denied: this path requires confirmation."
						: "Access denied: this path is protected.";
	return { ok: false, content, charsConsumed, reason };
}

function truncateToolText(text: string, limit: number): { content: string; charsConsumed: number } {
	const content = truncate(text, limit);
	return { content, charsConsumed: content.length };
}

async function openTextDocument(uri: vscode.Uri): Promise<vscode.TextDocument | undefined> {
	try {
		return await vscode.workspace.openTextDocument(uri);
	} catch {
		return undefined;
	}
}

async function pathExists(
	uri: vscode.Uri,
	workspaceFs: WorkspaceFsLike = defaultWorkspaceFs,
): Promise<boolean> {
	try {
		await workspaceFs.stat(uri);
		return true;
	} catch {
		return false;
	}
}

const readFile: AgentTool = {
	spec: {
		name: "read_file",
		description:
			"Read text from a workspace file with line numbers. Single reads are capped at 16,000 characters (~350-400 lines); for larger files or when output ends with '...[truncated]', pass explicit startLine/endLine ranges.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string", description: "Workspace-relative file path." },
				startLine: { type: "integer", minimum: 1, description: "1-based first line." },
				endLine: { type: "integer", minimum: 1, description: "1-based last line." },
			},
			required: ["path"],
			additionalProperties: false,
		},
	},
	requiresApproval: false,
	execute: async (args, context, extra) => {
		const parsedPath = parsePathWithLineRange(typeof args.path === "string" ? args.path : "");
		let resolved = await resolveSafeUri(parsedPath.path, context);
		if (!resolved.ok) {
			if (resolved.reason === "needsConfirm") {
				const approved = await extra.requestPathApproval(
					resolved.relPath ?? parsedPath.path,
					"protected",
					"",
					"read_file",
				);
				if (!approved) {
					return {
						ok: false,
						content: "The user denied read access to this path.",
						reason: "permission_denied",
					};
				}
				if (!resolved.uri || !resolved.relPath) {
					return { ok: false, content: "The path is not available for reading." };
				}
				resolved = {
					ok: true,
					uri: resolved.uri,
					relPath: resolved.relPath,
				};
			}
			if (!resolved.ok) {
				return accessDeniedResult(
					resolved.reason,
					undefined,
					resolved.reason === "not_found" ? resolved.relPath : undefined,
				);
			}
		}
		const explicitStartLine =
			typeof args.startLine === "number" ? Math.max(1, Math.floor(args.startLine)) : undefined;
		const explicitEndLine =
			typeof args.endLine === "number" ? Math.max(1, Math.floor(args.endLine)) : undefined;
		const startLine = explicitStartLine ?? parsedPath.startLine;
		const endLine = explicitEndLine ?? parsedPath.endLine;
		const hasRequestedRange =
			typeof args.startLine === "number" ||
			typeof args.endLine === "number" ||
			parsedPath.startLine !== undefined ||
			parsedPath.endLine !== undefined;
		if (
			!hasRequestedRange &&
			!context.userModifiedPaths.has(resolved.relPath) &&
			context.initialContextPaths.has(resolved.relPath)
		) {
			return {
				ok: true,
				content: "This file is already included in the context above.",
				charsConsumed: 0,
			};
		}
		let stat: vscode.FileStat;
		try {
			stat = await vscode.workspace.fs.stat(resolved.uri);
		} catch {
			return { ok: false, content: "File not found." };
		}
		if (stat.size > MAX_READ_FILE_BYTES) {
			return { ok: false, content: "The file exceeds the 2 MB read limit." };
		}
		let bytes: Uint8Array;
		try {
			bytes = await vscode.workspace.fs.readFile(resolved.uri);
		} catch {
			return { ok: false, content: "File not found." };
		}
		const decodedLines = decodeSearchableText(bytes);
		if (!decodedLines) {
			return { ok: false, content: "The file is binary." };
		}
		const lineCount = decodedLines.length;
		const from = Math.min(lineCount, startLine ?? 1);
		const to = Math.min(lineCount, endLine ?? (startLine ? startLine : lineCount));
		if (lineCount === 0) {
			return { ok: true, content: "", charsConsumed: 0 };
		}
		const text = maskGitCredentials(decodedLines.slice(from - 1, to).join("\n"));
		if (context.charsRemaining <= 0) {
			return { ok: false, content: "The agent read-character budget has been exhausted." };
		}
		const limit = Math.min(16_000, context.charsRemaining);
		const limited = truncate(text, limit);
		const charsConsumed = Math.min(text.length, limit);
		const lines = limited.split(/\r\n|\r|\n/);
		const numbered = lines.map((line, index) => `${from + index} | ${line}`).join("\n");
		const modifiedNote = context.userModifiedPaths.has(resolved.relPath)
			? "[Note: this file was modified in the editor since the run started; showing updated contents]\n"
			: "";
		if (modifiedNote) {
			context.userModifiedPaths.delete(resolved.relPath);
		}
		return { ok: true, content: `${modifiedNote}${numbered}`, charsConsumed };
	},
};

const listFiles: AgentTool = {
	spec: {
		name: "list_files",
		description: "List files in the workspace with optional glob filtering.",
		parameters: {
			type: "object",
			properties: {
				glob: { type: "string", description: "Workspace glob, for example **/*.ts." },
				dir: { type: "string", description: "Optional workspace-relative directory." },
				limit: { type: "integer", minimum: 1, maximum: 200 },
			},
			additionalProperties: false,
		},
	},
	requiresApproval: false,
	execute: async (args, context) => {
		const limit =
			typeof args.limit === "number" ? Math.min(200, Math.max(1, Math.floor(args.limit))) : 100;
		let dir: string | undefined;
		const rawDir = typeof args.dir === "string" ? args.dir.trim() : "";
		// Directory "." is a valid list_files root, unlike a file path.
		if (rawDir && !/^(?:\.\/)*\.\/*$/.test(toPosixPath(rawDir))) {
			const normalizedDir = normalizeWorkspaceSubpath(rawDir);
			if (!normalizedDir) {
				return { ok: false, content: "Invalid dir: must be a workspace-relative path." };
			}
			dir = normalizedDir.replace(/\/+$/, "") || undefined;
		}
		const uris = await vscode.workspace.findFiles(
			new vscode.RelativePattern(
				context.workspaceFolder,
				typeof args.glob === "string" ? args.glob : "**/*",
			),
			EXCLUDED_WORKSPACE_GLOB,
			limit * 4,
		);
		const files: string[] = [];
		const seenFiles = new Set<string>();
		for (const uri of uris) {
			if (context.signal.aborted) {
				break;
			}
			if (uri.scheme !== "file") {
				continue;
			}
			const relPath = toPosixPath(vscode.workspace.asRelativePath(uri, false));
			const safeUri: ResolveSafeUriResult = await resolveSafeUri(relPath, context, "read", {
				skipExistenceCheck: true,
			});
			if (!safeUri.ok) {
				continue;
			}
			if (dir && safeUri.relPath !== dir && !safeUri.relPath.startsWith(`${dir}/`)) {
				continue;
			}
			if (seenFiles.has(safeUri.uri.fsPath)) {
				continue;
			}
			seenFiles.add(safeUri.uri.fsPath);
			files.push(safeUri.relPath);
			if (files.length >= limit) {
				break;
			}
		}
		return {
			ok: true,
			...truncateToolText(files.length ? files.join("\n") : "No files found.", 8_000),
		};
	},
};

const searchText: AgentTool = {
	spec: {
		name: "search_text",
		description:
			"Search text across workspace files. Plain substring match by default - the query is NOT interpreted as a regular expression. Set isRegex=true to use a regular expression.",
		parameters: {
			type: "object",
			properties: {
				query: { type: "string" },
				isRegex: { type: "boolean" },
				glob: { type: "string" },
				maxResults: { type: "integer", minimum: 1, maximum: 200 },
			},
			required: ["query"],
			additionalProperties: false,
		},
	},
	requiresApproval: false,
	execute: async (args, context) => {
		if (typeof args.query !== "string" || !args.query) {
			return { ok: false, content: "The search query is required." };
		}
		if (args.query.length > 200) {
			return { ok: false, content: "The regular expression is too long (maximum 200 characters)." };
		}
		const isRegex = args.isRegex === true;
		if (isRegex) {
			try {
				new RegExp(args.query, "i");
			} catch {
				return { ok: false, content: "Invalid regular expression." };
			}
			if (hasCatastrophicBacktracking(args.query)) {
				return {
					ok: false,
					content:
						"Regular expression rejected: nested quantifiers can cause catastrophic backtracking.",
				};
			}
		}
		const maxResults =
			typeof args.maxResults === "number"
				? Math.min(200, Math.max(1, Math.floor(args.maxResults)))
				: 100;
		const uris = await vscode.workspace.findFiles(
			new vscode.RelativePattern(
				context.workspaceFolder,
				typeof args.glob === "string" ? args.glob : "**/*",
			),
			EXCLUDED_WORKSPACE_GLOB,
			AGENT_FIND_FILES_LIMIT,
		);
		const hitLines: string[] = [];
		let charsConsumed = 0;
		let charsRemaining = context.charsRemaining;
		let bytesScanned = 0;
		const maxScanBytes = 5 * 1_048_576;
		const packageFiles: SearchTextPackage[] = [];
		for (const uri of uris) {
			if (context.signal.aborted) {
				break;
			}
			if (uri.scheme !== "file") {
				continue;
			}
			if (charsRemaining <= 0) {
				break;
			}
			const relPath = toPosixPath(vscode.workspace.asRelativePath(uri, false));
			const safeUri: ResolveSafeUriResult = await resolveSafeUri(relPath, context, "read", {
				skipExistenceCheck: true,
			});
			if (!safeUri.ok) {
				continue;
			}
			let stat: vscode.FileStat;
			try {
				stat = await vscode.workspace.fs.stat(safeUri.uri);
			} catch {
				continue;
			}
			if (stat.size > MAX_SEARCH_FILE_BYTES) {
				continue;
			}
			let bytes: Uint8Array;
			try {
				bytes = await vscode.workspace.fs.readFile(safeUri.uri);
			} catch {
				continue;
			}
			const fileSize = bytes.byteLength;
			if (fileSize > MAX_SEARCH_FILE_BYTES) {
				continue;
			}
			if (bytesScanned + fileSize > maxScanBytes) {
				break;
			}
			const lines = decodeSearchableText(bytes, {
				maxLineChars: 2000,
			});
			if (!lines) {
				continue;
			}
			bytesScanned += fileSize;
			packageFiles.push({ path: safeUri.relPath, lines });
		}
		const searchResult = await searchTextPackageWithTimeout(packageFiles, {
			query: args.query,
			isRegex,
			maxResults,
			timeoutMs: 2500,
			signal: context.signal,
		});
		if (searchResult.status === "timeout") {
			return {
				ok: false,
				content:
					"Regular expression timed out (possible catastrophic backtracking). Simplify the regex or use a literal substring query.",
			};
		}
		if (searchResult.status === "aborted") {
			return { ok: false, content: "Search aborted." };
		}
		for (const hit of searchResult.hits) {
			if (charsRemaining <= 0) {
				break;
			}
			const file = packageFiles.find((candidate) => candidate.path === hit.path);
			if (!file) {
				continue;
			}
			const text = file.lines[hit.lineIndex];
			const hitText = `${hit.path}:${hit.lineIndex + 1}: ${maskGitCredentials(text).slice(0, 200)}`;
			const hitLength = hitText.length + (hitLines.length > 0 ? 1 : 0);
			if (hitLength > charsRemaining) {
				break;
			}
			hitLines.push(hitText);
			charsConsumed += hitLength;
			charsRemaining -= hitLength;
		}
		const limited = truncateToolText(
			hitLines.length ? hitLines.join("\n") : "No matches found.",
			8_000,
		);
		return {
			ok: true,
			...limited,
			charsConsumed: Math.min(charsConsumed, limited.charsConsumed),
		};
	},
};

const getDiagnostics: AgentTool = {
	spec: {
		name: "get_diagnostics",
		description: "Get current VS Code diagnostics for a file or the workspace.",
		parameters: {
			type: "object",
			properties: { path: { type: "string" } },
			additionalProperties: false,
		},
	},
	requiresApproval: false,
	execute: async (args, context) => {
		const expectedPath =
			typeof args.path === "string"
				? parsePathWithLineRange(stripRelativePrefix(args.path)).path
				: undefined;
		const safeExpected =
			expectedPath !== undefined && expectedPath.length > 0
				? await resolveSafeUri(expectedPath, context)
				: undefined;
		if (expectedPath !== undefined && (!safeExpected || !safeExpected.ok)) {
			if (safeExpected && safeExpected.reason !== "needsConfirm") {
				const result = accessDeniedResult(
					safeExpected.reason,
					undefined,
					safeExpected.reason === "not_found" ? safeExpected.relPath : undefined,
				);
				return { ...result, charsConsumed: result.content.length };
			}
			return { ok: false, content: "The requested path was rejected or not found." };
		}
		const all = safeExpected?.ok
			? [[safeExpected.uri, vscode.languages.getDiagnostics(safeExpected.uri)] as const]
			: vscode.languages.getDiagnostics();
		const lines: string[] = [];
		for (const [uri, diagnostics] of all) {
			const relPath = toPosixPath(vscode.workspace.asRelativePath(uri, false));
			if (
				!safeExpected &&
				(vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !==
					context.workspaceFolder.uri.toString() ||
					isSensitiveContextPath(relPath) ||
					isIgnoredByGitIgnore(relPath, context.gitIgnoreRules) ||
					classifyPath(relPath, "read") === "deny")
			) {
				continue;
			}
			const safeUri = await resolveSafeUri(relPath, context);
			if (!safeUri.ok || (safeExpected?.ok && safeUri.relPath !== safeExpected.relPath)) {
				continue;
			}
			for (const diagnostic of diagnostics) {
				const severity = vscode.DiagnosticSeverity[diagnostic.severity];
				lines.push(
					`${safeUri.relPath}:${diagnostic.range.start.line + 1}: [${severity}] ${maskGitCredentials(diagnostic.message)}`,
				);
			}
		}
		return {
			ok: true,
			...truncateToolText(lines.length ? lines.join("\n") : "No problems found.", 8_000),
		};
	},
};

interface ShellCommandResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
}

// Runs one shell command in the workspace root, capturing bounded output.
// The child process is killed on abort or timeout so a run cannot hang.
function runShellCommand(
	command: string,
	cwd: string,
	timeoutMs: number,
	signal: AbortSignal,
): Promise<ShellCommandResult> {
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
		});
		const append = (current: string, chunk: unknown): string =>
			current.length >= maxChars ? current : current + String(chunk);
		const onAbort = (): void => {
			aborted = true;
			child.kill("SIGTERM");
		};
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
		}, timeoutMs);
		const finish = (exitCode: number | null): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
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

// Commands that must never be executed by the agent, even with approval.
const BLOCKED_COMMAND_PATTERNS: readonly RegExp[] = [
	/\brm\s+(-[a-z]*\s+)*--no-preserve-root/,
	/\bmkfs\b/,
	/\bdd\s+[^\n]*of=\/dev\//,
	/:\s*\(\s*\)\s*\{[^\n]*\|\s*:\s*&/, // fork bomb
	/\bgit\s+push\b[^\n]*--force/,
];

function isBlockedCommand(command: string): boolean {
	return BLOCKED_COMMAND_PATTERNS.some((pattern) => pattern.test(command));
}

const runCommand: AgentTool = {
	spec: {
		name: "run_command",
		description:
			"Run one shell command in the workspace root and return its captured stdout/stderr. Every command requires explicit user approval. Chain related steps with && in a single command (for example `npm run format && npm run lint && npm test`) instead of calling this tool repeatedly.",
		parameters: {
			type: "object",
			properties: {
				command: {
					type: "string",
					description: "Shell command executed at the workspace root.",
				},
				timeoutSeconds: {
					type: "integer",
					minimum: MIN_AGENT_COMMAND_TIMEOUT_SECONDS,
					maximum: MAX_AGENT_COMMAND_TIMEOUT_SECONDS,
					description: "Optional timeout in seconds for the whole command.",
				},
			},
			required: ["command"],
			additionalProperties: false,
		},
	},
	requiresApproval: true,
	execute: async (args, context) => {
		const command = typeof args.command === "string" ? args.command.trim() : "";
		if (!command) {
			return { ok: false, content: "command is required." };
		}
		if (command.length > MAX_AGENT_COMMAND_CHARS) {
			return {
				ok: false,
				content: `Command is too long (maximum ${MAX_AGENT_COMMAND_CHARS} characters).`,
			};
		}
		if (isBlockedCommand(command)) {
			return { ok: false, content: "Command rejected: it is on the dangerous command list." };
		}
		if (context.workspaceFolder.uri.scheme !== "file") {
			return { ok: false, content: "Commands can only run inside a local workspace." };
		}
		const timeoutSeconds =
			typeof args.timeoutSeconds === "number" && Number.isFinite(args.timeoutSeconds)
				? Math.min(
						MAX_AGENT_COMMAND_TIMEOUT_SECONDS,
						Math.max(MIN_AGENT_COMMAND_TIMEOUT_SECONDS, Math.floor(args.timeoutSeconds)),
					)
				: DEFAULT_AGENT_COMMAND_TIMEOUT_SECONDS;
		context.log(`run_command: ${maskGitCredentials(command)}`);
		const result = await runShellCommand(
			command,
			context.workspaceFolder.uri.fsPath,
			timeoutSeconds * 1000,
			context.signal,
		);
		const sections = [
			`$ ${maskGitCredentials(command)}`,
			result.aborted
				? "status: aborted by the user"
				: result.timedOut
					? `status: timed out after ${timeoutSeconds}s`
					: `status: exit code ${result.exitCode ?? "unknown"}`,
		];
		if (result.stdout.trim()) {
			sections.push("stdout:", result.stdout.trim());
		}
		if (result.stderr.trim()) {
			sections.push("stderr:", result.stderr.trim());
		}
		if (!result.stdout.trim() && !result.stderr.trim()) {
			sections.push("no output");
		}
		const text = truncateToolText(sections.join("\n"), MAX_AGENT_COMMAND_OUTPUT_CHARS);
		return {
			ok: !result.aborted && !result.timedOut && result.exitCode === 0,
			...text,
		};
	},
};

const requestBudgetIncrease: AgentTool = {
	spec: {
		name: "request_budget_increase",
		description:
			"Request user approval to increase the agent iteration and response-token budgets only when the trailing [agent iteration X/Y] marker shows at least 70% of iterations used (ceil(Y * 0.7)), only if genuinely needed, and at most once per run.",
		parameters: {
			type: "object",
			properties: {
				additionalIterations: {
					type: "integer",
					minimum: 1,
					maximum: MAX_BUDGET_INCREASE_ITERATIONS,
					description: "Estimated additional agent tool iterations needed.",
				},
				additionalResponseTokens: {
					type: "integer",
					minimum: MIN_BUDGET_INCREASE_TOKENS,
					maximum: MAX_BUDGET_INCREASE_TOKENS,
					description: "Estimated additional response tokens needed.",
				},
				reason: {
					type: "string",
					description: "Short reason describing why the extra budget is needed.",
				},
			},
			required: ["additionalIterations", "additionalResponseTokens", "reason"],
			additionalProperties: false,
		},
	},
	requiresApproval: true,
	execute: async (args) => {
		const { additionalIterations, additionalResponseTokens } = normalizeBudgetIncreaseArgs(args);
		return {
			ok: true,
			content: `Budget increase approved: +${additionalIterations} iterations, +${additionalResponseTokens} response tokens. Continue the task.`,
		};
	},
};

function buildPreviewDiff(relPath: string, originalText: string, proposedText: string): string {
	if (originalText === proposedText) {
		return `--- a/${relPath}\n+++ b/${relPath}\n`;
	}
	const originalLines = originalText.split(/\r\n|\r|\n/);
	const proposedLines = proposedText.split(/\r\n|\r|\n/);
	const oldCount = originalLines.length;
	const newCount = proposedLines.length;
	let prefix = 0;
	while (
		prefix < originalLines.length &&
		prefix < proposedLines.length &&
		originalLines[prefix] === proposedLines[prefix]
	) {
		prefix += 1;
	}
	let oldSuffix = originalLines.length;
	let newSuffix = proposedLines.length;
	while (
		oldSuffix > prefix &&
		newSuffix > prefix &&
		originalLines[oldSuffix - 1] === proposedLines[newSuffix - 1]
	) {
		oldSuffix -= 1;
		newSuffix -= 1;
	}
	const lines = [
		`--- a/${relPath}`,
		`+++ b/${relPath}`,
		`@@ -${prefix + 1},${oldCount - prefix - (originalLines.length - oldSuffix)} +${prefix + 1},${newCount - prefix - (proposedLines.length - newSuffix)} @@`,
		...originalLines.slice(prefix, oldSuffix).map((line) => `-${line}`),
		...proposedLines.slice(prefix, newSuffix).map((line) => `+${line}`),
	];
	return lines.join("\n");
}

const proposeEdit: AgentTool = {
	spec: {
		name: "propose_edit",
		description:
			"Edit or create a workspace file. Pass path with oldText and newText for targeted edits, append text for appending, or content for a new file or full rewrite.",
		parameters: {
			type: "object",
			properties: {
				path: {
					type: "string",
					description: "Workspace-relative file path without a line range.",
				},
				oldText: {
					type: "string",
					description: "Exact existing text to replace; must occur exactly once.",
				},
				newText: {
					type: "string",
					description: "Replacement text. An empty string deletes oldText.",
				},
				content: {
					type: "string",
					description: "Complete content for a new file or full rewrite of an existing file.",
				},
				append: {
					type: "string",
					description: "Text to append at the end of an existing file.",
				},
			},
			required: ["path"],
			additionalProperties: false,
		},
	},
	requiresApproval: false,
	execute: async (args, context, extra) => {
		const parsedPath = parsePathWithLineRange(typeof args.path === "string" ? args.path : "");
		const hasPathLineRange = parsedPath.startLine !== undefined || parsedPath.endLine !== undefined;
		const hasOldText = typeof args.oldText === "string";
		const hasNewText = typeof args.newText === "string";
		const hasContent = typeof args.content === "string";
		const hasAppend = typeof args.append === "string";
		const textReplacementMode =
			hasOldText && hasNewText && !(args.oldText === "" && (args.newText as string).length > 0);
		const completeContentMode = hasContent && !textReplacementMode;
		const appendMode =
			hasAppend ||
			(hasOldText && hasNewText && args.oldText === "" && (args.newText as string).length > 0);
		if (hasOldText !== hasNewText) {
			return { ok: false, content: "oldText and newText must be provided together." };
		}
		if (!textReplacementMode && !completeContentMode && !appendMode) {
			return {
				ok: false,
				content:
					"Provide oldText and newText for a targeted edit, append for appending, or content for a new file/full rewrite.",
			};
		}
		if ((textReplacementMode || appendMode) && hasContent) {
			return {
				ok: false,
				content: "oldText/newText/append cannot be combined with content.",
			};
		}
		if (hasAppend && (hasOldText || hasNewText)) {
			return { ok: false, content: "append cannot be combined with oldText/newText." };
		}
		if (hasPathLineRange && !textReplacementMode) {
			return {
				ok: false,
				content:
					"path must be a bare workspace-relative file path without a line range. Pass content alone to rewrite the whole file, or oldText and newText for a targeted edit.",
			};
		}

		const resolved = await resolveSafeUri(parsedPath.path, context, "write", {
			allowCreate: completeContentMode,
		});
		const needsConfirm = resolved.ok ? false : resolved.reason === "needsConfirm";
		if (!resolved.ok) {
			if (resolved.reason !== "needsConfirm") {
				if (resolved.reason === "not_found") {
					return {
						ok: false,
						content: "Cannot edit: the file does not exist inside the workspace.",
						reason: "not_found",
					};
				}
				return accessDeniedResult(resolved.reason);
			}
		}
		if (!resolved.ok && (!resolved.uri || !resolved.relPath)) {
			return { ok: false, content: "The edit requires confirmation." };
		}
		const resolvedUri = resolved.ok ? resolved.uri : resolved.uri!;
		const resolvedRelPath = resolved.ok ? resolved.relPath : resolved.relPath!;
		const creating = completeContentMode && !(await pathExists(resolvedUri));
		const confirmMode = getAgentConfirmEdits();
		const shouldConfirm = shouldConfirmEdit(needsConfirm, confirmMode);
		const openDocumentBeforeApproval = creating
			? undefined
			: vscode.workspace.textDocuments.find(
					(document) => document.uri.toString() === resolvedUri.toString(),
				);
		if (openDocumentBeforeApproval?.isDirty) {
			return {
				ok: false,
				content: "File has unsaved changes in the editor. Please save it before applying edits.",
				reason: "dirty",
			};
		}
		const document = creating ? undefined : await openTextDocument(resolvedUri);
		if (!creating && !document) {
			return { ok: false, content: "File not found." };
		}
		const fullText = creating ? "" : document!.getText();
		const existing = extra.pendingEdits.get(resolvedRelPath);
		let proposedText = existing?.proposedContent ?? fullText;
		const eol = !creating && document!.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
		if (appendMode) {
			const appendText = hasAppend ? (args.append as string) : (args.newText as string);
			proposedText = applyAppendText(proposedText, appendText, eol);
		} else if (textReplacementMode) {
			const replacement = applySearchReplaceText(
				proposedText,
				args.oldText as string,
				args.newText as string,
				eol,
			);
			if (!replacement.ok) {
				const content =
					replacement.reason === "empty_old_text"
						? "oldText must not be empty."
						: replacement.reason === "ambiguous"
							? `oldText matched ${replacement.count} times in ${resolvedRelPath}.`
							: `Text not found in ${resolvedRelPath}: oldText does not occur in the file. Read the surrounding lines with read_file and copy them verbatim (indentation included); do not use line numbers.`;
				return {
					ok: false,
					content,
					reason: replacement.reason,
				};
			}
			proposedText = replacement.text;
		} else {
			proposedText = args.content as string;
		}

		if (shouldConfirm) {
			const diff = buildPreviewDiff(resolvedRelPath, fullText, proposedText);
			const approvalReason = resolveEditApprovalReason({
				creating,
				needsConfirm,
				confirmMode,
			});
			const approved = await extra.requestPathApproval(
				resolvedRelPath,
				approvalReason,
				diff,
				"propose_edit",
			);
			if (!approved) {
				return {
					ok: false,
					content: "The user denied this edit.",
					reason: "permission_denied",
				};
			}
			const currentDocument = vscode.workspace.textDocuments.find(
				(document) => document.uri.toString() === resolvedUri.toString(),
			);
			if (currentDocument && (currentDocument.isDirty || currentDocument.getText() !== fullText)) {
				return {
					ok: false,
					reason: "dirty",
					content: "File changed while waiting for approval. Please save or retry.",
				};
			}
			if (fullText === proposedText) {
				return {
					ok: true,
					content: `No changes were needed for ${resolvedRelPath}.`,
				};
			}
			try {
				await vscode.workspace.fs.writeFile(resolvedUri, Buffer.from(proposedText, "utf8"));
			} catch {
				return toToolFailure(new Error("Could not save the approved edit."));
			}
			const openDocumentAfterWrite = await openTextDocument(resolvedUri);
			if (openDocumentAfterWrite && openDocumentAfterWrite.getText() !== proposedText) {
				const workspaceEdit = new vscode.WorkspaceEdit();
				const fullRange = new vscode.Range(
					openDocumentAfterWrite.positionAt(0),
					openDocumentAfterWrite.positionAt(openDocumentAfterWrite.getText().length),
				);
				workspaceEdit.replace(resolvedUri, fullRange, proposedText);
				const synced = await vscode.workspace.applyEdit(workspaceEdit);
				if (!synced) {
					try {
						await vscode.workspace.fs.writeFile(resolvedUri, Buffer.from(fullText, "utf8"));
					} catch (error) {
						return toToolFailure(error);
					}
					const reloadedDocument = await openTextDocument(resolvedUri);
					const bufferMatchesOriginal = reloadedDocument
						? reloadedDocument.getText() === fullText
						: true;
					return bufferMatchesOriginal
						? {
								ok: false,
								reason: "dirty",
								content:
									"Disk changes were reverted and the open editor buffer already matches the original content.",
							}
						: {
								ok: false,
								reason: "dirty",
								content:
									"Disk changes were reverted, but the open editor buffer could not be synchronized. Save or close the tab before retrying.",
							};
				}
				const saved = await openDocumentAfterWrite.save();
				if (!saved) {
					extra.pendingEdits.setEdit(resolvedRelPath, resolvedUri, fullText, proposedText, creating);
					extra.onPendingEditsUpdated();
					return {
						ok: false,
						reason: "dirty_pending",
						content:
							"Saved to disk, but the editor buffer could not be saved automatically; use Keep or Revert in the panel.",
					};
				}
			}
			const edit = extra.pendingEdits.setEdit(
				resolvedRelPath,
				resolvedUri,
				fullText,
				proposedText,
				creating,
			);
			extra.onPendingEditsUpdated();
			return {
				ok: true,
				content: `Saved ${resolvedRelPath} after approval (+${edit.addedLines} -${edit.removedLines}).`,
			};
		}
		if (document?.isDirty) {
			return {
				ok: false,
				reason: "dirty",
				content: "File has unsaved changes in the editor. Please save it before applying edits.",
			};
		}
		let edit;
		try {
			edit = await extra.pendingEdits.applyWithTracking(resolvedUri, resolvedRelPath, proposedText);
		} catch (error) {
			return toToolFailure(error);
		}
		extra.onPendingEditsUpdated();
		if (!edit) {
			return {
				ok: true,
				content: `No changes were needed for ${resolvedRelPath}.`,
			};
		}
		return {
			ok: true,
			content: `Applied ${resolvedRelPath} immediately (+${edit.addedLines} -${edit.removedLines}).`,
		};
	},
};

export const AGENT_TOOLS: readonly AgentTool[] = [
	readFile,
	listFiles,
	searchText,
	getDiagnostics,
	requestBudgetIncrease,
	proposeEdit,
	runCommand,
];

export function getAgentToolSpecs(readOnly = false): AgentToolSpec[] {
	const tools = readOnly
		? AGENT_TOOLS.filter((tool) => !isToolForbiddenInReadOnlyMode(tool.spec.name))
		: AGENT_TOOLS;
	return tools.map((tool) => tool.spec);
}

export function findAgentTool(name: string): AgentTool | undefined {
	return AGENT_TOOLS.find((tool) => tool.spec.name === name);
}
