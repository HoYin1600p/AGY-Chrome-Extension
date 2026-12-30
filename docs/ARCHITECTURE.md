# Architecture Overview

`AGY-Chrome-Extension` bridges Antigravity to real, logged-in Google Chrome (and Chromium-family) profiles **without** `--remote-debugging-port` or `chrome://inspect/#remote-debugging`. It pairs a single cross-platform Rust binary (`agy-chrome`) with a modular Manifest V3 TypeScript extension.

## 1. End-to-End v3 Architecture

All control traffic stays local to the current OS user over OS-private IPC and Chrome Native Messaging. **No TCP or UDP ports are opened.**

```mermaid
flowchart TB
    AGY["Antigravity (MCP Client)"]
    MCP["agy-chrome mcp (rmcp 3.17.1, stdio)"]
    IPC["OS-Private IPC (Named Pipe / Unix Domain Socket)"]

    subgraph P1["Chrome Profile A"]
        NH1["agy-chrome native-host (Profile A)"]
        SW1["MV3 Service Worker (Command Router & CDP)"]
        CS1["Content Script (Closed Shadow-DOM Pill & Passive Read)"]
        UI1["Side Panel / Popup (Human Approval & Settings)"]
    end

    subgraph P2["Chrome Profile B"]
        NH2["agy-chrome native-host (Profile B)"]
        SW2["MV3 Service Worker"]
    end

    AGY -->|"MCP JSON-RPC (stdio)"| MCP
    MCP -->|"4B LE length-prefixed JSON + mutual HMAC"| IPC
    IPC --> NH1
    IPC --> NH2
    NH1 <-->|"Chrome Native Messaging (stdin/stdout)"| SW1
    NH2 <-->|"Chrome Native Messaging (stdin/stdout)"| SW2
    SW1 <-->|"Isolated-world messaging"| CS1
    SW1 <-->|"chrome.runtime (Chrome 154 getContexts verified)"| UI1
```

### Process Lifecycle

- **MCP Server (`agy-chrome mcp`):** Launched on demand by Antigravity over stdio using `rmcp` 3.17.1. Discovers active profile endpoints from the user-private runtime directory, performs mutual HMAC challenge-response authentication, routes commands to the selected profile, requests local file upload staging through the native host (never passing staged paths to the extension), and enforces MCP output byte budgets.
- **Native Host (`agy-chrome native-host`):** Spawned directly by Chrome via Native Messaging (no shell wrappers). One instance runs per Chrome profile; Chrome owns its lifetime so there are zero orphaned background daemons. Exposes a single OS-private IPC endpoint per host generation and bridges frames between IPC clients and the MV3 Service Worker.
- **MV3 Extension:** Owns tab state, policy evaluation, human approval state, content-script reads, and on-demand `chrome.debugger` (CDP 1.3) attachments.
- **CLI & Installer (`agy-chrome install` / `doctor` / `uninstall`):** Installs versioned binaries, writes Native Messaging host manifests for supported browsers, verifies environment health, and manages cleanup.

## 2. Acyclic Rust Crate DAG

Dependencies flow strictly downward. Cycles are disallowed and enforced by Cargo workspace boundaries.

```mermaid
flowchart TD
    BIN["agy-chrome (CLI binary: mcp / native-host / install / doctor)"]
    MCP["agy-mcp (rmcp 3.17.1 stdio server)"]
    NH["agy-native-host (Native Messaging bridge & IPC server)"]
    INST["agy-install (browser detection, manifests, doctor)"]
    IPC["agy-ipc (Named Pipe / UDS, DACL/0700, mutual HMAC)"]
    PROTO["agy-protocol (wire types, limits, errors, framing)"]
    SCHEMAGEN["feature: schema-gen (schemars 1.2.3 + agy-schema-gen bin)"]

    BIN --> MCP
    BIN --> NH
    BIN --> INST
    BIN --> IPC
    BIN --> PROTO
    MCP --> IPC
    NH --> IPC
    INST --> IPC
    MCP --> PROTO
    NH --> PROTO
    INST --> PROTO
    IPC --> PROTO
    SCHEMAGEN -.->|"optional feature only"| PROTO
```

### `schema-gen` Feature Isolation

- Production builds compile `agy-protocol` **without** the `schema-gen` feature (`default = []`), keeping `agy-protocol`'s `schemars` derives and `agy-schema-gen` binary isolated from the protocol crate's default build.
- Note that `rmcp`'s `server` feature independently enables `schemars` in `Cargo.lock`, so `schema-gen` isolates `agy-protocol` derives rather than removing `schemars` from the entire `agy-chrome` binary.
- JSON Schema generation enables `cargo run -p agy-protocol --features schema-gen --bin agy-schema-gen -- --out-dir protocol/schema`, deriving Draft 2020-12 schemas via `#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]`.

