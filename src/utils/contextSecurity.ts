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

// `NAME=value` / `NAME: value` assignments whose name looks like a credential.
const SECRET_ASSIGNMENT =
	/\b([A-Za-z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL|AUTH)[A-Za-z0-9_.-]*)(\s*[:=]\s*)("?)([^\s"',;]{4,})\3/gi;
// Well-known token shapes (GitHub, OpenAI, AWS, Slack).
const KNOWN_SECRET_TOKEN =
	/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
// Authorization header values echoed by curl or a failing HTTP client.
const AUTH_HEADER = /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi;

/**
 * Masks credentials that are not part of a URL: chapter used for command output
 * and log lines, where `printenv`, `cat .env` or a failing request echo secrets.
 * `maskGitCredentials` stays the narrower URL-only variant.
 */
export function maskSecrets(text: string): string {
	return maskGitCredentials(text)
		.replace(AUTH_HEADER, (_match, scheme: string) => `${scheme} ***`)
		.replace(KNOWN_SECRET_TOKEN, "***")
		.replace(SECRET_ASSIGNMENT, (_match, key: string, separator: string) => `${key}${separator}***`);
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
