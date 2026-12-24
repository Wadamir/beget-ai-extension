/**
 * Central registry for every numeric limit used by the extension.
 *
 * Rules for this file:
 * - Values are plain numbers only, no imports from `vscode` (kept pure and testable).
 * - The DEFAULT_* / MIN_* / MAX_* triples must stay in sync with the matching `begetAi.*` properties in package.json; src/test/chatpure.test.ts asserts that.
 * - Consumers must import from here instead of hardcoding literals.
 */

// ---------------------------------------------------------------------------
// Chat history limits (setting `begetAi.maxChatHistoryChars`)
// Used by: config/settings.ts (getMaxChatHistoryChars) -> chat/sessionstore.ts,
// ui/chat/chatview.ts (persisted webview state limit),
// utils/chatcontextpure.ts (history parsing bounds).
// ---------------------------------------------------------------------------
// Default values synchronized with package.json configuration properties
export const DEFAULT_MAX_CHAT_HISTORY_CHARS = 300_000;
export const MIN_MAX_CHAT_HISTORY_CHARS = 10_000;
export const MAX_MAX_CHAT_HISTORY_CHARS = 2_000_000;

// ---------------------------------------------------------------------------
// Single message size limits (setting `begetAi.maxMessageChars`)
// Used by: config/settings.ts (getMaxMessageChars) -> chat/sessionstore.ts
// (message truncation), ui/chat/chatmessages.ts (CHAT_INPUT_LIMITS.question
// for incoming webview `send` messages), utils/chatpure.ts
// (migrateLegacyContextTokens fallback).
// ---------------------------------------------------------------------------
export const DEFAULT_MAX_MESSAGE_CHARS = 20_000;
export const MIN_MAX_MESSAGE_CHARS = 1_000;
export const MAX_MAX_MESSAGE_CHARS = 200_000;

// ---------------------------------------------------------------------------
// Session storage limits (settings `begetAi.maxChatSessions`,
// `begetAi.maxMessagesPerSession`)
// Used by: config/settings.ts -> chat/sessionstore.ts (session pruning).
// ---------------------------------------------------------------------------
export const DEFAULT_MAX_CHAT_SESSIONS = 100;
export const DEFAULT_MAX_MESSAGES_PER_SESSION = 200;

// ---------------------------------------------------------------------------
// Agent read limit (setting `begetAi.agent.maxReadChars`)
// Used by: config/settings.ts (getMaxAgentReadChars) -> ui/chat/chatview.ts
// (built into the agent context) -> services/agenttools.ts (file read tool).
// ---------------------------------------------------------------------------
export const DEFAULT_MAX_AGENT_READ_CHARS = 200_000;
export const MIN_AGENT_READ_CHARS = 1_000;
export const MAX_AGENT_READ_CHARS = 1_000_000;

// ---------------------------------------------------------------------------
// Agent iteration limits (setting `begetAi.agent.maxIterations`)
// DEFAULT/MIN/MAX_(SETTING) are used by: config/settings.ts,
// utils/chatpure.ts (normalizeAgentIterations, the single clamp helper),
// chat/sessionstore.ts (session validation), commands/managemodels.ts
// (validation messages), services/agentrunnerpure.ts and
// services/agentrunner.ts (run loop).
// ---------------------------------------------------------------------------
export const DEFAULT_MAX_AGENT_ITERATIONS = 15;
export const MIN_AGENT_ITERATIONS = 1;
export const MAX_AGENT_ITERATIONS_SETTING = 32;
export const MAX_AGENT_ITERATIONS_CAP = 64;

// ---------------------------------------------------------------------------
// Tool call budget
// Used by: services/agentrunner.ts - initial `callsRemaining` value and the
// budget increase applied per granted iteration.
// ---------------------------------------------------------------------------
export const DEFAULT_TOOL_CALL_BUDGET = 32;
export const TOOL_CALLS_PER_ITERATION = 2;

// ---------------------------------------------------------------------------
// Response token limits (setting `begetAi.maxTokens`)
// Used by: config/settings.ts (getMaxTokens clamp), commands/managemodels.ts
// (validation), ui/chat/chathtmlbuilder.ts (webview payload),
// services/agentrunnerpure.ts + agentrunner.ts (hard ceiling for an escalated
// run, MAX_RESPONSE_TOKENS_CAP).
// ---------------------------------------------------------------------------
export const DEFAULT_MAX_TOKENS = 2_000;
export const MIN_MAX_TOKENS = 1;
export const MAX_MAX_TOKENS = 100_000;
export const MAX_RESPONSE_TOKENS_CAP = 200_000;

