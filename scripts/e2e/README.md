# Live End-to-End Harness

`scripts/e2e/run-live-e2e.mjs` runs a self-contained, live Chrome for Testing
(or Chromium/Brave) end-to-end verification suite against the real `agy-chrome`
binary and built MV3 extension (`extension/dist`).

## Prerequisites

1. Build the Rust binary:
   ```sh
   cargo build -p agy-chrome
   ```
2. Build the MV3 extension:
   ```sh
   npm run ext:build
   ```
3. Provide a `--load-extension`-capable browser (Chrome for Testing, Chromium,
   or Brave; `chrome-headless-shell` is rejected). Either install one in the
   standard Puppeteer/Playwright cache or set `AGY_CFT_BIN`:
   ```sh
   export AGY_CFT_BIN=/path/to/chrome-for-testing
   ```

## Running

```sh
node scripts/e2e/run-live-e2e.mjs
```

Optional flags:

- `--headed` — run visibly instead of `--headless=new`
- `--binary <path>` — override `agy-chrome` binary path (or set `AGY_CHROME_BIN`)
- `--extension-dist <path>` — override built extension directory (default: `extension/dist`)
- `--timeout-ms <ms>` — timeout for startup and polling assertions (default: `35000`)
- `--reconnect-timeout-ms <ms>` — timeout for live native-host reconnect (default: `40000`)

## Safety Guarantees

- **Zero hardcoded user paths** — discovers browser binaries from `AGY_CFT_BIN`,
  `PATH`, or standard Puppeteer/Playwright/Chromium/Brave cache directories
  (including macOS `.app/Contents/MacOS/Google Chrome for Testing` bundle depth).
- **Zero `.pem` files** — generates an ephemeral RSA-2048 public key strictly
  in memory and injects `manifest.key` into a temporary copy of `extension/dist`.
- **Zero `--remote-debugging-port`** — connects exclusively through Chrome
  Native Messaging and OS-private IPC, driving the Popup and Side Panel UI via
  zero-port `--remote-debugging-pipe` (fd 3/4) with trusted
  `Input.dispatchMouseEvent` clicks.
- **Non-destructive registration & verified teardown** — refuses to overwrite any
  pre-existing NMH manifest file or Windows HKCU registry key, spawns managed
  child processes in their own Unix process groups (`detached: true`,
  `SIGTERM -> SIGKILL` on `-pid`), checks Windows `taskkill` exit codes (failing
  teardown on unexpected errors or lingering processes), keeps persistent
  `SIGINT`/`SIGTERM` handlers registered (guarded by single-flight
  `cleanupPromise`, ignoring repeated identical signals until teardown
  completes), verifies `uninstall` exit status and confirms temporary manifests
  and Windows HKCU keys are removed, stops the browser and HTTP fixture servers,
  deletes temporary directories, and emits the final JSON pass summary only
  after teardown succeeds.

## Checks (49; Checks 45–49 pending live CfT run)

1. `agy-chrome doctor --json` returns `ok: true` with `warnings: []`.
2. Native host connects and publishes a live profile descriptor with `profileId` and `browserSessionId`.
3. `tools/list` exposes all 23 M4 tools (17 M3 + `browser_console`,
   `browser_network`, `browser_downloads`, `browser_eval`,
   `browser_request_human`, `browser_upload_files`).
4. `browser_status` reports `connected: true` without any stray `leases` field.
5. `chrome://settings` returns `PROTECTED_ORIGIN` and own extension origin
   returns `OWN_ORIGIN_BLOCKED`.
6. Foreground RED tab + background GREEN tab reuse the same `groupId`, strip
   `resumeCredential`, and inactive GREEN screenshot center pixels satisfy
   `G > R + 100 && G > B + 100`.
7. Navigate-after-attach `browser_snapshot` on `/oopif.html` captures refs from
   both `originA` and cross-origin `originB` OOPIF, and child-frame targeted
   `browser_read_text({ frameId })` returns `origin === originB` containing
   `'Target Button'`.
8. Same-document `#check` navigation on `/dialogs.html#check`.
9. `browser_tab_list` (`includeAll: false` and `true`).
10. Cross-client `browser_tab_claim` (`TAB_LEASE_CONFLICT` without `takeover`,
    atomic takeover with `takeover: true`, `resumeCredential` stripped), and
    `browser_tab_release`.
