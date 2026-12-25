# Changelog

## 2.3.9

- `Allow all in this chat` is back for `run_command`, but only for commands the guard fully understood: `isReplayableCommand` (`src/services/commandGuardPure.ts`) qualifies a command with an `allow` verdict, a `simple` shape and no warning at all. It does not weaken the guard - the first call still needs an explicit approval, the remembered key is the exact normalized command text (`"  npm test  "` and `"npm test"` are one key), and a compound or flagged command (`npm test && curl … | sh`, pipes into `sh`, `sudo`, `bash -c`, redirects, command substitution) keeps asking every time.
- Commands no longer stay approved after the files that decide what they run change (`src/ui/chat/chatView.ts`, `src/ui/chat/toolApprovalBroker.ts`): `clearCommandApprovals` drops `run_command` approvals for every chat and is triggered by document changes to config files and by a new filesystem watcher for `package.json`, lockfiles, `Makefile`, `tsconfig*.json`, `jsconfig*.json`, `.eslintrc*`, `.npmrc`, `.nvmrc` and `*.config.*`. A watcher, not just the document save event, because `git checkout`, agent edits and terminal commands rewrite those files on disk without a save; events are coalesced to survive the burst of an `npm install`. Path-scoped file approvals are untouched.
- The `run_command` approval card now says what the choice covers (`permissionCommandOneTime` / `permissionCommandSessionNotice`, ru/en): a one-time allow for the command shown, or a chat-wide allow for exactly that command text until the workspace files change.

## 2.2.48

- Closed a silent hole in the `run_command` guard (`src/services/commandGuardPure.ts`): the tables are anchored on `git <subcommand>`, so a single global git option downgraded them to `allow` — `git -c core.pager=cat push --force origin main` was not even warned about, and `git -C . clean -fdx` lost its warning. `stripGitGlobalOptions` now drops `-C`, `-c`, `--git-dir`, `--work-tree`, `--namespace`, `--exec-path` (with quoted or attached values) and flag-only options like `--no-pager` before matching; the normalized text is used for matching only. Covered by `src/test/commandGuardPure.test.ts`.
- Credential masking no longer corrupts source code (`src/utils/contextSecurity.ts`): added `maskFileContent`, used by `read_file` and `search_text`, which keeps `NAME = value` rules for config-like files and command output only. Code read by the agent keeps identifiers and types (`MAX_TOKEN: number`, `token expiration`, `API_KEY = config.apiKey`) instead of being rewritten to `***`.
- One placeholder now leaves the extension everywhere: `maskSecrets` (command output, logs, diagnostics, attached context) rewrites its placeholder to `[[BEGET_MASKED]]`, so the model sees the same marker as in file contents.
- Masked file contents now use the unique placeholder `[[BEGET_MASKED]]` instead of `***`, and `read_file` tells the model how many values were masked and that the placeholder must not be written back.
- `propose_edit` refuses an edit whose result would add `[[BEGET_MASKED]]` to the file (`wouldWriteMaskedPlaceholder`), so a masked re-read can no longer overwrite the real secret on disk. Existing markers are never masked twice, so the check is not triggered by the file itself.
- Multi-line secrets (PEM blocks) keep their newline count when masked, so the line numbers reported by `read_file` still match the file on disk.
- `isConfigLikeContextPath` plus tests for the source/config split, marker idempotence and line-count preservation (`src/test/chatPure.test.ts`).

## 2.2.44

- `Allow all in this chat` is no longer remembered for `run_command`: since a command is an arbitrary shell script, the decision is downgraded to a one-time allow and every new command asks again (`src/ui/chat/toolApprovalBroker.ts`).
- Collected the "never cache" policy into `ONE_TIME_APPROVAL_TOOLS` (also covers `request_budget_increase`) instead of scattered key/reason string checks.
- The approval card for `run_command` now hides the `Allow all` button and states that the decision applies to this command only; localized as `permissionCommandOneTime` (ru/en).
- Path-scoped tools (`read_file`, `propose_edit`) still honor `Allow all` per path, and `always-confirm` edits still re-ask.
- Documented the deliberate case/`trailing-dot` folding in `normalizePolicyPath`: the policy may be stricter than a case-sensitive file system (`A.ts` and `a.ts` share a class), never looser, and covered it with tests (`src/utils/pathPolicy.ts`).
- Documented the limits of `isInsideRealRoot`: it compares already-resolved paths as strings and does not canonicalize Windows 8.3 short names or UNC network aliases.
- Turned `hasCatastrophicBacktracking` into `hasBacktrackingRisk` (`src/utils/searchTextPure.ts`): the heuristic is documented and used as an advisory hint only. `search_text` no longer rejects a pattern because of it — the heuristic both misses real shapes (`(a|aa)+$`, `\w*\w*`) and over-reports harmless nesting — so the risky pattern runs with a note in the result while the worker plus its timeout remains the real protection. Tests cover the misses and the advisory behaviour (`src/test/searchTextPure.test.ts`, `src/test/chatPure.test.ts`).
- Brought the `.gitignore` guard closer to git (`src/utils/contextSecurity.ts`): escaped `\#`/`\!` prefixes, anchoring for leading-`/` and slash-containing patterns (a bare name still matches at any depth), `[...]` character classes, `**` crossing directory boundaries, and git-style trailing-whitespace stripping. Rules are exported with an `anchored` flag.

