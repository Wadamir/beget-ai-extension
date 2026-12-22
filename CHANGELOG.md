# Changelog

## Unreleased

- Protected `.git`, `.hg`, and `.svn` metadata from Agent reads and writes.
- Added path-scoped confirmation for protected configuration and executable files.
- Masked credentials in Git remote URLs returned to the AI provider.

## 2.0.0

- Added an autonomous **Agent** mode with workspace tools, approval controls, iteration budgets, and read-character limits.
- Added pending Agent edits with keep/revert actions for individual files or all changes.
- Added persistent workspace chat sessions with session switching, titles, and automatic cleanup.
- Added streamed answer and reasoning content, including support for reasoning tags and reasoning-effort settings.
- Added automatic request-cost estimation in RUB with input, cached-input, and output token pricing.