11. `/shadow-and-forms.html` returns non-empty refs including `'Open Shadow Button'`,
    and two consecutive snapshots in the same `documentGeneration` produce strictly
    monotonic ref numbers (never reusing `@e1`).
12. `browser_read_text` (page + retired ref `STALE_ELEMENT_REF` + exact targeted
    `'Open Shadow Button'` `@eN` ref) returns `UntrustedPageContent` with `origin`
    and `boundary`.
13. `browser_screenshot` verifies SoM overlay pixels land on a known button's
    bounding region, `fullPage: true` captures beyond the viewport with the
    bottom blue band, and on a scrolled `#bottom-anchor` page both
    viewport-relative `clip` (blue pixel check) and `coords` `browser_read_text`
    (`SCROLLED_BAND_LABEL`) succeed.
14. `/srcdoc-and-sensitive` verifies `browser_snapshot` redacts `cc-number` and
    `password` values and omits `display:none` open shadow button text across
    both snapshot text and `refs` metadata while keeping visible shadow buttons,
    and allows `browser_screenshot` with a benign `srcdoc` iframe.
15. Hung JS `alert()` on an active secondary tab fails `browser_screenshot`
    (`isError: true`) with `SCREENSHOT_UNAVAILABLE` or `TIMEOUT` without
    blocking screenshots on the healthy primary tab.
16. Page-initiated redirect (`/redirect-page` -> `/redirect-dest`) advances
    `documentGeneration` and rejects old `@eN` ref and old `coords` with
    `STALE_ELEMENT_REF`.
17. Cross-origin iframe detach/attach churn (`/churn-iframe.html` with
    COOP/COEP/`Origin-Agent-Cluster` headers, a mounted `#stable-oopif`
    rendering the unique `stable-oopif-oac=true` origin-keyed agent cluster
    marker alongside child origin evidence, plus a cycling iframe
    removed/re-appended every `200ms` rendering `churn-cycle-step=<n>`) loops
    back-to-back rounds of `browser_read_text`, `browser_snapshot`, and
    `browser_screenshot` with zero trailing sleep within a 5s deadline until
    interval-scoped `deltaHits >= 2` and `intervalDistinctSteps >= 2` strictly
    inside the MCP operation window, then navigates back to a stable page.
18. Live native-host kill + MV3 reconnect + transparent MCP session resume
    (pinned to the original `profileId` and `browserSessionId`) verifies a new
    host PID with higher `hostGeneration` keeps the leased tab alive for
    subsequent `browser_read_text` and `browser_screenshot` calls, AND verifies
    an open JS dialog survives host restart and can be accepted with the same
    `dialogGeneration` after reconnect.
19. `browser_click`: trusted click (`isTrusted: true`), occlusion rejection
    (`ELEMENT_OCCLUDED`), `force: true` override, and click inside an allowed
    cross-origin OOPIF (`originB`). (Check 20)
20. `browser_type` + `browser_press_key`: `delayMs` budget rejection
    (`INVALID_PARAMS`), `clearFirst` + Unicode + `delayMs` + `submit`, key
    chords (`Control+a`, `Enter`, `Escape`), and typing into an allowed OOPIF
    `<input>`. (Check 21)
21. `browser_fill_form`: `radio: "false"` rejection (`INVALID_PARAMS`),
    single-step adjacent `<select>` (`isTrusted: true` on non-macOS),
    multi-step `<select>` (`"a" -> "c"`) asserting **exactly one `change`
    event** with `[scripted select fallback]` tag, `<label>`-covered styled
    checkbox, radio selection, and `submitTarget`. (Check 22)
22. `browser_pointer`: `hover`, pointer `drag`, HTML5 `draggable="true"` drag
    with interpolated steps, and mid-drag cancellation synchronized on a
    monotonic server-side `dragRunId` and page-generated `attempt` ID releasing
    the mouse button cleanly with zero `drop` and rejecting any non-error
    completion response. (Check 23)
23. `browser_scroll`: viewport & container scroll with `behavior: "instant"`
    and accurate `scrollX`/`scrollY` readback, plus inactive background tab
    click and wheel scroll succeeding cleanly. (Check 24)
24. `browser_dialog` & `beforeunload`: decisive click -> `confirm("Proceed?")`
    with `delta.dialog`, normal-lane `dialog_active` fast-fail, stale
    `DIALOG_GENERATION_MISMATCH`, owner disclosure vs second-client redaction
    in `browser_status`, lease takeover while dialog active, `mousedown`
    dialog returning non-retryable `outcome: "unknown"` with
    `dialogGeneration`, chained `confirm -> alert` follow-up surfacing,
    oversized (>10 KiB) dialog message capped to <= 8 KiB, and `beforeunload`
    handling during `browser_navigate`. (Check 25)
