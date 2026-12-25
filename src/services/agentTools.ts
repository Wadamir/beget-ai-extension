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
import { DiffPreviewProvider } from "../ui/diffPreview";
import {
	MAX_BUDGET_INCREASE_ITERATIONS,
	MAX_BUDGET_INCREASE_TOKENS,
	MIN_BUDGET_INCREASE_TOKENS,
	AGENT_FIND_FILES_LIMIT,
	AGENT_SEARCH_TEXT_TIMEOUT_MS,
	MAX_AGENT_COMMAND_CHARS,
	MAX_AGENT_COMMAND_TIMEOUT_SECONDS,
	MAX_MAIN_THREAD_SEARCH_CHARS,
	MIN_AGENT_COMMAND_TIMEOUT_SECONDS,
} from "../config/limits";
import {
	GitIgnoreRule,
	MASKED_SECRET_MARKER,
	isConfigLikeContextPath,
	isIgnoredByGitIgnore,
	isSensitiveContextPath,
	maskFileContent,
	maskSecrets,
	wouldWriteMaskedPlaceholder,
} from "../utils/contextSecurity";
import {
	classifyPath,
	PathAccessMode,
	resolveEditApprovalReason,
	shouldConfirmEdit,
	shouldConfirmFileCreation,
	validateRealTarget,
} from "../utils/pathPolicy";
import { stripRelativePrefix, toPosixPath } from "../utils/paths";
import {
	DEFAULT_WORKSPACE_GLOB,
	EXCLUDED_WORKSPACE_GLOB,
	MAX_WORKSPACE_GLOB_CHARS,
	normalizeWorkspaceGlob,
} from "../utils/workspaceFiles";
import { PendingEditsStore } from "../agent/pendingEdits";
import {
	isToolForbiddenInReadOnlyMode,
	normalizeBudgetIncreaseArgs,
	toToolFailure,
} from "./agentRunnerPure";
import {
	assessCommand,
	clampCommandTimeout,
	formatShellCommandResult,
	unsupportedCommandArgs,
} from "./commandGuardPure";
import { runShellCommand, buildRestrictedEnv } from "./shellRunner";
import { getAgentConfirmEdits } from "../config/settings";
import {
	decodeSearchableText,
	decodeTextSlice,
	hasBacktrackingRisk,
	MAX_READ_FILE_BYTES,
	MAX_READ_RANGE_LINES,
	MAX_SEARCH_FILE_BYTES,
	searchTextPackageWithTimeout,
	type SearchTextPackage,
} from "../utils/searchTextPure";
import { truncateText, truncateWithUsage } from "../utils/textLimits";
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

// Shared cap for both literal and regular-expression search queries.
const MAX_SEARCH_QUERY_CHARS = 200;

