# Beget AI Extension

**English** | [Русский](README_RU.md)

A VS Code extension for working with the Beget AI OpenAI-compatible gateway directly from the editor.

## Features

- Side chat panel in the VS Code Activity Bar
- Code and file context inclusion
- Model selection in the chat and through VS Code Settings
- Secure API-key storage in VS Code `SecretStorage`
- **Explain with Beget AI** command in the editor context menu
- **Fix with Beget** command for replacing selected code
- **Beget AI: Test Connection** command
- Response token usage in the Output channel
- Configurable font, chat width, endpoint, model, token limit, and timeout

## Installation

Install dependencies:

```bash
npm install
npm run compile
```

For a debug session, open the project folder in VS Code and press `F5`. The launch configuration automatically runs the compile task.

To build an installable package:

```bash
npm run package
```

Then open VS Code Extensions, choose **Install from VSIX...**, and select `beget-ai-extension-0.1.2.vsix`.

## Configuration

Configure settings under **Settings → Extensions → Beget AI**:

- `begetAi.apiUrl`
- `begetAi.model`
- `begetAi.models`
- `begetAi.maxTokens`
- `begetAi.timeoutSeconds`
- `begetAi.chatFontSize`
- `begetAi.chatFontFamily`
- `begetAi.chatWidth`

The API key is stored securely by running **Beget AI: Set API Key** from the Command Palette.

For local development, copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

Supported local fallback variables:

- `BEGET_AI_API_KEY`
- `BEGET_AI_API_URL`
- `BEGET_AI_MODEL`
- `BEGET_AI_MAX_TOKENS`
- `BEGET_AI_TIMEOUT_SECONDS`

The `.env` file is excluded from Git.

## Usage

1. Open the Beget AI view from the Activity Bar or run **Beget AI: Open Chat**.
2. Choose a model.
3. Enter a question in the chat composer.
4. Enable **Selected code** to include the active editor selection or file.
5. Send the request with the button or `Enter`.
6. Use **Insert** to place an assistant answer into the active editor.

In the editor context menu:

- **Объяснить с Beget AI** asks a question about selected code.
- **Fix with Beget** proposes a replacement for selected code.

Use **Beget AI: Test Connection** to verify authorization and API connectivity.

## Commands

- `beget-ai.openChat`
- `beget-ai.askCode`
- `beget-ai.fixCode`
- `beget-ai.setApiKey`
- `beget-ai.testConnection`
- `beget-ai.selectModel`

The keyboard shortcut `Cmd+Alt+A` on macOS or `Ctrl+Alt+A` on Windows/Linux opens the Ask command.

## Project structure

```text
media/chat/
  chat.html
  chat.css
  chat.js
src/
  extension.ts
  config/
    settings.ts
    env.ts
  services/
    begetAi.ts
  commands/
    index.ts
    askCode.ts
    fixCode.ts
    system.ts
  ui/
    output.ts
    chat/
      chatView.ts
      chatHtmlBuilder.ts
```

## Development

```bash
npm run watch
npm run format
npm run format:check
npm run compile
npm run package
```
