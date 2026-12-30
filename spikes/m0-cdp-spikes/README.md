# M0 CDP Feasibility Spikes

Self-contained Milestone 0 spike harness verifying the highest-risk MV3 + `chrome.debugger` (CDP 1.3) behaviors using only built-in Node.js modules (zero npm dependencies inside `spikes/`).

## Contents

- `fixture-server.mjs` — Pure Node.js HTTP server binding `127.0.0.1` on **two ephemeral ports** (`originA` and `originB`) so embedded iframes are genuine cross-origin Out-Of-Process Iframes (OOPIFs). `/__spike_report` is accepted **only** on `originA` (rejected with `403` on `originB`) and validates the per-run `runId`.
- `spike-ext/` — Minimal throwaway MV3 extension (`minimum_chrome_version: "125"`, strict CSP `script-src 'self'; object-src 'none'; connect-src 'none';`, permissions `["debugger", "tabs", "scripting", "storage"]`, host permissions `["http://127.0.0.1/*"]`).
- `run-spikes.mjs` — Starts the fixture server, verifies routes, discovers a full `--load-extension`-capable browser (CfT / Chromium / Brave; `chrome-headless-shell` excluded), runs the automated spike suite without `--remote-debugging-port`, strictly validates the per-run report (`runId` + all 4 distinct passing spike IDs), fast-fails on browser spawn/exit errors, and cleans up temporary profiles on exit.

## Why Each Spike Matters

1. **OOPIF flattened sessions (`oopif_flattened_session`)**
   Verifies `Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: "iframe", exclude: false }] })` delivers a non-empty child `sessionId` for the cross-origin `originB` iframe, routes commands via `{ tabId, sessionId }`, maps the target button through the transformed/zoomed iframe content quad to root viewport coordinates, dispatches a **trusted `Input.dispatchMouseEvent`** sequence (`mouseMoved` -> `mousePressed` -> `mouseReleased`), and confirms via condition-based polling that parent `postMessage` reports `isTrusted === true`.
   > **Loopback Site Isolation note:** Chromium isolates by site (ignoring port numbers, including in `--isolate-origins`). To force genuine OOPIF process separation between two `127.0.0.1:<port>` origins with zero extra browser flags and zero `localhost` resolution quirks, `fixture-server.mjs` sends `Origin-Agent-Cluster: ?1` together with `Cross-Origin-Opener-Policy: same-origin` / `Cross-Origin-Embedder-Policy: require-corp` on `/oopif.html` and `Cross-Origin-Resource-Policy: cross-origin` / `Cross-Origin-Embedder-Policy: require-corp` on `/frame.html`.
2. **Two-lane dialog handling (`two_lane_dialogs`)**
   Verifies dialogs do not deadlock CDP: while the action lane is in-flight, the event/dialog lane catches `Page.javascriptDialogOpening`, sends `Page.handleJavaScriptDialog` on the **root tab session** (no `sessionId`), and **asserts** the command promise resolves without error. Covers `alert()` (`accept: true`), `confirm()` (`accept: false`), `prompt()` (`accept: true` + `promptText`), and a dialog triggered from **inside the cross-origin OOPIF** (`oopif-alert-btn`).
3. **Worker-side `createImageBitmap` + `OffscreenCanvas.convertToBlob` (`worker_offscreen_canvas`)**
   Verifies MV3 Service Worker image decoding, resizing, and JPEG encoding (`quality: 0.8`) directly inside the worker without an offscreen DOM document. Re-decodes the produced JPEG via `createImageBitmap` to verify exact output dimensions and non-blank pixel variance (luminance range + distinct quantized colors), not just JPEG magic bytes.
4. **Simulated SW state reconciliation (`sw_state_reconciliation_simulated`)**
   Persists active attachment metadata into `chrome.storage.session`, wipes simulated in-memory worker state, reconciles via `chrome.debugger.getTargets()` requiring `type === "page"` and exact URL match, and issues a post-reconcile `Runtime.evaluate` through the restored attachment to prove commandability. Real MV3 Service Worker stop/wake is verified manually / in M1.
5. **Password-manager / extension iframe attach block (`password_manager_iframe_attach_block`, manual)**
   Automated CfT profiles do not include third-party password manager extensions. Manually verify by installing an extension that injects a `chrome-extension://` iframe into a login form, attempting `chrome.debugger.attach({ tabId }, "1.3")`, and recording the exact rejection behavior (mapped to `ATTACH_BLOCKED_BY_EXTENSION_FRAME`).

## Branded Chrome 137+ & `chrome-headless-shell` Note

Chrome 137+ removed `--load-extension` from branded Google Chrome, and `chrome-headless-shell` does not match full MV3 extension / CDP behavior. `run-spikes.mjs` intentionally excludes both and searches:

1. `AGY_CFT_BIN` environment variable (rejects `chrome-headless-shell` if explicitly passed)
2. `PATH` for `chromium`, `chromium-browser`, `brave`, or `brave-browser`
3. Common Chrome for Testing / Puppeteer / Playwright / Chromium / Brave install caches on Windows, macOS, and Linux (explicitly skipping `chromium_headless_shell*` directories)

If none is found, `run-spikes.mjs` exits `0` with structured `status: "skipped"` output and setup instructions (or exits `1` when `--require-browser` is passed).

## Usage

### Fixture & validator self-test (no browser required)

```bash
node spikes/m0-cdp-spikes/run-spikes.mjs --self-test
```

Also verifies `originB` rejects `POST /__spike_report` (`403`), `originA` rejects missing/mismatched `runId` (`400`), and the report validator rejects bare `{"ok": true}` without matching `runId` and all 4 distinct passing spike IDs.

### Full automated browser spike run

```bash
node spikes/m0-cdp-spikes/run-spikes.mjs
```

Fail if no supported browser binary is available (useful for CI/local enforcement):

```bash
node spikes/m0-cdp-spikes/run-spikes.mjs --require-browser
```

To point at an explicit Chrome for Testing binary:

```bash
AGY_CFT_BIN="/path/to/chrome-for-testing" node spikes/m0-cdp-spikes/run-spikes.mjs
```

Pass `--headed` to run visibly instead of `--headless=new`, or `--timeout-ms <n>` to adjust the report wait timeout (default `30000`).

### Manual interactive run (any Chrome/Chromium)

1. Run `node spikes/m0-cdp-spikes/fixture-server.mjs` and note `originA` and `originB`.
2. Open `chrome://extensions`, enable Developer Mode, and click **Load unpacked** pointing at `spikes/m0-cdp-spikes/spike-ext`.
3. Click the extension toolbar icon to open `status.html`, enter `originA` and `originB`, and run all 4 automated spikes.

## Fixture Routes

| Route | Origin | Purpose |
| --- | --- | --- |
| `/oopif.html` | `originA` | Scrolled container, CSS `transform`, and `zoom` wrappers around cross-origin `<iframe>` |
| `/frame.html` | `originB` | Button, nested counter, dialog button, and input recording `isTrusted` + coordinates |
| `/dialogs.html` | `originA` | Triggers `alert()`, `confirm()`, `prompt()`, and `beforeunload` arm/disarm |
| `/shadow-and-forms.html` | `originA` | Open & closed Shadow DOM hosts, visually-hidden `<input type="file">`, React-style controlled input |
| `/canvas-check.html` | `originA` | Deterministic high-contrast target for screenshot + `OffscreenCanvas` check |
| `/__spike_start` | `originA` | Extension auto-run handshake page |
| `/__spike_report` | `originA` only | `POST` receiver for structured JSON spike reports (validates `runId`; `403` on `originB`) |
| `/health` | both | JSON health and route metadata |