## 2.2.38

- Documented the real `run_command` security boundary: explicit approval plus the reduced child environment, not the pattern list, because commands run with `shell: true` and any blocklist is bypassable (`src/services/commandGuardPure.ts` header, `README.md`, `README_RU.md`).
- Turned the blocklist into labelled rules and closed the known bypasses: `rm -rf /`, `rm -rf $HOME`/`${HOME}`/`~`, `/sbin/mkfs.ext4` and bare `mkfs`, `sudo dd of=/dev/sda` and `> /dev/sda`, the spaced fork bomb, `curl … | sh` / `wget … | sudo bash`, `chmod -R /`, `chown -R /`, and host shutdown/reboot.
- Fixed the `--force` false positive: `git push --force-with-lease` (in either position) is no longer rejected, while `--force` and `-f` still are.
- Added `assessCommand`, which splits a script into segments, skips `VAR=value` prefixes and `sudo`/`env`/`time` wrappers, and returns `allow`/`warn`/`block`; `isBlockedCommand` is now a thin wrapper over it.
- Added a tool-chain binary allowlist: unlisted binaries are still allowed, but the approval card shows a localized warning so the user sees the command is not a routine build step.
- Wired `assessCommand` into `run_command` so the model receives the block reason, and pass the unlisted-binary hint through the approval broker into the webview renderer.
- Replaced the remaining narrow credential masking in this path with the shared `maskSecrets`.

## 2.2.37

- Moved the `run_command` guard, timeout clamping and result formatting into the pure module `services/commandGuardPure.ts` and covered them with tests.
- Moved shell execution into `services/shellRunner.ts`, which now kills the whole process tree on abort or timeout: process-group signalling on POSIX and `taskkill /T /F` on Windows, escalating from `SIGTERM` to `SIGKILL` after `COMMAND_KILL_GRACE_MS`.
- Masked Git credentials in command stdout/stderr as well as in the command itself, so credentials echoed by a command no longer reach the model.

## 2.2.36

- Added the `run_command` Agent tool: it runs a single shell command in the workspace root, always asks for explicit approval, and reports bounded stdout/stderr with the exit code.
- Blocked destructive command patterns (`--no-preserve-root`, `mkfs`, `dd of=/dev/*`, fork bombs, `git push --force`) before execution, and bounded commands to 2,000 characters, 1–900 seconds and 12,000 captured output characters.
- Disabled `run_command` together with `propose_edit` in read-only Agent mode and localized the action label (`Выполнение команды` / `Running command`).
- Used the command text as the approval key so session-wide approvals stay scoped to a specific command.
- Moved the Agent command timeout and output limits into `config/limits.ts` and refreshed the Node typings and `@vscode/vsce` toolchain.

## 2.2.33

- Added pasted screenshot attachments: images from the clipboard are queued as image attachments (at most 5 per request, 8 MB each) and sent as multimodal parts of the current user turn.
- Dropped screenshots after sending so they are never persisted in the session history or silently resent.
- Kept the chat answer budget text-only for multimodal turns: image parts do not consume character budget, and the initial context is still truncatable while images survive.
- Moved image payload limits into `config/limits.ts` and added a localized hint when the screenshot cap is reached.

## 2.2.32

- Kept the chat webview alive when the view is hidden, so switching sidebar views or reloading no longer destroys the panel state.
- Persisted the unsent question draft in the webview state and restored it when the chat is re-created.

## 2.2.31

- Extracted a shared `ChatLimits` payload type for the `hydrate` and `limitsUpdated` messages so limit fields cannot drift apart.
- Renamed the `resetSessionState` options to avoid shadowing the `cancelActiveRequest()` method and documented the `cancelInFlight` behavior.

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
