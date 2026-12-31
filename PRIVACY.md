# Privacy Policy

Last updated: 2026-12-31

**AGY-Chrome-Extension** is a local-only open-source tool. It does not operate any developer-controlled servers, analytics, advertising, or telemetry endpoints, and it does not collect, sell, or transmit your personal data to the project maintainer.

## 1. Local-Only Architecture & Zero Telemetry

- All communication between the Chrome extension, the `agy-chrome` native messaging host, and your local MCP client stays strictly on your machine over OS-private IPC:
  - **Windows:** Named Pipe protected by a current-user SID DACL.
  - **macOS / Linux:** Unix Domain Socket inside a private `0700` directory with `0600` socket permissions and peer-UID verification.
- Zero TCP listening ports are opened and no remote debugging port (`--remote-debugging-port`) is required.
- No usage analytics, crash reporting, or tracking telemetry are sent by the extension or the Rust binary.

## 2. Data Processed Locally

Only when you or an MCP client you authorize invokes a tool on a controlled tab, the extension processes browser state **locally on your device**:

- **Tab metadata & page content:** URLs, titles, accessibility/DOM snapshots, page text, and screenshots from controlled tabs.
- **Diagnostics & telemetry (opt-in per tool call):** Redacted console logs, redacted network request/response metadata (and optional bodies), and recent download summaries (basename-only filenames; host filesystem paths are not exposed).
- **File uploads (explicit approval/roots):** Local files you explicitly choose to upload are staged temporarily inside an OS-private host staging directory, restricted to your configured `uploadAllowedRoots`, and cleared automatically after completion or expiry.

Where that data goes after returning over stdio to your chosen MCP client (such as Antigravity) is governed solely by your MCP client and its configured model provider.

## 3. Built-In Protections

- **Hard-blocked origins:** The extension's own origin and browser internal pages (`chrome://`, `chrome-extension://`, etc.) are permanently blocked from automation.
- **Human-only authority:** Autonomy modes (`strict`, `confirm_sensitive`, `autonomous`), domain allow/block lists, single-use approvals, and the Pause / Emergency Stop controls remain strictly under your control.
- **Redaction & credential stripping:** Common secrets/tokens are redacted from console, network, snapshot, and metadata outputs; `resumeCredential` values are stripped before responses reach MCP callers; URL/title metadata fields are bounded to 2,048 characters and validated against origin policy.
- **Local storage:** Extension settings, active lease metadata, and per-tab state are stored only in Chrome's local/session extension storage and the OS-private `agy-chrome` runtime directory on your machine.

## 4. Technical Details & Contact

For the full threat model and security invariants, see [docs/SECURITY.md](docs/SECURITY.md).

If you discover a privacy or security issue, please report it via [GitHub Issues](https://github.com/HoYin1600p/AGY-Chrome-Extension/issues/new/choose) (without pasting cookies, tokens, passwords, session handles, or private local paths).
