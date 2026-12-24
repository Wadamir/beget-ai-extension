/**
 * Converts an unknown thrown value into a readable message.
 *
 * Centralizes the `error instanceof Error ? error.message : ...` pattern that
 * otherwise repeats in every catch block.
 */
export function toErrorMessage(error: unknown, fallback = "Unknown error"): string {
	if (error instanceof Error) {
		return error.message;
	}
	if (typeof error === "string" && error.trim().length > 0) {
		return error;
	}
	return fallback;
}
