# Beget AI Extension

**English** | [Russian](README_RU.md)

A VS Code extension that connects the editor to the OpenAI-compatible Beget AI API. It provides a side-panel chat, code-aware commands, model management, persistent workspace rules, and a diff preview for proposed code changes.

## What's new in 2.2.37

- The `run_command` guard, timeout clamping, and result formatting moved into the testable `services/commandGuardPure.ts`.
- Shell execution moved into `services/shellRunner.ts`: on abort or timeout the whole process tree is killed (process-group signalling on POSIX, `taskkill /T /F` on Windows) with a `SIGTERM` → `SIGKILL` escalation after `COMMAND_KILL_GRACE_MS`.
- Git credentials are now masked in the captured stdout/stderr as well, so credentials echoed by a command no longer reach the model.

## What's new in 2.2.36

- New `run_command` Agent tool: runs one shell command at the workspace root with explicit approval, bounded output, and a configurable per-command timeout.
- Destructive commands (`--no-preserve-root`, `mkfs`, `dd of=/dev/*`, fork bombs, `git push --force`) are rejected, and the tool is unavailable in read-only Agent mode.
- Agent command limits live in `config/limits.ts`, and the tool action label is localized.

## What's new in 2.2.33

- Paste screenshots directly into the chat input; up to 5 images (max 8 MB each) are sent as multimodal parts of the current question.
- Pasted images are removed after the request and are never written into the saved session history.
- The unsent question draft and the chat panel state survive hiding the view, switching sidebar views, or reloading the window.

## What's new in 2.2.26

- Unified Agent workspace path normalization for separators, relative prefixes, duplicate separators, and internal `./` segments.
- Added strict workspace-relative `dir` validation to `list_files`, including rejection of absolute and parent-traversal paths.
- Treats `"."`, `"./"`, and `".//"` as root-directory requests for `list_files`.

## What's new in 2.2.24

- The request timeout maximum is now 900 seconds.
- Agent file validation now rejects paths outside the workspace and symlinks that escape it.
- Agent file creation, append edits, approval behavior, and pending-edit rollback have expanded behavioral coverage.
- The workspace filesystem adapter keeps path resolution testable without a global VS Code filesystem dependency.

## What's new in 2.2.23

- Fixed duplicate insertion of the current question into Ask and Agent request history.
- Filtered slash-command service messages from subsequent model context.
- Added global user-level scopes for model, API, context, Agent, and edit-confirmation settings.
- Added one-time confirmation behavior for `always` edit confirmations and protected edit approval tests.

## What's new in 2.0.0

- **Agent mode:** autonomous tool-assisted workspace analysis and editing with approval controls, iteration budgets, and bounded reads.
- **Edit rollback:** pending Agent changes can be kept or reverted individually or all at once.
- **Chat sessions:** persistent workspace conversations with switching, automatic titles, and configurable retention.
- **Streaming reasoning:** answers and model reasoning are displayed incrementally, with reasoning-effort controls.
- **RUB cost estimation:** request costs are calculated from input, cached-input, and output token prices.

## Features

### Chat panel

- Dedicated **Beget AI: Chat** view in the VS Code Activity Bar.
- Automatic inclusion of the active editor's selected text or, when nothing is selected, the full file.
- Live context badge showing the current file and selection range.
- Persistent chat sessions stored in VS Code workspace state.
- A session selector in the chat header, plus buttons to create or delete a session.
- An **Ask / Agent** mode selector below the gear button. `Ask` is the default; `Agent` provides tool-assisted workspace analysis.
- In `Agent` mode, ordinary file search and reading run without prompts; approval is required for protected locations (`.vscode`, `.github`, `.devcontainer`, `.husky`, `.githooks`) and for edits to configuration files such as `package.json`, `Dockerfile*` or `*.gradle`. The chat supports **Allow once**, **Allow all in this chat**, and **Deny** decisions. `run_command` is always confirmed and has no allow-all: a command is an arbitrary shell script, so every decision covers that single command only.
- Agent actions can list and read workspace files, search text, collect diagnostics, create files, append text, propose complete-file or line-range replacements, and run approved shell commands.
- Paste a screenshot into the composer to add it to the current question as an image attachment. Up to 5 images (max 8 MB each) are sent and then dropped, so they are never stored in the session history.
- The unsent question draft is restored after the view is hidden or the window is reloaded.
- Agent paths are checked against the real workspace root and sensitive or ignored locations; symlinks outside the workspace are rejected.
- Applied Agent edits are tracked in a pending-edits panel. The panel shows file and line-change totals and lets the user keep or revert individual edits or all edits.
- In `Ask` mode, code blocks show a compact copy button and support direct insertion. `Agent` answers track file changes in the pending-edits panel.
- Up to 50 most recently updated sessions are retained.
- Cancel and restart controls.
- Answer metadata with model name, mode, token count, request duration, and calculated cost when pricing is configured.
- Send with the button or `Enter`; use `Shift+Enter` for a new line.
- Insert an answer, or individual code blocks, directly into the editor.
- Preview code changes in VS Code's standard diff view before applying them.

