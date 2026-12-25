import * as path from "path";
import { GitIgnoreRule, isIgnoredByGitIgnore, isSensitiveContextPath } from "./contextSecurity";
import { stripRelativePrefix, toPosixPath } from "./paths";

export type PathAccessMode = "read" | "write";

export type PathClassification = "allow" | "confirm" | "deny";

export type EditConfirmMode = "never" | "protected" | "always";
export type EditApprovalReason = "create" | "protected" | "always" | "any";

/**
 * `needsConfirm` flags a protected path, so it is confirmed in every mode,
 * including `never`: `never` only opts out of prompts for ordinary edits.
 */
export function shouldConfirmEdit(needsConfirm: boolean, confirmMode: EditConfirmMode): boolean {
	return needsConfirm || confirmMode === "always";
}

/**
 * File creation is a separate decision. `protected` (the default) confirms every
 * new file, `always` confirms everything, and `never` confirms only a new file
 * whose path is itself protected. Treating creation as `needsConfirm` (which is
 * what the resolver returned for any missing file) made `never` behave exactly
 * like `protected`.
 */
export function shouldConfirmFileCreation(
	protectedTarget: boolean,
	confirmMode: EditConfirmMode,
): boolean {
	if (confirmMode === "always") {
		return true;
	}
	if (confirmMode === "never") {
		return protectedTarget;
	}
	return true;
}

export function resolveEditApprovalReason(options: {
	creating: boolean;
	needsConfirm: boolean;
	confirmMode: EditConfirmMode;
}): EditApprovalReason {
	if (options.confirmMode === "always") {
		return "always";
	}
	// In `never` mode creation alone is not a reason to ask, so only a protected
	// path can produce a prompt and it must be labelled as such.
	if (options.confirmMode === "never") {
		return options.needsConfirm ? "protected" : "any";
	}
	if (options.creating) {
		return "create";
	}
	if (options.needsConfirm) {
		return "protected";
	}
	return "any";
}

// Resolves a path without touching letter case, so the on-disk casing survives.
function resolveCasePreserving(inputPath: string, platform: NodeJS.Platform): string {
	if (platform === "win32") {
		return path.win32.resolve(inputPath.replace(/[\\/]+/g, "\\"));
	}
	return path.posix.resolve(toPosixPath(inputPath));
}

// Case-insensitive file systems (Windows, macOS) must compare folded paths, but the
// folded form must never leak into a result the caller shows to the user or the model.
function normalizeComparablePath(inputPath: string, platform: NodeJS.Platform): string {
	const resolved = resolveCasePreserving(inputPath, platform);
	return platform === "win32" || platform === "darwin" ? resolved.toLowerCase() : resolved;
}

/**
 * Compares two already-resolved paths as plain strings.
 *
 * Deliberately string-based: Windows 8.3 short names (`PROGRA~1`), `\\?\`-prefixed
 * UNC paths and network/junction aliases are not canonicalized, because callers
 * resolve symlinks through `fs.realpath` first and the workspace roots come from
 * the editor, not from the model. The residual risk (a model guessing a short
 * name that reaches a different directory) is outside what a VS Code extension
 * can decide reliably; the containment check is a guard, not a sandbox.
 */
export function isInsideRealRoot(
	rootRealPath: string,
	targetRealPath: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const root = normalizeComparablePath(rootRealPath, platform);
	const target = normalizeComparablePath(targetRealPath, platform);
	if (target === root) {
		return true;
	}
	const separator = platform === "win32" ? "\\" : "/";
	const rootPrefix = root === separator ? root : `${root.replace(/[\\/]+$/, "")}${separator}`;
	return target.startsWith(rootPrefix);
}

export function toRealRelativePath(
	rootRealPath: string,
	targetRealPath: string,
	platform: NodeJS.Platform = process.platform,
): string | null {
	if (!isInsideRealRoot(rootRealPath, targetRealPath, platform)) {
		return null;
	}
	// Containment was decided case-insensitively above; the returned relative path is
	// sliced from the case-preserving strings so `src/ui/chatView.ts` does not become
	// `src/ui/chatview.ts` on macOS, where folding is only a comparison detail.
	const root = resolveCasePreserving(rootRealPath, platform);
	const target = resolveCasePreserving(targetRealPath, platform);
	const fold = (value: string) =>
		platform === "win32" || platform === "darwin" ? value.toLowerCase() : value;
	const comparableRoot = fold(root);
	const comparableTarget = fold(target);
	if (comparableTarget === comparableRoot) {
		return "";
	}
	const separator = platform === "win32" ? "\\" : "/";
	const prefix =
		comparableRoot === separator
			? comparableRoot
			: `${comparableRoot.replace(/[\\/]+$/, "")}${separator}`;
	if (!comparableTarget.startsWith(prefix)) {
		return null;
	}
	const suffix = target.slice(prefix.length);
	return platform === "win32" ? toPosixPath(suffix) : suffix.replace(/\/+/g, "/");
}

