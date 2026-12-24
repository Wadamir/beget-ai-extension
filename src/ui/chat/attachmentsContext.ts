import * as path from "path";
import * as vscode from "vscode";
import type { GitIgnoreRule } from "../../utils/contextSecurity";
import {
	isIgnoredByGitIgnore,
	isSensitiveContextPath,
	maskGitCredentials,
} from "../../utils/contextSecurity";
import { classifyPath } from "../../utils/pathPolicy";
import { toPosixPath } from "../../utils/paths";
import { EXCLUDED_WORKSPACE_GLOB } from "../../utils/workspaceFiles";
import { estimateTextTokens, truncateTextByTokens, type ReviewSource } from "../../utils/chatPure";
import {
	countNonTrailingLines,
	formatAttachmentBlock,
	isBinaryExtension,
} from "../../utils/chatContextPure";

export interface ChatAttachment {
	kind: "file" | "folder" | "image";
	relPath: string;
	label: string;
	uri: string;
	/** Base64 data URL of a pasted screenshot; only present for `image` attachments. */
	dataUrl?: string;
}

export interface AttachmentsContextResult {
	codeContext: string;
	reviewSources: ReviewSource[];
	contextTruncated: boolean;
}

interface AppendAttachmentsContextOptions {
	attachments: ReadonlyMap<string, ChatAttachment>;
	gitIgnoreRules: GitIgnoreRule[];
	maxTokens: number;
	maxTextChars: number;
	attachmentScanLimit: number;
}

export async function appendAttachmentsContext({
	attachments,
	gitIgnoreRules,
	maxTokens,
	maxTextChars,
	attachmentScanLimit,
}: AppendAttachmentsContextOptions): Promise<AttachmentsContextResult> {
	let codeContext = "";
	const reviewSources: ReviewSource[] = [];
	let attachmentTokens = 0;
	let truncated = false;

	if (!vscode.workspace.workspaceFolders?.[0] || attachments.size === 0) {
		return { codeContext, reviewSources, contextTruncated: false };
	}

	const processedFiles = new Set<string>();
	for (const attachment of attachments.values()) {
		if (attachmentTokens >= maxTokens) {
			truncated = true;
			break;
		}

		const uris: vscode.Uri[] = [];
		if (attachment.kind === "image") {
			// Pasted screenshots are sent as image parts, never as text context.
			continue;
		}
		if (attachment.kind === "file") {
			uris.push(vscode.Uri.parse(attachment.uri));
		} else {
			const folderUri = vscode.Uri.parse(attachment.uri);
			const found = await vscode.workspace.findFiles(
				new vscode.RelativePattern(folderUri, "**/*"),
				EXCLUDED_WORKSPACE_GLOB,
				attachmentScanLimit + 1,
			);
			for (const uri of found) {
				const relPath = toPosixPath(vscode.workspace.asRelativePath(uri, false));
				if (relPath.startsWith(`${attachment.relPath}/`) && classifyPath(relPath, "read") !== "deny") {
					uris.push(uri);
				}
			}
		}

		for (const uri of uris) {
			const relPath = toPosixPath(vscode.workspace.asRelativePath(uri, false));
			if (processedFiles.has(relPath)) {
				continue;
			}
			processedFiles.add(relPath);
			if (
				classifyPath(relPath, "read") === "deny" ||
				isSensitiveContextPath(relPath) ||
				isIgnoredByGitIgnore(relPath, gitIgnoreRules)
			) {
				continue;
			}
			const extension = path.posix.extname(relPath).toLowerCase();
			if (isBinaryExtension(extension)) {
				continue;
			}
			try {
				const stat = await vscode.workspace.fs.stat(uri);
				if (stat.size > maxTextChars) {
					truncated = true;
					continue;
				}
				const bytes = await vscode.workspace.fs.readFile(uri);
				let content = Buffer.from(bytes).toString("utf8");
				if (!content.trim()) {
					continue;
				}
				const originalContent = content;
				const remaining = maxTokens - attachmentTokens;
				const truncatedContent = truncateTextByTokens(content, remaining);
				if (truncatedContent !== content) {
					content = truncatedContent;
					truncated = true;
				}
				const attachmentTruncated = truncatedContent !== originalContent;
				attachmentTokens += estimateTextTokens(content);
				codeContext += formatAttachmentBlock(relPath, maskGitCredentials(content));
				reviewSources.push({
					filePath: relPath,
					lineCount: countNonTrailingLines(content),
					originalLineCount: countNonTrailingLines(originalContent),
					characterCount: Array.from(content).length,
					estimatedTokens: estimateTextTokens(content),
					truncated: attachmentTruncated,
					kind: "attachment",
				});
				if (attachmentTokens >= maxTokens) {
					break;
				}
			} catch {
				continue;
			}
		}
	}

	if (truncated) {
		codeContext += "\n\n[attachment context truncated]";
	}
	return { codeContext, reviewSources, contextTruncated: truncated };
}
