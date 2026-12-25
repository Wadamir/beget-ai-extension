/**
 * Larger change regions use the line histogram below: the quadratic LCS table is
 * cut off so a big file rewrite cannot allocate tens of megabytes per edit.
 */
const LCS_MAX_MIDDLE_LINES = 400;

export function countLineChanges(
	original: string,
	proposed: string,
): { addedLines: number; removedLines: number } {
	if (original === proposed) {
		return { addedLines: 0, removedLines: 0 };
	}
	const originalLines = original === "" ? [] : original.split(/\r\n|\r|\n/);
	const proposedLines = proposed === "" ? [] : proposed.split(/\r\n|\r|\n/);
	let prefixLength = 0;
	while (
		prefixLength < originalLines.length &&
		prefixLength < proposedLines.length &&
		originalLines[prefixLength] === proposedLines[prefixLength]
	) {
		prefixLength += 1;
	}

	let suffixLength = 0;
	while (
		suffixLength < originalLines.length - prefixLength &&
		suffixLength < proposedLines.length - prefixLength &&
		originalLines[originalLines.length - suffixLength - 1] ===
			proposedLines[proposedLines.length - suffixLength - 1]
	) {
		suffixLength += 1;
	}

	const originalMiddle = originalLines.slice(prefixLength, originalLines.length - suffixLength);
	const proposedMiddle = proposedLines.slice(prefixLength, proposedLines.length - suffixLength);
	let middleUnchanged = 0;

	if (originalMiddle.length === 0 || proposedMiddle.length === 0) {
		// One side is empty: nothing can be shared, and the LCS table would be wasted.
		middleUnchanged = 0;
	} else if (
		originalMiddle.length <= LCS_MAX_MIDDLE_LINES &&
		proposedMiddle.length <= LCS_MAX_MIDDLE_LINES
	) {
		// Two rolling rows instead of an (n+1)x(m+1) table: memory is O(m) rather
		// than up to several megabytes per call.
		const cols = proposedMiddle.length + 1;
		let previous = new Uint32Array(cols);
		let current = new Uint32Array(cols);
		for (let i = 1; i <= originalMiddle.length; i += 1) {
			for (let j = 1; j < cols; j += 1) {
				current[j] =
					originalMiddle[i - 1] === proposedMiddle[j - 1]
						? previous[j - 1] + 1
						: Math.max(previous[j], current[j - 1]);
			}
			const swap = previous;
			previous = current;
			current = swap;
		}
		middleUnchanged = previous[cols - 1];
	} else {
		const originalCounts = new Map<string, number>();
		for (const line of originalMiddle) {
			originalCounts.set(line, (originalCounts.get(line) ?? 0) + 1);
		}
		for (const line of proposedMiddle) {
			const remaining = originalCounts.get(line) ?? 0;
			if (remaining > 0) {
				middleUnchanged += 1;
				originalCounts.set(line, remaining - 1);
			}
		}
	}

	const unchanged = prefixLength + suffixLength + middleUnchanged;
	return {
		addedLines: proposedLines.length - unchanged,
		removedLines: originalLines.length - unchanged,
	};
}

export class SessionPendingEditsStore<T> {
	private readonly stores = new Map<string, T>();

	constructor(private readonly createStore: () => T) {}

	get(sessionId: string | undefined): T {
		const key = sessionId ?? "__no_active_session__";
		let store = this.stores.get(key);
		if (!store) {
			store = this.createStore();
			this.stores.set(key, store);
		}
		return store;
	}

	delete(sessionId: string | undefined): void {
		this.stores.delete(sessionId ?? "__no_active_session__");
	}
}