## 3. Acyclic Extension Module DAG

The MV3 Service Worker enforces a strict directed acyclic module graph. High-level orchestration delegates downward; security policy and human handoff remain isolated from execution and CDP transport.

```mermaid
flowchart TD
    ROUTER["m1-handlers / command-router"]
    SESS["session-manager (leases, fencing, SW reconciliation)"]
    POLICY["min-policy / policy-engine (origin hard-block & domain rules)"]
    APPROVAL["approval-store (single-use grants & continuations, M4)"]
    HANDOFF["human-handoff (Pause/Stop pill & Side Panel UI, M4)"]
    PORTS["m3-ports (shared M3 interface contracts)"]
    TARGET["target-resolver (frames, OOPIFs, @eN refs)"]
    ACT_TARGET["action-target (leaf hit-test, scroll, focus, form)"]
    ATTACH["attachment-coordinator (physical/logical attach readiness)"]
    DIALOG["dialog-coordinator (control lane, redacted events, gen fence)"]
    LIFE["lifecycle-tracker (load & network_idle tracking)"]
    SCHED["tab-scheduler (two-lane queue & executing -> draining -> idle)"]
    WAIT["wait-handlers (cancellable observer outside normal lane)"]
    EXEC["action-executor (facade for 6 trusted actions)"]
    PTR["action-pointer (click, hover, move, drag)"]
    KBD["action-keyboard (type, press_key, clearFirst)"]
    FORM["action-form (text, select, checkbox, radio, submit)"]
    SCR["action-scroll (viewport/container wheel & readback)"]
    DISPATCH["action-dispatch (validation, held inputs, dialog witness)"]
    DELTA["action-delta (metadata-capped secret-free ActionDelta)"]
    KEYS["key-definitions (W3C key/code/vk mapping & modifiers)"]
    CDP["debugger-transport (CdpPort over chrome.debugger)"]

    ROUTER --> SESS
    ROUTER --> POLICY
    ROUTER --> APPROVAL
    ROUTER --> HANDOFF
    ROUTER --> TARGET
    ROUTER --> ATTACH
    ROUTER --> DIALOG
    ROUTER --> SCHED
    ROUTER --> EXEC
    ROUTER --> WAIT
    EXEC --> PTR
    EXEC --> KBD
    EXEC --> FORM
    EXEC --> SCR
    PTR --> DISPATCH
    KBD --> DISPATCH
    FORM --> DISPATCH
    SCR --> DISPATCH
    FORM --> PTR
    FORM --> KBD
    DISPATCH --> DELTA
    DISPATCH --> KEYS
    DISPATCH --> ACT_TARGET
    DISPATCH --> SCHED
    WAIT --> ACT_TARGET
    WAIT --> LIFE
    WAIT --> DIALOG
    WAIT --> ATTACH
    ACT_TARGET --> TARGET
    SCHED --> ATTACH
    SCHED --> DIALOG
    SCHED --> LIFE
    ATTACH --> CDP
    DIALOG --> CDP
    LIFE --> CDP
    DISPATCH --> PORTS
    SCHED --> PORTS
```

> **Invariant:** `policy-engine` / `min-policy` and `human-handoff` **never** import `action-executor`, `tab-scheduler`, or `debugger-transport` (`CdpPort`). Policy decisions and human-authority UI cannot directly issue CDP commands or execute page actions.

### Extension Build Constraints

- `minimum_chrome_version: "125"` (target compatibility floor; live E2E verification runs on Chrome for Testing **154**).
- Strict MV3 CSP: `script-src 'self'; object-src 'none'; connect-src 'none';`
- Permissions: `nativeMessaging`, `debugger`, `tabs`, `tabGroups`, `scripting`, `webNavigation`, `storage`, `alarms`, `sidePanel`, `downloads`, `notifications` (no redundant `activeTab`)
- Host permissions: `<all_urls>` (subject to runtime origin hard-blocks in `min-policy` / `policy-engine`)
- Built artifacts (`dist/background.js`, `dist/content/overlay.js`) contain **zero** dynamic `import()`, `eval()`, or `new Function()`.
- Emergency stop shortcut: `Ctrl+Shift+Period` (`Command+Shift+Period` on macOS).

### Trusted Input & `<select>` Scripted Fallback Exception

All M3 interactions dispatch real CDP `Input.*` events (`isTrusted: true`). One narrow exception applies to `browser_fill_form` on native `<select>` elements:
- On **non-macOS** single-step adjacent changes (`|targetIndex - selectedIndex| === 1`), `action-form` focuses the `<select>` via `DOM.focus` and dispatches **one trusted `ArrowUp`/`ArrowDown` key event** (`isTrusted: true`). After that key event is dispatched, it **never** falls back to scripted mutation.
- On **multi-step `<select>` jumps** (`|delta| > 1`) or **macOS** (where native popup menus do not reliably step `<select>` via arrow keys), `action-form` sets `selectedIndex` inside an isolated world and dispatches synthetic `input` and `change` events (`isTrusted: false`) — yielding **exactly one `change` event** — and appends `[scripted select fallback]` to `ActionDelta.summary`.