### Models

- Choose a model from the chat selector or with **Beget AI: Select Model**.
- Manage models with the gear button in the chat composer.
- Load available non-embedding chat models from the Beget API account.
- Select or deselect models for the chat selector.
- Add a human-readable display name.
- Set input and output prices per 1 million tokens for automatic RUB cost estimation.
- Set an optional cached-input price per 1 million tokens when the API reports cached usage.
- Remove models and automatically switch to another model if the active model is removed.

### Editor commands

- **Ask Beget AI**: ask a question about selected code or the active file.
- **Fix with Beget**: generate a replacement for selected code and choose whether to apply it.
- **Beget AI: Test Connection**: verify authorization and API access.
- **Beget AI: Set API Key**: securely store the API key in VS Code `SecretStorage`.
- **Beget AI: Open Chat**: focus or open the chat view.
- **Beget AI: Select Model**: choose the active model.

### Slash commands

The chat composer supports these commands:

| Command                  | Description                                               |
| ------------------------ | --------------------------------------------------------- |
| `/remember <rule>`       | Save a persistent workspace rule                          |
| `/rules`                 | Show saved workspace rules                                |
| `/explain [question]`    | Explain the selected code or file                         |
| `/fix [requirements]`    | Find and fix issues in the selected code or file          |
| `/tests [requirements]`  | Generate unit tests for the selected code or file         |
| `/review [requirements]` | Review the selected code or file pragmatically            |
| `/clear`                 | Archive the conversation as a session and start a new one |

Rules created with `/remember` are stored in VS Code workspace state and included in the system prompt. They can affect later responses while the workspace remains available. `/clear` does not delete saved rules; it creates a new chat session and leaves the previous session available in the session selector.

### Chat sessions

- Sessions are saved automatically in `context.workspaceState`, so chat history survives closing or restarting VS Code.
- The workspace session list is available to the chat view without sending conversation data outside the Beget API request flow.
- Use the session selector in the header to switch between conversations.
- Use `+` to create an empty session or the trash button to delete the active session.
- Chat responses preserve timestamps and response metadata, including mode, model, token count, cost, and duration.
- Session titles are generated from the first question or slash command and include the relevant file name and selection range when available.

### Chat modes

