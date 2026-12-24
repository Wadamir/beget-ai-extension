import { toPosixPath } from "./paths";

export interface GitIgnoreRule {
	baseDir: string;
	pattern: string;
	negated: boolean;
	directoryOnly: boolean;
}

const SENSITIVE_BASENAME_PATTERNS = [
	/^\.env(?:\..*)?$/i,
	/^\.envrc$/i,
	/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
	/^credentials\.json$/i,
	/^secrets\.json$/i,
	/^service-account.*\.json$/i,
	/^\.npmrc$/i,
	/^\.pypirc$/i,
	/^\.netrc$/i,
	/^\.htpasswd$/i,
	/^known_hosts$/i,
	/^.*\.(?:pem|key|p12|pfx|keystore|jks)$/i,
	/^.*\.secret$/i,
];

function normalizeContextPath(rawPath: string, trimTrailing = false): string {
	const normalized = toPosixPath(rawPath).replace(/^\/+/, "");
	return trimTrailing ? normalized.replace(/\/+$/, "") : normalized;
}

export function isSensitiveContextPath(relativePath: string): boolean {
	const normalized = normalizeContextPath(relativePath);
	const segments = normalized.split("/");
	return segments.some((segment) =>
		SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(segment)),
	);
}

export function maskGitCredentials(text: string): string {
	return text.replace(/\/\/(?:[A-Za-z0-9._-]{16,}|[^/@\s]+:[^@\s]+)@/g, "//***@");
}

export function parseGitIgnoreRules(content: string, baseDir = ""): GitIgnoreRule[] {
	const normalizedBase = normalizeContextPath(baseDir, true);
	const rules: GitIgnoreRule[] = [];
	for (const rawLine of content.split(/\r?\n/)) {
		let line = rawLine.trim();
		if (!line || line.startsWith("#")) {
			continue;
		}
		let negated = false;
		if (line.startsWith("!")) {
			negated = true;
			line = line.slice(1);
		}
		line = normalizeContextPath(line, true);
		if (!line) {
			continue;
		}
		rules.push({
			baseDir: normalizedBase,
			pattern: line,
			negated,
			directoryOnly: rawLine.trim().endsWith("/"),
		});
	}
	return rules;
}

function globToRegExp(pattern: string): RegExp {
	let source = "";
	for (let index = 0; index < pattern.length; index += 1) {
		const char = pattern[index];
		if (char === "*") {
			if (pattern[index + 1] === "*") {
				index += 1;
				source += ".*";
			} else {
				source += "[^/]*";
			}
		} else if (char === "?") {
			source += "[^/]";
		} else {
			source += /[\\^$+.()[\]{}|]/.test(char) ? `\\${char}` : char;
		}
	}
	return new RegExp(`^${source}$`, "i");
}

export function isIgnoredByGitIgnore(relativePath: string, rules: GitIgnoreRule[]): boolean {
	const normalized = normalizeContextPath(relativePath);
	let ignored = false;
	for (const rule of rules) {
		let candidate = normalized;
		if (rule.baseDir) {
			if (candidate === rule.baseDir) {
				candidate = "";
			} else if (candidate.startsWith(`${rule.baseDir}/`)) {
				candidate = candidate.slice(rule.baseDir.length + 1);
			} else {
				continue;
			}
		}
		if (!candidate) {
			continue;
		}

		const pattern = rule.pattern;
		const regex = globToRegExp(pattern);
		const matches = pattern.includes("/")
			? regex.test(candidate)
			: candidate.split("/").some((segment) => regex.test(segment));
		if (!matches) {
			continue;
		}
		if (rule.directoryOnly) {
			const candidateSegments = candidate.split("/");
			const matchesDirectory = candidateSegments.some((segment, index) => {
				const prefix = candidateSegments.slice(0, index + 1).join("/");
				return regex.test(prefix) || regex.test(segment);
			});
			if (!matchesDirectory) {
				continue;
			}
		}
		ignored = !rule.negated;
	}
	return ignored;
}