export interface ValidateRealTargetOptions {
	rootRealPath: string;
	targetRealPath: string;
	logicalRelPath: string;
	mode: PathAccessMode;
	gitIgnoreRules: GitIgnoreRule[];
	platform?: NodeJS.Platform;
}

export type RealTargetValidation =
	| { classification: "allow"; realRelPath: string }
	| { classification: "confirm"; realRelPath: string }
	| { classification: "outside" | "sensitive" | "denied" };

export function validateRealTarget({
	rootRealPath,
	targetRealPath,
	logicalRelPath,
	mode,
	gitIgnoreRules,
	platform = process.platform,
}: ValidateRealTargetOptions): RealTargetValidation {
	if (logicalRelPath && classifyPath(logicalRelPath, mode) === "deny") {
		return { classification: "denied" };
	}
	if (
		logicalRelPath &&
		(isSensitiveContextPath(logicalRelPath) || isIgnoredByGitIgnore(logicalRelPath, gitIgnoreRules))
	) {
		return { classification: "sensitive" };
	}
	if (!isInsideRealRoot(rootRealPath, targetRealPath, platform)) {
		return { classification: "outside" };
	}
	const realRelPath = toRealRelativePath(rootRealPath, targetRealPath, platform);
	if (realRelPath === null) {
		return { classification: "outside" };
	}
	const normalizedRealRel =
		platform === "win32"
			? toPosixPath(path.win32.normalize(realRelPath))
			: path.posix.normalize(realRelPath);
	if (
		isSensitiveContextPath(normalizedRealRel) ||
		isIgnoredByGitIgnore(normalizedRealRel, gitIgnoreRules)
	) {
		return { classification: "sensitive" };
	}
	const realClassification = classifyPath(normalizedRealRel, mode);
	if (realClassification === "deny") {
		return { classification: "denied" };
	}
	const logicalClassification = logicalRelPath ? classifyPath(logicalRelPath, mode) : "allow";
	if (realClassification === "confirm" || logicalClassification === "confirm") {
		return { classification: "confirm", realRelPath: normalizedRealRel };
	}
	return { classification: "allow", realRelPath: normalizedRealRel };
}

/**
 * Normalizes a workspace-relative path into the form used by the path policy.
 *
 * Lowercasing every segment and stripping trailing dots/spaces is deliberate and
 * not a bug on Linux: Windows and macOS treat `A.ts` and `a.ts` as the same file,
 * and `.git./` / `.git /` are Windows aliases of `.git`, so folding them into one
 * policy class can only make a rule stricter. The trade-off is that on a
 * case-sensitive Linux file system `a.ts` inherits the class of `A.ts`; a policy
 * may be stricter than the file system, never looser.
 */
export function normalizePolicyPath(relPath: string): string {
	let normalized = stripRelativePrefix(relPath).replace(/\/+/g, "/");
	normalized = normalized.replace(/^\/+|\/+$/g, "");
	return normalized
		.split("/")
		.map((segment) => segment.replace(/[.\s]+$/g, "").toLowerCase())
		.join("/");
}

const READ_DENIED_DIRS = new Set([".git", ".hg", ".svn", "node_modules", "out", "dist"]);

const READ_CONFIRM_DIRS = [".vscode", ".github", ".devcontainer", ".husky", ".githooks"];

const WRITE_PROTECTED_DIRS = [
	".vscode",
	".github",
	".devcontainer",
	".githooks",
	".husky",
	// IDE project state: `.idea` changes tool behaviour, `.cursor` holds agent
	// rules and MCP server definitions, so both must never be rewritten silently.
	".idea",
	".cursor",
];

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
	// MCP server definitions point at external processes with credentials.
	".mcp.json",
	// Gradle build scripts decide what gets compiled and published.
	"build.gradle",
	"build.gradle.kts",
	"settings.gradle",
	"settings.gradle.kts",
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

// CI/CD pipelines: rewriting one silently lets a later push deploy or publish
// on behalf of the user.
function isPipelineDefinition(name: string): boolean {
	return /^\.gitlab-ci(?:[.-].*)?\.ya?ml$/i.test(name) || /^jenkinsfile(?:\..*)?$/i.test(name);
}

// Legacy dotfile configs (`eslintrc`, `.eslintrc.js`, `.babelrc.json`,
// `.prettierrc`) are executable or machine-read files that hijack the toolchain.
function isLegacyToolConfig(name: string): boolean {
	return /^\.[a-z0-9-]+rc(?:\.[a-z0-9.]+)?$/i.test(name);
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
		isPipelineDefinition(basename) ||
		isLegacyToolConfig(basename) ||
		WRITE_PROTECTED_EXTENSIONS.some((extension) => basename.endsWith(extension))
	) {
		return "confirm";
	}
	return "allow";
}
