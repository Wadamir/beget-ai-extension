import assert from "node:assert/strict";
import test from "node:test";
import type { ChatToolCall } from "../services/begetAi";
import type { ChatToWebviewMessage } from "../ui/chat/chatMessages";
import { ToolApprovalBroker } from "../ui/chat/toolApprovalBroker";

function makeCall(name = "read_file", argumentsText = '{"path":"src/app.ts"}'): ChatToolCall {
	return {
		id: "call-1",
		type: "function",
		function: {
			name,
			arguments: argumentsText,
		},
	};
}

test("ToolApprovalBroker resolves a one-time allow", async () => {
	const posted: ChatToWebviewMessage[] = [];
	const broker = new ToolApprovalBroker((message) => posted.push(message));

	const decision = broker.requestToolApproval(makeCall(), { path: "src/app.ts" }, "session-a");
	assert.equal(posted.length, 1);

	const requestId = posted[0]?.type === "toolPermissionRequest" ? posted[0].requestId : "";
	broker.resolveResponse(requestId, "allow");

	assert.equal(await decision, "allow");
	assert.equal(posted.length, 1);
});

test("ToolApprovalBroker remembers allow_all per session", async () => {
	const posted: ChatToWebviewMessage[] = [];
	const broker = new ToolApprovalBroker((message) => posted.push(message));

	const first = broker.requestToolApproval(makeCall(), { path: "src/app.ts" }, "session-a");
	const requestId = posted[0]?.type === "toolPermissionRequest" ? posted[0].requestId : "";
	broker.resolveResponse(requestId, "allow_all");
	assert.equal(await first, "allow");

	assert.equal(
		await broker.requestToolApproval(makeCall(), { path: "src/app.ts" }, "session-a"),
		"allow",
	);
	assert.equal(posted.length, 1);

	const otherSession = broker.requestToolApproval(makeCall(), { path: "src/other.ts" }, "session-b");
	assert.equal(posted.length, 2);
	const otherRequestId = posted[1]?.type === "toolPermissionRequest" ? posted[1].requestId : "";
	broker.resolveResponse(otherRequestId, "deny");
	assert.equal(await otherSession, "deny");
});

test("ToolApprovalBroker resolves deny", async () => {
	const posted: ChatToWebviewMessage[] = [];
	const broker = new ToolApprovalBroker((message) => posted.push(message));

	const decision = broker.requestToolApproval(makeCall(), { path: "src/app.ts" }, "session-a");
	const requestId = posted[0]?.type === "toolPermissionRequest" ? posted[0].requestId : "";
	broker.resolveResponse(requestId, "deny");

	assert.equal(await decision, "deny");
});

test("ToolApprovalBroker denies and clears all pending approvals", async () => {
	const posted: ChatToWebviewMessage[] = [];
	const broker = new ToolApprovalBroker((message) => posted.push(message));

	const first = broker.requestToolApproval(makeCall(), { path: "src/app.ts" }, "session-a");
	const second = broker.requestPathApproval("src/other.ts", "Update file", "diff", "session-a");

	broker.denyAllPending();

	assert.equal(await first, "deny");
	assert.equal(await second, false);
	assert.equal(posted.length, 2);
});

test("ToolApprovalBroker assigns unique request ids without paths", async () => {
	const posted: ChatToWebviewMessage[] = [];
	const broker = new ToolApprovalBroker((message) => posted.push(message));

	const first = broker.requestToolApproval(
		makeCall("request_budget_increase", "{}"),
		{},
		"session-a",
	);
	const second = broker.requestToolApproval(
		makeCall("request_budget_increase", "{}"),
		{},
		"session-a",
	);

	const firstRequestId = posted[0]?.type === "toolPermissionRequest" ? posted[0].requestId : "";
	const secondRequestId = posted[1]?.type === "toolPermissionRequest" ? posted[1].requestId : "";
	assert.notEqual(firstRequestId, secondRequestId);

	broker.resolveResponse(firstRequestId, "allow");
	broker.resolveResponse(secondRequestId, "deny");

	assert.equal(await first, "allow");
	assert.equal(await second, "deny");
});

test("ToolApprovalBroker keeps request ids short for 300-character paths", async () => {
	const posted: ChatToWebviewMessage[] = [];
	const broker = new ToolApprovalBroker((message) => posted.push(message));
	const longPath = `${"nested/".repeat(50)}file.ts`;

	assert.equal(longPath.length >= 300, true);

	const decision = broker.requestToolApproval(
		makeCall("read_file", JSON.stringify({ path: longPath })),
		{ path: longPath },
		"session-a",
	);
	const requestId = posted[0]?.type === "toolPermissionRequest" ? posted[0].requestId : "";

	assert.equal(requestId.length <= 15, true);
	broker.resolveResponse(requestId, "allow");
	assert.equal(await decision, "allow");
});
