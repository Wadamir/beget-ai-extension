import type { ChatToolCall } from "../../services/begetAi";
import type { AgentApprovalDecision } from "../../services/agentRunner";
import { BUDGET_INCREASE_TOOL_NAME, RUN_COMMAND_TOOL_NAME } from "../../services/agentRunnerPure";
import {
	assessCommand,
	isReplayableCommand,
	normalizeCommandText,
} from "../../services/commandGuardPure";
import type { ChatToWebviewMessage } from "./chatMessages";
import { normalizeWorkspaceSubpath } from "../../utils/chatContextPure";

export type ToolPermissionDecision = "allow" | "allow_all" | "deny";

export type ApprovalPostRequest = (message: ChatToWebviewMessage) => void;

export interface PendingToolApproval {
	sessionId: string;
	approvalKey: string;
	reason?: string;
	/** "allow_all" is downgraded to a one-time allow when this is false. */
	cacheInSession: boolean;
	resolve: (decision: AgentApprovalDecision) => void;
}

/**
 * Approvals that are never remembered for the rest of the chat.
 *
 * The budget tool mutates the limits, so it is one-time by definition. File
 * tools stay cacheable per path because every cached key is a concrete path and
 * an edit is previewed before it lands.
 *
 * `run_command` is deliberately absent: the decision is made per call by
 * `isReplayableCommand`, so the tool is no longer one-time *unconditionally*.
 * - Why it used to be: a command is an arbitrary shell script and its text says
 *   nothing about what it will do next time, so "allow all" was an unbounded
 *   execution channel.
 * - Why that is now too coarse: a plain, fully understood command (`npm test`,
 *   `git status`) is a fixed piece of text, and re-asking for it on every step
 *   trains the user to click through the card. Such a command may be remembered
 *   for the rest of the chat, and only for that exact text.
 * - Why it is still safe: the first call needs an explicit approval, the key is
 *   the normalized text, the approval is dropped when config files that decide
 *   what a command runs change (`clearCommandApprovals`), and anything the guard
 *   flags (`warn`/`block`, a non-simple shape, an unlisted binary) keeps asking
 *   on every single call.
 */
const ONE_TIME_APPROVAL_TOOLS = new Set<string>([BUDGET_INCREASE_TOOL_NAME]);

export class ToolApprovalBroker {
	private readonly pendingApprovals = new Map<string, PendingToolApproval>();
	private readonly sessionApprovals = new Map<string, Set<string>>();
	private nextRequestSeq = 1;

	constructor(private readonly postRequest: ApprovalPostRequest = () => undefined) {}

	private isSessionApproved(sessionId: string, approvalKey: string): boolean {
		const approved = this.sessionApprovals.get(sessionId);
		return approved?.has(approvalKey) === true;
	}

	async requestToolApproval(
		call: ChatToolCall,
		args: Record<string, unknown>,
		sessionId: string,
	): Promise<AgentApprovalDecision> {
		const toolName = call.function.name;
		// `run_command` has no path argument: the command text is what the user
		// approves, so a stray `path` must never win over it - neither in the
		// approval key nor in the card. The shared normalizer trims and caps the
		// text in one place, so the key, the card and the guard cache agree.
		const command =
			toolName === RUN_COMMAND_TOOL_NAME && typeof args.command === "string"
				? normalizeCommandText(args.command)
				: "";
		const relPath = command ? "" : (normalizeWorkspaceSubpath(args.path) ?? "");
		const approvalKey = `${toolName}:${command || relPath}`;
		if (this.isSessionApproved(sessionId, approvalKey)) {
			return "allow";
		}

		const requestId = `req_${this.nextRequestSeq++}`;
		// The command text is an arbitrary shell script and the pattern list in
		// ./commandGuardPure is only heuristic: tell the user what the guard is and
		// is not, and flag commands outside the tool-chain allowlist.
		const assessment =
			toolName === RUN_COMMAND_TOOL_NAME && typeof args.command === "string"
				? assessCommand(args.command)
				: undefined;
		// Raw text: the approval key is truncated, and a truncated
		// `npm test && curl ...` must not look like a simple command.
		const replayable =
			toolName === RUN_COMMAND_TOOL_NAME && typeof args.command === "string"
				? isReplayableCommand(args.command)
				: false;
		return await new Promise<AgentApprovalDecision>((resolve) => {
			this.pendingApprovals.set(requestId, {
				sessionId,
				approvalKey,
				cacheInSession:
					!ONE_TIME_APPROVAL_TOOLS.has(toolName) && (toolName !== RUN_COMMAND_TOOL_NAME || replayable),
				resolve,
			});
			this.postRequest({
				type: "toolPermissionRequest",
				requestId,
				name: toolName,
				path: relPath,
				...(command ? { command } : {}),
				arguments: call.function.arguments,
				// A shell command is not validated against the file policies: say so
				// explicitly so the approval is informed.
				...(toolName === RUN_COMMAND_TOOL_NAME ? { notice: "unrestricted_shell" } : {}),
				...(assessment?.warning === "unlisted_binary" ? { unlistedBinary: assessment.reason } : {}),
				...(assessment?.warning === "destructive_command"
					? { destructiveCommand: assessment.reason }
					: {}),
				...(assessment?.warning === "env_override" ? { envOverride: assessment.reason } : {}),
				...(assessment?.warning === "file_write_redirect" ? { redirectTarget: assessment.reason } : {}),
				...(assessment?.warning === "git_option" ? { gitOption: assessment.reason } : {}),
				// Shell syntax no pattern list can follow: stated apart from the
				// verdict, the approval stays the only gate either way.
				...(assessment?.shape === "complex" ? { complexShell: true } : {}),
				// Tells the card that "allow for this chat" is actually honoured.
				...(replayable ? { sessionApprovable: true } : {}),
			});
		});
	}

