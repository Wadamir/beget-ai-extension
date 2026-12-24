/**
 * Pure, dependency-free helpers for building the AI chat request context.
 *
 * This module intentionally avoids VS Code API imports so it can be unit tested
 * in isolation (see chatContextPure.test.ts). It covers:
 * - Parsing user/file references with optional line ranges (`path:10-20`) and producing hints when a referenced file cannot be resolved.
 * - Applying `search_replace` edits with line-ending normalization, rejecting empty needles, missing text and ambiguous (multiple match) replacements.
 * - Classifying why a context block is excluded from a request: `sensitive` (policy or secret file), `ignored`, or `size` (over the limit); `error` is used for active-editor context failures.
 * - Detecting binary extensions and counting meaningful (non-trailing) lines.
 * - Formatting context blocks (`Attachment:`, `Active editor:`) and normalizing workspace-relative paths with traversal protection.
 * - Tracking the active editor target: keeping the last known `file`-scheme target when the active editor briefly reports no scheme (e.g. focus moves away) and resetting the remembered target when a non-`file` editor (output, settings, diff, webview) becomes active; also formatting the editor/selection label as `name` or `name:line` / `name:start-end` for the chat context header.
 * - Assembling final request messages: dropping cancelled, empty and command-only (`/remember`, `/rules`) messages, trimming history to a character budget, merging consecutive user messages and appending the current prompt together with the attached code context.
 */

import { DEFAULT_MAX_CHAT_HISTORY_CHARS, MAX_MAX_CHAT_HISTORY_CHARS } from "../config/limits";
import { toPosixPath } from "./paths";

export type ChatContentPart =
	{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export interface ChatRequestMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | null | ChatContentPart[];
}

export interface HistoryChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
	metadata?: { cancelled?: boolean; service?: boolean };
}

export type ContextBlockReason = "sensitive" | "ignored" | "size";
export type EditorContextBlockReason = ContextBlockReason | "error";

export interface ParsedPathWithRange {
	path: string;
	startLine?: number;
	endLine?: number;
}

export function isSupersededRequest(
	activeController: unknown,
	requestController: unknown,
): boolean {
	return activeController !== undefined && activeController !== requestController;
}

export function parsePathWithLineRange(rawPath: string): ParsedPathWithRange {
	const trimmed = rawPath.trim();
	const match = trimmed.match(/^(.*?):(\d+)(?:-(\d+))?$/);
	if (!match || !match[1]) {
		return { path: trimmed };
	}
	const startLine = Number.parseInt(match[2], 10);
	const endLine = match[3] ? Number.parseInt(match[3], 10) : startLine;
	return {
		path: match[1],
		startLine: Number.isFinite(startLine) && startLine >= 1 ? startLine : undefined,
		endLine: Number.isFinite(endLine) && endLine >= 1 ? endLine : undefined,
	};
}

export function formatNotFoundPathHint(resolvedRelPath: string): string {
	const basename = resolvedRelPath.split("/").pop() ?? resolvedRelPath;
	return `File not found: ${resolvedRelPath}. Call list_files with "**/${basename}" once and reuse the returned workspace prefix.`;
}

export type SearchReplaceResult =
	| { ok: true; text: string }
	| { ok: false; reason: "empty_old_text" | "text_not_found" | "ambiguous"; count?: number };

export function applySearchReplaceText(
	baseText: string,
	oldText: string,
	newText: string,
	eol: "\n" | "\r\n",
): SearchReplaceResult {
	if (oldText === "") {
		return { ok: false, reason: "empty_old_text" };
	}
	const normalize = (value: string) => value.replace(/\r\n|\r/g, "\n");
	const base = normalize(baseText);
	const needle = normalize(oldText);
	const first = base.indexOf(needle);
	if (first < 0) {
		return { ok: false, reason: "text_not_found" };
	}
	if (base.indexOf(needle, first + 1) >= 0) {
		let count = 0;
		let position = 0;
		while ((position = base.indexOf(needle, position)) >= 0) {
			count += 1;
			position += needle.length;
		}
		return { ok: false, reason: "ambiguous", count };
	}
	const replaced = `${base.slice(0, first)}${normalize(newText)}${base.slice(first + needle.length)}`;
	return { ok: true, text: replaced.replace(/\n/g, eol) };
}

