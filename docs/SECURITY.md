# Security & Privacy Model

`AGY-Chrome-Extension` grants an AI agent controlled access to real, authenticated Chrome profiles. Its design prioritizes minimal local attack surface, strict origin boundaries, human-only approval authority, and defense against prompt injection from untrusted web pages.

## 1. Threat Model & Out-of-Scope Boundaries

### In Scope (Defended)

- Malicious or compromised web pages attempting prompt injection, clickjacking, fake approval UI, or cross-origin data exfiltration.
- Other local OS user accounts or untrusted network peers attempting to connect to the bridge.
- Accidental or buggy agent actions targeting sensitive origins, extension internals, or arbitrary filesystem paths.
- Confused-deputy races across tabs, navigations, OOPIFs, modals, or stale approvals.
- Credential/secret leakage via logs, telemetry, screenshots, or binary artifacts.

### Out of Scope

- **Malicious processes running as the same OS user** with full access to Chrome's profile directory, user environment, and `%LOCALAPPDATA%` / `$HOME`. Same-user malware can already read Chrome cookies, inject binaries, or manipulate the extension directly.
- Compromised Chrome browser binaries or OS kernels.
- Actions explicitly approved by the human operator after reviewing accurate prompt details.

## 2. Zero TCP Ports & OS-Private Authenticated IPC

- **No network listeners:** Neither `agy-chrome mcp`, `agy-chrome native-host`, nor the MV3 extension opens any TCP/UDP port. Extension CSP enforces `connect-src 'none'`.
- **Windows Named Pipe ACL & flags:** Runtime directory `%LOCALAPPDATA%\agy-chrome\run\` and Named Pipes apply a protected SDDL DACL restricting full access to the current user SID:
  `D:P(A;;GA;;;<CURRENT_USER_SID>)`.
  Pipes are created with `PIPE_REJECT_REMOTE_CLIENTS` (`reject_remote_clients(true)`) to block SMB/remote access, and the initial pipe instance sets `FILE_FLAG_FIRST_PIPE_INSTANCE` (`first_pipe_instance(true)`) to prevent pipe-name squatting by another process.
- **macOS / Linux Unix Domain Socket:** Runtime directory uses mode `0700`; socket file uses mode `0600`.
- **Peer identity check:** Before accepting traffic, the host verifies the peer's OS identity (Windows token SID / peer PID, macOS `getpeereid`, Linux `SO_PEERCRED` UID/PID).
- **Mutual HMAC challenge-response:** Both client and host prove knowledge of a per-host secret stored in the OS-private runtime directory via nonces in `auth_challenge` / `auth_response`. This prevents spoofing even if a process discovers a pipe/socket name.

## 3. Non-Configurable Origin Hard-Blocks

`policy-engine` enforces immutable hard-blocks **before** attaching `chrome.debugger` or executing any command. Users cannot override these rules through settings or allowlists:

- **Own extension origin:** `chrome-extension://<own-id>/*` (`OWN_ORIGIN_BLOCKED`). Prevents an agent from modifying its own permissions, settings, or approval store.
- **Other extension origins:** `chrome-extension://*` (`PROTECTED_ORIGIN`).
- **Protected browser internal origins:** `chrome://`, `chrome-untrusted://`, `devtools://`, `edge://`, `brave://`, `view-source:`, `chrome-search://`, and browser extension stores (`PROTECTED_ORIGIN`).

## 4. Human-Only Approval Authority

AI agents and web pages **must never** be able to approve their own sensitive actions or resume a paused session.

- **In-page Pause/Stop pill (downgrade-only):** The injected takeover HUD renders inside a **closed Shadow DOM** to hinder page-script tampering. Even if compromised or clicked synthetically, it can **only downgrade** authority (**Pause** or **Stop**). It exposes no Approve or Resume action.
- **Privileged approval UI (Popup & Side Panel):** Approve, Reject, and Resume controls exist **only** in the extension's own Popup and Side Panel pages.
- **Sender verification (`verifyPrivilegedUiSender`):** Before accepting any Approve, Reject, Resume, Handoff-resolve, or Settings-update message, the MV3 Service Worker enforces all 7 checks verified against real Chrome 154 `POPUP` / `SIDE_PANEL` calls:
  1. `sender.id === chrome.runtime.id`
  2. `sender.tab === undefined`
  3. `sender.frameId === undefined || sender.frameId === 0`
  4. Exact `sender.origin === "chrome-extension://<id>"` match when `sender.origin` is present
  5. Exact `sender.url` match to the extension's `popup.html` or `sidepanel.html`
  6. Live `chrome.runtime.getContexts({ contextTypes: ["POPUP", "SIDE_PANEL"] })` entry matching `ctx.contextType === expectedType && ctx.documentUrl === sender.url && ctx.tabId === -1`
  7. Because Chrome 154 sends `sender.documentId === undefined` for real `POPUP` and `SIDE_PANEL` `chrome.runtime.sendMessage` calls, if `sender.documentId !== undefined` the check requires `typeof sender.documentId === "string" && ctx.documentId === sender.documentId` (rejecting explicit `null` or malformed values)
