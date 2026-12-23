export type PathAccessMode = "read" | "write";

export type PathClassification = "allow" | "confirm" | "deny";

export function normalizePolicyPath(relPath: string): string {
	let normalized = relPath
		.replace(/\\/g, "/")
		.replace(/^\.\/+/, "")
		.replace(/\/+/g, "/");
	normalized = normalized.replace(/^\/+|\/+$/g, "");
	return normalized
		.split("/")
		.map((segment) => segment.replace(/[.\s]+$/g, "").toLowerCase())
		.join("/");
}

const READ_DENIED_DIRS = new Set([".git", ".hg", ".svn", "node_modules", "out", "dist"]);

const READ_CONFIRM_DIRS = [".vscode", ".github", ".devcontainer", ".husky", ".githooks"];

const WRITE_PROTECTED_DIRS = [".vscode", ".github", ".devcontainer", ".githooks", ".husky"];

const WRITE_PROTECTED_BASENAMES = new Set([
	"package.json",
	"package-lock.json",
	"pnpm-lock.yaml",
	"yarn.lock",
	"makefile",
	".gitignore",
	".npmrc",
	".gitmodules",
	".yarnrc.yml",
	"npm-shrinkwrap.json",
	"tsconfig.json",
]);

const WRITE_PROTECTED_EXTENSIONS = [".sh", ".ps1", ".bat", ".cmd"];

function isDockerfile(name: string): boolean {
	return /^dockerfile(?:[.-].*)?$/.test(name);
}

function isWorkspaceFile(name: string): boolean {
	return /\.code-workspace$/i.test(name);
}

function isProtectedWriteConfig(name: string): boolean {
	return /^tsconfig\..*\.json$/i.test(name) || /^.*\.config\.(?:js|ts|cjs|mjs)$/i.test(name);
}

export function classifyPath(relPath: string, mode: PathAccessMode): PathClassification {
	const normalized = normalizePolicyPath(relPath);
	if (!normalized) {
		return "allow";
	}
	const segments = normalized.split("/");

	if (mode === "read") {
		if (segments.some((segment) => READ_DENIED_DIRS.has(segment))) {
			return "deny";
		}
		if (segments.some((segment) => READ_CONFIRM_DIRS.includes(segment))) {
			return "confirm";
		}
		return "allow";
	}

	if (segments.some((segment) => READ_DENIED_DIRS.has(segment))) {
		return "deny";
	}
	if (segments.some((segment) => WRITE_PROTECTED_DIRS.includes(segment))) {
		return "confirm";
	}
	const basename = segments[segments.length - 1];
	if (
		WRITE_PROTECTED_BASENAMES.has(basename) ||
		isWorkspaceFile(basename) ||
		isDockerfile(basename) ||
		isProtectedWriteConfig(basename) ||
		WRITE_PROTECTED_EXTENSIONS.some((extension) => basename.endsWith(extension))
	) {
		return "confirm";
	}
	return "allow";
}
