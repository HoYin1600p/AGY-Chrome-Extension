# Privacy Policy

Last updated: 2026-12-31

**AGY-Chrome-Extension** is a local-only open-source tool. It does not operate any developer-controlled servers, analytics, advertising, or telemetry endpoints, and it does not collect, sell, or transmit your personal data to the project maintainer.

## 1. Local-Only Architecture & Zero Telemetry

- All communication between the Chrome extension, the `agy-chrome` native messaging host, and your local MCP client stays strictly on your machine over OS-private IPC:
  - **Windows:** Named Pipe protected by a current-user SID DACL.
  - **macOS / Linux:** Unix Domain Socket inside a private `0700` directory with `0600` socket permissions and peer-UID verification.
- Zero TCP listening ports are opened and no remote debugging port (`--remote-debugging-port`) is required.
- No usage analytics, crash reporting, or tracking telemetry are sent by the extension or the Rust binary.

## 2. Data Observed, Buffered & Disclosed Locally

Browser state is processed **locally on your device** and returned over stdio only to your authorized MCP client:

- **Tab metadata & page content:** On tool invocation, the extension reads URLs, titles, accessibility/DOM snapshots, page text, and screenshots from controlled tabs. Calling `browser_tab_list` with `includeAll: true` also returns redacted, truncated URL and title metadata for uncontrolled tabs.
- **Diagnostics & telemetry:**
  - **Console & network:** Runtime console events may be buffered when the debugger `Runtime` domain is enabled (including during `browser_eval`), while `browser_console` additionally enables `Log` capture and `browser_network` enables network capture. Eligible events continue buffering asynchronously into local in-memory buffers while the debugger remains attached to that tab, subject to pause, human-control, and frame-policy checks. Response-body capture depends on extension settings, and returning bodies requires `includeBodies: true`.
  - **Downloads:** Download listeners are registered at service-worker startup to track profile-wide downloads locally (destination filenames are reduced to basenames and source URLs are separately redacted). `browser_downloads` does not require a tab lease and may include ambiguous or `profile_wide` summaries even when filtered by `tabId`.
- **File uploads:** The MCP client supplies source paths, which are staged into an OS-private host staging directory *before* extension-side approval checks. Paths must fall inside your configured `uploadAllowedRoots` (empty by default, so uploads are denied until you configure allowed roots). Approval is required in `strict` and `confirm_sensitive` modes, and **not** required in `autonomous` mode. Delivered staged copies are retained for a **300-second (5-minute) TTL** under normal operation, or released earlier on tab close or host shutdown.

Where data goes after returning over stdio to your chosen MCP client (such as Antigravity) is governed solely by your MCP client and its configured model provider.

## 3. Built-In Protections

- **Hard-blocked origins:** The extension's own origin and browser internal pages (`chrome://`, `chrome-extension://`, etc.) are permanently blocked from automation.
- **Human-only authority:** Autonomy modes (`strict`, `confirm_sensitive`, `autonomous`), domain allow/block lists, single-use approvals, and the Pause / Emergency Stop controls remain strictly under your control.
- **Redaction, credential stripping & bounds:** Common secrets/tokens are redacted from console, network, snapshot, and metadata outputs; `resumeCredential` values are stripped before responses reach MCP callers; bounded tab, action-delta, and inline-snapshot URL/title metadata fields are truncated to 2,048 characters (separate from redacted diagnostic and download URLs). Post-action deltas, `browser_navigate`, `browser_wait`, and `browser_tab_open(includeSnapshot: true)` validate URLs against origin policy (`browser_tab_list` redacts and truncates metadata without per-tab origin-policy filtering).
- **Local storage:** Extension settings, active lease metadata, and per-tab state are stored only in Chrome's local/session extension storage and the OS-private `agy-chrome` runtime directory on your machine.

## 4. Technical Details & Contact

For the full threat model and security invariants, see [docs/SECURITY.md](docs/SECURITY.md).

If you discover a privacy or security issue, please report it via [GitHub Issues](https://github.com/HoYin1600p/AGY-Chrome-Extension/issues/new/choose) (without pasting cookies, tokens, passwords, session handles, or private local paths).
