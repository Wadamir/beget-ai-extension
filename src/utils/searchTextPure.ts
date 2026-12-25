import { Worker } from "node:worker_threads";

export const MAX_SEARCH_FILE_BYTES = 512 * 1024;
import { AGENT_SEARCH_TEXT_TIMEOUT_MS, SEARCH_LINES_TIMEOUT_MS } from "../config/limits";

export const MAX_SEARCH_LINE_CHARS = 2000;
export const MAX_READ_FILE_BYTES = 2 * 1024 * 1024;

export function decodeSearchableText(
	bytes: Uint8Array,
	options: { maxLineChars?: number } = {},
): string[] | undefined {
	const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
	if (text.includes("\u0000")) {
		return undefined;
	}

	return text
		.split(/\r\n|\r|\n/)
		.map((line) => (options.maxLineChars === undefined ? line : line.slice(0, options.maxLineChars)));
}

/**
 * Heuristic hint about a regular expression that is likely to backtrack
 * catastrophically. It is deliberately NOT a validity filter and must not be
 * used to reject a query:
 * - it has blind spots, e.g. `(a|aa)+$` or `\w*\w*` are reported as safe;
 * - it has false positives on harmless nested groups.
 * The real protection is the search worker plus its timeout, which kills a
 * pattern that hangs. Callers should only use this signal to warn the model or
 * the user that a timeout is possible.
 */
export function hasBacktrackingRisk(pattern: string): boolean {
	if (!pattern) {
		return false;
	}

	const repeatedWildcard = /\((?:[^()]*\.)?(?:\.\*|\.\+)[^()]*\)[\s]*(?:[+*]|\{\d+,?\})/;
	if (repeatedWildcard.test(pattern)) {
		return true;
	}

	const nestedGroup = /\(([^()]*)\)\s*(?:[+*]|\{\d+,?\})/g;
	for (const match of pattern.matchAll(nestedGroup)) {
		const inner = match[1];
		if (/[^\\](?:[+*]|\{\d+,?\})/.test(inner) && !/\\[dDwWsS]/.test(inner)) {
			return true;
		}
	}
	return false;
}

export interface SearchTextPackage {
	path: string;
	lines: string[];
}

export interface SearchTextHit {
	path: string;
	lineIndex: number;
}

export type SearchTextStatus = "ok" | "timeout" | "aborted" | "error";

export interface SearchTextBatchResult {
	hits: SearchTextHit[];
	status: SearchTextStatus;
	/** Diagnostic message for status "error" (worker crash, invalid regex, startup failure). */
	error?: string;
}

interface SearchWorkerMessage {
	hits?: SearchTextHit[];
	status?: SearchTextStatus;
	error?: string;
}

// Single source for the worker body: the scan runs off the extension host
// thread so a catastrophic regex can be killed with terminate(). Every failure
// path reports status "error" - never "ok" with zero hits, which would be
// indistinguishable from a real "no matches" result.
const SEARCH_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
try {
	const regex = workerData.isRegex ? new RegExp(workerData.query, "i") : undefined;
	// The pattern is compiled once and reused for every line. Global/sticky
	// regexes keep state in lastIndex, so it is reset per line; with today's
	// flags ("i") the reset is never needed, but the check keeps the loop
	// correct if a stateful flag is ever added.
	const statefulRegex = regex !== undefined && /[gy]/.test(regex.flags);
	const needle = workerData.isRegex ? undefined : workerData.query.toLowerCase();
	const testLine = (line) => {
		if (regex === undefined) {
			return line.toLowerCase().includes(needle);
		}
		if (statefulRegex) {
			regex.lastIndex = 0;
		}
		return regex.test(line);
	};
	const hits = [];
searchLoop:
	for (const file of workerData.files) {
		for (let lineIndex = 0; lineIndex < file.lines.length; lineIndex += 1) {
			const line = file.lines[lineIndex];
			if (testLine(line)) {
				hits.push({ path: file.path, lineIndex });
				if (hits.length >= workerData.maxResults) {
					break searchLoop;
				}
			}
		}
	}
	parentPort.postMessage({ hits, status: "ok" });
} catch (error) {
	parentPort.postMessage({
		hits: [],
		status: "error",
		error: error instanceof Error ? error.message : String(error),
	});
}
`;

function describeWorkerFailure(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function searchTextPackageWithTimeout(
	files: SearchTextPackage[],
	options: {
		query: string;
		isRegex: boolean;
		maxResults: number;
		timeoutMs?: number;
		signal?: AbortSignal;
		/** Test seam: replaces the worker body to simulate a crashing worker. */
		workerSource?: string;
	},
): Promise<SearchTextBatchResult> {
	const timeoutMs = options.timeoutMs ?? AGENT_SEARCH_TEXT_TIMEOUT_MS;
	if (options.signal?.aborted) {
		return Promise.resolve({ hits: [], status: "aborted" });
	}
	if (files.length === 0) {
		return Promise.resolve({ hits: [], status: "ok" });
	}

	return new Promise((resolve) => {
		let settled = false;
		let worker: Worker;
		try {
			worker = new Worker(options.workerSource ?? SEARCH_WORKER_SOURCE, {
				eval: true,
				workerData: {
					files,
					query: options.query,
					isRegex: options.isRegex,
					maxResults: options.maxResults,
				},
				resourceLimits: { maxOldGenerationSizeMb: 64 },
			});
		} catch (error) {
			resolve({
				hits: [],
				status: "error",
				error: `Search worker could not start: ${describeWorkerFailure(error)}`,
			});
			return;
		}

		const finish = (result: SearchTextBatchResult) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			void worker.terminate();
			resolve(result);
		};

		const onAbort = () => finish({ hits: [], status: "aborted" });
		options.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => {
			finish({ hits: [], status: "timeout" });
		}, timeoutMs);

		worker.once("message", (message: SearchWorkerMessage) => {
			finish({
				hits: message.hits ?? [],
				status: message.status ?? "ok",
				error: message.error,
			});
		});
		worker.once("error", (error) => {
			finish({ hits: [], status: "error", error: describeWorkerFailure(error) });
		});
		// An OOM kill or explicit exit() emits neither "message" nor "error".
		// Without this handler the promise would hang until the timeout and be
		// misreported as a regex timeout.
		worker.once("exit", (code) => {
			finish({
				hits: [],
				status: "error",
				error: `Search worker exited unexpectedly (exit code ${code}).`,
			});
		});
	});
}

export function searchLinesWithTimeout(
	lines: string[],
	options: { query: string; isRegex: boolean; timeoutMs?: number },
): Promise<number[] | "timeout" | "error"> {
	if (!options.isRegex) {
		const needle = options.query.toLowerCase();
		const matches: number[] = [];
		for (let index = 0; index < lines.length; index += 1) {
			if (lines[index].toLowerCase().includes(needle)) {
				matches.push(index);
			}
		}
		return Promise.resolve(matches);
	}

	return searchTextPackageWithTimeout([{ path: "", lines }], {
		query: options.query,
		isRegex: true,
		maxResults: Math.max(1, lines.length),
		timeoutMs: options.timeoutMs ?? SEARCH_LINES_TIMEOUT_MS,
	}).then((result) => {
		if (result.status === "timeout") {
			return "timeout" as const;
		}
		if (result.status === "error") {
			return "error" as const;
		}
		return result.hits.map((hit) => hit.lineIndex);
	});
}
