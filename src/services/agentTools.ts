import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { DiffPreviewProvider } from "../ui/diffPreview";
import {
	GitIgnoreRule,
	isIgnoredByGitIgnore,
	isSensitiveContextPath,
} from "../utils/contextSecurity";
import { EXCLUDED_WORKSPACE_GLOB } from "../utils/workspaceFiles";
import { PendingEditsStore } from "../agent/pendingEdits";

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
}

export interface AgentToolExtra {
	diffPreview: DiffPreviewProvider;
	pendingEdits: PendingEditsStore;
	onPendingEditsUpdated: () => void;
}

export interface AgentToolResult {
	ok: boolean;
	content: string;
	charsConsumed?: number;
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

function normalizeRelativePath(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const normalized = value
		.replace(/\\/g, "/")
		.replace(/^\.\/+/, "")
		.replace(/\/+/g, "/");
	if (!normalized || path.posix.isAbsolute(normalized) || normalized.split("/").includes("..")) {
		return undefined;
	}
	return normalized;
}

export async function resolveSafeUri(
	value: unknown,
	context: AgentToolContext,
): Promise<{ uri: vscode.Uri; relPath: string } | undefined> {
	const relPath = normalizeRelativePath(value);
	if (!relPath) {
		return undefined;
	}
	let resolvedRelPath = relPath;
	let resolvedUri = vscode.Uri.joinPath(context.workspaceFolder.uri, ...resolvedRelPath.split("/"));
	let exists = await pathExists(resolvedUri);
	const workspaceName = path.posix.basename(context.workspaceFolder.uri.path);
	if (!exists && resolvedRelPath.startsWith(`${workspaceName}/`)) {
		const stripped = resolvedRelPath.slice(workspaceName.length + 1);
		const strippedUri = vscode.Uri.joinPath(context.workspaceFolder.uri, ...stripped.split("/"));
		const strippedExists = await pathExists(strippedUri);
		if (strippedExists) {
			resolvedRelPath = stripped;
			resolvedUri = strippedUri;
			exists = true;
		}
	}
	if (!exists) {
		return undefined;
	}
	if (resolvedUri.scheme === "file") {
		try {
			const targetRealPath = await fs.promises.realpath(resolvedUri.fsPath);
			const relativePath = path.relative(context.rootRealPath, targetRealPath);
			if (
				relativePath === ".." ||
				relativePath.startsWith(`..${path.sep}`) ||
				path.isAbsolute(relativePath)
			) {
				return undefined;
			}
		} catch {
			return undefined;
		}
	}
	if (
		isSensitiveContextPath(resolvedRelPath) ||
		isIgnoredByGitIgnore(resolvedRelPath, context.gitIgnoreRules)
	) {
		return undefined;
	}
	return {
		uri: resolvedUri,
		relPath: resolvedRelPath,
	};
}

function truncate(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit)}\n…[truncated]` : text;
}

async function openTextDocument(uri: vscode.Uri): Promise<vscode.TextDocument | undefined> {
	try {
		return await vscode.workspace.openTextDocument(uri);
	} catch {
		return undefined;
	}
}

async function pathExists(uri: vscode.Uri): Promise<boolean> {
	try {
		await vscode.workspace.fs.stat(uri);
		return true;
	} catch {
		return false;
	}
}

const readFile: AgentTool = {
	spec: {
		name: "read_file",
		description:
			"Read a line range from a text file in the workspace. When startLine and endLine are omitted, the complete file is returned; for files under 300 lines, prefer the complete read instead of splitting it into 1-30, 31-60, and other small ranges.",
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
	execute: async (args, context) => {
		const resolved = await resolveSafeUri(args.path, context);
		if (!resolved) {
			return {
				ok: false,
				content: "Access denied: path is outside the workspace, ignored, or sensitive.",
			};
		}
		const hasRequestedRange = typeof args.startLine === "number" || typeof args.endLine === "number";
		if (!hasRequestedRange && context.initialContextPaths.has(resolved.relPath)) {
			return {
				ok: true,
				content: "This file is already included in the context above.",
				charsConsumed: 0,
			};
		}
		const document = await openTextDocument(resolved.uri);
		if (!document) {
			return { ok: false, content: "File not found." };
		}
		const startLine =
			typeof args.startLine === "number" ? Math.max(1, Math.floor(args.startLine)) : 1;
		const endLine =
			typeof args.endLine === "number"
				? Math.max(startLine, Math.floor(args.endLine))
				: document.lineCount;
		const from = Math.min(document.lineCount, startLine);
		const to = Math.min(document.lineCount, endLine);
		if (document.lineCount === 0) {
			return { ok: true, content: "", charsConsumed: 0 };
		}
		const range = new vscode.Range(
			new vscode.Position(from - 1, 0),
			document.lineAt(to - 1).range.end,
		);
		const text = document.getText(range);
		if (context.charsRemaining <= 0) {
			return { ok: false, content: "The agent read-character budget has been exhausted." };
		}
		const limited = truncate(text, Math.min(20_000, context.charsRemaining));
		const charsConsumed = limited.length;
		const lines = limited.split(/\r\n|\r|\n/);
		const numbered = lines.map((line, index) => `${from + index} | ${line}`).join("\n");
		return { ok: true, content: numbered, charsConsumed };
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
		const uris = await vscode.workspace.findFiles(
			typeof args.glob === "string" ? args.glob : "**/*",
			EXCLUDED_WORKSPACE_GLOB,
			limit * 4,
		);
		const dir =
			typeof args.dir === "string" ? args.dir.replace(/\\/g, "/").replace(/\/$/, "") : undefined;
		const files: string[] = [];
		for (const uri of uris) {
			if (context.signal.aborted) {
				break;
			}
			const relPath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, "/");
			if (dir && relPath !== dir && !relPath.startsWith(`${dir}/`)) {
				continue;
			}
			if (isSensitiveContextPath(relPath) || isIgnoredByGitIgnore(relPath, context.gitIgnoreRules)) {
				continue;
			}
			files.push(relPath);
			if (files.length >= limit) {
				break;
			}
		}
		return {
			ok: true,
			content: truncate(files.length ? files.join("\n") : "No files found.", 8_000),
			charsConsumed: truncate(files.length ? files.join("\n") : "No files found.", 8_000).length,
		};
	},
};

const searchText: AgentTool = {
	spec: {
		name: "search_text",
		description: "Search text or regular expressions across workspace files.",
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
		let pattern: RegExp;
		try {
			pattern = args.isRegex
				? new RegExp(args.query, "i")
				: new RegExp(args.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
		} catch {
			return { ok: false, content: "Invalid regular expression." };
		}
		const maxResults =
			typeof args.maxResults === "number"
				? Math.min(200, Math.max(1, Math.floor(args.maxResults)))
				: 100;
		const uris = await vscode.workspace.findFiles(
			typeof args.glob === "string" ? args.glob : "**/*",
			EXCLUDED_WORKSPACE_GLOB,
			500,
		);
		const hits: string[] = [];
		for (const uri of uris) {
			if (context.signal.aborted) {
				break;
			}
			const relPath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, "/");
			if (isSensitiveContextPath(relPath) || isIgnoredByGitIgnore(relPath, context.gitIgnoreRules)) {
				continue;
			}
			const document = await openTextDocument(uri);
			if (!document) {
				continue;
			}
			for (let line = 0; line < document.lineCount && hits.length < maxResults; line += 1) {
				const text = document.lineAt(line).text;
				if (pattern.test(text)) {
					hits.push(`${relPath}:${line + 1}: ${text.slice(0, 200)}`);
				}
			}
			if (hits.length >= maxResults) {
				break;
			}
		}
		return {
			ok: true,
			content: truncate(hits.length ? hits.join("\n") : "No matches found.", 8_000),
			charsConsumed: truncate(hits.length ? hits.join("\n") : "No matches found.", 8_000).length,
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
			typeof args.path === "string" ? args.path.replace(/\\/g, "/").replace(/^\.\/+/, "") : undefined;
		const safeExpected = expectedPath ? await resolveSafeUri(expectedPath, context) : undefined;
		if (expectedPath && !safeExpected) {
			return {
				ok: false,
				content: "The requested path was rejected or not found.",
				charsConsumed: "The requested path was rejected or not found.".length,
			};
		}
		const all = safeExpected
			? [[safeExpected.uri, vscode.languages.getDiagnostics(safeExpected.uri)] as const]
			: vscode.languages.getDiagnostics();
		const lines: string[] = [];
		for (const [uri, diagnostics] of all) {
			if (
				!safeExpected &&
				vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !==
					context.workspaceFolder.uri.toString()
			) {
				continue;
			}
			const relPath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, "/");
			const safeUri = await resolveSafeUri(relPath, context);
			if (!safeUri || (safeExpected && safeUri.relPath !== safeExpected.relPath)) {
				continue;
			}
			for (const diagnostic of diagnostics) {
				const severity = vscode.DiagnosticSeverity[diagnostic.severity];
				lines.push(
					`${safeUri.relPath}:${diagnostic.range.start.line + 1}: [${severity}] ${diagnostic.message}`,
				);
			}
		}
		return {
			ok: true,
			content: truncate(lines.length ? lines.join("\n") : "No problems found.", 8_000),
			charsConsumed: truncate(lines.length ? lines.join("\n") : "No problems found.", 8_000).length,
		};
	},
};

const requestBudgetIncrease: AgentTool = {
	spec: {
		name: "request_budget_increase",
		description:
			"Request user approval to increase the agent iteration and response-token budgets. Use it before work can stop due to budget limits and provide conservative estimates.",
		parameters: {
			type: "object",
			properties: {
				additionalIterations: {
					type: "integer",
					minimum: 1,
					maximum: 32,
					description: "Estimated additional agent tool iterations needed.",
				},
				additionalResponseTokens: {
					type: "integer",
					minimum: 500,
					maximum: 100_000,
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
		const additionalIterations =
			typeof args.additionalIterations === "number"
				? Math.min(32, Math.max(1, Math.floor(args.additionalIterations)))
				: 5;
		const additionalResponseTokens =
			typeof args.additionalResponseTokens === "number"
				? Math.min(100_000, Math.max(500, Math.floor(args.additionalResponseTokens)))
				: 2_000;
		return {
			ok: true,
			content: `Budget increase approved: +${additionalIterations} iterations, +${additionalResponseTokens} response tokens. Continue the task.`,
		};
	},
};

const proposeEdit: AgentTool = {
	spec: {
		name: "propose_edit",
		description:
			"Immediately apply replacing a complete file or a line range at an exact workspace-relative path.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string" },
				content: {
					type: "string",
					description: "Complete file content or replacement text for the requested line range.",
				},
				startLine: {
					type: "integer",
					minimum: 1,
					description: "1-based first line for a partial replacement.",
				},
				endLine: {
					type: "integer",
					minimum: 1,
					description: "1-based last line for a partial replacement.",
				},
			},
			required: ["path", "content"],
			additionalProperties: false,
		},
	},
	requiresApproval: false,
	execute: async (args, context, extra) => {
		const resolved = await resolveSafeUri(args.path, context);
		if (!resolved) {
			return {
				ok: false,
				content: "Access denied: path is outside the workspace, ignored, or sensitive.",
			};
		}
		if (typeof args.content !== "string") {
			return { ok: false, content: "The complete replacement content is required." };
		}
		const document = await openTextDocument(resolved.uri);
		if (!document) {
			return { ok: false, content: "File not found." };
		}
		const fullText = document.getText();
		const hasStartLine = typeof args.startLine === "number";
		const hasEndLine = typeof args.endLine === "number";
		if (hasStartLine !== hasEndLine) {
			return { ok: false, content: "startLine and endLine must be provided together." };
		}
		const existing = extra.pendingEdits.get(resolved.relPath);
		let proposedText = existing?.proposedContent ?? fullText;
		if (hasStartLine && hasEndLine) {
			const baseDocument = await openTextDocument(resolved.uri);
			const baseLineCount = (existing?.proposedContent ?? baseDocument?.getText() ?? fullText).split(
				/\r\n|\r|\n/,
			).length;
			const startLine = Math.max(1, Math.min(baseLineCount, Math.floor(args.startLine as number)));
			const endLine = Math.max(startLine, Math.min(baseLineCount, Math.floor(args.endLine as number)));
			const baseLines = proposedText.split(/\r\n|\r|\n/);
			baseLines.splice(startLine - 1, endLine - startLine + 1, ...args.content.split(/\r\n|\r|\n/));
			const eol = document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
			proposedText = baseLines.join(eol);
		} else {
			proposedText = args.content;
		}
		const edit = await extra.pendingEdits.applyWithTracking(
			resolved.uri,
			resolved.relPath,
			proposedText,
		);
		extra.onPendingEditsUpdated();
		await vscode.window.showTextDocument(resolved.uri, { preview: false });
		if (!edit) {
			return {
				ok: true,
				content: `No changes were needed for ${resolved.relPath}.`,
			};
		}
		return {
			ok: true,
			content: `Applied ${resolved.relPath} immediately (+${edit.addedLines} -${edit.removedLines}).`,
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
];

export function getAgentToolSpecs(readOnly = false): AgentToolSpec[] {
	return AGENT_TOOLS.filter((tool) => !readOnly || tool.spec.name !== "propose_edit").map(
		(tool) => tool.spec,
	);
}

export function findAgentTool(name: string): AgentTool | undefined {
	return AGENT_TOOLS.find((tool) => tool.spec.name === name);
}
