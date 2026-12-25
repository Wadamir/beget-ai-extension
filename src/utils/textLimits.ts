/**
 * Shared truncation helpers for text that is fed back to the model.
 *
 * One implementation is used by the agent tools, the `run_command` formatter and
 * the search tool, so the clipped marker and the character accounting stay
 * identical everywhere.
 */
export const TRUNCATION_MARKER = "\n…[truncated]";

/** Clips `text` to `limit` characters and appends the standard marker. */
export function truncateText(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit)}${TRUNCATION_MARKER}` : text;
}

/** Share of the budget reserved for the end of the text in `truncateTextKeepingTail`. */
const TAIL_SHARE = 0.4;

/**
 * Clips `text` to roughly `limit` characters while keeping both ends.
 *
 * Head-only truncation is wrong for build and test output: compilers and test
 * runners print the interesting part (the failure) at the very end, so keeping
 * the first N characters throws away exactly what the model needs.
 */
export function truncateTextKeepingTail(text: string, limit: number): string {
	if (text.length <= limit) {
		return text;
	}
	const tailBudget = Math.max(0, Math.min(Math.floor(limit * TAIL_SHARE), limit - 1));
	const head = text.slice(0, limit - tailBudget);
	const tail = tailBudget > 0 ? text.slice(text.length - tailBudget) : "";
	return `${head}${TRUNCATION_MARKER}${tail}`;
}

/** Clips `text` and reports how many characters the model actually sees. */
export function truncateWithUsage(
	text: string,
	limit: number,
): { content: string; charsConsumed: number } {
	const content = truncateText(text, limit);
	return { content, charsConsumed: content.length };
}
