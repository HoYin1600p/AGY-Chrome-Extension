# Wire Protocol & State Machines (v1)

This document specifies the frozen **v1** wire contract (`PROTOCOL_VERSION_MIN = 1`, `PROTOCOL_VERSION_MAX = 1`) shared across `agy-protocol` (Rust) and the MV3 extension (TypeScript).

## 1. Schema Codegen Pipeline

`crates/agy-protocol` is the single source of truth for all wire types, limits, settings, and errors.

1. Rust types derive `serde::Serialize`/`Deserialize` unconditionally and `schemars::JsonSchema` only behind `--features schema-gen`.
   > **Note:** `rmcp`'s `server` feature independently enables `schemars` in `Cargo.lock`, so `agy-protocol`'s `schema-gen` feature isolates the protocol crate's derives and `agy-schema-gen` binary rather than removing `schemars` from the entire `agy-chrome` binary.
2. `agy-schema-gen` emits deterministic, sorted-key **Draft 2020-12** JSON Schemas into `protocol/schema/`:
   - `envelope.input.schema.json`
   - `envelope.output.schema.json`
   - `commands.input.schema.json`
   - `commands.output.schema.json`
   - `settings.schema.json`
   - `limits.json` (all 10 frozen constants)
   It also normalizes envelope `v` fields to `const: 1` and transforms `schemars` numeric `format` keys (`uint8`, `uint16`, `uint32`, `uint64`, `int32`, `int64`, `double`, `float`) into explicit JSON Schema `minimum`/`maximum` bounds so Ajv enforces ranges natively without a runtime `ajv-formats` dependency.
3. `scripts/generate-ts-protocol.mjs` reads `protocol/schema/*.json` and emits:
   - `extension/src/shared/generated/limits.ts` (all 10 constants)
   - `extension/src/shared/generated/protocol.ts` via `json-schema-to-typescript`
   - `extension/src/shared/generated/validators.js` and `.d.ts` via **Ajv 2020 standalone compilation** (zero runtime `eval()` or `new Function()`, complying with MV3 CSP)
4. CI and release workflows verify zero drift using `npm run codegen:check` and validate golden and must-reject fixtures under `protocol/fixtures/` (including `invalid.json`) with `npm run verify:contracts`.

Wire conventions:
- Field names use `camelCase` on the wire.
- Command names use `snake_case` with the `browser_` prefix.
- Error codes use `SCREAMING_SNAKE_CASE`.
- Error `outcome` values use `snake_case`.
- Generation counters and sequence numbers (`SequenceNumber`) are serialized as **canonical decimal strings** enforcing the exact `u64` range (`0..=18446744073709551615`), and Rust orders them numerically.
- Numeric integer wire fields (`deadlineMs`, `timestampMs`, `byteSize`, `elapsedMs`, `timeoutMs`, `totalBytes`, `bytesReceived`, `expiresAtMs`, etc.) use **`SafeU64`** (`0..=9007199254740991`, `MAX_SAFE_INT`) so Rust `serde` and Ajv agree identically on `9007199254740991` (accepted) and `9007199254740992` (rejected).
- `ScreenshotInput.quality` is bounded to `1..=100`; both `ScreenshotInput.maxDimension` and `Settings.screenshotMaxDimension` are bounded to `1..=16384`.
- Short exempt page metadata fields (`url`, `title`) across `TabSummary`, `ActionDelta`, and `SnapshotOutput` are truncated uniformly via `truncate_metadata` to a **2048-character maximum** (Unicode scalar values) alongside explicit `urlTruncated` / `titleTruncated` booleans (enforced in both Rust serde and JSON Schema `maxLength: 2048`).
- `deserialize_hex64` / `deserialize_hex64_opt` never echo rejected credential or hex strings in error messages.
- `deny_unknown_fields` is enforced on **each variant struct** of `Envelope` (not on the enum container itself), as well as on `BridgeEvent`, `CommandRequest`, `CommandResponse`, `RefTarget`, `WaitCondition`, `ResponseBody`, and `StageFilesBody`.

## 2. Generation Fencing Identities

Every request, lease, attachment, and approval carries explicit generation counters so stale retries or post-restart frames cannot act on the wrong profile, tab, or document.

| Identity | Wire Type | Scope & Owner | Increments / Changes When |
| --- | --- | --- | --- |
| `profileId` | `ProfileId` | Stable per Chrome profile (extension storage) | First install of extension in a profile (collision triggers `DUPLICATE_PROFILE_ID`) |
| `browserSessionId` | `BrowserSessionId` | Current browser/extension session | Chrome profile restarts or extension reloads |
| `hostGeneration` | `HostGeneration` (stringified `u64`) | Native host process lifetime | Native host respawns |
| `instanceId` | `InstanceId` | Sender's own process or service worker execution instance | Process or MV3 Service Worker cold-starts |
| `connectionId` | `ConnectionId` | Active IPC or Native Messaging transport | Transport reconnects |
| `leaseGeneration` | `LeaseGeneration` (stringified `u64`) | Tab ownership lease | Tab is claimed or taken over (expired leases terminate and require a fresh claim) |
| `attachmentGeneration` | `AttachmentGeneration` (stringified `u64`) | `chrome.debugger` attachment on a tab | Debugger attaches or re-attaches after detach |
| `documentGeneration` | `DocumentGeneration` (stringified `u64`) | Document lifecycle in a frame/tab | Main-frame or target-frame navigation/commit occurs |

Additional scoped identifiers: `SequenceNumber` (canonical decimal `u64` for `seq`/`sinceSeq`/`nextSeq`), `SafeU64` (JSON integer `0..=9007199254740991`), `OperationId`, `ApprovalId`, `DialogGeneration` (stringified `u64`), `SessionHandle`, `ElementRef` (`@eN` with exact `u64` decimal index), and `StagingId`.

## 3. Wire Framing & Memory Budgets

Every IPC frame and Chrome Native Messaging frame uses a **4-byte little-endian unsigned 32-bit (`u32`) length prefix** followed by UTF-8 JSON bytes.

| Constant | Value | Applies To |
| --- | --- | --- |
| `PROTOCOL_VERSION_MIN` / `MAX` | `1` / `1` | `hello` / `hello_ack` negotiation (`v` must equal `1`) |
| `MAX_NATIVE_TO_EXT_BYTES` | `512 KiB` (`524,288`) | Native host → MV3 extension (Chrome Native Messaging hard cap is 1 MiB) |
| `MAX_EXT_TO_NATIVE_BYTES` | `32 MiB` (`33,554,432`) | MV3 extension → Native host |
| `MAX_IPC_FRAME_BYTES` | `32 MiB` (`33,554,432`) | Named Pipe / UDS IPC in either direction |
| `DEFAULT_MCP_OUTPUT_BUDGET_BYTES` | `8 MiB` (`8,388,608`) | Default budget per MCP tool response |
| `DEFAULT_MAX_CONCURRENT_SCREENSHOTS` | `2` | Concurrent `browser_screenshot` captures |
| `MAX_QUEUED_BYTES_PER_CLIENT` | `32 MiB` (`33,554,432`) | Backpressure cap per connected IPC client |
| `MAX_GLOBAL_QUEUED_BYTES` | `96 MiB` (`100,663,296`) | Global queued byte cap in native host |
| `DEFAULT_COMMAND_DEADLINE_MS` | `30,000` | Default remaining-budget deadline per command |
| `MAX_UPLOAD_FILES_PER_REQUEST` | `64` | Maximum files per staging or upload request |

