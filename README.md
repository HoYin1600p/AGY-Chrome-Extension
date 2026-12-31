# AGY-Chrome-Extension

Control your real, logged-in Google Chrome (and Chromium-family) profiles from Antigravity **without** `--remote-debugging-port` or `chrome://inspect/#remote-debugging`, backed by a single cross-platform Rust binary and a modular Manifest V3 TypeScript extension.

## Highlights

- **Zero TCP Ports:** Uses OS-private local IPC only (Windows Named Pipe with protected current-user SID DACL; macOS/Linux Unix Domain Sockets with `0700`/`0600` permissions and peer UID checks) plus mutual HMAC challenge-response authentication.
- **Native Messaging Bridge:** Chrome spawns `agy-chrome` directly (no wrapper scripts) and owns its lifecycle per profile, enabling clean multi-profile discovery and zero orphaned daemons.
- **Hybrid On-Demand CDP Engine:** Lightweight content scripts for passive reads and the closed Shadow-DOM takeover HUD; on-demand `chrome.debugger` (CDP 1.3) for `isTrusted: true` input, flattened OOPIF iframes, Shadow DOM piercing, stable `@eN` accessibility snapshots, `OffscreenCanvas` Set-of-Mark annotations, file uploads, dialogs, and console/network/download telemetry.
- **Human-Only Authority & Safety Guardrails:** Non-configurable hard-block on the extension's own origin and browser internal pages, single-use approvals bound to document/origin/params, closed Shadow-DOM Pause/Stop pill (can only downgrade authority), and Popup/Side Panel UI for Resume, Approve, and settings.
- **Cross-Platform:** CI release archives cover **Windows, macOS, and Linux (`x64` & `arm64`)**; live Chrome for Testing 154 E2E (**44/44**) is verified on **Windows x64** (Checks 45–47 syntax-verified pending live CfT run; macOS/Linux live runtime testing is follow-up/community verification).
- **23 Orthogonal MCP Tools:** Official `rmcp` stdio MCP server packaged as an Antigravity plugin (`agy-chrome-control`).

## Quickstart

1. **Load the unpacked extension & register its pinned ID:** Extract `agy-chrome-extension-0.1.5-unpacked.zip` (or `extension/dist/`), open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and confirm the pinned v0.1.5 unpacked Extension ID **`pjblccmdlblnnnffhjndmfibbllafhel`** (local unpinned dev builds via `--allow-unpinned` produce a folder-dependent ID instead).
2. **Install the binary & register the native host:** Extract the `agy-chrome` binary into its versioned directory (see [INSTALL.md](docs/INSTALL.md)), then run:
   ```sh
   agy-chrome install --extension-id <32-char-id>
   ```
3. **Install the Antigravity plugin:** Ensure `agy-chrome` is on `PATH` (or set `command` in `mcp_config.json` to the versioned binary path), copy `plugins/agy-chrome-control/` into `~/.gemini/config/plugins/agy-chrome-control/` (Windows: `%USERPROFILE%\.gemini\config\plugins\agy-chrome-control\`), and verify with `agy-chrome doctor` and `browser_status`.

## MCP Tools (23)

| Group | Tools |
| --- | --- |
| **Session & Tabs (5)** | `browser_status`, `browser_tab_list`, `browser_tab_open`, `browser_tab_claim`, `browser_tab_release` |
| **Inspect & Navigate (4)** | `browser_snapshot`, `browser_read_text`, `browser_screenshot`, `browser_navigate` |
| **Interact & Forms (6)** | `browser_click`, `browser_type`, `browser_press_key`, `browser_fill_form`, `browser_pointer`, `browser_scroll` |
| **Dialogs & Wait (2)** | `browser_dialog`, `browser_wait` |
| **Telemetry & Downloads (3)** | `browser_console`, `browser_network`, `browser_downloads` |
| **Eval, Uploads & Handoff (3)** | `browser_eval`, `browser_upload_files`, `browser_request_human` |

See [Architecture](docs/ARCHITECTURE.md#5-mcp-tool-surface-23-orthogonal-tools) for full per-tool descriptions and the [plugin README](plugins/agy-chrome-control/README.md) for usage tips.

## Architecture & Docs

- [Architecture](docs/ARCHITECTURE.md)
- [Wire Protocol & State Machines](docs/PROTOCOL.md)
- [Security & Privacy Model](docs/SECURITY.md)
- [Installation Guide](docs/INSTALL.md)
- [Antigravity Plugin (`agy-chrome-control`)](plugins/agy-chrome-control/README.md)

## Status

**v0.1.5 — Feature Complete:** Release binaries are CI-built for **Windows, macOS, and Linux (`x64` & `arm64`)** alongside the Manifest V3 TypeScript extension (pinned unpacked ID `pjblccmdlblnnnffhjndmfibbllafhel`), the `agy-chrome-control` Antigravity plugin bundle, and 23 MCP tools over OS-private authenticated IPC. Live Chrome for Testing 154 E2E (**44/44**) is verified on **Windows x64** (Checks 45–47 syntax-verified pending live CfT run); macOS and Linux live runtime testing is follow-up/community verification.

## Feedback, Issue Reports & Pull Requests

Bug reports, compatibility notes (especially macOS, Linux, and Chromium-family browsers), snapshot/performance suggestions, and pull requests are welcome — from both users and their agents.

- **Report a bug or suggest an improvement:** [Open an issue](https://github.com/HoYin1600p/AGY-Chrome-Extension/issues/new/choose)
- **Contribute a fix or enhancement:** [Open a pull request](https://github.com/HoYin1600p/AGY-Chrome-Extension/pulls)

### What to Include in an Issue (Humans & Agents)

- `agy-chrome --version` and loaded extension version (`browser_status.profiles[].extensionVersion`)
- OS / architecture and browser name + version (e.g. Chrome, Brave, Edge, Chromium, Chrome for Testing)
- Sanitized `agy-chrome doctor --json` output (for connection, install, or Native Messaging issues)
- Exact MCP tool name, sanitized parameters, and observed `error.code`, `outcome`, or `snapshotSkippedReason`
- Minimal reproduction steps — and for snapshot pruning or budget suggestions, anonymized AX/DOM structure and before/after byte or node counts
- **Privacy reminder:** Never paste cookies, tokens, passwords, session handles, `resumeCredential` values, or private local file paths/names into issues or PRs.

### Opening a Pull Request

Keep changes focused, preserve the invariants in [SECURITY.md](docs/SECURITY.md) (human-only authority, zero TCP ports, URL-policy validation, and the 23-tool MCP surface unless agreed in an issue), and run the local checks before opening a PR:

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm run codegen:check
npm run ext:typecheck
npm run ext:lint
npm run ext:test
npm run verify:contracts
npm run verify:plugin
```

## License

MIT — see [LICENSE](LICENSE).

[![M8ven Score](https://m8ven.ai/badge/mcp/hoyin1600p-agy-chrome-extension-q4mshf?v=6b3657da92d5a1c5dfaff69a885d5be7330ca1edca8c88dd8d962104)](https://m8ven.ai/mcp/hoyin1600p-agy-chrome-extension-q4mshf?s=readme)
