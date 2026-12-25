/**
 * Central registry for every numeric limit used by the extension.
 *
 * Rules for this file:
 * - Values are plain numbers only, no imports from `vscode` (kept pure and testable).
 * - The DEFAULT_* / MIN_* / MAX_* triples must stay in sync with the matching `begetAi.*` properties in package.json; src/test/chatPure.test.ts asserts that.
 * - Consumers must import from here instead of hardcoding literals.
 */

// ---------------------------------------------------------------------------
// Chat history limits (setting `begetAi.maxChatHistoryChars`)
// Used by: config/settings.ts (getMaxChatHistoryChars) -> chat/sessionStore.ts,
// ui/chat/chatView.ts (persisted webview state limit),
// utils/chatContextPure.ts (history parsing bounds).
// ---------------------------------------------------------------------------
// Default values synchronized with package.json configuration properties
export const DEFAULT_MAX_CHAT_HISTORY_CHARS = 300_000;
export const MIN_MAX_CHAT_HISTORY_CHARS = 10_000;
export const MAX_MAX_CHAT_HISTORY_CHARS = 2_000_000;

// ---------------------------------------------------------------------------
// Single message size limits (setting `begetAi.maxMessageChars`)
// Used by: config/settings.ts (getMaxMessageChars) -> chat/sessionStore.ts
// (message truncation), ui/chat/chatMessages.ts (CHAT_INPUT_LIMITS.question
// for incoming webview `send` messages), utils/chatPure.ts
// (migrateLegacyContextTokens fallback).
// ---------------------------------------------------------------------------
export const DEFAULT_MAX_MESSAGE_CHARS = 20_000;
export const MIN_MAX_MESSAGE_CHARS = 1_000;
export const MAX_MAX_MESSAGE_CHARS = 200_000;

// ---------------------------------------------------------------------------
// Session storage limits (settings `begetAi.maxChatSessions`,
// `begetAi.maxMessagesPerSession`)
// Used by: config/settings.ts -> chat/sessionStore.ts (session pruning).
// ---------------------------------------------------------------------------
export const DEFAULT_MAX_CHAT_SESSIONS = 100;
export const DEFAULT_MAX_MESSAGES_PER_SESSION = 200;

// ---------------------------------------------------------------------------
// Agent read limit (setting `begetAi.agent.maxReadChars`)
// Used by: config/settings.ts (getMaxAgentReadChars) -> ui/chat/chatView.ts
// (built into the agent context) -> services/agentTools.ts (file read tool).
// ---------------------------------------------------------------------------
export const DEFAULT_MAX_AGENT_READ_CHARS = 200_000;
export const MIN_AGENT_READ_CHARS = 1_000;
export const MAX_AGENT_READ_CHARS = 1_000_000;

// ---------------------------------------------------------------------------
// Agent iteration limits (setting `begetAi.agent.maxIterations`)
// DEFAULT/MIN/MAX_(SETTING) are used by: config/settings.ts,
// utils/chatPure.ts (normalizeAgentIterations, the single clamp helper),
// chat/sessionStore.ts (session validation), commands/manageModels.ts
// (validation messages), services/agentRunnerPure.ts and
// services/agentRunner.ts (run loop).
// ---------------------------------------------------------------------------
export const DEFAULT_MAX_AGENT_ITERATIONS = 15;
export const MIN_AGENT_ITERATIONS = 1;
export const MAX_AGENT_ITERATIONS_SETTING = 32;
export const MAX_AGENT_ITERATIONS_CAP = 64;

// ---------------------------------------------------------------------------
// Tool call budget
// Used by: services/agentRunner.ts - initial `callsRemaining` value and the
// budget increase applied per granted iteration.
// ---------------------------------------------------------------------------
export const DEFAULT_TOOL_CALL_BUDGET = 32;
export const TOOL_CALLS_PER_ITERATION = 2;

// ---------------------------------------------------------------------------
// Agent step presentation limits (collapsible <details class="agent-steps">)
// Used by: ui/chat/chatView.ts (step collection and truncation before posting
// a webview `agentTool` event), ui/chat/chatHtmlBuilder.ts (template
// placeholders) and media/chat/chatCore.js (webview constants with a safe
// fallback). They bound what the chat bubble shows, not what the tool itself
// receives: the full tool payload is unaffected.
// ---------------------------------------------------------------------------
export const AGENT_STEP_ARGS_MAX_CHARS = 2_000;
export const AGENT_STEP_RESULT_MAX_CHARS = 4_000;
// Total budget for the live step list in the webview: the list is re-rendered on
// every tool event, so the accumulated payload is bounded as well. Successful
// steps are dropped first (oldest first), failed steps only as a last resort and
// the pending step is always kept, so the errors of a run stay visible.
export const AGENT_STEPS_TOTAL_MAX_CHARS = 32_000;
// Storage budget for the step list persisted with the assistant message.
// The session keeps every step (name, status, timing), but payloads are shortened
// on save: with DEFAULT_MAX_MESSAGES_PER_SESSION messages x DEFAULT_TOOL_CALL_BUDGET
// steps the unbounded payloads would otherwise push the saved state towards
// MAX_MAX_CHAT_HISTORY_CHARS and evict real history. Used by:
// utils/chatMetadataPure.ts (trimAgentStepsForStorage) and chat/sessionStore.ts.
export const AGENT_STEP_PERSISTED_FIELD_MAX_CHARS = 1_000;
export const AGENT_STEPS_PERSISTED_TOTAL_MAX_CHARS = 8_000;

