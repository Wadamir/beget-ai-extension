export type ChatMode = "ask" | "agent" | "agent-readonly";

export interface ChatMessageMetadata {
	timestamp?: string;
	model?: string;
	tokens?: number;
	promptTokens?: number;
	completionTokens?: number;
	cachedTokens?: number;
	cost?: string;
	duration?: string;
	mode?: ChatMode;
	cancelled?: boolean;
	readFiles?: string[];
	editedFiles?: {
		filesCount: number;
		addedLines: number;
		removedLines: number;
		files: Array<{
			relPath: string;
			addedLines: number;
			removedLines: number;
		}>;
	};
}