### Framing & Backpressure Rules

- **No chunking in v1:** Each message is a single length-prefixed JSON frame. Payloads exceeding the directional cap fail immediately with `PAYLOAD_TOO_LARGE`.
- **Pre-allocation length check:** Receivers validate `length > 0 && length <= maxBytes` **before** allocating any payload buffer. Zero-length frames, truncated payloads, invalid UTF-8, and **UTF-8 BOM (`0xEF 0xBB 0xBF` / `\uFEFF`)** are rejected on both Rust and TypeScript.
- **EOF semantics:** Stream readers return clean EOF (`Ok(None)` in Rust). Single-frame helpers such as TS `decodeLengthPrefixed` throw on an empty buffer rather than returning EOF.
- **Async cancel-safety:** Rust `read_frame_async` is **not cancel-safe** (partial header/body reads cannot be resumed after cancellation). Callers must run it inside a dedicated reader task, never inside `tokio::select!`.
- **`rmcp` 16 MiB line limit note:** Although IPC frames allow up to 32 MiB, `rmcp` stdio JSON-RPC lines are capped at 16 MiB. The MCP server enforces `DEFAULT_MCP_OUTPUT_BUDGET_BYTES` (8 MiB) and downscales/trims large screenshots or snapshots before replying to Antigravity.
- **Reserved control capacity:** Control frames (`cancel`, `ping`, `pong`, `session_closed`, `event` for pause/stop/dialog) reserve dedicated queue capacity so heavy telemetry or screenshot traffic cannot starve emergency stop or cancellation.

## 4. Envelope Kinds (18), Admission Table & Mutual HMAC Handshake

All messages carry protocol version `v: 1` (`const: 1`) and a `kind` discriminator (with `deny_unknown_fields` on each variant struct).

### Transport / Direction / Phase Admission Table

`Envelope::validate_for_transport(dir: TransportDirection)` enforces per-hop directionality across `IpcClientToHost`, `IpcHostToClient`, `NmhHostToExt`, and `NmhExtToHost`:

