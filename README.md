# Beget AI Extension

**English** | [Русский](README_RU.md)

A VS Code extension that sends selected code or the contents of the active editor to the Beget AI gateway.

## Features

- Command in the editor context menu
- Keyboard shortcut: `Cmd+Alt+A` on macOS or `Ctrl+Alt+A` on Windows/Linux
- **Beget AI** output panel
- API key, endpoint, model, and token limit configuration through `.env`

## Installation

```bash
npm install
npm run compile
```

Open the project folder in VS Code and launch the extension in debug mode with **Run Extension** (`F5`).

## Configuration

Copy the template and provide the connection settings:

```bash
cp .env.example .env
```

Variables in `.env`:

- `BEGET_AI_API_KEY` - API access key
- `BEGET_AI_API_URL` - Chat completions endpoint URL
- `BEGET_AI_MODEL` - Model identifier
- `BEGET_AI_MAX_TOKENS` - Maximum number of tokens in the response

The `.env` file is excluded from Git by `.gitignore`.

## Usage

1. Open a code file.
2. Select a code fragment, or leave the selection empty to send the entire file.
3. Run **Beget AI: Ask About Selected Code** from the context menu or with the keyboard shortcut.
4. Enter your question.
5. The response appears in the **Beget AI** output panel.