25. `browser_wait`: fresh-tab first `browser_wait(dialog)` without prior
    snapshot, `url`, `load_state` (`load` + `network_idle`), `text`
    (`present: true`/`false`, >70 KiB page), `ref_state`
    (`visible`/`hidden`/`detached`), clean `satisfied: false` timeout, dialog
    interrupt returning `{ satisfied: false, delta.dialog }`, and concurrent
    `browser_wait(text)` polling alongside repeated clicks. (Check 26)
26. Real-world OOPIF `pushState` + `browser_click`: path-changing OOPIF
    `pushState` (`/m3-oopif-child-spa-1`) degrades only the child frame without
    blocking unrelated root clicks/reads. (Check 27)
27. R1/R2 input, drag, and navigation regressions: `email`, `number`, open
    Shadow DOM `<input>`, `<div contenteditable="true">`, bare
    `<div contenteditable>`, and multi-paragraph `contenteditable` `clearFirst`;
    nested `<button><span>Save</span></button>` `browser_press_key` via ref and
    coords; moving slider thumb drag; `#hash` `load_state`; `browser_wait(text)`
    across navigation commit; `back()` -> `load_state: "load"` bfcache/loader
    reuse; and rejected `back()` on history-less tab without wedging the lane.
    (Check 28)
28. R2 fresh-tab lifecycle & iframe-alert regressions: fresh-tab immediate
    `browser_wait(load_state: "load")` with zero prior snapshot; fresh-tab
    read-first `browser_snapshot` -> direct OOPIF click; and on-load `alert()`
    on a page with an iframe failing fast with `dialog_active` (not
    `PROTECTED_ORIGIN`). (Check 29)
29. Clean release and close of the leased primary RED tab (after Checks 30–44;
    Checks 1–29 run with `showTakeoverHud: true`).
30. `browser_console`: lazy enable, secret redaction, `UntrustedPageContent`
    (`origin` & `boundary`), zero-skip `nextSeq` pagination (`limit: 2` fed back
    into `sinceSeq`), and `sinceSeq` continuity (`seq >= 101`) across a forced
    real service worker restart (`browser_status.instanceId` changes).
31. `browser_network`: lazy capture, URL/metadata redaction,
    `bodiesEnabled: false` default, then toggled ON via the Side Panel settings
    UI and verified returning redacted text response bodies.
32. `browser_eval`: `confirm_sensitive` returns wire-exact 3-key
    `APPROVAL_PENDING`, approved via genuine Side Panel UI click, runs in root,
    same-origin iframe, and cross-origin OOPIF (including after forced real SW
    restart), and infinite synchronous loop (`while (true) {}`) returns the
    protocol `TIMEOUT` error code with `outcome: "unknown"` (no driver-side
    timeout fallback) leaving subsequent evaluations healthy.
33. `browser_upload_files`: empty `uploadAllowedRoots` fails closed
    (`FILE_ACCESS_DENIED`), configured via Side Panel settings UI, restored via
    `ProfileUpdated` across native-host restart **before** `READY`, both uploads
    in `confirm_sensitive` mode unconditionally return wire-exact 3-key
    `APPROVAL_PENDING`, upload + 2s delay (and after
    `browser_tab_release(closeTab: false)` + re-claim) delivers exact bytes and
    original `File.name`.
34. `browser_downloads` + `browser_wait(download)`: basename-only filename (no
    directory path leaked), concurrent identical-URL no-referrer downloads
    produce honest confidence (`ambiguous` / `high` / `profile_wide`, never
    heuristic `exact`).
35. `domainRules`: `block` overrides `allow` across navigate, redirect
    (explicitly asserting `ACTION_DENIED_BY_POLICY` with
    `outcome: "completed"`), iframe snapshot, and screenshot
    (`ACTION_DENIED_BY_POLICY`); allowlist-absent iframe is excluded from
    snapshots/actions while remaining visible in screenshots.
36. Closed Shadow-DOM pill, click-under-pill & offscreen pre-approval
    zero-scroll: `agy-chrome-overlay` uses closed Shadow DOM exposing ONLY
    `Pause`/`Stop`, excluded from `@eN` refs, click underneath hits page button
    (not Stop), offscreen password `browser_type` and field #3
    `browser_fill_form` return `APPROVAL_PENDING` with zero scroll, and
    `Pause`/`Stop` are downgrade-only with `ui.resume` restoring control.
