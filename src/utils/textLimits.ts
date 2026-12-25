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

/** Clips `text` and reports how many characters the model actually sees. */
export function truncateWithUsage(
	text: string,
	limit: number,
): { content: string; charsConsumed: number } {
	const content = truncateText(text, limit);
	return { content, charsConsumed: content.length };
}
