---
name: Bug report
about: Report a bug, unexpected error, compatibility issue, or regression (humans & agents)
title: "[Bug]: "
labels: bug
assignees: ""
---

## Summary
A clear, concise description of what happened and what you expected.

## Environment
- `agy-chrome --version`:
- Extension version (`browser_status` → `extensionVersion`):
- OS & architecture (e.g. Windows x64, macOS arm64, Linux x64):
- Browser name & version (e.g. Chrome 138, Brave, Edge, Chrome for Testing):

## MCP Call & Error Details
- Tool name (e.g. `browser_click`, `browser_tab_open`):
- Sanitized parameters (omit session handles, credentials, and private paths):
- Observed `error.code` / `outcome` / `snapshotSkippedReason` (if any):

## Reproduction Steps
1.
2.
3.

## `agy-chrome doctor --json` (Sanitized)
```json
// Paste sanitized output here if relevant (redact private usernames/paths)
```

## Privacy Check
- [ ] Removed cookies, tokens, passwords, session handles, `resumeCredential` values, and private local paths.
