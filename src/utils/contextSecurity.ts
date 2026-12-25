import { toPosixPath } from "./paths";

export interface GitIgnoreRule {
	baseDir: string;
	pattern: string;
	negated: boolean;
	directoryOnly: boolean;
	/**
	 * Set for patterns that contain a slash (including a leading `/`): such a
	 * pattern is anchored to the directory of its `.gitignore` file, while a bare
	 * name matches a single segment at any depth.
	 */
	anchored: boolean;
	/**
	 * Compiled matcher for `pattern`, built once by `parseGitIgnoreRules`.
	 * Compiling per path turned `search_text`/`list_files` into
	 * `O(files x ignored-paths x rules)` RegExp constructions.
	 */
	regex: RegExp;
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

// Credentials embedded in a URL: `https://user:password@host` or `https://<token>@host`.
const URL_CREDENTIALS = /\/\/(?:[A-Za-z0-9._-]{16,}|[^/@\s]+:[^@\s]+)@/g;
// PEM encoded private keys pasted verbatim into a file or echoed by a command.
const PRIVATE_KEY_BLOCK =
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
// Well-known credential shapes: GitHub/GitLab, OpenAI, AWS, Slack, Google, npm, JWT.
const KNOWN_SECRET_TOKENS: readonly RegExp[] = [
	/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
	/\bglpat-[A-Za-z0-9_-]{16,}\b/g,
	/\bsk-[A-Za-z0-9_-]{16,}\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
	/\bAIza[0-9A-Za-z_-]{20,}\b/g,
	/\bnpm_[A-Za-z0-9]{20,}\b/g,
	/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];
// Authorization header values echoed by curl or a failing HTTP client.
const AUTH_HEADER = /\b(Bearer|Basic|token|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g;

// Name fragments that mark a value as a credential. The trailing lookahead keeps
// innocuous names readable (`author`, `passwordHash`, `tokenizer`).
const SECRET_KEY_WORDS =
	"(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIALS?|AUTHORIZATION|AUTH_(?:TOKEN|KEY))(?![A-Za-z])";

// `PRINTENV` / `.env` dumps use SHOUTING_SNAKE names; `export FOO_TOKEN=...` too.
const UPPER_SECRET_ASSIGNMENT = new RegExp(
	`\\b([A-Z0-9_.-]*(?:${SECRET_KEY_WORDS})[A-Z0-9_.-]*)(\\s*[:=]\\s*)("[^"\\n]*"|'[^'\\n]*'|[^\\s"',;]{3,})`,
	"g",
);
// Mixed case names are only masked for quoted literals, so code such as
// `this.password = hash;` stays readable while `apiKey: "abc123"` is masked.
const QUOTED_SECRET_ASSIGNMENT = new RegExp(
	`\\b([A-Za-z0-9_.-]*(?:${SECRET_KEY_WORDS})[A-Za-z0-9_.-]*)(\\s*[:=]\\s*)("[^"\\n]{4,}"|'[^'\\n]{4,}')`,
	"gi",
);
// Values that only point at the real secret (`process.env.API_KEY`,
// `os.environ[...]`, `getToken()`, `${TOKEN}`) must stay readable, otherwise
// reading source code becomes useless. Only literals are masked.
const REFERENCE_LIKE_VALUE =
	/^(?:process\.env|os\.environ|import\.meta|this\.|self\.|env\.|\$|%|<|\()/i;

function isReferenceLikeValue(value: string): boolean {
	const bare = value.replace(/^["']|["']$/g, "").trim();
	return bare.length === 0 || REFERENCE_LIKE_VALUE.test(bare) || bare.includes("(");
}

// Keeps the original quoting style so masked JSON/YAML stays parseable.
function maskLiteral(value: string): string {
	if (value.startsWith('"')) {
		return '"***"';
	}
	if (value.startsWith("'")) {
		return "'***'";
	}
	return "***";
}

/**
 * Masks credentials in any text that leaves the extension: command
 * stdout/stderr (`printenv`, `cat .env`, failing HTTP clients), file contents
 * sent as context, log lines and diagnostics.
 *
 * Covers URL credentials, auth headers, well-known token shapes, PEM private
 * keys and `NAME=value` / `NAME: value` secret assignments.
 */
export function maskGitCredentials(text: string): string {
	let masked = text.replace(URL_CREDENTIALS, "//***@").replace(PRIVATE_KEY_BLOCK, "***");
	for (const pattern of KNOWN_SECRET_TOKENS) {
		masked = masked.replace(pattern, "***");
	}
	return masked
		.replace(AUTH_HEADER, (_match, scheme: string) => `${scheme} ***`)
		.replace(UPPER_SECRET_ASSIGNMENT, (match, key: string, separator: string, value: string) =>
			isReferenceLikeValue(value) ? match : `${key}${separator}${maskLiteral(value)}`,
		)
		.replace(QUOTED_SECRET_ASSIGNMENT, (match, key: string, separator: string, value: string) =>
			isReferenceLikeValue(value) ? match : `${key}${separator}${maskLiteral(value)}`,
		);
}

/** Alias kept for call sites that mask non-URL secrets; same behaviour as `maskGitCredentials`. */
export function maskSecrets(text: string): string {
	return maskGitCredentials(text);
}

/**
 * Strips trailing spaces/tabs the way git does: trailing whitespace is dropped
 * unless it is escaped by a backslash (`foo\ ` keeps the trailing space).
 */
function stripUnescapedTrailingSpaces(line: string): string {
	let end = line.length;
	while (end > 0) {
		const char = line[end - 1];
		if (char !== " " && char !== "\t") {
			break;
		}
		let backslashes = 0;
		for (let index = end - 2; index >= 0 && line[index] === "\\"; index -= 1) {
			backslashes += 1;
		}
		if (backslashes % 2 === 1) {
			break;
		}
		end -= 1;
	}
	return line.slice(0, end);
}

/**
 * Parses `.gitignore` content into rules.
 *
 * Follows the git syntax for the cases that matter for the safety guard: `#`
 * comments, `!` negation, escaped `\#` / `\!` prefixes, an anchoring leading `/`
 * (a slash anywhere in the pattern anchors it to the `.gitignore` directory) and
 * a trailing `/` for directory-only rules. The matcher below is a faithful-enough
 * approximation: it can be stricter than git, never looser.
 */
export function parseGitIgnoreRules(content: string, baseDir = ""): GitIgnoreRule[] {
	const normalizedBase = normalizeContextPath(baseDir, true);
	const rules: GitIgnoreRule[] = [];
	for (const rawLine of content.split(/\r?\n/)) {
		if (!rawLine || rawLine.startsWith("#")) {
			continue;
		}
		let line = stripUnescapedTrailingSpaces(rawLine);
		if (!line) {
			continue;
		}
		let negated = false;
		if (line.startsWith("\\#") || line.startsWith("\\!")) {
			// Escaped marker: a literal `#`/`!` name, not a comment or negation.
			line = line.slice(1);
		} else if (line.startsWith("!")) {
			negated = true;
			line = line.slice(1);
		}
		const directoryOnly = line.endsWith("/");
		line = line.replace(/\/+$/, "");
		let anchored = false;
		if (line.startsWith("/")) {
			anchored = true;
			line = line.replace(/^\/+/, "");
		}
		line = toPosixPath(line);
		if (!line) {
			continue;
		}
		rules.push({
			baseDir: normalizedBase,
			pattern: line,
			regex: globToRegExp(line),
			negated,
			directoryOnly,
			// A slash inside the pattern anchors it to the .gitignore directory.
			anchored: anchored || line.includes("/"),
		});
	}
	return rules;
}

function escapeRegExpChar(char: string): string {
	return /[\\^$+.()[\]{}|*?/-]/.test(char) ? `\\${char}` : char;
}

/**
 * Translates a gitignore glob into a RegExp.
 *
 * Supports `*`, `?`, `**` (`**` followed by `/` also matches zero directories),
 * `[...]` character classes (with `!` as the negation marker) and backslash
 * escapes. Matching is case-insensitive on purpose: the policy may ignore more
 * than git does, so `A.ts` and `a.ts` are treated alike.
 */
function globToRegExp(pattern: string): RegExp {
	let source = "";
	for (let index = 0; index < pattern.length; index += 1) {
		const char = pattern[index];
		if (char === "\\") {
			const next = pattern[index + 1];
			if (next === undefined) {
				source += "\\\\";
			} else {
				source += escapeRegExpChar(next);
				index += 1;
			}
		} else if (char === "*") {
			if (pattern[index + 1] === "*") {
				index += 1;
				if (pattern[index + 1] === "/") {
					index += 1;
					source += "(?:.*/)?";
				} else {
					source += ".*";
				}
			} else {
				source += "[^/]*";
			}
		} else if (char === "?") {
			source += "[^/]";
		} else if (char === "[") {
			const closing = pattern.indexOf("]", index + 1);
			if (closing === -1) {
				source += "\\[";
			} else {
				const body = pattern.slice(index + 1, closing);
				const negatedClass = body.startsWith("!") ? `^${body.slice(1)}` : body;
				source += `[${negatedClass.replace(/\\/g, "\\\\")}]`;
				index = closing;
			}
		} else {
			source += escapeRegExpChar(char);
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

		// The matcher is compiled once per rule by `parseGitIgnoreRules`.
		const regex = rule.regex;
		// A pattern that matches a directory also ignores everything below it, so
		// ancestors are always tested, not only for directory-only rules. Prefixes
		// are walked with `indexOf` to avoid a `slice().join()` per segment.
		let ancestorMatch = false;
		let separator = -1;
		for (;;) {
			separator = candidate.indexOf("/", separator + 1);
			const ancestor = separator === -1 ? candidate : candidate.slice(0, separator);
			if (regex.test(ancestor)) {
				ancestorMatch = true;
				break;
			}
			if (separator === -1) {
				break;
			}
		}
		// Anchored patterns are tested against the whole relative path (the last
		// ancestor); bare names are tested against every segment, i.e. at any depth.
		const matches = rule.anchored
			? ancestorMatch
			: ancestorMatch || candidate.split("/").some((segment) => regex.test(segment));
		if (!matches) {
			continue;
		}
		if (rule.directoryOnly && !ancestorMatch) {
			continue;
		}
		ignored = !rule.negated;
	}
	return ignored;
}
