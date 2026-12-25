import { toPosixPath } from "./paths";

export const EXCLUDED_WORKSPACE_GLOB =
	"**/{node_modules,.git,.hg,.svn,out,dist,.github,.devcontainer,.vscode,.husky,.githooks}/**";

export const DEFAULT_WORKSPACE_GLOB = "**/*";
export const MAX_WORKSPACE_GLOB_CHARS = 200;

/**
 * Normalizes a model supplied glob argument before it reaches `vscode.RelativePattern`.
 *
 * The pattern is always workspace-relative, so absolute paths, drive letters, UNC
 * shares and `..` segments are rejected instead of silently widening the search.
 * Glob metacharacters (`*`, `?`, `[]`, `{}`) are preserved as-is.
 */
export function normalizeWorkspaceGlob(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const normalized = toPosixPath(value)
		.trim()
		.replace(/\\/g, "/")
		.replace(/^(?:\.\/)+/, "")
		.replace(/\/{2,}/g, "/");
	if (!normalized || normalized.length > MAX_WORKSPACE_GLOB_CHARS) {
		return undefined;
	}
	if (
		normalized.startsWith("/") ||
		/^[a-zA-Z]:\//.test(normalized) ||
		normalized.split("/").includes("..")
	) {
		return undefined;
	}
	return normalized;
}
