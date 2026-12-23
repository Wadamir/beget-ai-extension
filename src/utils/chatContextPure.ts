export interface ChatRequestMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | null;
}

export interface HistoryChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
	metadata?: { cancelled?: boolean };
}

export type ContextBlockReason = "sensitive" | "ignored" | "size";
export type EditorContextBlockReason = ContextBlockReason | "error";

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

export function normalizeRelativePath(relPath: string): string {
	return relPath.replace(/\\/g, "/");
}

export function normalizeWorkspaceSubpath(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const normalized = normalizeRelativePath(value)
		.trim()
		.replace(/\/+/g, "/")
		.replace(/^(?:\.\/)+/, "")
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
	const normalizedPath = normalizeRelativePath(relPath);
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
	historyBudget = 300_000,
): ChatRequestMessage[] {
	const filtered = messages.filter((message) => {
		if (message.metadata?.cancelled) {
			return false;
		}
		const normalized = message.content.trim();
		if (!normalized) {
			return false;
		}
		if (normalized.startsWith("/remember ") || normalized.startsWith("/rules ")) {
			return false;
		}
		return !["Context closed.", "Context closed. Starting a new conversation."].includes(normalized);
	});

	const budget = Number.isInteger(historyBudget)
		? Math.max(1000, Math.min(historyBudget, 300_000))
		: 300_000;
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
	result.push({ role: "user", content: `${promptQuestion}${codeContext}` });
	return result;
}