export function applyAppendText(baseText: string, appendText: string, eol: "\n" | "\r\n"): string {
	const normalizedAppend = appendText.replace(/\r\n|\r|\n/g, eol);
	if (baseText === "" || normalizedAppend === "") {
		return `${baseText}${normalizedAppend}`;
	}
	const separator = baseText.endsWith("\n") || baseText.endsWith("\r") ? "" : eol;
	return `${baseText}${separator}${normalizedAppend}`;
}

export interface ContextBlockOptions {
	readonly relPath?: string;
	readonly size?: number;
	readonly maxSize?: number;
	readonly deniedByPolicy?: boolean;
	readonly sensitive?: boolean;
	readonly ignored?: boolean;
}

export interface EditorContextUpdate {
	label: string;
	selected: boolean;
	fileName?: string;
	relPath?: string;
}

export const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
	".png",
	".jpg",
	".jpeg",
	".gif",
	".webp",
	".bmp",
	".ico",
	".vsix",
	".zip",
	".tar",
	".gz",
	".7z",
	".pdf",
	".exe",
	".dll",
	".so",
	".dylib",
	".lock",
	".class",
	".jar",
]);

export function countNonTrailingLines(text: string): number {
	return text
		.split(/\r\n|\r|\n/)
		.filter((line, index, lines) => index < lines.length - 1 || line.length > 0).length;
}

export function isBinaryExtension(filePathOrExtension: string): boolean {
	const value = filePathOrExtension.trim().toLowerCase();
	const extension = value.startsWith(".") ? value : value.slice(value.lastIndexOf("."));
	return extension !== "." && BINARY_EXTENSIONS.has(extension);
}

export function classifyContextBlockReason(
	options: ContextBlockOptions,
): ContextBlockReason | undefined {
	if (options.deniedByPolicy || options.sensitive) {
		return "sensitive";
	}
	if (options.ignored) {
		return "ignored";
	}
	if (
		typeof options.size === "number" &&
		typeof options.maxSize === "number" &&
		options.size > options.maxSize
	) {
		return "size";
	}
	return undefined;
}

export function formatAttachmentBlock(relPath: string, content: string): string {
	return `\n\nAttachment: ${relPath}\n${content}`;
}

export function formatActiveFileBlock(relPath: string, notLoaded = true): string {
	return notLoaded
		? `\n\nActive editor: ${relPath} (not loaded; call read_file if needed)`
		: `\n\nActive editor: ${relPath}`;
}

export function normalizeWorkspaceSubpath(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const normalized = toPosixPath(value)
		.trim()
		.replace(/\/+/g, "/")
		.replace(/^(?:\.\/)+/, "")
		.replace(/\/\.(?=\/|$)/g, "")
		.trim();
	if (
		!normalized ||
		normalized.startsWith("/") ||
		/^[a-zA-Z]:\//.test(normalized) ||
		normalized.split("/").includes("..")
	) {
		return undefined;
	}
	return normalized;
}

export function resolveEditorContextTarget<T>(
	activeScheme: string | undefined,
	activeTarget: T | undefined,
	lastTarget: T | undefined,
): { target: T | undefined; lastTarget: T | undefined } {
	if (activeScheme === "file" && activeTarget) {
		return { target: activeTarget, lastTarget: activeTarget };
	}
	if (!activeScheme) {
		return { target: lastTarget, lastTarget };
	}
	return { target: undefined, lastTarget: undefined };
}