	async requestPathApproval(
		relPath: string,
		reason: string,
		diff: string,
		sessionId: string,
		toolName: "read_file" | "propose_edit",
	): Promise<boolean> {
		const approvalKey = `path:${toolName}:${reason}:${relPath}`;
		if (this.isSessionApproved(sessionId, approvalKey)) {
			return true;
		}

		const requestId = `req_${this.nextRequestSeq++}`;
		const decision = await new Promise<AgentApprovalDecision>((resolve) => {
			this.pendingApprovals.set(requestId, {
				sessionId,
				approvalKey,
				reason,
				// Always-confirm edits are re-asked even after an "allow_all".
				cacheInSession: reason !== "always",
				resolve,
			});
			this.postRequest({
				type: "toolPermissionRequest",
				requestId,
				name: toolName,
				path: relPath,
				arguments: JSON.stringify({ reason, diff }),
			});
		});
		return decision === "allow";
	}

	resolveResponse(requestId: string, decision: ToolPermissionDecision): void {
		const pending = this.pendingApprovals.get(requestId);
		if (!pending) {
			return;
		}
		this.pendingApprovals.delete(requestId);

		if (decision === "allow_all") {
			if (!pending.cacheInSession) {
				// Downgraded by design: the caller only sees a one-time allow, so the
				// next dangerous call asks again.
				pending.resolve("allow");
				return;
			}
			let approved = this.sessionApprovals.get(pending.sessionId);
			if (!approved) {
				approved = new Set<string>();
				this.sessionApprovals.set(pending.sessionId, approved);
			}
			approved.add(pending.approvalKey);
			pending.resolve("allow");
			return;
		}
		pending.resolve(decision);
	}

	denyAllPending(sessionId?: string): void {
		for (const [requestId, pending] of this.pendingApprovals.entries()) {
			if (sessionId === undefined || pending.sessionId === sessionId) {
				pending.resolve("deny");
				this.pendingApprovals.delete(requestId);
			}
		}
	}

	clearSessionApprovals(sessionId?: string): void {
		if (sessionId === undefined) {
			this.sessionApprovals.clear();
			return;
		}
		this.sessionApprovals.delete(sessionId);
	}

	/**
	 * Drops remembered `run_command` approvals.
	 *
	 * A command approval is bound to the exact text, not to the code it runs:
	 * editing package.json, a lockfile or a Makefile - or switching the workspace
	 * with `git checkout` - makes the same text execute something else. File
	 * tool approvals are untouched: they carry a concrete path and are re-checked
	 * per request anyway.
	 */
	clearCommandApprovals(sessionId?: string): void {
		const prefix = `${RUN_COMMAND_TOOL_NAME}:`;
		const approvedSets =
			sessionId === undefined
				? [...this.sessionApprovals.values()]
				: [this.sessionApprovals.get(sessionId)];
		for (const approved of approvedSets) {
			if (!approved) {
				continue;
			}
			for (const key of [...approved]) {
				if (key.startsWith(prefix)) {
					approved.delete(key);
				}
			}
		}
	}
}