37. `browser_request_human` & `waiting_for_human`: blocks clicks, reads,
    dialogs, and `closeTab` (`PAUSED_BY_USER`), survives forced real SW restart
    (`instanceId` changes), and resolves cleanly via a genuine Side Panel click.
38. `strict` mode & privileged sender verification: unbound `browser_tab_open`
    approval wait (`tabId: 0`), `browser_dialog` approval while dialog is
    active, content-script `ui.approve` targeting a real pending grant rejected
    with `ok: false` and `Rejected (sender_has_tab).` (no messaging error) while
    leaving the grant pending and unchanged, and genuine Popup/Side Panel
    actions verified.
39. Non-forced `browser_click` by ref on
    `<li role="option"><label><input type="checkbox"><span>` (`/m4-li-label`),
    confirming `checked=true trusted=true`.
40. Nested control, rich-text, and shifting-drag interactions (`/m4-r12`):
    `browser_fill_form` on a nested `<input type="text">` (`Other details`)
    inside a radio's `<label>` without toggling the enclosing radio
    (`other_radio=false`); `browser_type` (`clearFirst: true`, `submit: true`)
    by ref into `<div contenteditable="true"><p>...</p></div>`
    (`ce_text=Edited content ce_submits=1`); `browser_type` (`clearFirst: true`)
    by ref on a container (`Name Container`) wrapping
    `<label for="txt"><span>Name Label</span></label>` focusing and typing into
    the sibling `<input id="txt" type="text">`
    (`name_val=Grace Hopper name_focused=true`); and `browser_pointer` `drag`
    (`steps: 8`) from an offscreen source ref (`Offscreen Drag Source`) onto an
    on-screen destination ref (`Shift Drop Target`) whose viewport coordinates
    shift when the source scrolls into view (`r12_dropped=true dst_moved=true`).
41. `browser_scroll` (`behavior: "instant"`, `deltaY: 240`) by ref on a
    scrollable container (`Scrollable Links List` on `/m4-r14`) whose center
    point hits an `<a href>` link yields positive `scrollY` / `scroll_top` with
    `link_clicks=0` and zero navigation.
42. Hover-mutating button click: `browser_click` by ref on a button whose
    visible text changes from `"Following"` to `"Unfollow"` on
    `mouseenter`/`mousemove` hover verifies
    `followed=false clicks=1 pre_click=Unfollow`.
43. `browser_fill_form` into an open Shadow DOM `<input>`
    (`#open-shadow-input` on `/shadow-and-forms.html`), verifying both initial
    empty-to-non-empty fill (`shadow-filled-ok`) and clear-and-replace
    (`shadow-replaced-ok`) with trusted input events (`lastTrusted: true`).
44. `browser_eval("alert(...)")` + `browser_dialog` recovery and `about:srcdoc`
    iframe dialog handling: on `/m4-eval`, approves `browser_eval` via the Side
    Panel, captures the active `dialogGeneration`, accepts the alert via
    `browser_dialog`, waits for dialog dismissal, and verifies `EVAL_ROOT_OK`;
    on `/m5-srcdoc-dialog`, verifies the `about:srcdoc` button ref is omitted
    fail-closed from `browser_snapshot`, triggers the alert inside
    `#srcdoc-dlg-frame` via `cdpPipe`, confirms `browser_dialog` fails with
    `PROTECTED_ORIGIN`, dismisses via `cdpPipe` `Page.handleJavaScriptDialog`,
    waits for dialog dismissal, and verifies `SRCDOC_DONE`.
45. v0.1.3 compact snapshots, inline `includeSnapshot` flows, quiet-DOM settle,
    and confirm `dialog_active` / post-dialog recovery (`/v013-inline-compact`):
    navigates with `includeSnapshot: true` (`refs: []`), runs the inline
    `fill_form` -> `click` chain without retiring inline refs, asserts
    `snapshotSettled === true` with `SETTLE_100_READY` on the 100 ms quiet
    fixture and `snapshotSettled === false` on the continuous 2000 ms mutation
    fixture, clicks a confirm dialog trigger asserting `dialog_active` with
    omitted snapshot fields, accepts via `browser_dialog({ includeSnapshot: true })`
    (allowing `tab_busy` gracefully), and compares standalone
    `browser_snapshot({ interactiveOnly: true })` vs
    `browser_snapshot({ interactiveOnly: true, compact: true })` asserting
    `refs: []`, equal `nodeCount`, and `>55%` payload shrink (syntax-verified
    pending live CfT run when the HKCU NMH registry key is free).