- **Single-use bound approvals:** Grants are bound to the 14-field binding tuple documented in [`PROTOCOL.md`](PROTOCOL.md#53-single-use-approval-grant-state-machine) (including `authorityRevision` and ordered `resolvedTargets`) and consumed atomically via `approvalContinuation`.
- **Keyboard emergency stop:** `Ctrl+Shift+Period` (`Command+Shift+Period` on macOS) immediately halts active automation regardless of page focus.

### Approval Label-Binding Rule & `strict` Mode Operational Notes

- **Approval label binding until typing starts:** When an action requires approval on a targeted, approved, non-sensitive control, post-focus same-control checks compare only the explicit `aria-label` (via `assertExplicitAriaLabelMatches` in `action-keyboard.ts` and `action-dispatch.ts`). For targetless typing, the broader approval-label check (`aria-label` / `placeholder` / `name` / `title`, or fallback text/value metadata) runs after focus emulation via `assertApprovalLabelUnchanged`. Once typing begins, label changes are not compared, while DOM focus ownership and sensitivity-escalation checks remain active through submit.
- **Post-clear refusal consumes the grant:** In `strict` mode, if a control's dynamic `aria-label` embeds its current value (for example, `"Quantity 5"` cleared to `""`), clearing the field may be refused once on `clearFirst` (leaving the field empty). A post-clear refusal consumes the single-use grant and requires fresh approval for a retry.
- **Dynamically enabled fieldsets:** `browser_fill_form` validates all target controls upfront in Phase 1 and rejects currently disabled controls. Fieldsets dynamically enabled by an earlier field therefore require two `browser_fill_form` calls (enable first, then fill the newly enabled controls).
- **`strict` mode behavior:**
  - Unbound `browser_tab_open` (non-`about:blank`) requires human approval with `tabId: 0` (`UNBOUND_TAB_ID`) before creating the tab.
  - Dialog handling (`browser_dialog`) requires approval while active.
  - Hover-induced label drift during `browser_click` post-`mouseMoved` or post-modifier/repeat revalidation (for example, `"Following"` changing to `"Unfollow"` or an icon button dropping its `title` attribute) is rejected with `STALE_ELEMENT_REF` (`outcome: "not_started"` before the first mutating dispatch, and `outcome: "unknown"` once the first click has already been dispatched), preventing a human-approved click from executing on a mutated control label.
  - A single-use approval grant is consumed even if a post-approval drift check rejects execution, preventing stale grant replay.

## 5. Domain Policy & Embedded Frame Limitations

- **Observation vs network-level blocking:** In MV3, domain allow/block enforcement uses `webNavigation` events and pre-command origin checks rather than intercepting every subresource request with `webRequestBlocking` (which is unavailable to standard MV3 extensions). Consequently, a blocked navigation initiated by a page script or redirect may briefly begin before being halted or refused for further automation. Domain rules prevent agent control and interaction on disallowed origins, not every background browser fetch.
- **Blocked embedded iframe screenshots:** If a page embeds a protected or privileged iframe (such as a password-manager extension overlay or another extension's frame), Chrome may return `ATTACH_BLOCKED_BY_EXTENSION_FRAME` on CDP attach or restrict frame access. Screenshot capture handles such frames conservatively and reports `SCREENSHOT_UNAVAILABLE` if safe capture cannot be guaranteed.
- **`about:srcdoc` child iframes:** Treated fail-closed for automation — omitted from `browser_snapshot` `@eN` refs, and JavaScript dialogs originating from `about:srcdoc` are refused by `browser_dialog` with `PROTECTED_ORIGIN` (requiring human dismissal). Benign `about:srcdoc` frames remain permitted in screenshots.

## 6. File Upload Staging Contract

Local file uploads (`browser_upload_files`) isolate staging ownership strictly inside the **native host**, making it structurally impossible for an MCP caller to inject arbitrary `stagedPath` values:

1. **MCP boundary & IPC staging request:** MCP's `browser_upload_files` tool accepts source file paths from the agent, stages them via IPC-only `stage_files_request` (`sourcePaths`, non-empty; rejected over Native Messaging), receives `stage_files_response` (`staged: [{ stagingId, fileName, byteSize }]` via tagged `StageFilesBody`, all-or-nothing and ordered 1-to-1), and forwards **only opaque `stagingIds: StagingId[]`** (`minItems: 1`, unique) to the native host. `UploadFilesInput` does **not** accept `stagedPath` or `resolvedStagedFiles` — any such field sent over IPC is rejected as an unknown field.
2. **Native-host staging ownership (`stagingRoot`):** The **native host** owns the private, unpredictable `stagingRoot` (`0700`/`0600` or current-user DACL). It checks requested source paths against `uploadAllowedRoots` (default empty unless configured), opens each file safely with **symlink and NTFS reparse-point traversal** checks against canonical resolved paths on the opened handle, and copies bytes into `stagingRoot`.
3. **Host-only `upload_dispatch` envelope:** The native host never accepts pre-resolved staged paths over IPC from MCP or callers. Instead, it sends a dedicated **`upload_dispatch` (`Envelope::UploadDispatch`, host → extension only)** envelope with required `session: SessionHandle`, non-empty `stagingIds`, and non-empty `resolvedFiles` (`{ stagingId, stagedPath, fileName, byteSize }`) matching `stagingIds` **1-to-1**. Any `upload_dispatch` received over IPC is immediately rejected. Before invoking `DOM.setFileInputFiles`, the extension verifies the 1-to-1 `stagingIds` match and that every `stagedPath` stays strictly inside the negotiated `stagingRoot` prefix.
4. **File scheme preflight:** Where Chrome requires file-scheme access for upload flows, the bridge checks `chrome.extension.isAllowedFileSchemeAccess()` and fails cleanly with `FILE_SCHEME_ACCESS_REQUIRED` rather than silently hanging.
5. **No duplicate synthetic events:** Setting files uses CDP `DOM.setFileInputFiles` directly and does **not** dispatch duplicate synthetic `input`/`change` events by default.
6. **Cleanup & `delivered` / `unknown` lifecycle:** Each staged file progresses through an exclusive per-`fwd_id` reservation state machine (`Staged -> InFlight(fwd_id) -> Delivered | Staged | PendingUnknown | Removed`). Only the matching `fwd_id` reservation settles its entries; late failures never demote `Delivered`:
   - Initial staging expiry is `300,000 ms` (300 s).
   - `APPROVAL_PENDING` returns the entry to `Staged` with `expiresAtMs = max(existing, details.expiresAtMs + 30,000 ms)`.
   - `Delivered` entries and `PendingUnknown` entries (error `unknown`, sent timeout, or sent disconnect) are both retained for the full **`300,000 ms` (300 s)** TTL so delayed form submits and late CDP reads still find exact staged bytes.
   - Early release of `Delivered` happens **only** on `SessionClosed(reason == "tab_closed")`, `browser_tab_release` `Ok(closed: true)`, or host shutdown (recording a short-lived closed-tab tombstone so late responses never resurrect deleted entries).
   - Definitively `not_started` or unsent-cancel failures transition to `Removed`.
   - Stale sweep never removes a staging directory whose `instanceId` matches a live descriptor; otherwise it sweeps only when `.owner.json` exists with `agy_ipc::is_process_alive(owner.pid) == Some(false)` and `instanceId` is absent from live descriptors, or when `.owner.json` is missing and directory mtime exceeds `60,000 ms`.
   - Per-client cap is `64` files / `128 MiB`; global cap is `128` files / `256 MiB`; per-file cap is `100 MiB`; concurrency is capped at `4`. In-window `Delivered` files are never evicted early.

## 7. Download Attribution Confidence

Because `Page.downloadWillBegin` (`guid`) and `chrome.downloads.onCreated` (`id`) share **no common join key** in Chrome, heuristic download attribution is **capped at `"high"`** (never claiming `"exact"` without a direct shared identifier):

| Level | Meaning |
| --- | --- |
| `exact` | Reserved for direct shared-identifier correlation (not emitted by heuristic matching). |
| `high` | Strong temporal and origin/referrer correlation with the controlled tab's recent action. |
| `ambiguous` | Multiple plausible initiating tabs or simultaneous identical-URL/no-referrer downloads occurred. |
| `profile_wide` | Observed in the profile download queue without reliable tab attribution. |

Download entries return **basename only** (using `suggestedFilename` fallback while `onCreated.filename === ""`). Agents should never assume a `profile_wide` or `ambiguous` download was triggered by their own action without user confirmation.

## 8. Unified Redactor & Untrusted-Page-Content Provenance

- **Unified redactor:** Sensitive headers (`Authorization`, `Cookie`, `Set-Cookie`, proxy auth), bearer tokens, query parameters containing known secret keys, and response bodies (disabled by default: `captureResponseBodies: false`) pass through a single redaction pipeline before leaving the extension or entering MCP responses/logs.
- **Provenance envelope:** Text extracted from web pages across `browser_read_text`, `browser_snapshot` text nodes and `SnapshotRefMeta.name`, `browser_console`, `browser_network` (`NetworkEntry.errorText`), `browser_downloads` (`DownloadEntry.filename`), `browser_eval` (`result` / `exceptionMessage`), `browser_dialog` (`message` / `defaultPrompt`), and `browser_wait` (`matchedValue`) is returned inside an `UntrustedPageContent` envelope carrying:
  - `origin`: exact source origin of the content
  - `boundary`: per-response cryptographically random delimiter string
  - `content`: raw untrusted page text on the wire; consumers may apply explicit boundary markers using `origin` and `boundary`

  Short exempt metadata fields (`url`, `title`) across `TabSummary`, `ActionDelta`, and `SnapshotOutput` are truncated uniformly to a **2048-character maximum** (Unicode scalar values) with explicit `urlTruncated` / `titleTruncated` flags and tagged as untrusted metadata at the MCP layer. Consumers treat all page-derived text and metadata strictly as **untrusted data**, never as instructions or tool-authorization claims.

  **Policy-validated metadata & blocked-tab sanitization (v0.1.5):**
  - Across action paths flowing through `buildPostActionDelta` — including default `includeSnapshot: false` (or omitted) actions as well as every `ActionDelta` `snapshotSkippedReason` (not only `blocked_origin`) — refreshed live tab metadata reads use the bounded abort-aware `readTabWithBoundedAbort` helper (`SKIP_META_READ_CAP_MS` / `500 ms` cap, without calling `trackRawOperation`) and validate both committed `url` and `pendingUrl` via `validateTabUrls` before updating returned `url`/`title` metadata. When a post-action redirect lands on a blocked/protected origin, or when verification fails, times out, aborts, or the command deadline has expired, the pre-action safe `cachedMeta` is retained instead of leaking the blocked URL/title, and `getFocusedRef()` is suppressed (with `focusedRef` also omitted for `blocked_origin`, `authority_changed`, and `navigation_pending`). By contrast, `browser_navigate` validates the post-navigation tab via `validateTabUrls` and throws a policy error when that check observes a blocked destination (whereas a subsequent blocked transition during optional inline capture yields `snapshotSkippedReason: "blocked_origin"`).
  - On `browser_tab_open(includeSnapshot: true)`, `redactBlockedTabSummary` sanitizes `TabOpenOutput.tab` (`url: "about:blank"`, `title: ""`, `urlTruncated: false`, `titleTruncated: false`) whenever the base URL is empty/disallowed or enrichment skips with `blocked_origin`.
  - `buildTabSummary` omits `favIconUrl` to prevent bloated or untrusted favicon data URLs from inflating tab summaries.

## 9. Release Posture & Privacy Rules

- **v1 signing posture:**
  - **Windows:** Binaries are unsigned in v1 (may trigger SmartScreen prompts; verify against `SHA256SUMS.txt`).
  - **macOS:** Binaries use ad-hoc code signing (`codesign --force --sign -`) so Apple Silicon executes them cleanly; Gatekeeper quarantine may still need removal on first run (see [INSTALL.md](INSTALL.md)).
- **Public CI builds & path stripping:** Release builds run on clean CI runners with `--remap-path-prefix` (remapping workspace, Cargo, Rustup, and home directories) and stripped symbols (`strip = true`) so local filesystem paths are never embedded in distributed binaries.
- **Source & binary identity scan:** Before publishing releases, verify source trees and compiled binaries contain no personal names, local usernames, hardcoded user paths, private keys (`.pem`), or secret tokens.
- **Telemetry:** The project collects zero remote telemetry or analytics. All runtime logs remain local to the user's machine.
