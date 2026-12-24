# Changelog

## 2.2.30

- Added localized Agent action labels for `read_file`, `propose_edit`, `get_diagnostics`, `list_files`, `search_text`, and `request_budget_increase`.
- Rendered the localized action name in the live step header while keeping the raw tool name as a secondary mono label for log correlation.
- Replaced raw JSON argument dumps for structurally unknown tool calls with a localized workspace hint.
- Closed the live Agent step cloud stage: transient status line, dedicated bubble slots, and collapsed-state persistence are covered by tests.

## 2.2.26

- Unified workspace path normalization for POSIX separators, relative prefixes, duplicate separators, and internal `./` segments.
- Added explicit `list_files` validation for workspace-relative `dir` values and rejection of absolute or parent traversal paths.
- Made `list_files` treat `"."`, `"./"`, and `".//"` as root-directory requests without a directory filter.
- Added normalization and invalid-path coverage for `list_files` and workspace subpaths.
- Fixed the transient Agent status line leaking into the transcript after a request finished.
- Moved the Agent run status and live step list into dedicated slots of the streaming bubble, including runs that report a tool call before the first chunk.
- Kept a collapsed live step list collapsed for the rest of the run instead of re-expanding it on every tool event.

## 2.2.24

- Raised the request timeout maximum to 900 seconds.
- Strengthened Agent workspace path validation with canonical real paths, external symlink rejection, and strict filesystem-casing checks.
- Added behavioral coverage for file creation, append edits, approval reasons, and pending-edit rollback.
- Added a test-only filesystem adapter and removed direct global VS Code filesystem dependencies from `resolveSafeUri`.

## 2.2.23

- Fixed duplicate question insertion in Ask and Agent chat history.
- Added structural filtering for `/remember`, `/rules`, and `/clear` service messages.
- Moved user-level Agent limits and edit confirmation settings to global scope.
- Prevented protected and `always-confirm` edits from being cached as `Allow all`.

## 2.2.22

- Added complete-file creation and append-to-end edit modes.
- Made pending-edit Keep operations asynchronous and added their localized status feedback.

## 2.2.10–2.2.21

- Updated `@vscode/vsce` to a Node 20-compatible release.
- Protected `.git`, `.hg`, `.svn`, and sensitive configuration metadata from Agent reads and writes.
- Added path-scoped confirmation for protected configuration and executable files.
- Masked credentials in Git remote URLs returned to the AI provider.
- Improved Agent budget diagnostics, escalation, batched search, and abort handling.

## 2.0.0

- Added an autonomous **Agent** mode with workspace tools, approval controls, iteration budgets, and read-character limits.
- Added pending Agent edits with keep/revert actions for individual files or all changes.
- Added persistent workspace chat sessions with session switching, titles, and automatic cleanup.
- Added streamed answer and reasoning content, including support for reasoning tags and reasoning-effort settings.
- Added automatic request-cost estimation in RUB with input, cached-input, and output token pricing.