// ---------------------------------------------------------------------------
// Response token limits (setting `begetAi.maxTokens`)
// Used by: config/settings.ts (getMaxTokens clamp), commands/manageModels.ts
// (validation), ui/chat/chatHtmlBuilder.ts (webview payload),
// services/agentRunnerPure.ts + agentRunner.ts (hard ceiling for an escalated
// run, MAX_RESPONSE_TOKENS_CAP).
// ---------------------------------------------------------------------------
// A full-file rewrite plus reasoning does not fit into 2k tokens, and the agent
// loop pays a whole extra round trip every time the budget cuts an answer.
export const DEFAULT_MAX_TOKENS = 4_000;
export const MIN_MAX_TOKENS = 1;
export const MAX_MAX_TOKENS = 100_000;
export const MAX_RESPONSE_TOKENS_CAP = 200_000;

// ---------------------------------------------------------------------------
// Context window limits (setting `begetAi.maxContextTokens`)
// Used by: config/settings.ts (getMaxContextTokens), commands/manageModels.ts
// (validation), utils/chatPure.ts (migrateLegacyContextTokens clamps legacy
// char-based values into this range), ui/chat/chatHtmlBuilder.ts.
// ---------------------------------------------------------------------------
export const DEFAULT_MAX_CONTEXT_TOKENS = 40_000;
export const MIN_MAX_CONTEXT_TOKENS = 100;
export const MAX_MAX_CONTEXT_TOKENS = 250_000;

// ---------------------------------------------------------------------------
// Budget increase tool (`request_budget_increase`)
// Used by: services/agentTools.ts (JSON schema minimum/maximum of the tool
// input) and services/agentRunnerPure.ts (request validation, token retry
// ceiling via TOKEN_RETRY_MAX_TOKENS).
// MAX_BUDGET_INCREASE_ITERATIONS bounds a single increment, so it uses the hard
// run cap (MAX_AGENT_ITERATIONS_CAP, the ceiling applyBudgetIncrease clamps to)
// and not MAX_AGENT_ITERATIONS_SETTING, which only bounds the default setting
// value. The effective total is still capped by applyBudgetIncrease.
// ---------------------------------------------------------------------------
export const MIN_BUDGET_INCREASE_TOKENS = 500;
export const MAX_BUDGET_INCREASE_TOKENS = 100_000;
export const DEFAULT_BUDGET_INCREASE_TOKENS = 2_000;
export const MAX_BUDGET_INCREASE_ITERATIONS = MAX_AGENT_ITERATIONS_CAP;

// ---------------------------------------------------------------------------
// Agent shell command tool (`run_command`)
// Used by: services/agentTools.ts (command validation), services/commandGuardPure.ts
// (default timeout and captured-output truncation), services/shellRunner.ts
// (output capture bound and the kill grace period) and services/agentRunnerPure.ts
// (log formatting).
// The tool always requires explicit user approval, so these values only bound
// a single execution and what is fed back to the model.
// ---------------------------------------------------------------------------
export const DEFAULT_AGENT_COMMAND_TIMEOUT_SECONDS = 120;
export const MIN_AGENT_COMMAND_TIMEOUT_SECONDS = 1;
export const MAX_AGENT_COMMAND_TIMEOUT_SECONDS = 900;
export const MAX_AGENT_COMMAND_CHARS = 2_000;
export const MAX_AGENT_COMMAND_OUTPUT_CHARS = 12_000;
// Delay between the graceful termination request and the forced kill of the
// whole process tree. Used by: services/shellRunner.ts. Bounds how long a stuck
// command can outlive a timeout or an abort before it is force-killed.
export const COMMAND_KILL_GRACE_MS = 2_000;

// ---------------------------------------------------------------------------
// HTTP request timeout (setting `begetAi.timeoutSeconds`)
// Used by: config/settings.ts (getTimeoutSeconds) -> config/env.ts (request
// timeout passed to the API service).
// ---------------------------------------------------------------------------
export const DEFAULT_TIMEOUT_SECONDS = 300;
export const MIN_TIMEOUT_SECONDS = 1;
export const MAX_TIMEOUT_SECONDS = 900;

// ---------------------------------------------------------------------------
// Webview payload limits
// Used by: ui/chat/chatView.ts (CHAT_LIMITS.maxTextChars) and
// ui/chat/chatMessages.ts (CHAT_INPUT_LIMITS.text) - largest accepted text
// payload coming from the webview.
// ---------------------------------------------------------------------------
export const MAX_WEBVIEW_TEXT_CHARS = 1_000_000;