- **Ask** is the default mode. It is intended for precise code consultation and explanations without rewriting complete files unless explicitly requested.
- **Agent** is for tool-assisted workspace analysis and editing. It can list or search files, read approved ranges, collect diagnostics, and apply complete-file or line-range edits. Applied edits remain pending until the user keeps or reverts them in the chat panel.
- Agent tools include `read_file`, `list_files`, `search_text`, `get_diagnostics`, `propose_edit`, and `run_command`. Reading and searching are bounded by the configured character budget and cache repeated requests within the active task.
- `run_command` executes one shell command at the workspace root and always requires explicit approval; session-wide approval is scoped to the exact command text. Commands are limited to 2,000 characters, 1–900 seconds, and 12,000 captured output characters. On abort or timeout the whole process tree is terminated, and credentials are masked both in the command and in the captured stdout/stderr.
- **Security model:** the explicit approval is the real boundary, not the pattern list. The command runs through `shell: true`, so it is an arbitrary shell script that no blocklist can contain. The built-in guard is a heuristic convenience layer: it rejects obvious disasters (filesystem-root or `$HOME` deletion, `mkfs`, raw writes to block devices, fork bombs, `git push --force` while `--force-with-lease` still works, `curl … | sh`, `chmod -R` on `/`, host shutdown) and flags commands whose binaries are outside the build tool-chain allowlist, which the approval card then warns about.
- **Child environment:** only an allowlist is forwarded — `PATH`, `HOME`, locale, temp directories, the Windows system paths and `npm_config_*` (variables whose name looks like a credential are dropped). Transport and toolchain locations that the guided workflows need are forwarded too: `SSH_AUTH_SOCK`/`SSH_AGENT_PID` (git over SSH through the agent), `HTTP(S)_PROXY`/`NO_PROXY`/`ALL_PROXY` (registries behind a proxy), `JAVA_HOME`, `GOPATH`, `GOROOT`, `GRADLE_USER_HOME`, `M2_HOME`. `GIT_SSH_COMMAND` and `*_ASKPASS` are deliberately _not_ forwarded — they would let a command pick the remote binary.
- If the selected model does not support function calling, the extension displays a message asking the user to select a tool-capable model or switch to `Ask`.
- The selected mode is sent with each request and stored with assistant metadata so hydrated sessions preserve the correct code-block actions.

### Internationalization

The user interface follows the VS Code interface locale. The extension currently includes English and Russian resources for webview text, Command Palette titles, model-management dialogs, and localized VS Code notifications.

## Requirements

- Visual Studio Code `1.85.0` or newer
- A Beget AI API key
- Network access to the configured Beget AI API endpoint

## Installation

### Development build

```bash
npm install
npm run bundle:dev
```

Open the project folder in VS Code and press `F5` to launch an Extension Development Host. The `Run Beget AI Extension` launch configuration rebuilds the bundle in `dist/extension.js` automatically.

### Installable VSIX package

```bash
npm run package
```

In VS Code, open **Extensions**, select **Install from VSIX...**, and choose the generated `.vsix` file.

## Configuration

Open **Settings → Extensions → Beget AI** or add values to VS Code `settings.json`.

| Setting                         | Default                        | Description                                                                                                            |
| ------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `begetAi.apiUrl`                | `https://api-llm.beget.com/v1` | OpenAI-compatible API base URL                                                                                         |
| `begetAi.model`                 | `deepseek-v4.1-flash-1017`     | API model identifier                                                                                                   |
| `begetAi.models`                | DeepSeek V4.1 Flash 1017       | Models shown in the chat selector                                                                                      |
| `begetAi.maxTokens`             | `2000`                         | Maximum response tokens                                                                                                |
| `begetAi.maxContextChars`       | `20000`                        | Deprecated legacy context limit in characters                                                                          |
| `begetAi.maxContextTokens`      | `40000`                        | Maximum context length in estimated tokens                                                                             |
| `begetAi.reasoningEffort`       | `auto`                         | Reasoning effort: `auto`, `low`, `medium`, or `high`                                                                   |
| `begetAi.timeoutSeconds`        | `300`                          | Request timeout in seconds (1-900)                                                                                     |
| `begetAi.chatFontSize`          | `13`                           | Chat font size                                                                                                         |
| `begetAi.chatFontFamily`        | VS Code font                   | Optional chat font family                                                                                              |
| `begetAi.chatWidth`             | `1200`                         | Maximum chat content width                                                                                             |
| `begetAi.agent.maxIterations`   | `15`                           | Maximum model/tool iterations in Agent mode                                                                            |
| `begetAi.agent.maxReadChars`    | `200000`                       | Maximum total characters read by Agent tools                                                                           |
| `begetAi.agent.confirmEdits`    | `protected`                    | Edit confirmation mode. `never` still confirms protected paths and new files inside them; `always` confirms every edit |
| `begetAi.systemPrompt`          | Senior engineer prompt         | Base system instruction (user settings only, see below)                                                                |
| `begetAi.debugNetwork`          | `false`                        | Log raw Beget AI network chunks                                                                                        |
| `begetAi.maxChatSessions`       | `100`                          | Maximum automatically saved chat sessions (1-500)                                                                      |
| `begetAi.maxMessagesPerSession` | `200`                          | Maximum retained messages per session                                                                                  |
| `begetAi.maxMessageChars`       | `20000`                        | Maximum retained characters per message (1000-200000)                                                                  |
| `begetAi.maxChatHistoryChars`   | `300000`                       | Maximum serialized chat history size (10000-2000000)                                                                   |