// ---------------------------------------------------------------------------
// Context window limits (setting `begetAi.maxContextTokens`)
// Used by: config/settings.ts (getMaxContextTokens), commands/managemodels.ts
// (validation), utils/chatpure.ts (migrateLegacyContextTokens clamps legacy
// char-based values into this range), ui/chat/chathtmlbuilder.ts.
// ---------------------------------------------------------------------------
export const DEFAULT_MAX_CONTEXT_TOKENS = 40_000;
export const MIN_MAX_CONTEXT_TOKENS = 100;
export const MAX_MAX_CONTEXT_TOKENS = 250_000;

// ---------------------------------------------------------------------------
// Budget increase tool (`request_budget_increase`)
// Used by: services/agenttools.ts (JSON schema minimum/maximum of the tool
// input) and services/agentrunnerpure.ts (request validation, token retry
// ceiling via TOKEN_RETRY_MAX_TOKENS).
// MAX_BUDGET_INCREASE_ITERATIONS intentionally reuses the setting maximum so a
// single escalation cannot exceed the configured iteration cap.
// ---------------------------------------------------------------------------
export const MIN_BUDGET_INCREASE_TOKENS = 500;
export const MAX_BUDGET_INCREASE_TOKENS = 100_000;
export const DEFAULT_BUDGET_INCREASE_TOKENS = 2_000;
export const MAX_BUDGET_INCREASE_ITERATIONS = MAX_AGENT_ITERATIONS_SETTING;

// ---------------------------------------------------------------------------
// HTTP request timeout (setting `begetAi.timeoutSeconds`)
// Used by: config/settings.ts (getTimeoutSeconds) -> config/env.ts (request
// timeout passed to the API service).
// ---------------------------------------------------------------------------
export const DEFAULT_TIMEOUT_SECONDS = 300;
export const MIN_TIMEOUT_SECONDS = 1;
export const MAX_TIMEOUT_SECONDS = 300;

// ---------------------------------------------------------------------------
// Webview payload limits
// Used by: ui/chat/chatview.ts (CHAT_LIMITS.maxTextChars) and
// ui/chat/chatmessages.ts (CHAT_INPUT_LIMITS.text) - largest accepted text
// payload coming from the webview.
// ---------------------------------------------------------------------------
export const MAX_WEBVIEW_TEXT_CHARS = 1_000_000;

// ---------------------------------------------------------------------------
// Webview interaction limits
// Used by: ui/chat/chatview.ts (CHAT_LIMITS) and consumed by
// ui/chat/attachmentscontext.ts (editor selection debounce interval and the
// maximum number of workspace entries scanned for `@`-mentions).
// SELECTION_DEBOUNCE_MS only coalesces editor selection events coming from the
// host; it is unrelated to SAVE_DEBOUNCE_MS (persistence) despite the similar
// magnitude. ATTACHMENT_SCAN_LIMIT only bounds the `@`-mention candidate scan,
// it is unrelated to AGENT_FIND_FILES_LIMIT / MAX_GITIGNORE_FILES.
// ---------------------------------------------------------------------------
export const SELECTION_DEBOUNCE_MS = 150;
// Host editor-selection debounce vs. webview session-search debounce.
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
// Used by: chat/sessionstore.ts (scheduleSave) - coalesces bursts of state
// updates into a single flush to disk.
// Not related to SELECTION_DEBOUNCE_MS (editor selection events).
// ---------------------------------------------------------------------------
export const SAVE_DEBOUNCE_MS = 300;

// ---------------------------------------------------------------------------
// Regex search timeout
// Used by: utils/searchtextpure.ts (searchLinesWithTimeout) - upper bound for a
// single regex evaluation running in a worker thread before it is reported as
// `timeout`. Callers may override it per call, so this is not a global run
// deadline.
// ---------------------------------------------------------------------------
export const SEARCH_TIMEOUT_MS = 500;

// ---------------------------------------------------------------------------
// Agent file discovery limit
// Used by: services/agenttools.ts (find_files tool) - upper bound passed to
// vscode.workspace.findFiles for a single tool invocation. Independent from
// ATTACHMENT_SCAN_LIMIT (webview `@`-mentions) even though both bound a scan.
// ---------------------------------------------------------------------------
export const AGENT_FIND_FILES_LIMIT = 500;

// ---------------------------------------------------------------------------
// .gitignore discovery limit
// Used by: ui/chat/chatview.ts (loadGitIgnoreRules) - upper bound passed to
// vscode.workspace.findFiles when collecting .gitignore files for attachment
// filtering. Not interchangeable with AGENT_FIND_FILES_LIMIT: it bounds a
// different query (one well-known file name) and a different consumer.
// ---------------------------------------------------------------------------
export const MAX_GITIGNORE_FILES = 300;