// ---------------------------------------------------------------------------
// Webview interaction limits
// Used by: ui/chat/chatView.ts (CHAT_LIMITS) and consumed by
// ui/chat/attachmentsContext.ts (editor selection debounce interval and the
// maximum number of workspace entries scanned for `@`-mentions).
// SELECTION_DEBOUNCE_MS independently coalesces editor selection events in
// src/ui/chat/chatView.ts; SEARCH_DEBOUNCE_MS independently debounces session
// search in src/ui/chat/chatHtmlBuilder.ts. They are unrelated to persistence
// and to each other. ATTACHMENT_SCAN_LIMIT only bounds the `@`-mention
// candidate scan, independently of AGENT_FIND_FILES_LIMIT / MAX_GITIGNORE_FILES.
// ---------------------------------------------------------------------------
export const SELECTION_DEBOUNCE_MS = 150;
// Webview session-search debounce (independent from host SELECTION_DEBOUNCE_MS).
export const SEARCH_DEBOUNCE_MS = 150;
export const ATTACHMENT_SCAN_LIMIT = 300;

// ---------------------------------------------------------------------------
// Webview input field limits
// Validated host-side in src/ui/chat/chatMessages.ts.
// ---------------------------------------------------------------------------
export const CHAT_INPUT_ID_MAX_CHARS = 256;
export const CHAT_INPUT_QUERY_MAX_CHARS = 500;
export const CHAT_INPUT_MODEL_CODE_MAX_CHARS = 256;

// ---------------------------------------------------------------------------
// Session persistence debounce
// Used by: chat/sessionStore.ts (scheduleSave) - coalesces bursts of state
// updates into a single flush to disk.
// Not related to SELECTION_DEBOUNCE_MS (editor selection events).
// ---------------------------------------------------------------------------
export const SAVE_DEBOUNCE_MS = 300;

// ---------------------------------------------------------------------------
// Regex search timeouts
// Both are worker-thread deadlines (a "timeout" means the worker was killed),
// not global run deadlines. They are separate values on purpose: they bound
// different workloads and are not interchangeable.
// SEARCH_LINES_TIMEOUT_MS - one in-memory buffer (utils/searchTextPure.ts,
// searchLinesWithTimeout). Small input, so a short deadline is enough.
// AGENT_SEARCH_TEXT_TIMEOUT_MS - the `search_text` tool: up to
// AGENT_FIND_FILES_LIMIT files x MAX_SEARCH_FILE_BYTES are scanned in one
// worker (services/agentTools.ts and the searchTextPackageWithTimeout default),
// so it needs a larger budget than the single-buffer case.
// Callers may still override the deadline per call.
// ---------------------------------------------------------------------------
export const SEARCH_LINES_TIMEOUT_MS = 500;
export const AGENT_SEARCH_TEXT_TIMEOUT_MS = 2500;

// ---------------------------------------------------------------------------
// Search worker short-circuit
// Used by: utils/searchTextPure.ts (searchTextPackageWithTimeout) and
// services/agentTools.ts (the `search_text` tool). A literal (non-regex)
// query whose decoded payload is at most this size is scanned in the extension
// host thread: no worker startup and no structured clone of the file set.
// Regexes always run in the worker because they can hang.
// ---------------------------------------------------------------------------
export const MAX_MAIN_THREAD_SEARCH_CHARS = 1_000_000;

// ---------------------------------------------------------------------------
// Agent file discovery limit
// Used by: services/agentTools.ts (find_files tool) - upper bound passed to
// vscode.workspace.findFiles for a single tool invocation. Independent from
// ATTACHMENT_SCAN_LIMIT (webview `@`-mentions) even though both bound a scan.
// ---------------------------------------------------------------------------
export const AGENT_FIND_FILES_LIMIT = 500;

// ---------------------------------------------------------------------------
// .gitignore discovery limit
// Used by: ui/chat/chatView.ts (loadGitIgnoreRules) - upper bound passed to
// vscode.workspace.findFiles when collecting .gitignore files for attachment
// filtering. Not interchangeable with AGENT_FIND_FILES_LIMIT: it bounds a
// different query (one well-known file name) and a different consumer.
// ---------------------------------------------------------------------------
export const MAX_GITIGNORE_FILES = 300;

// ---------------------------------------------------------------------------
// Pasted screenshot attachments
// Used by: ui/chat/chatMessages.ts (validation of the incoming `pasteImage`
// payload), ui/chat/chatView.ts (attachment count guard) and
// media/chat/chat.js (client-side file size guard; keep the byte limit in sync).
// ---------------------------------------------------------------------------
export const MAX_PASTE_IMAGES = 5;
export const MAX_PASTE_IMAGE_BYTES = 8 * 1024 * 1024;
export const CHAT_INPUT_IMAGE_DATA_MAX_CHARS = 12_000_000;
