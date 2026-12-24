import { Worker } from "node:worker_threads";

export const MAX_SEARCH_FILE_BYTES = 512 * 1024;
import { SEARCH_TIMEOUT_MS } from "../config/limits";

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

export function hasCatastrophicBacktracking(pattern: string): boolean {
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

export interface SearchTextBatchResult {
	hits: SearchTextHit[];
	status: "ok" | "timeout" | "aborted";
}

export function searchTextPackageWithTimeout(
	files: SearchTextPackage[],
	options: {
		query: string;
		isRegex: boolean;
		maxResults: number;
		timeoutMs?: number;
		signal?: AbortSignal;
	},
): Promise<SearchTextBatchResult> {
	const timeoutMs = options.timeoutMs ?? 2500;
	if (options.signal?.aborted) {
		return Promise.resolve({ hits: [], status: "aborted" });
	}

	return new Promise((resolve) => {
		let settled = false;
		let worker: Worker;
		try {
			worker = new Worker(
				`
const { parentPort, workerData } = require("node:worker_threads");
try {
	const regex = workerData.isRegex ? new RegExp(workerData.query, "i") : undefined;
	const needle = workerData.isRegex ? undefined : workerData.query.toLowerCase();
	const hits = [];
searchLoop:
	for (const file of workerData.files) {
		for (let lineIndex = 0; lineIndex < file.lines.length; lineIndex += 1) {
			const line = file.lines[lineIndex];
			const matched = regex
				? (regex.lastIndex = 0, regex.test(line))
				: line.toLowerCase().includes(needle);
			if (matched) {
				hits.push({ path: file.path, lineIndex });
				if (hits.length >= workerData.maxResults) {
					break searchLoop;
				}
			}
		}
	}
	parentPort.postMessage({ hits, status: "ok" });
} catch (error) {
	parentPort.postMessage({ hits: [], status: "ok", error: error instanceof Error ? error.message : String(error) });
}
`,
				{
					eval: true,
					workerData: {
						files,
						query: options.query,
						isRegex: options.isRegex,
						maxResults: options.maxResults,
					},
					resourceLimits: { maxOldGenerationSizeMb: 64 },
				},
			);
		} catch {
			resolve({ hits: [], status: "ok" });
			return;
		}

		const finish = (result: SearchTextBatchResult) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			worker.terminate();
			resolve(result);
		};

		const onAbort = () => finish({ hits: [], status: "aborted" });
		options.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => {
			finish({ hits: [], status: "timeout" });
		}, timeoutMs);

		worker.once("message", (message: SearchTextBatchResult) => {
			finish({
				hits: message.hits ?? [],
				status: message.status ?? "ok",
			});
		});
		worker.once("error", () => {
			finish({ hits: [], status: "ok" });
		});
	});
}

export function searchLinesWithTimeout(
	lines: string[],
	options: { query: string; isRegex: boolean; timeoutMs?: number },
): Promise<number[] | "timeout"> {
	const timeoutMs = options.timeoutMs ?? SEARCH_TIMEOUT_MS;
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

	return new Promise((resolve) => {
		let settled = false;
		let worker: Worker;
		try {
			worker = new Worker(
				`
const { parentPort, workerData } = require("node:worker_threads");
try {
	const regex = new RegExp(workerData.pattern, "i");
	const matches = [];
	for (let index = 0; index < workerData.lines.length; index += 1) {
		regex.lastIndex = 0;
		if (regex.test(workerData.lines[index])) {
			matches.push(index);
		}
	}
	parentPort.postMessage({ matches });
} catch (error) {
	parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
}
`,
				{
					eval: true,
					workerData: { lines, pattern: options.query },
					resourceLimits: { maxOldGenerationSizeMb: 64 },
				},
			);
		} catch {
			resolve([]);
			return;
		}

		const timer = setTimeout(() => {
			if (settled) {
				return;
			}
			settled = true;
			worker.terminate();
			resolve("timeout");
		}, timeoutMs);

		worker.once("message", (message: { matches?: number[]; error?: string }) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			worker.terminate();
			resolve(message.error ? [] : (message.matches ?? []));
		});

		worker.once("error", () => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			worker.terminate();
			resolve([]);
		});
	});
}
