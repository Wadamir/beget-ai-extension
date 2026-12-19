export const EXCLUDED_WORKSPACE_FOLDERS = [
	"node_modules",
	".git",
	"out",
	"dist",
	".vscode",
] as const;

export const EXCLUDED_WORKSPACE_GLOB = "**/{node_modules,.git,out,dist,.vscode}/**";

export function hasExcludedWorkspaceFolder(relativePath: string): boolean {
	return relativePath
		.replace(/\\/g, "/")
		.split("/")
		.some((segment) =>
			EXCLUDED_WORKSPACE_FOLDERS.includes(segment as (typeof EXCLUDED_WORKSPACE_FOLDERS)[number]),
		);
}