#### Chat history retention

Storage pressure is handled by three independent rules, applied in this order:

1. **Session count** (`begetAi.maxChatSessions`) — when more sessions exist than the limit, the oldest unprotected sessions are removed one by one until only the limit remains.
2. **Per-session messages** (`begetAi.maxMessagesPerSession`) — every session keeps only its newest messages; older ones are dropped when a message is appended.
3. **Serialized size** (`begetAi.maxChatHistoryChars`) — when the persisted state exceeds the character budget, archived sessions go first, then the oldest unprotected ones, and only then are message histories halved.

Rules 1 and 3 never remove the session you pinned or the session currently open in the chat view, and both are the last candidates for rule 3's message shrinking (a protected session is only shortened when nothing else can free enough space, so that saving does not fail). Rule 2 still applies to every session, because it bounds a single session rather than the number of sessions.

API keys are never read from settings. Run **Beget AI: Set API Key** or use the chat panel's API-key action to save the key in `SecretStorage`.

### Configure models manually

`begetAi.models` accepts an array of objects:

```json
{
	"begetAi.models": [
		{
			"name": "DeepSeek V4.1 Flash 1017",
			"code": "deepseek-v4.1-flash-1017",
			"inputPrice": 150,
			"outputPrice": 600,
			"cachedInputPrice": 30
		}
	],
	"begetAi.model": "deepseek-v4.1-flash-1017"
}
```

- `name` is the label shown in the UI.
- `code` is the exact model identifier sent to the API.
- `inputPrice` is the optional price per 1 million input tokens in RUB.
- `outputPrice` is the optional price per 1 million output tokens in RUB.
- `cachedInputPrice` is the optional price per 1 million cached input tokens in RUB.

It is also possible to load and edit this list through the gear button in the chat:

1. Open the chat.
2. Click the gear button next to the model selector.
3. Choose **Load models from Beget**.
4. Select the models to keep.
5. Use **Edit name and pricing** to customize names and costs.

The model list is not fetched automatically on every chat request. Use model synchronization explicitly or edit `begetAi.models` manually.

### Cost estimation

When a model has input and/or output prices, the extension estimates the answer cost using API usage:

```text
cost = uncachedInputTokens / 1,000,000 * inputPrice
     + cachedInputTokens / 1,000,000 * cachedInputPrice
     + completion_tokens / 1,000,000 * outputPrice
```

The result is displayed in the assistant message metadata. It is an estimate based on configured prices and is not a billing statement.

## Usage

1. Open the Beget AI view from the Activity Bar or run **Beget AI: Open Chat**.
2. Set the API key if it has not been configured.
3. Select a model.
4. Enter a question or a slash command.
5. Send the request with `Enter` or the send button.
6. Continue the conversation; code context is included automatically.
7. In **Ask** mode, use the compact copy button above a code block.
8. In **Agent** mode, approve requests that touch protected or configuration paths; ordinary reads and searches run without prompts. Use **Allow all in this chat** to approve matching requests in the current session; `run_command` has no allow-all, so each command is confirmed separately. Keep or revert applied file edits through the pending-edits panel.
9. Use the session selector in the header to switch conversations, or create/delete sessions with `+` and the trash button.

When the active editor changes or the selection changes, the chat updates its context badge. The selection or full file is included only in the next relevant request; it is not sent when no file or code text is available.

In the editor context menu:

- **Ask Beget AI** opens an input box and sends the selected code or full file to Beget AI.
- **Fix with Beget** generates corrected code and offers to replace the selection.