| `kind` | IPC C→H | IPC H→C | NMH H→E | NMH E→H | Phase / Key Contract |
| --- | :---: | :---: | :---: | :---: | --- |
| `hello` | Yes | No | No | Yes | Handshake start: non-inverted, intersecting `minProtocolVersion..=maxProtocolVersion`, 64-hex `clientNonce`. NMH E→H requires `profileId`, `browserSessionId`, `instanceId`. |
| `auth_challenge` | No | Yes | No | No | IPC handshake only: `serverNonce` (64 lower hex), assigned `connectionId`, `serverProof`. |
| `auth_response` | Yes | No | No | No | IPC handshake only: `connectionId`, `clientSessionId`, `clientProof`, optional `resumeCredentials` (64 lower hex each; empty array treated as no claims). |
| `hello_ack` | No | Yes | Yes | No | Handshake complete: required `profileId`, `browserSessionId`, `instanceId` (sender's own process/SW instance ID), `hostGeneration`, `connectionId`, `negotiatedVersion` (`1..=1`), `capabilities`, `resumedSessions: Vec<ResumedSessionInfo>`, and optional `stagingRoot`. |
| `auth_error` | No | Yes | Yes | No | Pre-session error before any request `id` exists; `code` restricted to `AuthErrorCode` (`AUTH_FAILED \| PROTOCOL_VERSION_MISMATCH`). |
| `request` | Yes | No | Yes* | No | Active session: `id`, `clientSessionId`, optional authoritative `profileId`, optional `SessionHandle`, typed `CommandRequest`, `deadlineMs: SafeU64`, optional `approvalContinuation`, and `connectionId` (forbidden on IPC C→H; host-assigned & required on NMH H→E). **`*` `browser_upload_files` is rejected on NMH H→E** (must use `upload_dispatch`). |
| `stage_files_request` | Yes | No | No | No | **IPC-only** (rejected over NMH): `id`, `clientSessionId`, non-empty `sourcePaths` (`1..=64`). |
| `stage_files_response` | No | Yes | No | No | **IPC-only** (rejected over NMH): `id`, tagged `StageFilesBody` (`{ status: "ok", staged }` or `{ status: "error", error }`). All-or-nothing, non-empty `staged` (`1..=64`, unique IDs), exact 1-to-1 ordered match with `sourcePaths`, bound to `clientSessionId`. |
| `upload_dispatch` | No | No | Yes | No | **Host→Ext ONLY** (rejected over IPC): required `connectionId` (host-assigned), required `session: SessionHandle`, non-empty unique `stagingIds` (`1..=64`), non-empty unique `resolvedFiles` (`1..=64`) with exact 1-to-1 ordered match within `stagingRoot`. |
| `resume_sessions_request` | No | No | Yes | No | **NMH H→E ONLY**: `id`, `clientSessionId`, `connectionId`, non-empty `claims: Vec<ResumeCredentialClaim>` (`minItems: 1`). Host waits up to 2,000 ms; on timeout sends `hello_ack` with empty `resumedSessions` (omitted claims are refused). |
| `resume_sessions_response` | No | No | No | Yes | **NMH E→H ONLY**: `id`, `connectionId`, `resumed: Vec<ResumedSessionInfo>`. |
| `client_disconnected` | No | No | Yes | No | **NMH H→E ONLY**: `clientSessionId`, `connectionId`, `reason`. Fenced by `connectionId` so delayed stale disconnects never freeze a newly resumed lease; distinct from definitive `session_closed`. |
| `response` | No | Yes | No | Yes | Active session: `id` and tagged `body: ResponseBody` (`{ status: "ok", result } \| { status: "error", error }`). |
| `event` | No | Yes | Yes* | Yes* | Typed `BridgeEvent` with `SequenceNumber`. **`*` NMH H→E allows `host.draining` ONLY**; NMH E→H and IPC H→C carry browser events and reject `host.draining` from the extension. |
| `cancel` | Yes | No | Yes | No | Active session: best-effort cancellation (`requestId`, `clientSessionId`, optional `reason`). |
| `session_closed` | No | Yes | Yes | Yes | Definitive termination of a client session or lease (`clientSessionId`, `reason`, optional `session`, `tabIds`, optional `leaseGeneration`). |
| `ping` | Yes | Yes | Yes | Yes | Liveness heartbeat carrying opaque token/timestamp (`SafeU64`). |
| `pong` | Yes | Yes | Yes | Yes | Heartbeat reply matching `ping`. |

### Handshake Sequences: IPC vs Native Messaging

- **OS-private IPC (`agy-chrome mcp` ↔ `agy-chrome native-host`):** Runs the 4-message mutual HMAC handshake over the shared per-host secret stored in the OS-private runtime directory:
  1. Client sends `hello` with non-inverted, v1-intersecting version range (`minProtocolVersion <= maxProtocolVersion`, `minProtocolVersion <= PROTOCOL_VERSION_MAX`, `maxProtocolVersion >= PROTOCOL_VERSION_MIN`) and fresh `clientNonce` (64 lowercase hex chars).
  2. Server checks peer UID/SID/PID, validates version overlap, generates `serverNonce` and `connectionId`, computes `serverProof`, and replies `auth_challenge` (or `auth_error` with `PROTOCOL_VERSION_MISMATCH` on mismatch).
  3. Client verifies `serverProof` in constant time, computes `clientProof`, and replies `auth_response` carrying `connectionId`, `clientProof`, and optional `resumeCredentials` (64 lower hex each — only sent **after** authenticating the server!).
  4. Server verifies `connectionId` matches `auth_challenge`, verifies `clientProof` in constant time (sending `auth_error` with `AUTH_FAILED` and closing on failure). If `resumeCredentials` is present, the host relays them to the extension via NMH-only `resume_sessions_request` and awaits `resume_sessions_response`, then replies `hello_ack` with `negotiatedVersion` (`1..=1`), `connectionId`, optional `stagingRoot`, and `resumedSessions: Vec<ResumedSessionInfo>` delivering the newly **rotated** `resumeCredential` (`{ session, leaseGeneration, resumeCredential }`).

  Exact HMAC-SHA256 transcript (NUL-delimited UTF-8 bytes, output as 64 lowercase hex chars):

  ```text
  serverProof = HMAC-SHA256(authSecret, "agy-chrome-auth-v1\0server\0{connectionId}\0{clientNonce}\0{serverNonce}")
  clientProof = HMAC-SHA256(authSecret, "agy-chrome-auth-v1\0client\0{connectionId}\0{clientNonce}\0{serverNonce}")
  ```

  `Envelope::validate_for_v1()` enforces `v == 1`, non-inverted and intersecting `hello` version range, `hello_ack.negotiatedVersion` within `[PROTOCOL_VERSION_MIN, PROTOCOL_VERSION_MAX]`, `UploadDispatch` uniqueness/non-emptiness/1-to-1 ordered match, and `error.validate()?` on outbound `ResponseBody::Error` and `StageFilesBody::Error`.

- **Chrome Native Messaging (`agy-chrome native-host` ↔ MV3 Service Worker):** Chrome spawns the host directly with `argv[1]` set to `chrome-extension://<id>/` and owns the stdin/stdout pipe, enforced by `allowed_origins` pinning in the host manifest. **The extension initiates the NMH handshake** by sending `hello` carrying required `profileId`, `browserSessionId`, and `instanceId` (enforced by `validate_for_transport(NmhExtToHost)`). The native host replies with `hello_ack` carrying all required fields: `profileId`, `browserSessionId`, `instanceId` (sender's own process instance ID — distinct from the SW's `instanceId`), `hostGeneration`, `connectionId`, `negotiatedVersion` (`1..=1`), `capabilities`, `resumedSessions`, and optional `stagingRoot`. No IPC HMAC secret is exposed to the extension.

### Host-Assigned Forwarding-ID Multiplexing

Because multiple IPC clients can share one native host and reuse client-local request IDs:

- The native host allocates a globally unique **host forwarding ID** for every outbound request sent to the extension and maintains a reverse map:
  `(hostForwardId) -> (clientId, connectionId, clientRequestId)`.
- Replies and `cancel` frames translate through the reverse map before returning to the owning client.
- If a client disconnects or reconnects before a response arrives, the entry is retired and any **late response** matching an obsolete `hostForwardId` / `connectionId` is disposed of cleanly without misrouting to another client.

### Profile Selection, `ResponseBody` & Approval Details

- `RequestEnvelope.profileId` is the **single authoritative** profile selector when multiple Chrome profiles are connected (`StatusInput.profileId` was removed).
- `browser_status` returns `StatusOutput.{ profiles, activeProfileId, activeDialogs }`, where each `activeDialogs` item is `ActiveDialogEntry { tabId, dialog }`.
- `ResponseEnvelope` uses a mutually exclusive tagged `body` (`ResponseBody`):
  - `{ "status": "ok", "result": <CommandResponse> }`
  - `{ "status": "error", "error": <ProtocolError> }`
- When a command pauses awaiting human approval, `APPROVAL_PENDING` enforces a conditional JSON Schema `allOf` constraint (and `ProtocolError::validate()` check requiring `details.is_object()` so positional arrays are rejected) requiring `details` to conform to `ApprovalPendingDetails { approvalId, operationId, expiresAtMs: SafeU64 }`. `ProtocolError::approval_pending(...)` constructs valid instances directly.

## 5. State Machines

### 5.1 Bridge Connection State Machine

```mermaid
stateDiagram-v2
    [*] --> DISCONNECTED
    DISCONNECTED --> CONNECTING: "spawn / dial IPC"
    CONNECTING --> HANDSHAKING: "transport open"
    CONNECTING --> DISCONNECTED: "dial error / EOF"
    HANDSHAKING --> RECONCILING: "mutual HMAC + hello_ack ok"
    HANDSHAKING --> DISCONNECTED: "auth_error (AUTH_FAILED / PROTOCOL_VERSION_MISMATCH)"
    RECONCILING --> READY: "getTargets + leases reconciled"
    RECONCILING --> DISCONNECTED: "reconcile failed"
    READY --> DRAINING: "host shutdown / SW reload"
    DRAINING --> DISCONNECTED: "in-flight settled / timeout"
    READY --> DISCONNECTED: "transport lost"
```

During `RECONCILING`, the MV3 Service Worker inspects `chrome.debugger.getTargets()` and persisted `chrome.storage.session` records to restore valid `attachmentGeneration` and lease metadata after a service worker cold start.

### 5.2 Tab Runtime State (`TabRuntimeState` — 4 Orthogonal Dimensions)

Flattened `TabState` is replaced by **`TabRuntimeState`**, reported on both `TabSummary.runtimeState` and `ActionDelta.runtimeState` with four independent dimensions:

| Field | Values | Meaning |
| --- | --- | --- |
| `attachment` | `detached \| attaching \| attached \| detaching \| closed` | `chrome.debugger` attachment lifecycle |
| `humanAuthority` | `active \| paused \| waiting_for_human` | Human control gate (Pause/Stop/handoff) |
| `execution` | `idle \| executing \| draining` | Action-lane occupancy |
| `activeDialogGeneration` | `Option<DialogGeneration>` | Control-lane modal JS dialog state (`None` when no dialog is active — single unambiguous field, no redundant boolean) |

```mermaid
stateDiagram-v2
    state "TabRuntimeState" as Tab {
        state "Attachment" as Att {
            [*] --> detached
            detached --> attaching: "claim / attach"
            attaching --> attached: "CDP 1.3 + autoAttach ok"
            attaching --> detached: "ATTACH_DENIED"
            attaching --> closed: "tab closed"
            attached --> detaching: "release / idle timeout"
            attached --> detached: "unexpected detach (abort active op)"
            attached --> closed: "tab closed"
            detaching --> detached: "detached"
            detaching --> closed: "tab closed"
        }
        --
        state "Human Authority" as Auth {
            [*] --> active
            active --> paused: "user pause (allowed during exec or dialog)"
            active --> waiting_for_human: "browser_request_human"
            paused --> active: "human resume (Popup / Side Panel; preserves exec/dialog)"
            waiting_for_human --> active: "human resume (Popup / Side Panel)"
        }
        --
        state "Execution Occupancy" as Exec {
            [*] --> idle
            idle --> executing: "action dispatched (requires attached + active)"
            executing --> idle: "execution settled"
            executing --> draining: "cancel / deadline (incl. while dialog open) / detach"
            draining --> idle: "lane drained"
        }
        --
        state "Dialog (Control Lane)" as Dlg {
            [*] --> no_dialog
            no_dialog --> dialog_open: "Page.javascriptDialogOpening (idle or executing)"
            dialog_open --> no_dialog: "browser_dialog / human dismissal / detach / closed"
        }
    }
```

#### Command-Admission Matrix

| Scenario | Action-Lane Commands (`click`, `type`, etc.) | `browser_dialog` (Control Lane) | Read / Observer (`snapshot`, `wait`) |
| --- | --- | --- | --- |
| Dialog open while `execution: idle` | Rejected fast (`CDP_COMMAND_FAILED`, `details.reason: "dialog_active"`, `dialogGeneration`) | Allowed (requires matching `dialogGeneration`) | `browser_wait` allowed; DOM reads fail fast with `dialog_active` until dismissed |
| `humanAuthority: paused` or `waiting_for_human` | Rejected (`PAUSED_BY_USER`, `not_started`) | Rejected (`PAUSED_BY_USER`, `not_started`); human dismisses directly in Chrome without resuming automation | Passive metadata / `browser_status` allowed; mutating ops blocked |
| Human dismisses dialog directly in Chrome | Pending action resumes/settles normally | `DIALOG_NOT_ACTIVE` / `DIALOG_GENERATION_MISMATCH` if racing | `dialog.closed` emitted |
| Concurrent `browser_dialog` handlers | Blocked until action lane settles | Serialized per `dialogGeneration`; first wins, second fails with `DIALOG_GENERATION_MISMATCH` / `DIALOG_NOT_ACTIVE` | Independent |
| Lease takeover while `execution: draining` | Atomic lease bump invalidates prior owner; new owner waits for `draining → idle` before dispatching new mutating op | Control lane uses current lease + active `dialogGeneration` (physical attachment preserved) | New owner can inspect status immediately |

> **Caller completion vs execution completion:** Cancelling a caller's wait (or hitting caller timeout) while a modal JS dialog is open stops the caller from waiting, **not** the underlying browser side effect or open dialog. `execution` transitions `executing → draining` while `activeDialogGeneration` remains set until dismissed by `browser_dialog` or the human operator, after which the lane finishes draining back to `idle`.

> **Positioning-scroll `not_started` exception:** Before dispatching the mutating input event for an `@eN` ref target (click, type, pointer, form), the target resolver may issue `DOM.scrollIntoViewIfNeeded` so off-screen elements can be measured and hit-tested. If validation, visibility, occlusion, or staleness checks then reject the target before any mutating input event is dispatched, the error still reports `outcome: "not_started"` (whereas once the mutating input event is dispatched, errors report `outcome: "unknown"` or `completed`).

> **Dialog content disclosure & broker redaction:** Unsolicited broker events (`dialog.opened`) are **universally redacted** — `message` and `defaultPrompt` are replaced with `"[redacted]"` (wrapped in `UntrustedPageContent`) and `url` is stripped to origin-only or `"[redacted]"`. Request-scoped tab responses (`ActionDelta.dialog`, `browser_wait` dialog results) disclose full `message`, `defaultPrompt`, and capped `url` (up to `2048` chars; text capped at `8 KiB`) **only** to the active, non-frozen, non-expired lease owner matching the full tab-scoped tuple `(clientSessionId, connectionId, session)`. **Connection-scoped `browser_status` exception:** because `browser_status` takes no `session` handle, it discloses full dialog fields to the active, non-frozen, non-expired lease owner matching `(clientSessionId, connectionId)`. All foreign, ownerless, frozen, or expired callers receive redacted metadata only.

```mermaid
sequenceDiagram
    participant C as "MCP Client"
    participant R as "Tab Scheduler"
    participant CDP as "chrome.debugger (Root Tab)"

    C->>R: "browser_click (action lane: idle -> executing)"
    R->>CDP: "Input.dispatchMouseEvent"
    CDP-->>R: "Page.javascriptDialogOpening (dialogGeneration=42)"
    R-->>C: "event: dialog.opened (universally redacted, dialogGeneration=42)"
    alt "Decisive click settles with dialog witness"
        R-->>C: "browser_click ok (delta.dialog full for owner; lane idle)"
    else "Caller cancels or times out while dialog open"
        R->>R: "execution: executing -> draining (dialogGeneration=42 retained)"
        R-->>C: "caller cancelled / timed out"
    end
    C->>R: "browser_dialog accept (control lane, dialogGeneration=42)"
    R->>CDP: "Page.handleJavaScriptDialog"
    CDP-->>R: "Page.javascriptDialogClosed (accepted=true)"
    R->>R: "deferred cleanup runs; execution: draining -> idle"
    R-->>C: "event: dialog.closed + browser_dialog ok"
```

### 5.3 Single-Use Approval Grant State Machine

```mermaid
stateDiagram-v2
    [*] --> PENDING: "policy requires human approval"
    PENDING --> APPROVED: "human approves in Side Panel / Popup"
    PENDING --> REJECTED: "human rejects (APPROVAL_REJECTED)"
    PENDING --> EXPIRED: "TTL elapsed"
    PENDING --> INVALIDATED: "lease/attach/doc/origin/policy changed"
    APPROVED --> CONSUMED: "replayed once via approvalContinuation"
    APPROVED --> EXPIRED: "TTL elapsed before replay"
    APPROVED --> INVALIDATED: "binding tuple mismatch or policyRev changed"
    REJECTED --> [*]
    CONSUMED --> [*]
    EXPIRED --> [*]
    INVALIDATED --> [*]
```

Every approval grant is **strictly single-use** and bound to the **14-field** tuple:

```text
(profileId, browserSessionId, clientSessionId, tabId,
 leaseGeneration, attachmentGeneration,
 topDocumentGeneration, targetFrameDocumentGeneration,
 authorityRevision, origins, commandName,
 normalizedParamsHash, resolvedTargets, policyRev)
```

- **`UNBOUND_TAB_ID = 0`:** Used solely for unbound `browser_tab_open` (non-`about:blank`) approval grants created in `strict` mode before a Chrome tab exists.
- **`authorityRevision`:** Per-tab monotonic revision (separate from `globalAuthorityEpoch`) so a human handoff on Tab A never cancels approvals on Tab B.
- **`normalizedParamsHash`:** Hash of the complete normalized, unmasked operation parameters (excluding transport IDs, deadlines, and `approvalContinuation` itself).
- **`resolvedTargets`:** Ordered `ResolvedTargetBinding[]` entries pinned side-effect-free (including full `ancestorFrameDeps`, all `fill_form` fields + `submitTarget`, and both drag endpoints).

To continue after approval, the client re-issues the exact original command carrying:

```json
{
  "approvalContinuation": {
    "approvalId": "<approval-id>",
    "operationId": "<operation-id>"
  }
}
```

If any field in the binding tuple changes before replay, the grant transitions to `INVALIDATED` and the command fails with `APPROVAL_INVALIDATED`. Human rejection transitions to `REJECTED` and fails with `APPROVAL_REJECTED`.

#### Approval Observer (`browser_wait` with `kind: "approval"`)

Approval observation runs before `assertOwnership()`, attachment registration, and dialog interruption using subscribe-before-check. It authenticates `(clientSessionId, profileId, browserSessionId, tabId)` (allowing `tabId: 0` solely for unbound `browser_tab_open` grants), returns `WaitOutput` with `delta: null`, and restricts historically `consumed` grants to their owning `clientSessionId`.

| `targetStatus` | Current Grant Status | Observer Result |
| --- | --- | --- |
| Omitted | `pending` | Keep waiting |
| Omitted | `approved`, `consumed` | `satisfied: true` |
| Omitted | `rejected`, `expired`, `invalidated` | `satisfied: false` |
| Explicit | Exact match to `targetStatus` | `satisfied: true` |
| Explicit | Non-matching `pending`, or `approved` while waiting for `consumed` / `expired` / `invalidated` | Keep waiting |
| Explicit | Terminal mismatch (e.g. waiting for `approved` when `rejected` / `expired` / `invalidated`) | `satisfied: false` |

#### `approval.updated` Broadcast Isolation

Because `ApprovalSummary` carries both `approvalId` and `operationId`, `approval.updated` (`BridgeEvent::ApprovalUpdated`) is **kept internal to the extension and never broadcast to unrelated IPC clients** by the native-host broker. `browser_status.pendingApprovals` is filtered strictly by the requester's `clientSessionId`.

## 6. Lease Ownership, Takeover & Grace-Period Resume

- **Single authoritative lease owner (extension):** The **MV3 extension** is the sole authoritative owner of tab leases, grace timers, and `resumeCredential` rotation. The native host never makes independent lease-ownership decisions; it relays `session_closed` / disconnect notifications to the extension so the extension manages freeze, grace window, and expiry cleanly.
- **Explicit ownership & duplicate-claim rejection:** Only one client session holds the active lease for a claimed tab (`leaseGeneration`). Competing mutating commands without the current lease fail with `TAB_LEASE_CONFLICT`, and non-takeover duplicate claims on an already-leased tab are rejected with `TAB_LEASE_CONFLICT`.
- **Atomic takeover:** `browser_tab_claim` with takeover intent atomically increments `leaseGeneration`, invalidates pending approvals bound to the prior lease, notifies the previous owner with `session_closed` (`session`, `tabIds`, `leaseGeneration`, reason: takeover), and returns the new `SessionHandle`.
- **Grace-period frozen lease & lost-`hello_ack` recovery:** If an IPC connection drops unexpectedly, the host sends NMH-only `client_disconnected` (fenced by `connectionId` — distinct from definitive `session_closed` — so a delayed disconnect with an older `connectionId` never freezes a newly resumed connection). The extension freezes the lease for a short grace window instead of immediately detaching. `SessionLeaseInfo.resumeCredential` (64 lower hex) holds the rotating resume credential; on reconnect the client presents it inside **`auth_response.resumeCredentials`** (never in unauthenticated `hello`), which the host relays via NMH-only `resume_sessions_request` / `resume_sessions_response`. If valid **within** the grace window, the extension rotates the credential and returns it in `hello_ack.resumedSessions` (`ResumedSessionInfo { session, leaseGeneration, resumeCredential }`). **Lost-`hello_ack` recovery:** if the response is lost before receipt, the prior credential remains invalid once rotated, so the client treats the session as lost and re-acquires via `browser_tab_claim` (with takeover only if authorized). **Once the grace window expires, the lease terminates definitively (`session_closed`), cannot be resumed, and requires a fresh `browser_tab_claim`.**
- **Duplicate/ambiguous profiles:**
  - `DUPLICATE_PROFILE_ID`: Two live native hosts report the same `profileId` (for example, copied Chrome profile directories). The host refuses to silently merge them.
  - `AMBIGUOUS_PROFILE`: Multiple profiles are connected and the MCP caller omitted `RequestEnvelope.profileId` when no unique default applies.

## 7. Deadline Propagation, Semantic Rules & Error Contract

### Deadline Propagation

- Every `request` and `upload_dispatch` carries `deadlineMs: SafeU64` representing the **remaining time budget** in milliseconds (default `30,000`).
- Each hop converts `deadlineMs` to a **monotonic local timer** immediately on receipt and subtracts elapsed time before forwarding.
- Deadlines are **never reset** on forwarding, reconnect, retry, or approval wait.

### Semantic Runtime Validation Rules

In addition to JSON Schema validation, handlers enforce cross-field rules (returning `INVALID_PARAMS`, `outcome: "not_started"`):
- `browser_navigate`: action `goto` requires a non-empty `url`.
- `browser_pointer`: action `drag` requires `endTarget`.
- `browser_tab_open`: `TabOpenInput.url` is required (use `"about:blank"` for a blank tab).
- `browser_dialog`: requires `dialogGeneration` matching the tab's currently active dialog (else `DIALOG_GENERATION_MISMATCH` or `DIALOG_NOT_ACTIVE`).
- `browser_upload_files`: `UploadFilesInput.stagingIds` must be non-empty (`minItems: 1`) and unique (`uniqueItems: true`); `StageFilesBody::Ok.staged` must be non-empty (`minItems: 1`), all-or-nothing, matching `sourcePaths` order 1-to-1.

### Error Payload & `outcome` Semantics

```json
{
  "code": "CDP_COMMAND_FAILED",
  "message": "Target closed during click dispatch",
  "retryable": false,
  "outcome": "unknown",
  "details": {}
}
```

| `outcome` | Meaning | Client Action |
| --- | --- | --- |
| `not_started` | Rejected before any browser side effect (validation, policy, auth, stale ref, pre-dispatch timeout). | Safe to fix inputs or retry if `retryable: true`. |
| `completed` | Side effect definitely completed on the browser before a post-action error (e.g., serialization/budget failure). | Do **not** blindly re-run mutating actions. |
| `unknown` | Dispatch began and transport/target failed before confirmation. | **Never auto-retry** mutating commands; inspect tab state first (`browser_snapshot` / `browser_read_text`). |

### Wire Error Codes (38)

| Category | Codes |
| --- | --- |
| Profile & IPC | `NO_CONNECTED_PROFILE`, `PROFILE_NOT_FOUND`, `AMBIGUOUS_PROFILE`, `DUPLICATE_PROFILE_ID`, `IPC_DISCONNECTED`, `AUTH_FAILED`, `PROTOCOL_VERSION_MISMATCH` |
| Tabs & Leases | `TAB_NOT_FOUND`, `TAB_NOT_CONTROLLED`, `TAB_LEASE_CONFLICT` |
| Origins & Debugger | `OWN_ORIGIN_BLOCKED`, `PROTECTED_ORIGIN`, `ATTACH_DENIED`, `ATTACH_BLOCKED_BY_EXTENSION_FRAME`, `DEBUGGER_DETACHED_BY_USER`, `CDP_COMMAND_FAILED` |
| DOM, Frames & Dialogs | `STALE_ELEMENT_REF`, `ELEMENT_NOT_FOUND`, `ELEMENT_NOT_VISIBLE`, `ELEMENT_OCCLUDED`, `FRAME_NOT_FOUND`, `DIALOG_NOT_ACTIVE`, `DIALOG_GENERATION_MISMATCH`, `SCREENSHOT_UNAVAILABLE` |
| Policy & Approvals | `PAUSED_BY_USER`, `ACTION_DENIED_BY_POLICY`, `APPROVAL_PENDING`, `APPROVAL_REJECTED`, `APPROVAL_EXPIRED`, `APPROVAL_INVALIDATED` |
| Files | `FILE_SCHEME_ACCESS_REQUIRED`, `FILE_NOT_FOUND`, `FILE_ACCESS_DENIED` |
| General | `PAYLOAD_TOO_LARGE`, `TIMEOUT`, `CANCELLED`, `INVALID_PARAMS`, `INTERNAL_ERROR` |

## 8. External `@eN` Ref Tuple & OOPIF Coordinate Contract

Element references (`@eN`) are valid only within the snapshot's fenced generation tuple and are **never reused within the same attachment** (`attachmentGeneration`):

```text
(tabId, attachmentGeneration, frameId, targetSessionId,
 documentGeneration, backendNodeId, refEpoch)
```

`RefTarget` and `WaitCondition::RefState` enforce attachment and document fencing:
- `RefTarget::Ref`: **requires** `expectedAttachmentGeneration` and accepts optional `expectedDocumentGeneration`.
- `WaitCondition::RefState`: **requires** `expectedAttachmentGeneration`.
- `RefTarget::Coords`: **requires** `expectedDocumentGeneration` so raw coordinate clicks cannot land on a navigated document.

If navigation, frame replacement, or detach invalidates any generation field **before** mutating dispatch, actions fail with `STALE_ELEMENT_REF` (`outcome: "not_started"`). Policy rejections (`PROTECTED_ORIGIN` / `OWN_ORIGIN_BLOCKED`) fail closed with `outcome: "not_started"` pre-dispatch (or `"unknown"` if a frame changes origin mid-sequence after mutating input began). Transport or target failures (`CDP_COMMAND_FAILED`) follow progress-aware `outcome` semantics: `"not_started"` before mutating dispatch, `"unknown"` when settlement is uncertain, or `"completed"` when the action already completed.

`ActionDelta.focusedRef` pairs with `ActionDelta.attachmentGeneration` (when present, callers use it as `expectedAttachmentGeneration`; otherwise re-snapshot after any reattach).

### Coordinate Resolution & Hit-Testing

- All external pointer/click coordinates are expressed in **root visual-viewport CSS pixels**.
- To resolve an `@eN` ref inside a nested or cross-origin OOPIF iframe:
  1. Query `DOM.getBoxModel` in the element's flattened child CDP session.
  2. Walk ancestor frame owners up to the root document, transforming the quad through each frame-owner content quad (accounting for scroll offsets, CSS transforms, and zoom).
  3. Perform hit-test verification with `ignorePointerEventsNone: false` so occluded elements return `ELEMENT_OCCLUDED` instead of clicking the wrong target.
- **Screenshot DPR separation:** Screenshot bitmap dimensions scale by device pixel ratio (`devicePixelRatio`) and any downscaling factor applied by `screenshotMaxDimension`. Coordinate math always converts screenshot pixels back to root visual-viewport CSS pixels before dispatching CDP input.

## 9. Compact & Inline Post-Action Snapshots (v0.1.5)

Version `0.1.5` extends the frozen v1 wire contract with optional, backwards-compatible fields (coordinated upgrade: **upgrade the v0.1.5 MV3 extension and native host together** so both sides honor `compact`, `includeSnapshot` on actions and `browser_tab_open`, `UploadDispatchEnvelope.includeSnapshot`, exact double-escaped inline budgeting, card-link ancestor-covered `StaticText` dedup, single-hop navigation auto-follow, `favIconUrl` omission, and the 3-state `ActionDelta` / `TabOpenOutput` snapshot fields).

### `SnapshotInput.compact` & Adaptive AX Pruning

- Optional boolean on `browser_snapshot` (wire default remains `false` when omitted).
- When `compact: true`:
  - Returns `refs: []` in `SnapshotOutput` while keeping full fenced `@eN` entries in `content.content` alongside `attachmentGeneration` and `documentGeneration`.
  - When `interactiveOnly: true`, interactive semantic elements are emitted and active `dialog`/`alertdialog`/`alert` modals also retain bounded non-ref header, heading, and concise body text so modal errors and prompts remain readable without dropping `interactiveOnly`.
  - Skips unused sequential AX `getNodeBox` CDP calls (while preserving open-shadow `premeasuredBox` visibility checks and `refreshRefBoxes`).
  - Non-boolean values fail closed with `INVALID_PARAMS`.
- Inline captures pass `maxStaticTextChars: 160` (`INLINE_SNAPSHOT_MAX_STATIC_TEXT_CHARS`) to cap verbose `StaticText` nodes while preserving redaction masks, cap inline `value="..."` previews at `80` Unicode code points **plus** a trailing ellipsis (`…`) and inline non-`StaticText` labels at `240` Unicode code points **plus** a trailing ellipsis (`…`), pass `doubleEscapeBudget: true` so line-by-line byte accounting matches the MCP `CallToolResult` double-escaped text block exactly (`doubleEscapedInnerBytes` in `snapshot-fallback.ts`), and enable `inlineFallbackInteractive: true` so byte- or node-budget exhaustion triggers modal-first interactive fallback (`snapshot-fallback.ts`) — prioritizing active modal/dialog content, focused controls, and reachable interactive refs before dropping non-interactive padding. Truncation (`snapshot.truncated: true`) may also be caused by hitting the inline value/label preview caps or the bounded open-shadow DOM probe.
- **Card-link ancestor-covered `StaticText` dedup (`snapshot-ax-covered.ts`):** When a non-root, non-`StaticText`, non-sensitive named container with no `value` (such as `<a href="/dest"><h3>Card Heading</h3><p>Card body text</p></a>`) emits a name equal to the normalized concatenation of its visible descendant `StaticText` and ref children (`shouldSuppressCoveredStaticText`, bounded at `MAX_PRUNE_SUBTREE_NODES = 64` within the same root frame), non-ref duplicate `StaticText` descendants are suppressed while ref children (like the child `heading`) and any uncovered sibling `StaticText` are retained and suppressed nodes remain marked as already visited so open-shadow recovery does not re-emit them. Cross-frame, overlay, sensitive, disabled, value-bearing, cycle, limit-exceeded, non-flattened named `LayoutTable*`, and other non-ref named descendants abort conservatively (`false`).

### `includeSnapshot`, `TabOpenOutput` & `UploadDispatchEnvelope`

- Optional boolean (`includeSnapshot`) accepted on all 10 `ActionDelta`-returning commands:
  `browser_navigate`, `browser_click`, `browser_type`, `browser_press_key`, `browser_fill_form`, `browser_pointer`, `browser_scroll`, `browser_dialog`, `browser_upload_files`, and `browser_wait`, as well as `browser_tab_open`.
- The MCP server normalizes `includeSnapshot` with `normalize_true_flag` (only `true` is forwarded; `false`/`null`/omitted are dropped).
- For `browser_tab_open`:
  - `includeSnapshot: true` with `claim: false` is rejected with `INVALID_PARAMS`.
  - After claiming, enrichment runs under a bounded deadline capped at `min(effectiveDeadlineAt - ENRICH_REPLY_RESERVE_MS, startNow + TAB_OPEN_ENRICH_CAP_MS)` (`500 ms` reply reserve, `4,000 ms` enrich cap), waiting up to `2,000 ms` (`TAB_OPEN_INITIAL_LOAD_MAX_MS`) for initial load (`status === "complete"` with a committed URL for non-blank targets).
  - `TabOpenOutput` mirrors the three-state contract (`snapshot`, `snapshotSettled`, `snapshotSkippedReason`, mutually exclusive) and never throws away the created `{ tab, lease }` if enrichment skips or fails.
  - `resumeCredential` is preserved on the extension→host wire for `TabOpenOutput.lease` while ownership is intact so `agy-mcp`'s `ClientPool` captures it into `resume_store` and strips it before MCP callers see the response (and `stripResumeCredential` is still applied during inline budget sizing).
  - On snapshot capture success, `TabOpenOutput.tab` is refreshed from the live tab summary; on `blocked_origin`, `TabOpenOutput.tab` is sanitized (`url: "about:blank"`, `title: ""`, `urlTruncated: false`, `titleTruncated: false`).
- For `browser_upload_files`, the native host forwards `includeSnapshot` inside `UploadDispatchEnvelope` (`kind: "upload_dispatch"`, host→extension only) and hashes staged source paths in the staging cache; upload approval-hash binding (including `includeSnapshot` in `normalizedParamsHash`) is performed in the extension (`upload-handler.ts`, `m1-handlers-upload.ts`).
- For `browser_wait`:
  - `approval` waits ignore `includeSnapshot` (`delta` is `null` / omitted).
  - Unsatisfied non-dialog timeouts and unsatisfied dialog waits (without dialog interruption) omit all three snapshot fields.
  - `elapsedMs` is recorded **before** the bounded `500 ms` (`WAIT_META_READ_CAP_MS`) post-wait metadata refresh and optional snapshot capture so timeout durations reflect the actual wait, not metadata I/O.
  - On immediate already-active dialog interruption (`usePromptFallback = !satisfied && interruptedByDialog`), metadata reads receive the already-aborted `waitController.signal` so the prompt fallback skips async `tabs.get` and leaves `delta.url`/`delta.title` empty (from initial `cachedMeta`).
- **`favIconUrl` omission:** `buildTabSummary` omits `favIconUrl` (avoiding large `data:` favicon payloads in tab listings and action summaries). The schema field remains optional/nullable for wire compatibility.

### `ActionDelta` Three-State Contract & `SnapshotSkipReason`

`ActionDelta` carries three mutually consistent optional fields:
- `snapshot`: `Option<Box<SnapshotOutput>>` (always with `refs: []` for inline captures)
- `snapshotSettled`: `Option<bool>`
- `snapshotSkippedReason`: `Option<SnapshotSkipReason>`

Producer-side three-state invariant (`snapshot` and `snapshotSkippedReason` are mutually exclusive; explicit JSON `null` is normalized as omitted by `post-action-snapshot-validate.ts` and deserializes to `None` / omitted on re-serialization):
1. **Unrequested** (`includeSnapshot` omitted/`false`/`null`, `approval` waits, unsatisfied non-dialog `browser_wait` timeouts, or unsatisfied dialog waits without dialog interruption): all three fields are omitted.
2. **Captured**: `snapshot` is present, `snapshotSettled` is `true` or `false`, and `snapshotSkippedReason` is omitted.
   - `snapshotSettled: false` means the DOM or open-shadow subtree did not quiet within the bounded settle window, **or** settle was skipped (`browser_scroll`, `browser_wait`, or `browser_navigate` with `waitUntil != "commit"`). Open-shadow mutations (such as custom-element dialogs populating rows after an async RPC beyond the ~100 ms settle window) should be synchronized with `browser_wait` (`kind: "text"`).
   - If `snapshot.truncated` is `true` (node cap `400`, inline `value`/`label` preview cap, bounded open-shadow probe cap, or adaptive serialized content budget reached), fall back to a standalone/narrowed `browser_snapshot` (e.g., `compact: true, interactiveOnly: true` or scoped with `maxDepth`/`maxNodes`/`frameId`).
3. **Skipped**: `snapshot` and `snapshotSettled` are omitted, and `snapshotSkippedReason` is one of the 8 `snake_case` values:

| `snapshotSkippedReason` | Cause |
| --- | --- |
| `dialog_active` | A JavaScript dialog opened before or during settle/capture. |
| `navigation_pending` | Unresolved navigation, document generation change, or tab nav-revision bump occurred (and did not finish within the bounded `<= 1,800 ms` auto-follow window when enabled). |
| `deadline_insufficient` | Remaining command budget fell below `MIN_INLINE_SNAPSHOT_DEADLINE_MS` (`750 ms`) or expired during capture. |
| `blocked_origin` | Live tab URL (including `pendingUrl`) failed origin policy validation. |
| `authority_changed` | Lease conflict/takeover, pause, active human handoff (`humanAuthority !== "active"` / handoff blocked), authority revision change, or attachment change occurred. |
| `tab_busy` | Out-of-lane capture (`browser_dialog` / `browser_wait`) could not acquire the normal action lane within its bounded wait (`400 ms` / `250 ms`). |
| `output_budget_exceeded` | Candidate serialized response exceeded the inline spill cutoff (`10,240 B`). |
| `capture_failed` | User detach, missing attachment/coordinators, superseded prepare-and-publish commit, or transient CDP/capture error. |

### Navigation Auto-Follow (`post-action-nav-follow.ts`)

When an action enables `allowNavigationFollow` (`browser_click`, form/type submit, `Enter`/`alt+ArrowLeft`/`alt+ArrowRight`, and `browser_dialog` `accept`) and the initial capture skips with `navigation_pending`:
- A single bounded auto-follow runs for up to **`1,800 ms`** (`NAV_AUTO_FOLLOW_MAX_MS`), clamped by the shared **`4,000 ms`** post-action pipeline deadline (`POST_ACTION_PIPELINE_MAX_MS`).
- Verifies a fresh post-dispatch load via `loaderId` / `docGen` / `navRev` transition before recapturing; exits immediately on dialog open, pause, handoff, lease loss, or attachment drift.
- For `204 No Content` / attachment downloads where Chrome sends only `Page.frameStoppedLoading` without `webNavigation.onErrorOccurred`, a **`50 ms` debounced** same-document idle fallback (`IDLE_FALLBACK_DEBOUNCE_MS`) lets the pipeline recapture on the unchanged document instead of hanging until the `1,800 ms` cap.

### Prepare-and-Publish Superseding Semantics

Inline captures pass `deferPublish: true` so an action never corrupts live refs if superseded mid-capture:
- `nextRefNum` increments monotonically within an attachment generation (high-water restart persistence across SW restarts is best-effort), never reusing `@eN` IDs even if a prepared capture is discarded.
- `preparedSnapshotPublishSeq` and `preparedFrameIdentityRev` (`frameIdentityRevision`) are sampled **after** `refreshFrameTree()` and stale child-frame pruning inside the snapshot lock.
- When `publish()` executes after read-authority checks and budget checks pass, it verifies tab identity, `attachmentGeneration`, `documentGeneration`, `startNavRev`, `frameIdentityRevision`, and `snapshotPublishSeq`. Any concurrent mismatch returns `false`, leaving previously published refs intact and reporting `snapshotSkippedReason: "capture_failed"`.

### Bounded Quiet-DOM Settle & Cleanup

Before inline capture (unless `skipSnapshotSettle` is set for `scroll`, `wait`, or `navigate` with `waitUntil != "commit"`), `waitForDomQuiet` runs a single bounded root-frame `Runtime.evaluate`:
- **Quiet window:** `100 ms` (`INLINE_SNAPSHOT_QUIET_MS`)
- **Max settle window:** `450 ms` (`INLINE_SNAPSHOT_MAX_SETTLE_MS`), further clamped by remaining capture deadline
- **Isolated world:** When `frameId` is not cached (e.g., after `waitUntil: "commit"`), falls back to a `Page.getFrameTree` root-frame lookup before calling `Page.createIsolatedWorld` (`worldName: "agy-dom-settle"`), falling back to the default world if lookup or isolated-world creation is unsupported
- **Host timer cap:** `maxSettleMs + 100 ms` (`HOST_SETTLE_TIMEOUT_BUFFER_MS`)
- **Cleanup:** `MutationObserver.disconnect()` and timer cleanup run unconditionally in `finish()`; abort/dialog signals resolve promptly and never throw or fail the already-confirmed action.

### Inline Budgets, Timing & Drain Ceiling

| Constant | Value | Purpose |
| --- | --- | --- |
| `INLINE_TARGET_RESPONSE_BYTES` | `9,472` | Target full serialized inline MCP response budget (`computeAdaptiveContentBudgetBytes` returns `max(0, 9,472 - measuredEnvelopeBytes)` directly) |
| `INLINE_SPILL_CUTOFF_BYTES` | `10,240` | Spill cutoff: first capture accepted directly when `<= 10,240 B`; above it retries or degrades to `output_budget_exceeded` |
| `doubleEscapeBudget` / `doubleEscapedInnerBytes` | `true` (inline) | Exact per-line and recapture UTF-8 byte accounting for the second JSON escaping pass inside the MCP `CallToolResult` text block (`snapshot-fallback.ts`), replacing the former heuristic `1.3` divisor and `8,192 B` inner cap |
| `INLINE_SNAPSHOT_MAX_STATIC_TEXT_CHARS` | `160` | Per-node `StaticText` character cap for inline snapshots |
| `INLINE_SNAPSHOT_MAX_NODES` | `400` | Maximum emitted nodes per inline snapshot |
| `MIN_INLINE_SNAPSHOT_DEADLINE_MS` | `750` | Minimum remaining command deadline required to attempt capture |
| `MAX_INLINE_SNAPSHOT_TIMEOUT_MS` | `2,500` | Hard cap on inline capture duration when `allowNavigationFollow` is disabled (reserving `500 ms` for caller reply) |
| `POST_ACTION_PIPELINE_MAX_MS` | `4,000` | Hard cap when `allowNavigationFollow` is enabled (shared across settle, nav auto-follow, and recapture; reserves `500 ms` for caller reply) |
| `NAV_AUTO_FOLLOW_MAX_MS` | `1,800` | Hard cap on single post-action navigation auto-follow wait |
| `IDLE_FALLBACK_DEBOUNCE_MS` | `50` | Debounce for stop-only (`Page.frameStoppedLoading`) same-doc idle fallback |
| `TAB_OPEN_INITIAL_LOAD_MAX_MS` | `2,000` | Initial-load wait cap for `browser_tab_open(includeSnapshot: true)` |
| `TAB_OPEN_ENRICH_CAP_MS` / `ENRICH_REPLY_RESERVE_MS` | `4,000` / `500` | Overall `browser_tab_open` enrichment cap and reply headroom reserve |
| `DIALOG_LANE_WAIT_MS` / `WAIT_LANE_WAIT_MS` | `400` / `250` | Bounded normal-lane wait for out-of-lane post-dialog / post-wait captures |
| `DEFAULT_FORCED_DETACH_CEILING_MS` | `10,000` | Forced-detach ceiling when an unresolved raw CDP command keeps the lane `draining` |

- **Unresolved raw CDP drain semantics:** When an underlying raw CDP command does not settle after cancel/deadline, the tab's execution lane remains in `draining` until completion or the `10 s` forced-detach ceiling (`DEFAULT_FORCED_DETACH_CEILING_MS`), preventing overlapping mutating commands or premature ref publication. Out-of-lane post-dialog captures wait up to `400 ms` and degrade cleanly to `snapshotSkippedReason: "tab_busy"` if the lane is still draining.