export function formatEditorContext(
	relPath: string,
	selectionStartLine?: number,
	selectionEndLine?: number,
): Omit<EditorContextUpdate, "selected"> {
	const normalizedPath = toPosixPath(relPath);
	const fileName = normalizedPath.split("/").pop() ?? "";
	if (selectionStartLine === undefined || selectionEndLine === undefined) {
		return { label: fileName, fileName, relPath: normalizedPath };
	}
	const range =
		selectionStartLine === selectionEndLine
			? String(selectionStartLine)
			: `${selectionStartLine}-${selectionEndLine}`;
	return {
		label: `${fileName}:${range}`,
		fileName,
		relPath: normalizedPath,
	};
}

export function buildRequestMessages(
	messages: readonly HistoryChatMessage[],
	promptQuestion: string,
	codeContext: string,
	historyBudget = DEFAULT_MAX_CHAT_HISTORY_CHARS,
	images: readonly string[] = [],
): ChatRequestMessage[] {
	const filtered = messages.filter((message) => {
		if (message.metadata?.service) {
			return false;
		}
		if (message.metadata?.cancelled) {
			return false;
		}
		const normalized = message.content.trim();
		if (!normalized) {
			return false;
		}
		if (
			normalized === "/clear" ||
			normalized.startsWith("/remember ") ||
			normalized.startsWith("/rules ")
		) {
			return false;
		}
		if (
			normalized === "Context closed." ||
			normalized === "Context closed. Starting a new conversation." ||
			normalized ===
				"\u041a\u043e\u043d\u0442\u0435\u043a\u0441\u0442 \u0437\u0430\u043a\u0440\u044b\u0442. \u041d\u0430\u0447\u0438\u043d\u0430\u0435\u043c \u043d\u043e\u0432\u044b\u0439 \u0434\u0438\u0430\u043b\u043e\u0433."
		) {
			return false;
		}
		if (
			normalized === "Rule saved." ||
			normalized ===
				"\u041f\u0440\u0430\u0432\u0438\u043b\u043e \u0441\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u043e." ||
			normalized === "No saved rules yet." ||
			normalized ===
				"\u0421\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u043d\u044b\u0445 \u043f\u0440\u0430\u0432\u0438\u043b \u043f\u043e\u043a\u0430 \u043d\u0435\u0442." ||
			normalized.startsWith("Saved rules:\n") ||
			normalized.startsWith(
				"\u0421\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u043d\u044b\u0435 \u043f\u0440\u0430\u0432\u0438\u043b\u0430:\n",
			) ||
			normalized.startsWith(
				"\u0421\u043e\u0445\u0440\u0430\u043d\u0451\u043d\u043d\u044b\u0435 \u043f\u0440\u0430\u0432\u0438\u043b\u0430:\n",
			)
		) {
			return false;
		}
		return true;
	});

	const budget = Number.isInteger(historyBudget)
		? Math.max(1000, Math.min(historyBudget, MAX_MAX_CHAT_HISTORY_CHARS))
		: DEFAULT_MAX_CHAT_HISTORY_CHARS;
	const result: ChatRequestMessage[] = [];
	let historyChars = 0;
	for (let index = filtered.length - 1; index >= 0; index -= 1) {
		const content = filtered[index].content;
		const chars = Array.from(content).length;
		if (historyChars + chars > budget) {
			break;
		}
		historyChars += chars;
		result.unshift({ role: filtered[index].role, content });
	}

	for (let index = result.length - 1; index > 0; index -= 1) {
		if (result[index].role === "user" && result[index - 1].role === "user") {
			result[index - 1] = {
				role: "user",
				content: `${result[index - 1].content}\n\n${result[index].content}`,
			};
			result.splice(index, 1);
		}
	}
	const promptText = `${promptQuestion}${codeContext}`;
	if (images.length === 0) {
		result.push({ role: "user", content: promptText });
		return result;
	}
	// Pasted screenshots travel as image parts of the current user turn so the
	// model can see them; the text part keeps the prompt and the code context.
	result.push({
		role: "user",
		content: [
			{ type: "text", text: promptText },
			...images.map((url): ChatContentPart => ({ type: "image_url", image_url: { url } })),
		],
	});
	return result;
}