46. v0.1.4 AX pruning, modal-first fallback, nav auto-follow,
    `browser_tab_open(includeSnapshot: true)`, and `favIconUrl` omission
    (syntax-verified pending live CfT run):
    - **46a:** `/v014-static-text-cap` (non-overflow single paragraph) asserts
      retained `160`-char `StaticText` truncation (`…` + `truncated: true`) and
      MCP-wrapped `.raw` payload `<= 10,240 B`; separate overflow fixture
      `/v014-ax-modal` asserts MCP-wrapped `.raw` payload `<= 10,240 B` and
      modal-first interactive fallback keeping `Modal Confirm Action` reachable.
    - **46b:** Click nav auto-follow (`/v014-nav-origin` -> `/v014-nav-dest`),
      dialog accept nav auto-follow (`/v014-dlg-nav-dest`), slow-nav (`2,500 ms`
      vs `1,800 ms` cap) degrading cleanly to `navigation_pending` /
      `deadline_insufficient`, and blocked-origin redirect via
      `/m4-redirect-to-blocked` returning `snapshotSkippedReason: "blocked_origin"`
      without leaking the blocked URL in `delta.url`.
    - **46c:** `browser_tab_open({ claim: false, includeSnapshot: true })`
      rejected with `INVALID_PARAMS`, and `browser_tab_open({ claim: true,
      includeSnapshot: true })` returning a compact inline snapshot (`refs: []`)
      with no `resumeCredential` leaked to MCP callers.
    - **46d:** `favIconUrl` omitted from `browser_tab_open` and
      `browser_tab_list` tab summaries even when loading a page with a
      `data:image/png;base64,...` favicon.
47. v0.1.5 card-link covered `StaticText` dedup, exact double-escape prose
    budgeting, and default `includeSnapshot: false` blocked-origin metadata
    protection (syntax-verified pending live CfT run):
    - **47a:** `/v015-card-link` (`<a href="/dest"><h3>Card Heading</h3><p>Card
      body text</p></a>`) retains the card `link` and child `heading` refs
      while suppressing duplicate `StaticText` (`Card body text`) and keeping
      uncovered sibling copy (`UNCOVERED_SIBLING_COPY`).
    - **47b:** `/v015-prose` (70 ordinary prose paragraphs) verifies exact
      double-escape budgeting fits `> 7,500 B` of inline snapshot content
      within the `<= 10,240 B` MCP-wrapped `.raw` spill cutoff (`refs: []`).
    - **47c:** `browser_click` with `includeSnapshot: false` redirecting via
      `/m4-redirect-to-blocked` omits all three snapshot fields, retains the
      pre-action URL and title (`/v014-nav-origin` / `"v0.1.4 Nav Origin"`),
      does not leak the blocked origin, and either omits `focusedRef` (if the
      302 redirect is observed) or returns the clicked link's pre-navigation
      ref (since `includeSnapshot: false` does not wait for the redirect).