Use **Beget AI: Test Connection** to check the API key and endpoint.

## Commands

| Command ID                | Palette title             |
| ------------------------- | ------------------------- |
| `beget-ai.openChat`       | Beget AI: Open Chat       |
| `beget-ai.askCode`        | Ask Beget AI              |
| `beget-ai.fixCode`        | Fix with Beget            |
| `beget-ai.setApiKey`      | Beget AI: Set API Key     |
| `beget-ai.testConnection` | Beget AI: Test Connection |
| `beget-ai.selectModel`    | Beget AI: Select Model    |

The keyboard shortcut `Cmd+Alt+A` on macOS or `Ctrl+Alt+A` on Windows/Linux runs **Ask Beget AI** while an editor has focus.

## Project structure

```text
.
├── package.json
├── package-lock.json
├── tsconfig.json
├── package.nls.json
├── package.nls.ru.json
├── README.md
├── README_RU.md
├── CHANGELOG.md
├── LICENSE
├── l10n/
├── media/
│   ├── beget.svg
│   ├── icon.png
│   ├── icon.svg
│   └── chat/
│       ├── chat.html
│       ├── chat.css
│       └── chat.js
└── src/
    ├── extension.ts
    ├── agent/
    │   └── pendingEdits.ts
    ├── chat/
    │   └── sessionStore.ts
    ├── config/
    │   ├── localization.ts
    │   └── settings.ts
    ├── services/
    │   ├── agentRunner.ts
    │   ├── agentTools.ts
    │   ├── begetAi.ts
    │   ├── commandGuardPure.ts
    │   └── shellRunner.ts
    ├── utils/
    │   ├── chatPure.ts
    │   ├── contextSecurity.ts
    │   └── workspaceFiles.ts
    ├── commands/
    │   ├── index.ts
    │   ├── askCode.ts
    │   ├── fixCode.ts
    │   ├── manageModels.ts
    │   └── system.ts
    └── ui/
        ├── diffPreview.ts
        ├── output.ts
        └── chat/
            ├── chatView.ts
            └── chatHtmlBuilder.ts
```

## Development

```bash
npm install
npm run watch        # incremental TypeScript build
npm run compile      # one-off build to out/
npm run lint         # ESLint over src/**/*.ts
npm run typecheck    # tsc --noEmit, fails on type errors
npm run test         # compile + node --test out/test/*.test.js
npm run check        # lint + typecheck + test (release gate)
npm run bundle:dev   # unminified bundle with source maps for F5 debugging
npm run bundle       # minified esbuild bundle to dist/extension.js
npm run format       # Prettier write
npm run format:check # Prettier check (CI friendly)
npm run package      # vsce package -> VSIX in the project root
```

`npm run check` and `npm run bundle` run automatically via `prepublishOnly` and `vscode:prepublish`, so lint, type and test failures block `npm publish` and `vsce package/publish`.

Development builds are emitted to `out/`, but the extension entry point (`main`) is the bundled `dist/extension.js`. Use `npm run bundle:dev` for F5 debugging (unminified, with source maps) and `npm run bundle` for a release bundle; `npm run package` writes the VSIX to the project root.

Development builds are emitted to `out/`. The published extension entry point is the bundled `dist/extension.js` produced by `npm run bundle`; the VSIX package is generated in the project root by `npm run package`.

## Troubleshooting

- **API key is missing:** run **Beget AI: Set API Key** and enter a non-empty key.
- **Connection fails:** check `begetAi.apiUrl`, network access, and API-key permissions.
- **Model is not available:** synchronize models or verify the exact `code` value in `begetAi.models`.
- **No active model is selected:** set `begetAi.model` or select another model in the chat.
- **No code appears in the context:** focus a file in the editor and select text or leave the selection empty to include the full file.
- **Previous chat sessions are missing:** sessions are stored for the current workspace. Opening another workspace uses that workspace's separate session history.
- **A session was removed automatically:** the extension retains only the 50 most recently updated sessions.
- **Localization is not applied:** close and reopen the chat webview after changing the VS Code language/locale.