### Browser Compatibility & Verification Matrix

| Target | Role | Status |
| --- | --- | --- |
| **Chrome 125+** | `manifest.json` `minimum_chrome_version` API floor (MV3 `OffscreenCanvas`, `chrome.debugger` CDP 1.3, flattened OOPIF sessions) | Floor declared in manifest |
| **Chrome for Testing 154** | Primary live E2E verification browser (no `--remote-debugging-port`; Native Messaging + OS-private IPC) | Verified by `scripts/e2e/run-live-e2e.mjs` |

## 4. Cross-Platform Paths & IPC

All runtime endpoints, auth secrets, and staging directories live in OS-private per-user locations with zero listening sockets.

| Platform | Binary Install Dir | Runtime / IPC Dir | IPC Transport & Security | Path & Discovery Notes |
| --- | --- | --- | --- | --- |
| **Windows** | `%LOCALAPPDATA%\agy-chrome\bin\<version>\` | `%LOCALAPPDATA%\agy-chrome\run\` | Named Pipe (`\\.\pipe\agy-chrome-<id>`) with protected SDDL DACL `D:P(A;;GA;;;<CURRENT_USER_SID>)` | `run\` stores JSON endpoint descriptors; pipe rejects connections from other SIDs and verifies mutual HMAC + peer PID. |
| **macOS** | `~/.agy-chrome/bin/<version>/` | `~/.agy-chrome/run/` (or short fallback under `TMPDIR` if path is too long) | Unix Domain Socket (`0700` dir, `0600` socket) + peer UID check (`getpeereid`) + mutual HMAC | `sun_path` limit is **<= 103 usable bytes** (104-byte buffer including NUL). Socket filenames are kept compact to avoid truncation. |
| **Linux** | `~/.agy-chrome/bin/<version>/` | `$XDG_RUNTIME_DIR/agy-chrome/run/` (fallback: `~/.agy-chrome/run/`) | Unix Domain Socket (`0700` dir, `0600` socket) + `SO_PEERCRED` UID/PID check + mutual HMAC | `agy-chrome mcp` scans candidate runtime directories (`$XDG_RUNTIME_DIR/agy-chrome/run/` and `~/.agy-chrome/run/`) and filters stale descriptors by liveness + HMAC handshake. |

## 5. MCP Tool Surface (23 Orthogonal Tools)

All MCP tools use the `browser_` prefix and share a typed request/response schema generated from `crates/agy-protocol`.

### Session & Tabs (5)

| Tool | Purpose |
| --- | --- |
| `browser_status` | Report connected `profiles`, `activeProfileId`, active leases, `activeDialogs` (each paired with `tabId`), session state, policy mode, and host health. |
| `browser_tab_list` | List open tabs across windows with claim/lease state, origin, title, and dialog status. |
| `browser_tab_open` | Open a new tab to required `TabOpenInput.url` (use `"about:blank"` for a blank tab, subject to policy checks) and optionally claim it. |
| `browser_tab_claim` | Acquire or atomically take over a tab control lease, returning a fenced `SessionHandle`. |
| `browser_tab_release` | Release a tab control lease and detach `chrome.debugger` when idle. |

### Read (5)

| Tool | Purpose |
| --- | --- |
| `browser_snapshot` | Capture a compact accessibility/DOM snapshot with stable `@eN` element refs across Shadow DOM and OOPIFs. |
| `browser_read_text` | Extract visible text content wrapped in an untrusted-page-content provenance envelope. |
| `browser_screenshot` | Capture viewport or full-page screenshot (`jpeg`, `webp`, or `png`) with optional `OffscreenCanvas` Set-of-Mark overlays. |
| `browser_console` | Read buffered console logs and uncaught exceptions scoped to the controlled tab. |
| `browser_network` | Read buffered network request/response metadata (response bodies disabled by default). |

### Act (8)

| Tool | Purpose |
| --- | --- |
| `browser_navigate` | Navigate a controlled tab (URL, reload, back, forward) under policy checks. |
| `browser_click` | Click a target `@eN` ref or root visual-viewport CSS coordinate using trusted CDP input. Note: in a freshly opened background (`active: false`) tab, clicking inside a cross-origin iframe within roughly the first second can occasionally be dropped (likely before Chromium's compositor/hit-test surface finishes committing) while `browser_click` returns OK; callers targeting newly opened background cross-origin frames should confirm the expected effect with a subsequent read or wait. |
| `browser_type` | Type text into a focused or referenced input/editable element with trusted input events. |
| `browser_press_key` | Send keyboard key events and modifier combinations via CDP. |
| `browser_fill_form` | Batch-fill multiple form controls (inputs, selects, checkboxes, radios) in a single turn. |
| `browser_pointer` | Perform hover or drag-and-drop pointer sequences across refs or coordinates. |
| `browser_scroll` | Scroll the viewport, a container, or an `@eN` ref into view. |
| `browser_dialog` | Accept or dismiss active `alert`/`confirm`/`prompt`/`beforeunload` dialogs (requires matching `dialogGeneration`). |

### Files & Control (5)

| Tool | Purpose |
| --- | --- |
| `browser_upload_files` | External MCP tool accepts source file paths and stages them via IPC `stage_files_request`; internal IPC command sends unique `stagingIds` only (`1..=64`); **native host** resolves staged paths inside private `stagingRoot` and dispatches host-only `upload_dispatch` (`resolvedFiles`) to the extension, which verifies IDs and `stagingRoot` prefix before `DOM.setFileInputFiles`. |
| `browser_downloads` | Query recent downloads with attribution confidence (`exact`, `high`, `ambiguous`, `profile_wide`). |
| `browser_eval` | Evaluate JavaScript in the target frame (subject to autonomy/approval policy). |
| `browser_wait` | Unified cancellable observer waiting on ref state, text, URL, load state, dialog, download, or approval status. |
| `browser_request_human` | Pause automation and hand control to the human operator via Side Panel / notification for logins, MFA, or CAPTCHAs. |

## 6. Milestone Roadmap (M0–M5)

| Milestone | Scope | Exit Criteria |
| --- | --- | --- |
| **M0 — Contracts, Codegen & Spikes** | Freeze v1 protocol (`agy-protocol`), Draft 2020-12 schema codegen, Ajv standalone validators, extension scaffold, docs/CI, and Chrome for Testing CDP feasibility spikes. | `cargo test`, `codegen:check`, `ext:build`, `verify:contracts`, and spike `--self-test` pass. |
| **M1 — Bridge & Multi-Profile IPC** | Implement `agy-ipc` (Named Pipe / UDS, DACL/0700, mutual HMAC), `agy-native-host`, `agy-mcp` (`rmcp` stdio), `agy-install`, and MV3 SW Native Messaging handshake/reconciliation. | Single and multi-profile discovery, auth, reconnect, and `doctor` pass end-to-end. |
| **M2 — Core Read, Refs & Navigation** | `target-resolver` (OOPIFs + Shadow DOM + `@eN` refs), `browser_snapshot`, `browser_read_text`, `browser_screenshot` (`OffscreenCanvas`), `browser_navigate`, and provenance envelopes. | Reliable reads across scrolled/transformed/OOPIF fixtures with DPR-accurate screenshots. |
| **M3 — Trusted Actions, Dialogs & Wait** | `m3-ports`, `action-target`, `attachment-coordinator`, `dialog-coordinator`, `lifecycle-tracker`, `tab-scheduler` (two-lane dialog handling), `key-definitions`, `action-delta`, `action-dispatch`, `action-pointer`, `action-keyboard`, `action-form`, `action-scroll`, `action-executor`, `wait-handlers`, and the 8 M3 tools (`browser_click`, `type`, `press_key`, `fill_form`, `pointer`, `scroll`, `dialog`, `browser_wait`). | Verified on live Chrome for Testing 154 via `scripts/e2e/run-live-e2e.mjs`: no dialog deadlocks; `isTrusted: true` events (except documented multi-step/macOS `<select>` scripted fallback); strict deadline and `outcome` semantics; redacted broker events. |
| **M4 — Safety, Approvals & Telemetry** | `policy-engine`, `approval-store` (single-use grants + `approvalContinuation`), closed Shadow-DOM pill, Side Panel/Popup UI, `browser_upload_files`, `browser_downloads`, `browser_console`, `browser_network`, `browser_eval`, `browser_request_human`. | Complete in v0.1.0 (single authority epoch, settings-sync barrier, strict handoff drain/approval gating, unified redaction, staging quiescence) and live-E2E verified on Chrome for Testing 154 (Windows x64). |
| **M5 — Hardening, Release & Packaging** | Cross-platform release builds (`x86_64` & `aarch64`), `--remap-path-prefix` + symbol stripping, identity scan, macOS ad-hoc codesign, Antigravity plugin packaging, and CWS-compatible build verification. | Reproducible release zip + `SHA256SUMS.txt` and plugin bundle verified locally on Windows x64; macOS, Linux, and ARM64 CI/build-from-source verification pending. |