48. v0.1.7 Colab shadow-modal settle/piercing, `alertdialog` context under
    `interactiveOnly`, `80`-code-point (`+ …`) inline `value="..."` cap, and
    `280 ms` connected-ref visibility retry (`/v017-colab-sim`; Checks 45–48
    remain pending live CfT execution — a synthetic Check 48 pass demonstrates
    fixture parity on Chrome for Testing and does **not** by itself confirm the
    exact live Colab AX tree root cause):
    - **48a:** Waits after navigating to `/v017-colab-sim` to confirm any
      delayed redirect from 47c has cleared, then opens an async open-shadow
      dialog (`<colab-sessions-modal>`) populating table rows (`scratchpad`,
      `scratchpad-shadow`, `GPU`, `Last execution`) after `160 ms` with both a
      light-DOM `<x-icon-button aria-label="Terminate scratchpad"><button aria-label="">delete</button></x-icon-button>`
      and a shadow-nested `<x-icon-button role="button" aria-label="Terminate scratchpad shadow">`
      variant (verifying exactly one `@eN` ref per action, no duplicate host ref,
      and clicking both without coordinate fallback). A `?mode=budget` variant
      places 220 primary AX nodes ahead of the modal and asserts directly on the
      click's inline `delta.snapshot` (`refs: []`, `truncated: true`,
      `<= 10,240 B` `.raw`, retaining the `Active sessions` modal / populated
      `Terminate scratchpad` actions) before `browser_wait`, `browser_read_text`,
      and clicking both `@eN` terminate refs.
    - **48b:** Open `"Failed to assign a backend"` `alertdialog` -> verifies
      `browser_snapshot({ compact: true, interactiveOnly: true })` preserves
      the non-ref `alertdialog` header, non-ref `heading` line (`"Failed to
      assign a backend"`), and non-ref `StaticText` (`"No backend with GPU
      available"`), with `@eN` refs assigned exclusively to the 3 buttons
      (`More info`, `Cancel`, and `Connect`) inside the `alertdialog` block.
    - **48c:** Six 350-char `Editor content` textareas above bottom
      `button "L4 (Python 3)"` status chip -> verifies
      `browser_click(..., { includeSnapshot: true })` sets `truncated === true`,
      caps all six `Editor content` `value="..."` previews at `80` Unicode code
      points plus trailing `…` (`81` code points total), stays `<= 10,240 B`
      `.raw`, and retains `button "L4 (Python 3)"` in `delta.snapshot`.
    - **48d:** Triggers a transient `200 ms` `display: none` reflow on
      `Manage sessions` right before `browser_click` on its existing `@eN` ref
      -> verifies `browser_click` succeeds without `ELEMENT_NOT_VISIBLE` and
      opens the modal after the reflow completes (live MCP IPC timing between
      the trigger click and target click is best-effort and recorded via page
      wall-clock epochs without flaking on CI scheduling jitter).
49. v0.1.8 slotted Colab modal hierarchy, status-bar landmark survival, and
    `360 ms` reflow click recovery (`/v018-colab-slotted-sim`; Checks 45–49
    remain syntax-verified pending live CfT execution — 44/44 live baseline
    unchanged):
    - Models the exact slotted dialog hierarchy
      `MD-DIALOG#sessions-dialog[open]` -> open shadow root `DIALOG[open]` with
      `<slot name="headline|content|actions">` -> light-DOM
      `FORM[slot="content"]` -> `COLAB-SESSIONS-DIALOG` open shadow root, placed
      behind >64 background shadow buttons (`80` `<v018-bg-btn>` open-shadow
      controls).
    - **49a (`?fixture=populated`):** Deterministically populated session row
      (`notebook-alpha`, `L4`, `"Last execution"`, `MD-ICON-BUTTON` trash-can
      button) verified via `browser_wait(kind: "text", text: "Last execution",
      present: true)` and `browser_snapshot({ compact: true, interactiveOnly:
      true })`, confirming exactly one `@eN` terminate ref and clicking it to
      reach `V018_SESSION_TERMINATED=true`.
    - **49b (`?fixture=delayed`):** Populates the slotted
      `COLAB-SESSIONS-DIALOG` shadow table after `160 ms`; verifies
      `browser_wait(kind: "text", text: "Last execution", present: true)`,
      `browser_snapshot({ compact: true, interactiveOnly: true })`, and clicking
      the single `@eN` trash-can button.
    - **49c (`?fixture=empty`):** Renders `"No active sessions."` with no
      `"Last execution"` row; verifies `browser_wait(kind: "text", text: "Last
      execution", present: true)` returns `satisfied: false` cleanly and
      `browser_snapshot({ compact: true, interactiveOnly: true })` retains the
      empty modal message without terminate refs.
    - **49d (status-bar survival):** On an inline-truncating view
      (`Refresh Status` with `includeSnapshot: true` over 120 filler rows and 80
      background shadow buttons), asserts `truncated === true`, `<= 10,240 B`
      `.raw`, and that `COLAB-STATUS-BAR` (`role="region"`,
      `aria-label="Runtime status bar"`) plus its `L4 (Python 3)` button survive
      in `delta.snapshot`.
    - **49e (`360 ms` reflow retry):** Triggers a `360 ms` `display: none`
      reflow on `Manage sessions` (beyond the v0.1.7 `280 ms` cap, within the
      v0.1.8 `500 ms` budget) right before clicking its existing `@eN` ref,
      verifying click success without `ELEMENT_NOT_VISIBLE` and recording
      best-effort overlap epochs without flaking on CI scheduling jitter.