// Normalizes a model supplied glob before it is handed to `vscode.RelativePattern`.
function resolveGlobArgument(
	value: unknown,
): { ok: true; glob: string } | { ok: false; content: string } {
	if (value === undefined || value === null) {
		return { ok: true, glob: DEFAULT_WORKSPACE_GLOB };
	}
	if (typeof value !== "string") {
		return { ok: false, content: "Invalid glob: expected a workspace-relative glob string." };
	}
	if (!value.trim()) {
		return { ok: true, glob: DEFAULT_WORKSPACE_GLOB };
	}
	const glob = normalizeWorkspaceGlob(value);
	if (!glob) {
		return {
			ok: false,
			content: `Invalid glob: expected a workspace-relative pattern (for example ${DEFAULT_WORKSPACE_GLOB}) of at most ${MAX_WORKSPACE_GLOB_CHARS} characters.`,
		};
	}
	return { ok: true, glob };
}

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
			// The direct parent may not exist yet (creating `src/new/dir/file.ts`),
			// so the nearest existing ancestor is validated instead of rejecting the
			// whole edit: only a real, in-workspace directory may receive the file.
			let ancestorRelPath = parentRelPath === "" ? "." : parentRelPath;
			let ancestorUri =
				ancestorRelPath === "."
					? context.workspaceFolder.uri
					: uriJoinWorkspace(context.workspaceFolder.uri, ancestorRelPath);
			while (true) {
				try {
					const ancestorStat = await workspaceFs.stat(ancestorUri);
					if (!workspaceFs.isDirectory(ancestorStat)) {
						return { ok: false, reason: "not_found", relPath: resolvedRelPath };
					}
					break;
				} catch (error) {
					const code =
						error && typeof error === "object" && "code" in error
							? String((error as { code?: unknown }).code)
							: "";
					if (code !== "ENOENT") {
						return {
							ok: false,
							reason: code === "ENOTDIR" ? "not_found" : "denied",
							relPath: resolvedRelPath,
						};
					}
					const nextRelPath = path.posix.dirname(ancestorRelPath);
					if (ancestorRelPath === "." || nextRelPath === ancestorRelPath) {
						return { ok: false, reason: "not_found", relPath: resolvedRelPath };
					}
					ancestorRelPath = nextRelPath;
					ancestorUri =
						nextRelPath === "."
							? context.workspaceFolder.uri
							: uriJoinWorkspace(context.workspaceFolder.uri, nextRelPath);
				}
			}
			if (ancestorUri.scheme === "file") {
				try {
					const ancestorRealPath = await workspaceFs.realpath(ancestorUri.fsPath);
					const validation = validateRealTarget({
						rootRealPath: context.rootRealPath,
						targetRealPath: ancestorRealPath,
						logicalRelPath: ancestorRelPath,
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
				} catch {
					return { ok: false, reason: "denied", relPath: resolvedRelPath };
				}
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
	// Lenient mode still runs the realpath check below: `skipExistenceCheck` is used
	// for paths that were just enumerated (list_files, search_text) and must not
	// become a way to reach a symlink that points outside the workspace.
	const lenient = options.skipExistenceCheck === true;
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
			// In lenient mode a failed realpath only means the entry vanished between
			// the directory scan and now: keep the logical path instead of failing.
			if (!lenient) {
				return {
					ok: false,
					reason: code === "ENOENT" || code === "ENOTDIR" ? "not_found" : "denied",
				};
			}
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

async function openTextDocument(uri: vscode.Uri): Promise<vscode.TextDocument | undefined> {
	try {
		return await vscode.workspace.openTextDocument(uri);
	} catch {
		return undefined;
	}
}

/**
 * `propose_edit` may target a file inside a directory that does not exist yet
 * (`src/new/dir/file.ts`). The nearest existing ancestor is already validated by
 * `resolveSafeUri`; the remaining intermediate directories are created here.
 */
async function ensureParentDirectory(uri: vscode.Uri): Promise<void> {
	const directoryPath = uri.path.replace(/\/[^/]*$/, "");
	if (!directoryPath || directoryPath === uri.path) {
		return;
	}
	try {
		await vscode.workspace.fs.createDirectory(uri.with({ path: directoryPath }));
	} catch {
		// A real failure surfaces from the following write, which reports the error.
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
		if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
			return {
				ok: false,
				content: `Invalid range: endLine ${endLine} is before startLine ${startLine}.`,
			};
		}
		if (context.charsRemaining <= 0) {
			return { ok: false, content: "The agent read-character budget has been exhausted." };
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
		// Only the requested lines are materialized: the range is located by scanning
		// for line breaks instead of splitting the whole (up to 2 MB) file.
		const requestedFrom = Math.max(1, startLine ?? 1);
		const decoded = decodeTextSlice(bytes, {
			startLine: requestedFrom,
			endLine,
			maxLines: MAX_READ_RANGE_LINES,
		});
		if (!decoded) {
			return { ok: false, content: "The file is binary." };
		}
		const lineCount = decoded.lineCount;
		if (lineCount === 0) {
			return { ok: true, content: "", charsConsumed: 0 };
		}
		// A startLine past the end is a caller mistake: report the real length instead of the last line.
		if (requestedFrom > lineCount) {
			return {
				ok: false,
				content: `Invalid range: startLine ${startLine} is past the end of the file (${lineCount} lines).`,
			};
		}
		const from = Math.max(1, Math.min(lineCount, requestedFrom));
		// Masked file contents use a unique marker (`[[BEGET_MASKED]]`) and keep the
		// line count, so line numbers stay valid and `propose_edit` can refuse to
		// write the placeholder back over the real secret.
		const maskedContent = maskFileContent(decoded.lines.join("\n"), {
			configLike: isConfigLikeContextPath(resolved.relPath),
		});
		const text = maskedContent.text;
		const renderedLines = text.split(/\r\n|\r|\n/);
		const numbered = renderedLines.map((line, index) => `${from + index} | ${line}`).join("\n");
		const modifiedNote = context.userModifiedPaths.has(resolved.relPath)
			? "[Note: this file was modified in the editor since the run started; showing updated contents]\n"
			: "";
		if (modifiedNote) {
			context.userModifiedPaths.delete(resolved.relPath);
		}
		const maskedNote =
			maskedContent.maskedCount > 0
				? `[Note: ${maskedContent.maskedCount} credential value(s) were replaced by ${MASKED_SECRET_MARKER}. That is a placeholder, not the file content: never write it back, use oldText/newText that avoids the masked lines or ask the user.]\n`
				: "";
		// Bill exactly the characters the model sees, including line numbers and the note.
		const content = truncateText(
			`${modifiedNote}${maskedNote}${numbered}`,
			Math.min(16_000, context.charsRemaining),
		);
		return { ok: true, content, charsConsumed: content.length };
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
		const globResult = resolveGlobArgument(args.glob);
		if (!globResult.ok) {
			return { ok: false, content: globResult.content };
		}
		// The directory scopes the search itself: filtering after `limit * 4` matches
		// would drop the requested folder when a broad glob fills the window first.
		const searchBase = dir
			? uriJoinWorkspace(context.workspaceFolder.uri, dir)
			: context.workspaceFolder.uri;
		// A scoped search is already narrowed by the pattern, so it needs less slack
		// than a workspace-wide one where the excluded-glob filter eats matches.
		const uris = await vscode.workspace.findFiles(
			new vscode.RelativePattern(searchBase, globResult.glob),
			EXCLUDED_WORKSPACE_GLOB,
			dir ? limit * 2 : limit * 4,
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
			...truncateWithUsage(files.length ? files.join("\n") : "No files found.", 8_000),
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
		const isRegex = args.isRegex === true;
		if (args.query.length > MAX_SEARCH_QUERY_CHARS) {
			return {
				ok: false,
				content: isRegex
					? `The regular expression is too long (maximum ${MAX_SEARCH_QUERY_CHARS} characters).`
					: `The search query is too long (maximum ${MAX_SEARCH_QUERY_CHARS} characters).`,
			};
		}
		if (isRegex) {
			try {
				new RegExp(args.query, "i");
			} catch {
				return { ok: false, content: "Invalid regular expression." };
			}
		}
		// Advisory only: the worker timeout below is the real protection, so a
		// risky-looking pattern is still executed and merely annotated in the
		// result. Rejecting here would block valid queries on false positives.
		const backtrackingRisk = isRegex && hasBacktrackingRisk(args.query);
		const maxResults =
			typeof args.maxResults === "number"
				? Math.min(200, Math.max(1, Math.floor(args.maxResults)))
				: 100;
		const globResult = resolveGlobArgument(args.glob);
		if (!globResult.ok) {
			return { ok: false, content: globResult.content };
		}
		const uris = await vscode.workspace.findFiles(
			new vscode.RelativePattern(context.workspaceFolder, globResult.glob),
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
			timeoutMs: AGENT_SEARCH_TEXT_TIMEOUT_MS,
			signal: context.signal,
			maxMainThreadChars: MAX_MAIN_THREAD_SEARCH_CHARS,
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
		if (searchResult.status === "error") {
			return {
				ok: false,
				content: `Search failed: ${searchResult.error ?? "the search worker reported an unknown error"}.`,
			};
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
			// Same masking policy as read_file: code keeps its identifiers, config-like files get the loose rules.
			const maskedLine = maskFileContent(text, {
				configLike: isConfigLikeContextPath(hit.path),
			}).text;
			const hitText = `${hit.path}:${hit.lineIndex + 1}: ${maskedLine.slice(0, 200)}`;
			const hitLength = hitText.length + (hitLines.length > 0 ? 1 : 0);
			if (hitLength > charsRemaining) {
				break;
			}
			hitLines.push(hitText);
			charsConsumed += hitLength;
			charsRemaining -= hitLength;
		}
		const body = hitLines.length ? hitLines.join("\n") : "No matches found.";
		const limited = truncateWithUsage(
			backtrackingRisk
				? `Note: this pattern contains nested quantifiers and may time out on large files. Simplify the regex if the search is slow.\n${body}`
				: body,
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
					`${safeUri.relPath}:${diagnostic.range.start.line + 1}: [${severity}] ${maskSecrets(diagnostic.message)}`,
				);
			}
		}
		return {
			ok: true,
			...truncateWithUsage(lines.length ? lines.join("\n") : "No problems found.", 8_000),
		};
	},
};

// The command runner (process tree spawn + kill) lives in ./shellRunner so it can
// be unit tested; the dangerous pattern table lives in ./commandGuardPure.
const runCommand: AgentTool = {
	spec: {
		name: "run_command",
		description:
			"Run one shell command in the workspace root and return its captured stdout/stderr. Every command requires explicit user approval; the approval prompt, not the built-in pattern list, is what stops a harmful command, so never treat the guard as permission to run something risky. Chain related steps with && in a single command (for example `npm run format && npm run lint && npm test`) instead of calling this tool repeatedly.",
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
		// Reject undeclared arguments instead of silently ignoring them: the
		// approval card shows `command`, so an extra key must not be able to make
		// the run differ from what the user just approved.
		const unexpectedArgs = unsupportedCommandArgs(args);
		if (unexpectedArgs.length > 0) {
			return {
				ok: false,
				content: `run_command accepts only "command" and "timeoutSeconds"; unexpected argument(s): ${unexpectedArgs.join(
					", ",
				)}. Put the whole shell script into "command" and call the tool again.`,
			};
		}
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
		// Heuristic pre-check only: the approval prompt is the real security gate.
		const assessment = assessCommand(command);
		if (assessment.verdict === "block") {
			return {
				ok: false,
				content: `Command rejected: it matches the dangerous command list (${assessment.reason}).`,
			};
		}
		if (context.workspaceFolder.uri.scheme !== "file") {
			return { ok: false, content: "Commands can only run inside a local workspace." };
		}
		const { env, omittedKeys } = buildRestrictedEnv();
		// The run is not governed by the file policies: log that the inherited
		// environment was reduced so the gap is visible in the output channel.
		context.log(
			`run_command: ${maskSecrets(command)} (env: allowlist, ${omittedKeys.length} variable(s) withheld)`,
		);
		const timeoutSeconds = clampCommandTimeout(args.timeoutSeconds);
		const result = await runShellCommand({
			command,
			cwd: context.workspaceFolder.uri.fsPath,
			timeoutMs: timeoutSeconds * 1000,
			signal: context.signal,
			env,
		});
		return {
			ok: !result.aborted && !result.timedOut && result.exitCode === 0,
			...formatShellCommandResult(command, result, timeoutSeconds),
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
			"Edit or create a workspace file. Exactly one write mode per call: oldText+newText (targeted replacement, oldText must be non-empty and match once), append (text added at the end of the file), or content (new file or full rewrite). append and oldText/newText cannot be combined with content.",
		parameters: {
			type: "object",
			properties: {
				path: {
					type: "string",
					description: "Workspace-relative file path without a line range.",
				},
				oldText: {
					type: "string",
					description:
						"Exact existing text to replace; must occur exactly once and must not be empty (an empty oldText is rejected, it never means 'insert at the start').",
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
					description:
						"Text to append at the end of an existing file. Cannot be combined with oldText/newText or content.",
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
		// Exactly one write mode per call. An empty `oldText` is never reinterpreted
		// as an append: that silently meant "insert at the start of the file".
		const textReplacementMode = hasOldText && hasNewText;
		const appendMode = hasAppend;
		const completeContentMode = hasContent;
		if (hasOldText !== hasNewText) {
			return { ok: false, content: "oldText and newText must be provided together." };
		}
		if (textReplacementMode && (args.oldText as string) === "") {
			return {
				ok: false,
				content:
					"oldText must not be empty. Use append to add text at the end of the file, or content to rewrite it.",
			};
		}
		if (!textReplacementMode && !completeContentMode && !appendMode) {
			return {
				ok: false,
				content:
					"Provide oldText and newText for a targeted edit, append for appending, or content for a new file/full rewrite.",
			};
		}
		if ((textReplacementMode || appendMode) && completeContentMode) {
			return {
				ok: false,
				content: "oldText/newText/append cannot be combined with content.",
			};
		}
		if (appendMode && textReplacementMode) {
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
		// For an existing file `needsConfirm` means the path is protected. For a new
		// file the resolver reports `needsConfirm` for every creation, so the path
		// classification is needed to tell a protected target from an ordinary new
		// file; otherwise `never` behaves exactly like `protected`.
		const protectedTarget = creating
			? needsConfirm && classifyPath(resolvedRelPath, "write") === "confirm"
			: needsConfirm;
		const shouldConfirm = creating
			? shouldConfirmFileCreation(protectedTarget, confirmMode)
			: shouldConfirmEdit(needsConfirm, confirmMode);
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
		// The edit is always based on the text that is actually on disk, never on
		// the previous proposal. Basing it on the stale proposal silently threw
		// away formatter or user changes made between two edits, and left the
		// pending record (and therefore `revert`) pointing at content the file no
		// longer had.
		if (existing && !creating && existing.proposedContent !== fullText) {
			context.log(
				`propose_edit: ${resolvedRelPath} was changed outside the agent since the last edit; the stale pending edit is dropped and the edit is rebased on the current text.`,
			);
			// The stale record must not survive, not even re-synchronised: a
			// `revert` would then replace content the agent never produced (the
			// external edit) with the pre-agent text. Dropping it also lets the
			// next applied edit treat the current text as its own revert base.
			extra.pendingEdits.discard(resolvedRelPath);
			extra.onPendingEditsUpdated();
		}
		let proposedText = fullText;
		const eol = !creating && document!.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
		if (appendMode) {
			proposedText = applyAppendText(proposedText, args.append as string, eol);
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

		// `read_file` hands the model masked text. Writing it back would store the
		// placeholder instead of the real secret, so such an edit is refused.
		if (wouldWriteMaskedPlaceholder(fullText, proposedText)) {
			return {
				ok: false,
				content: `Refused: the new content contains ${MASKED_SECRET_MARKER}, which is a placeholder added by read_file, not the real file content. Write the real value or leave that line untouched (use oldText/newText that does not include the masked line).`,
			};
		}

		if (shouldConfirm) {
			const diff = buildPreviewDiff(resolvedRelPath, fullText, proposedText);
			const approvalReason = resolveEditApprovalReason({
				creating,
				needsConfirm: protectedTarget,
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
			// The proposal was computed before the approval round trip, so the
			// text is re-read afterwards. Without this check an edit would
			// silently revert anything changed while the user was deciding.
			let textAfterApproval = fullText;
			if (!creating) {
				const approvalDocument = await openTextDocument(resolvedUri);
				if (!approvalDocument) {
					return { ok: false, content: "File not found.", reason: "not_found" };
				}
				textAfterApproval = approvalDocument.getText();
			}
			if ((currentDocument && currentDocument.isDirty) || textAfterApproval !== fullText) {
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
			// The file may have been created while the user was deciding, so the
			// creation state is re-checked after the approval round trip.
			const creatingAfterApproval = completeContentMode && !(await pathExists(resolvedUri));
			if (!creatingAfterApproval) {
				// Existing file: share the exact write path of the non-confirm flow
				// so pending-edit bookkeeping and diff statistics cannot diverge.
				let approvedEdit;
				try {
					approvedEdit = await extra.pendingEdits.applyWithTracking(
						resolvedUri,
						resolvedRelPath,
						proposedText,
					);
				} catch (error) {
					return toToolFailure(error);
				}
				extra.onPendingEditsUpdated();
				if (!approvedEdit) {
					return {
						ok: true,
						content: `No changes were needed for ${resolvedRelPath}.`,
					};
				}
				return {
					ok: true,
					content: `Applied ${resolvedRelPath} after approval (+${approvedEdit.addedLines} -${approvedEdit.removedLines}).`,
				};
			}
			// New file: there is no buffer to edit, so the content is written directly.
			try {
				await ensureParentDirectory(resolvedUri);
				await vscode.workspace.fs.writeFile(resolvedUri, Buffer.from(proposedText, "utf8"));
			} catch {
				return toToolFailure(new Error("Could not save the approved edit."));
			}
			const createdEdit = extra.pendingEdits.setEdit(
				resolvedRelPath,
				resolvedUri,
				fullText,
				proposedText,
				true,
			);
			extra.onPendingEditsUpdated();
			return {
				ok: true,
				content: `Created ${resolvedRelPath} after approval (+${createdEdit.addedLines} -${createdEdit.removedLines}).`,
			};
		}
		// No prompt was needed (an ordinary new file in `never` mode). There is no
		// buffer to open, so the content is written directly, like the approved
		// creation path above.
		if (creating) {
			try {
				await ensureParentDirectory(resolvedUri);
				await vscode.workspace.fs.writeFile(resolvedUri, Buffer.from(proposedText, "utf8"));
			} catch {
				return toToolFailure(new Error("Could not save the edit."));
			}
			const createdWithoutPrompt = extra.pendingEdits.setEdit(
				resolvedRelPath,
				resolvedUri,
				fullText,
				proposedText,
				true,
			);
			extra.onPendingEditsUpdated();
			return {
				ok: true,
				content: `Created ${resolvedRelPath} (+${createdWithoutPrompt.addedLines} -${createdWithoutPrompt.removedLines}).`,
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
