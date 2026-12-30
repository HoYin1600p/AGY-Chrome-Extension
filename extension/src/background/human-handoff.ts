/**
 * Atomic per-tab human-handoff barrier, Chrome 154 privileged UI sender
 * verification, downgrade-only overlay sender verification, badge/notification
 * alerts, and dynamic overlay lifecycle controller.
 *
 * Strict DAG invariant: NEVER imports action-executor, tab-scheduler,
 * target-resolver, or debugger-transport (CdpPort).
 */

import type {
  ApprovalId,
  AutonomyMode,
  CommandName,
  HumanRequestStatus,
  RequestHumanOutput,
  Settings,
  TabRuntimeState,
  WaitCondition,
} from "../shared/generated/protocol.js";
import {
  DEFAULT_HANDOFF_DRAIN_CEILING_MS,
  DEFAULT_HANDOFF_TIMEOUT_MS,
  HANDOFF_PROMPT_MAX_CHARS,
  HANDOFF_REASON_MAX_CHARS,
  HANDOFF_STORAGE_KEY,
  OVERLAY_SUPPRESSION_MAX_MS,
} from "./m4-constants.js";
import type {
  ApprovalHumanDetails,
  HandoffState,
  HumanHandoffPort,
  OpenHandoffRecord,
  OverlayMessage,
  RequestHumanHandoffInput,
  ResolveHandoffFromUiInput,
} from "./m4-ports.js";
import { PolicyError, makeProtocolError, type SessionStorageLike } from "./min-policy.js";

// ---------------------------------------------------------------------------
// Shared UI Snapshot Types (consumed as `import type` by Popup & Side Panel)
// ---------------------------------------------------------------------------

export interface UiControlledTabSnapshot {
  readonly tabId: number;
  readonly title: string;
  readonly url: string;
  readonly runtimeState: TabRuntimeState;
  readonly hasActiveDialog?: boolean;
  readonly clientSessionId?: string;
}

export interface UiStateSnapshot {
  readonly connected: boolean;
  readonly profileLabel: string | null;
  readonly autonomyMode: AutonomyMode;
  readonly paused: boolean;
  readonly emergencyStopLatched: boolean;
  readonly settings: Settings;
  readonly fileSchemeAccess?: boolean;
  readonly pendingApprovals: ReadonlyArray<ApprovalHumanDetails>;
  readonly openHandoffs: ReadonlyArray<OpenHandoffRecord>;
  readonly controlledTabs: ReadonlyArray<UiControlledTabSnapshot>;
}

/**
 * Extended UI message union covering frozen `UiMessage` plus tab release from
 * Popup / Side Panel (Phase B router wiring handles `ui.release_tab`).
 */
export type ExtendedUiMessage =
  | { readonly type: "ui.get_state" }
  | { readonly type: "ui.pause"; readonly reason?: string }
  | { readonly type: "ui.resume" }
  | { readonly type: "ui.emergency_stop"; readonly reason?: string }
  | { readonly type: "ui.approve"; readonly approvalId: ApprovalId }
  | { readonly type: "ui.reject"; readonly approvalId: ApprovalId; readonly reason?: string }
  | {
      readonly type: "ui.handoff_resolve";
      readonly tabId: number;
      readonly handoffId: string;
      readonly status: Extract<HumanRequestStatus, "completed" | "approved" | "rejected">;
      readonly note?: string;
    }
  | { readonly type: "ui.settings_update"; readonly settings: Partial<Settings> }
  | { readonly type: "ui.release_tab"; readonly tabId: number };

// ---------------------------------------------------------------------------
// Privileged UI & Overlay Sender Verification (Chrome 154 Spike A / A3)
// ---------------------------------------------------------------------------

export interface RuntimeContextLike {
  readonly contextType?: string;
  readonly documentUrl?: string;
  readonly documentId?: string;
  readonly tabId?: number;
}

export interface RuntimeSenderApiLike {
  readonly id?: string;
  getURL(path: string): string;
  getContexts?: (filter: {
    contextTypes: Array<"POPUP" | "SIDE_PANEL">;
  }) => Promise<RuntimeContextLike[]>;
}

export interface MessageSenderLike {
  readonly id?: string;
  readonly tab?: { readonly id?: number };
  readonly frameId?: number;
  readonly origin?: string | null;
  readonly url?: string;
  readonly documentId?: string | null;
}

export type PrivilegedUiContextType = "POPUP" | "SIDE_PANEL";

export type VerifyPrivilegedUiSenderResult =
  | {
      readonly ok: true;
      readonly contextType: PrivilegedUiContextType;
      readonly url: string;
      readonly documentId?: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export type VerifyOverlaySenderResult =
  | {
      readonly ok: true;
      readonly tabId: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

function getDefaultRuntime(): RuntimeSenderApiLike | undefined {
  const rt = (globalThis as { chrome?: { runtime?: RuntimeSenderApiLike } }).chrome?.runtime;
  return rt;
}

/**
 * Exact Chrome 154 privileged UI sender verification (verified in Spike A/A3):
 * 1. `sender.id === runtime.id`
 * 2. `sender.tab === undefined` (never a content script or tab)
 * 3. `sender.frameId === undefined || sender.frameId === 0`
 * 4. If `sender.origin !== undefined`, require exact `"chrome-extension://" + runtime.id`
 * 5. Exact URL match against `getURL("popup.html")` (`POPUP`) or `getURL("sidepanel.html")` (`SIDE_PANEL`)
 * 6. `runtime.getContexts({ contextTypes: ["POPUP", "SIDE_PANEL"] })` contains a live context with
 *    `ctx.contextType === expectedType && ctx.documentUrl === sender.url && ctx.tabId === -1`
 * 7. If `sender.documentId !== undefined`, require non-empty string AND exact match with `ctx.documentId`
 *    (explicit `null` or malformed values are strictly rejected).
 *
 * Fails closed if `getContexts` is unavailable, throws, or returns invalid data.
 */
export async function verifyPrivilegedUiSender(
  sender: MessageSenderLike | undefined | null,
  runtime: RuntimeSenderApiLike | undefined = getDefaultRuntime(),
): Promise<VerifyPrivilegedUiSenderResult> {
  if (!sender || typeof sender !== "object") {
    return { ok: false, reason: "missing_sender" };
  }
  if (!runtime || typeof runtime.id !== "string" || runtime.id.length === 0) {
    return { ok: false, reason: "missing_runtime_id" };
  }
  if (sender.id !== runtime.id) {
    return { ok: false, reason: "extension_id_mismatch" };
  }
  if (sender.tab !== undefined) {
    return { ok: false, reason: "sender_has_tab" };
  }
  if (sender.frameId !== undefined && sender.frameId !== 0) {
    return { ok: false, reason: "invalid_frame_id" };
  }
  const expectedOrigin = `chrome-extension://${runtime.id}`;
  if (sender.origin !== undefined) {
    if (typeof sender.origin !== "string" || sender.origin !== expectedOrigin) {
      return { ok: false, reason: "origin_mismatch" };
    }
  }
  if (typeof sender.url !== "string") {
    return { ok: false, reason: "missing_sender_url" };
  }

  let popupUrl: string;
  let sidepanelUrl: string;
  try {
    popupUrl = runtime.getURL("popup.html");
    sidepanelUrl = runtime.getURL("sidepanel.html");
  } catch {
    return { ok: false, reason: "get_url_failed" };
  }

  let expectedType: PrivilegedUiContextType;
  if (sender.url === popupUrl) {
    expectedType = "POPUP";
  } else if (sender.url === sidepanelUrl) {
    expectedType = "SIDE_PANEL";
  } else {
    return { ok: false, reason: "url_mismatch" };
  }

  if (sender.documentId !== undefined) {
    if (typeof sender.documentId !== "string" || sender.documentId.length === 0) {
      return { ok: false, reason: "malformed_document_id" };
    }
  }

  if (typeof runtime.getContexts !== "function") {
    return { ok: false, reason: "get_contexts_unavailable" };
  }

  let contexts: RuntimeContextLike[];
  try {
    const result = await runtime.getContexts({ contextTypes: ["POPUP", "SIDE_PANEL"] });
    if (!Array.isArray(result)) {
      return { ok: false, reason: "get_contexts_invalid_response" };
    }
    contexts = result;
  } catch {
    return { ok: false, reason: "get_contexts_failed" };
  }

  const hasMatchingBaseContext = contexts.find(
    (ctx) =>
      ctx !== null &&
      typeof ctx === "object" &&
      ctx.contextType === expectedType &&
      ctx.documentUrl === sender.url &&
      ctx.tabId === -1 &&
      (sender.documentId === undefined || ctx.documentId === sender.documentId),
  );

  if (!hasMatchingBaseContext) {
    return {
      ok: false,
      reason: sender.documentId !== undefined ? "document_id_or_context_mismatch" : "no_live_context",
    };
  }

  return sender.documentId !== undefined
    ? { ok: true, contextType: expectedType, url: sender.url, documentId: sender.documentId }
    : { ok: true, contextType: expectedType, url: sender.url };
}

/**
 * Verifies a downgrade-only overlay sender (`overlay.pause` / `overlay.stop`).
 * Requires same extension ID and a valid numeric `sender.tab.id`.
 */
export function verifyOverlaySender(
  sender: MessageSenderLike | undefined | null,
  runtime: RuntimeSenderApiLike | undefined = getDefaultRuntime(),
): VerifyOverlaySenderResult {
  if (!sender || typeof sender !== "object") {
    return { ok: false, reason: "missing_sender" };
  }
  if (!runtime || typeof runtime.id !== "string" || runtime.id.length === 0) {
    return { ok: false, reason: "missing_runtime_id" };
  }
  if (sender.id !== runtime.id) {
    return { ok: false, reason: "extension_id_mismatch" };
  }
  const tabId = sender.tab?.id;
  if (typeof tabId !== "number" || !Number.isInteger(tabId) || tabId < 0) {
    return { ok: false, reason: "missing_tab_id" };
  }
  return { ok: true, tabId };
}

export const PRIVILEGED_UI_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  "ui.get_state",
  "ui.pause",
  "ui.resume",
  "ui.emergency_stop",
  "ui.approve",
  "ui.reject",
  "ui.handoff_resolve",
  "ui.settings_update",
  "ui.release_tab",
]);

export const DOWNGRADE_OVERLAY_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  "overlay.pause",
  "overlay.stop",
]);

export type AuthenticatedMessageResult =
  | { readonly kind: "privileged_ui"; readonly contextType: PrivilegedUiContextType }
  | { readonly kind: "overlay_downgrade"; readonly tabId: number; readonly type: "overlay.pause" | "overlay.stop" }
  | { readonly kind: "rejected"; readonly reason: string };

/**
 * Classifies and verifies an incoming `chrome.runtime.onMessage` payload.
 * Privileged `ui.*` messages from content scripts are strictly rejected and logged.
 * Overlay senders are strictly limited to downgrade-only `overlay.pause` / `overlay.stop`.
 */
export async function authenticateIncomingMessage(
  message: unknown,
  sender: MessageSenderLike | undefined | null,
  runtime: RuntimeSenderApiLike | undefined = getDefaultRuntime(),
  log: (msg: string) => void = (msg) => console.warn(msg),
): Promise<AuthenticatedMessageResult> {
  if (!message || typeof message !== "object" || typeof (message as { type?: unknown }).type !== "string") {
    return { kind: "rejected", reason: "invalid_message" };
  }
  const msgType = (message as { type: string }).type;

  if (PRIVILEGED_UI_MESSAGE_TYPES.has(msgType)) {
    const check = await verifyPrivilegedUiSender(sender, runtime);
    if (!check.ok) {
      log(`[agy-handoff] rejected privileged message "${msgType}" from unauthorized sender (${check.reason})`);
      return { kind: "rejected", reason: check.reason };
    }
    return { kind: "privileged_ui", contextType: check.contextType };
  }

  if (DOWNGRADE_OVERLAY_MESSAGE_TYPES.has(msgType)) {
    const check = verifyOverlaySender(sender, runtime);
    if (!check.ok) {
      log(`[agy-handoff] rejected overlay message "${msgType}" (${check.reason})`);
      return { kind: "rejected", reason: check.reason };
    }
    return {
      kind: "overlay_downgrade",
      tabId: check.tabId,
      type: msgType as "overlay.pause" | "overlay.stop",
    };
  }

  // Explicitly reject unknown/spoofed overlay messages attempting privilege escalation.
  if (msgType.startsWith("ui.") || msgType.startsWith("overlay.")) {
    log(`[agy-handoff] rejected disallowed message type "${msgType}"`);
    return { kind: "rejected", reason: "disallowed_message_type" };
  }

  return { kind: "rejected", reason: "unknown_message_type" };
}

// ---------------------------------------------------------------------------
// Badge, Notifications & Dynamic Overlay Sync Helpers
// ---------------------------------------------------------------------------

export interface ActionBadgeApiLike {
  setBadgeText?: (details: { text: string; tabId?: number }) => Promise<void> | void;
  setBadgeBackgroundColor?: (details: { color: string; tabId?: number }) => Promise<void> | void;
}

export interface NotificationsApiLike {
  create?: (
    notificationId: string,
    options: {
      type: "basic";
      iconUrl: string;
      title: string;
      message: string;
      priority?: number;
    },
  ) => Promise<string> | void;
  clear?: (notificationId: string) => Promise<boolean> | void;
}

export interface ScriptingApiLike {
  executeScript?: (injection: {
    target: { tabId: number };
    files: string[];
  }) => Promise<unknown>;
}

export interface TabsMessagingApiLike {
  get?: (tabId: number) => Promise<{ id?: number; url?: string } | undefined>;
  sendMessage?: (tabId: number, message: unknown) => Promise<unknown>;
}

const UNINJECTABLE_SCHEMES = new Set<string>([
  "chrome:",
  "chrome-extension:",
  "chrome-untrusted:",
  "chrome-search:",
  "edge:",
  "brave:",
  "devtools:",
  "view-source:",
  "file:",
  "about:",
  "javascript:",
  "data:",
  "blob:",
]);

const UNINJECTABLE_HOSTS = new Set<string>([
  "chromewebstore.google.com",
  "chrome.google.com",
]);

export function isInjectableTabUrl(rawUrl: string | undefined): boolean {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (UNINJECTABLE_SCHEMES.has(parsed.protocol)) return false;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (UNINJECTABLE_HOSTS.has(parsed.hostname)) {
    if (parsed.hostname === "chromewebstore.google.com") return false;
    if (parsed.pathname.startsWith("/webstore")) return false;
  }
  return true;
}

export interface OverlayStatePayload {
  readonly paused: boolean;
  readonly handoffState?: HandoffState;
  readonly reason?: string;
  readonly prompt?: string;
  readonly unmount?: boolean;
}

export interface OverlaySyncControllerOptions {
  readonly scripting?: ScriptingApiLike;
  readonly tabs?: TabsMessagingApiLike;
  readonly overlayScriptFile?: string;
  readonly isHudEnabled?: () => boolean;
  readonly isUrlAllowed?: (url: string) => boolean;
}

export interface OverlaySyncController {
  syncTab(tabId: number, state: OverlayStatePayload, knownUrl?: string): Promise<boolean>;
  removeTab(tabId: number): Promise<void>;
  suppress(tabId: number, token: string, maxMs?: number, hidePixels?: boolean): Promise<void>;
  restore(tabId: number, token: string): Promise<void>;
}

/**
 * Dynamic programmatic overlay injector/updater/remover using `chrome.scripting.executeScript`
 * and `chrome.tabs.sendMessage`. Cleanly ignores protected/uninjectable origins.
 */
export function createOverlaySyncController(
  options: OverlaySyncControllerOptions = {},
): OverlaySyncController {
  const scripting =
    options.scripting ??
    (globalThis as { chrome?: { scripting?: ScriptingApiLike } }).chrome?.scripting;
  const tabs =
    options.tabs ?? (globalThis as { chrome?: { tabs?: TabsMessagingApiLike } }).chrome?.tabs;
  const overlayScriptFile = options.overlayScriptFile ?? "content/overlay.js";
  const isHudEnabled = options.isHudEnabled ?? (() => true);
  const isUrlAllowed = options.isUrlAllowed;

  async function canInjectTab(tabId: number, knownUrl?: string): Promise<boolean> {
    let url = knownUrl;
    if (url === undefined) {
      if (typeof tabs?.get !== "function") return false;
      try {
        const tab = await tabs.get(tabId);
        url = tab?.url;
      } catch {
        return false;
      }
    }
    if (!isInjectableTabUrl(url)) return false;
    if (isUrlAllowed) {
      try {
        if (!isUrlAllowed(url!)) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  async function trySendMessage(tabId: number, message: OverlayMessage | { type: "overlay.state_update"; paused: boolean; unmount: true }): Promise<boolean> {
    if (typeof tabs?.sendMessage !== "function") return false;
    try {
      await tabs.sendMessage(tabId, message);
      return true;
    } catch {
      return false;
    }
  }

  return {
    async syncTab(tabId: number, state: OverlayStatePayload, knownUrl?: string): Promise<boolean> {
      if (state.unmount || !isHudEnabled()) {
        await trySendMessage(tabId, {
          type: "overlay.state_update",
          paused: state.paused,
          unmount: true,
        });
        return false;
      }

      if (!(await canInjectTab(tabId, knownUrl))) {
        return false;
      }

      const message: OverlayMessage = {
        type: "overlay.state_update",
        paused: state.paused,
        handoffState: state.handoffState,
        reason: state.reason,
        prompt: state.prompt,
      };

      // Fast path: update already-mounted overlay without re-injecting.
      if (await trySendMessage(tabId, message)) {
        return true;
      }

      // Inject idempotent closed Shadow-DOM overlay bundle and push initial state.
      if (typeof scripting?.executeScript !== "function") {
        return false;
      }
      try {
        await scripting.executeScript({
          target: { tabId },
          files: [overlayScriptFile],
        });
      } catch {
        return false;
      }

      return trySendMessage(tabId, message);
    },

    async removeTab(tabId: number): Promise<void> {
      await trySendMessage(tabId, {
        type: "overlay.state_update",
        paused: false,
        unmount: true,
      });
    },

    async suppress(tabId: number, token: string, maxMs = 5_000, hidePixels = true): Promise<void> {
      const clampedMs = Math.max(100, Math.min(OVERLAY_SUPPRESSION_MAX_MS, maxMs));
      const payload: OverlayMessage & { hidePixels?: boolean } = {
        type: "overlay.suppress",
        token,
        maxMs: clampedMs,
        hidePixels,
      };
      await trySendMessage(tabId, payload);
    },

    async restore(tabId: number, token: string): Promise<void> {
      await trySendMessage(tabId, {
        type: "overlay.restore",
        token,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Persisted Per-Tab Handoff Barrier State Machine
// ---------------------------------------------------------------------------

interface PersistedTabHandoffEntry {
  authorityRevision: number;
  open: OpenHandoffRecord | null;
}

interface PersistedHandoffStore {
  byTab: Record<string, PersistedTabHandoffEntry>;
}

interface ActiveHandoffWaiter {
  handoffId: string;
  tabId: number;
  clientSessionId: string;
  createdAtMs: number;
  resolve: (result: RequestHumanOutput) => void;
  reject: (error: unknown) => void;
}

export interface HandoffDrainContext {
  readonly handoffId: string;
  readonly authorityRevision: number;
  readonly deadlineAtMs: number;
  readonly signal: AbortSignal;
}

export interface HumanHandoffManagerOptions {
  readonly storage?: SessionStorageLike;
  readonly storageKey?: string;
  readonly now?: () => number;
  readonly createId?: () => string;
  readonly drainCeilingMs?: number;
  readonly defaultTimeoutMs?: number;
  readonly isGloballyPaused?: () => boolean;
  readonly getGlobalAuthorityEpoch?: () => number;
  readonly getPendingApprovalCount?: () => number;
  readonly drainTab?: (tabId: number, ctx: HandoffDrainContext) => Promise<void>;
  readonly onAuthorityBumped?: (tabId: number, authorityRevision: number, handoffId: string) => Promise<void> | void;
  readonly createLinkedApproval?: (input: {
    readonly handoffId: string;
    readonly tabId: number;
    readonly clientSessionId: string;
    readonly authorityRevision: number;
    readonly reason: string;
    readonly prompt: string;
    readonly expiresAtMs: number;
    readonly initialGlobalEpoch?: number;
    readonly input: RequestHumanHandoffInput;
  }) => Promise<ApprovalId | undefined>;
  readonly onLinkedApprovalPublished?: (
    approvalId: ApprovalId,
    tabId: number,
    handoffId: string,
    context?: {
      readonly initialGlobalEpoch?: number;
      readonly fromStartupReconcile?: boolean;
    },
  ) =>
    | "published"
    | "expired"
    | "unavailable"
    | void
    | Promise<"published" | "expired" | "unavailable" | void>;
  readonly onLinkedApprovalRetired?: (
    approvalId: ApprovalId,
    reason: string,
  ) => boolean | void | Promise<boolean | void>;
  readonly onLinkedApprovalResolved?: (
    approvalId: ApprovalId,
    status: Extract<HumanRequestStatus, "approved" | "rejected">,
    note?: string,
  ) => Promise<boolean | void> | boolean | void;
  readonly onLinkedApprovalRetirementFailed?: (
    approvalId: ApprovalId,
    tabId: number,
    handoffId: string,
    reason: string,
  ) => void | Promise<void>;
  readonly actionBadge?: ActionBadgeApiLike;
  readonly notifications?: NotificationsApiLike;
  readonly notificationIconUrl?: string;
  readonly overlaySync?: OverlaySyncController;
}

export interface HumanHandoffManager extends HumanHandoffPort {
  /** Updates the Chrome toolbar action badge ("!") reflecting pending approvals + handoffs. */
  refreshAttentionBadge(): Promise<void>;
  /** Fires a Chrome notification for a newly pending approval request. */
  notifyPendingApproval(
    details: ApprovalHumanDetails,
    isStillPending?: () => boolean,
  ): Promise<void>;
  /** Clears a Chrome notification for an approval request that is no longer pending. */
  clearApprovalNotification(approvalId: ApprovalId): Promise<void>;
  /** Marks a pending drain as settled for the specified `handoffId`, advancing to `waiting_for_human`. */
  markDrainSettled(tabId: number, handoffId: string): Promise<boolean>;
  /** Syncs the overlay pill for a controlled tab based on current global pause + handoff state. */
  syncOverlayForTab(tabId: number, knownUrl?: string): Promise<boolean>;
  /** Publishes a linked approval strictly under the tab resolve lock while the exact handoff remains open. */
  publishLinkedApprovalForOpenHandoff(
    tabId: number,
    handoffId: string,
    approvalId: ApprovalId,
  ): Promise<"published" | "expired" | "unavailable" | "not_open">;
  /** Syncs all tabs that currently have open handoffs (e.g. after global pause/resume). */
  syncAllOpenOverlays(): Promise<void>;
}

const DEFAULT_NOTIFICATION_ICON = "icons/icon-128.png";

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

function defaultCreateId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return `handoff_${hex}`;
}

function isValidHandoffState(value: unknown): value is HandoffState {
  return value === "active" || value === "handoff_pending" || value === "waiting_for_human";
}

function sanitizePersistedRecord(raw: unknown): OpenHandoffRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.handoffId !== "string" ||
    r.handoffId.length === 0 ||
    typeof r.tabId !== "number" ||
    !Number.isInteger(r.tabId) ||
    typeof r.clientSessionId !== "string" ||
    typeof r.reason !== "string" ||
    typeof r.prompt !== "string" ||
    !isValidHandoffState(r.state) ||
    typeof r.authorityRevision !== "number" ||
    typeof r.createdAtMs !== "number"
  ) {
    return null;
  }
  return {
    handoffId: r.handoffId,
    tabId: r.tabId,
    clientSessionId: r.clientSessionId,
    reason: r.reason,
    prompt: r.prompt,
    state: r.state,
    authorityRevision: r.authorityRevision,
    createdAtMs: r.createdAtMs,
    ...(typeof r.expiresAtMs === "number" ? { expiresAtMs: r.expiresAtMs } : {}),
    ...(typeof r.approvalId === "string" ? { approvalId: r.approvalId } : {}),
    ...(typeof r.requireApproval === "boolean" ? { requireApproval: r.requireApproval } : {}),
    ...(typeof r.drainUnresolved === "boolean" ? { drainUnresolved: r.drainUnresolved } : {}),
  };
}

export function createHumanHandoffManager(
  options: HumanHandoffManagerOptions = {},
): HumanHandoffManager {
  const storage =
    options.storage ??
    (globalThis as { chrome?: { storage?: { session?: SessionStorageLike } } }).chrome?.storage
      ?.session;
  const storageKey = options.storageKey ?? HANDOFF_STORAGE_KEY;
  const now = options.now ?? (() => Date.now());
  const createId = options.createId ?? defaultCreateId;
  const drainCeilingMs = options.drainCeilingMs ?? DEFAULT_HANDOFF_DRAIN_CEILING_MS;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_HANDOFF_TIMEOUT_MS;
  const isGloballyPaused = options.isGloballyPaused ?? (() => false);
  const getPendingApprovalCount = options.getPendingApprovalCount ?? (() => 0);
  const actionBadge =
    options.actionBadge ??
    (globalThis as { chrome?: { action?: ActionBadgeApiLike } }).chrome?.action;
  const notifications =
    options.notifications ??
    (globalThis as { chrome?: { notifications?: NotificationsApiLike } }).chrome?.notifications;
  const notificationIconUrl = options.notificationIconUrl ?? DEFAULT_NOTIFICATION_ICON;
  const overlaySync = options.overlaySync;

  const entriesByTab = new Map<number, PersistedTabHandoffEntry>();
  const waitersByHandoffId = new Map<string, Set<ActiveHandoffWaiter>>();
  const listeners = new Set<(tabId: number, record: OpenHandoffRecord | null) => void>();

  let initPromise: Promise<void> | null = null;
  let initialized = false;
  let persistChain: Promise<void> = Promise.resolve();
  // Tabs with an in-flight persist-before-clear write (tabId -> handoffId); live entry.open remains non-null until write resolves.
  const pendingClears = new Map<number, string>();
  // Per-tab resolution lock serializing concurrent resolveFromUi calls.
  const resolveChainByTab = new Map<number, Promise<void>>();
  // Tabs mutated synchronously before hydration completed take precedence over hydrated snapshot.
  const preHydrationTouchedTabs = new Set<number>();

  function withTabResolveLock<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
    const prev = resolveChainByTab.get(tabId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    resolveChainByTab.set(tabId, chained);
    return prev.then(fn).finally(() => {
      release();
      if (resolveChainByTab.get(tabId) === chained) {
        resolveChainByTab.delete(tabId);
      }
    });
  }

  function getOrCreateEntry(tabId: number): PersistedTabHandoffEntry {
    let entry = entriesByTab.get(tabId);
    if (!entry) {
      entry = { authorityRevision: 0, open: null };
      entriesByTab.set(tabId, entry);
    }
    return entry;
  }

  function snapshotPersisted(): PersistedHandoffStore {
    const byTab: Record<string, PersistedTabHandoffEntry> = {};
    for (const [tabId, entry] of entriesByTab.entries()) {
      const clearingId = pendingClears.get(tabId);
      const effectiveOpen =
        entry.open && clearingId === entry.open.handoffId ? null : entry.open;
      if (entry.authorityRevision === 0 && effectiveOpen === null) continue;
      byTab[String(tabId)] = {
        authorityRevision: entry.authorityRevision,
        open: effectiveOpen ? { ...effectiveOpen } : null,
      };
    }
    return { byTab };
  }

  function persistState(): Promise<void> {
    if (!storage) return Promise.resolve();
    const nextPersist = persistChain
      .catch(() => undefined)
      .then(async () => {
        const snapshot = snapshotPersisted();
        await storage.set({ [storageKey]: snapshot });
      });
    persistChain = nextPersist.catch(() => undefined);
    return nextPersist;
  }

  function persistStateWithTabClear(tabId: number, handoffId: string): Promise<boolean> {
    if (!storage) {
      const cur = entriesByTab.get(tabId)?.open;
      return Promise.resolve(
        Boolean(cur && cur.handoffId === handoffId && cur.state === "waiting_for_human"),
      );
    }
    const nextPersist = persistChain
      .catch(() => undefined)
      .then(async () => {
        const curEntry = entriesByTab.get(tabId);
        if (
          !curEntry?.open ||
          curEntry.open.handoffId !== handoffId ||
          curEntry.open.state !== "waiting_for_human"
        ) {
          return false;
        }
        pendingClears.set(tabId, handoffId);
        try {
          const snapshot = snapshotPersisted();
          await storage.set({ [storageKey]: snapshot });
          return true;
        } catch (err) {
          if (pendingClears.get(tabId) === handoffId) {
            pendingClears.delete(tabId);
          }
          throw err;
        }
      });
    persistChain = nextPersist.then(
      () => undefined,
      () => undefined,
    );
    return nextPersist;
  }

  function notifyListeners(tabId: number, record: OpenHandoffRecord | null): void {
    const copy = record ? { ...record } : null;
    for (const listener of listeners) {
      try {
        listener(tabId, copy);
      } catch (err) {
        console.warn("[agy-handoff] subscriber threw", err);
      }
    }
  }

  async function refreshAttentionBadge(): Promise<void> {
    if (!actionBadge?.setBadgeText) return;
    let total = 0;
    for (const entry of entriesByTab.values()) {
      if (entry.open) total += 1;
    }
    try {
      total += Math.max(0, getPendingApprovalCount());
    } catch {
      // Ignore badge provider errors.
    }
    try {
      if (total > 0) {
        await actionBadge.setBadgeText({ text: "!" });
        await actionBadge.setBadgeBackgroundColor?.({ color: "#dc2626" });
      } else {
        await actionBadge.setBadgeText({ text: "" });
      }
    } catch {
      // Non-fatal in environments without toolbar action API.
    }
  }

  async function notifyHandoff(record: OpenHandoffRecord): Promise<void> {
    if (!notifications?.create) return;
    const notifId = `agy_handoff_${record.handoffId}`;
    try {
      const title = record.drainUnresolved
        ? `Action Needed (Tab ${record.tabId} — Draining)`
        : `Action Needed (Tab ${record.tabId})`;
      await notifications.create(notifId, {
        type: "basic",
        iconUrl: notificationIconUrl,
        title,
        message: truncate(record.reason || record.prompt, 240),
        priority: 2,
      });
    } catch {
      return;
    }
    const liveOpen = entriesByTab.get(record.tabId)?.open ?? null;
    if (!liveOpen || liveOpen.handoffId !== record.handoffId) {
      await clearHandoffNotification(record.handoffId);
    }
  }

  async function clearHandoffNotification(handoffId: string): Promise<void> {
    if (!notifications?.clear) return;
    try {
      await notifications.clear(`agy_handoff_${handoffId}`);
    } catch {
      // Non-fatal.
    }
  }

  async function clearApprovalNotification(approvalId: ApprovalId): Promise<void> {
    if (!notifications?.clear) return;
    try {
      await notifications.clear(`agy_approval_${approvalId}`);
    } catch {
      // Non-fatal.
    }
  }

  async function notifyPendingApproval(
    details: ApprovalHumanDetails,
    isStillPending?: () => boolean,
  ): Promise<void> {
    await refreshAttentionBadge();
    if (!notifications?.create) return;
    const isEligible = (): boolean => {
      if (details.expiresAtMs <= now()) return false;
      if (isStillPending) {
        let pending: boolean;
        try {
          pending = isStillPending();
        } catch {
          pending = false;
        }
        if (!pending) return false;
      }
      if (details.commandName === "browser_request_human") {
        const open = entriesByTab.get(details.tabId)?.open ?? null;
        if (!open || open.approvalId !== details.approvalId) {
          return false;
        }
      }
      return true;
    };
    if (!isEligible()) return;
    try {
      await notifications.create(`agy_approval_${details.approvalId}`, {
        type: "basic",
        iconUrl: notificationIconUrl,
        title: `Approval Required (${details.commandName})`,
        message: truncate(details.summary || details.actionDescription, 240),
        priority: 2,
      });
    } catch {
      return;
    }
    if (!isEligible()) {
      await clearApprovalNotification(details.approvalId);
    }
  }

  async function syncOverlayForTab(tabId: number, knownUrl?: string): Promise<boolean> {
    if (!overlaySync) return false;
    const entry = entriesByTab.get(tabId);
    const open = entry?.open ?? null;
    return overlaySync.syncTab(
      tabId,
      {
        paused: isGloballyPaused(),
        handoffState: open ? open.state : "active",
        reason: open?.reason,
        prompt: open?.prompt,
      },
      knownUrl,
    );
  }

  async function syncAllOpenOverlays(): Promise<void> {
    if (!overlaySync) return;
    const tasks: Promise<boolean>[] = [];
    for (const [tabId, entry] of entriesByTab.entries()) {
      if (entry.open) {
        tasks.push(syncOverlayForTab(tabId));
      }
    }
    await Promise.all(tasks);
  }

  async function ensureInit(): Promise<void> {
    if (initialized) return;
    if (initPromise) return initPromise;
    const pending = (async () => {
      let promotedAny = false;
      if (storage) {
        const raw = await storage.get(storageKey);
        const stored = raw?.[storageKey] as PersistedHandoffStore | undefined;
        if (stored && typeof stored === "object" && stored.byTab && typeof stored.byTab === "object") {
          for (const [rawTabId, rawEntry] of Object.entries(stored.byTab)) {
            const tabId = Number(rawTabId);
            if (!Number.isInteger(tabId) || tabId < 0) continue;
            if (preHydrationTouchedTabs.has(tabId)) continue;
            if (!rawEntry || typeof rawEntry !== "object") continue;
            const rev =
              typeof rawEntry.authorityRevision === "number" &&
              Number.isInteger(rawEntry.authorityRevision) &&
              rawEntry.authorityRevision >= 0
                ? rawEntry.authorityRevision
                : 0;
            const rawOpen = sanitizePersistedRecord(rawEntry.open);
            // Fresh service worker has zero in-flight operations; promote persisted
            // `handoff_pending` records so they never stay permanently wedged.
            const open =
              rawOpen && rawOpen.state === "handoff_pending"
                ? { ...rawOpen, state: "waiting_for_human" as const, drainUnresolved: false }
                : rawOpen;
            if (rawOpen && rawOpen.state === "handoff_pending") {
              promotedAny = true;
            }
            entriesByTab.set(tabId, {
              authorityRevision: open ? Math.max(rev, open.authorityRevision) : rev,
              open,
            });
          }
        }
      }
      initialized = true;
      if (promotedAny) {
        await persistState();
      }
      await refreshAttentionBadge();
    })();
    initPromise = pending;
    try {
      await pending;
    } catch (err) {
      if (initPromise === pending) {
        initPromise = null;
      }
      throw err;
    }
  }

  function getTabState(tabId: number): HandoffState {
    return entriesByTab.get(tabId)?.open?.state ?? "active";
  }

  function getTabAuthorityRevision(tabId: number): number {
    return entriesByTab.get(tabId)?.authorityRevision ?? 0;
  }

  function getOpenHandoff(tabId: number): OpenHandoffRecord | null {
    const open = entriesByTab.get(tabId)?.open;
    return open ? { ...open } : null;
  }

  function listOpenHandoffs(): OpenHandoffRecord[] {
    const out: OpenHandoffRecord[] = [];
    for (const entry of entriesByTab.values()) {
      if (entry.open) out.push({ ...entry.open });
    }
    out.sort((a, b) => a.createdAtMs - b.createdAtMs || a.tabId - b.tabId);
    return out;
  }

  function isAdmissionBlocked(tabId: number): boolean {
    return getTabState(tabId) !== "active";
  }

  function isOperationAllowedDuringHandoff(
    tabId: number,
    commandName: CommandName,
    waitKind?: WaitCondition["kind"],
  ): boolean {
    if (!isAdmissionBlocked(tabId)) return true;
    if (commandName === "browser_request_human") return true;
    if (commandName === "browser_status" || commandName === "browser_tab_list") return true;
    if (commandName === "browser_wait" && waitKind === "approval") return true;
    return false;
  }

  function awaitOpenHandoff(
    record: OpenHandoffRecord,
    deadlineAtMs: number,
    signal: AbortSignal,
  ): Promise<RequestHumanOutput> {
    const startMs = now();
    return new Promise<RequestHumanOutput>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const waiter: ActiveHandoffWaiter = {
        handoffId: record.handoffId,
        tabId: record.tabId,
        clientSessionId: record.clientSessionId,
        createdAtMs: startMs,
        resolve: (result) => {
          finish(result);
        },
        reject: (err) => {
          fail(err);
        },
      };

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        signal.removeEventListener("abort", onAbort);
        const set = waitersByHandoffId.get(record.handoffId);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) waitersByHandoffId.delete(record.handoffId);
        }
      };

      const finish = (result: RequestHumanOutput) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onAbort = () => {
        const latest = entriesByTab.get(record.tabId)?.open;
        finish({
          tabId: record.tabId,
          status: "cancelled",
          elapsedMs: Math.max(0, now() - startMs),
          approvalId: latest?.handoffId === record.handoffId ? (latest.approvalId ?? null) : null,
          note: null,
        });
      };

      if (signal.aborted) {
        onAbort();
        return;
      }

      let set = waitersByHandoffId.get(record.handoffId);
      if (!set) {
        set = new Set();
        waitersByHandoffId.set(record.handoffId, set);
      }
      set.add(waiter);
      signal.addEventListener("abort", onAbort, { once: true });

      const remainingMs = Math.max(0, deadlineAtMs - now());
      timer = setTimeout(() => {
        // Timeout does NOT clear the per-tab waiting_for_human / handoff_pending barrier!
        const latest = entriesByTab.get(record.tabId)?.open;
        finish({
          tabId: record.tabId,
          status: "timed_out",
          elapsedMs: Math.max(0, now() - startMs),
          approvalId: latest?.handoffId === record.handoffId ? (latest.approvalId ?? null) : null,
          note: null,
        });
      }, remainingMs);
    });
  }

  function resolveWaitersForHandoff(
    handoffId: string,
    tabId: number,
    status: HumanRequestStatus,
    approvalId: ApprovalId | null,
    note: string | null,
  ): void {
    const waiters = waitersByHandoffId.get(handoffId);
    if (!waiters) return;
    const copy = [...waiters];
    waitersByHandoffId.delete(handoffId);
    const ts = now();
    for (const waiter of copy) {
      waiter.resolve({
        tabId,
        status,
        elapsedMs: Math.max(0, ts - waiter.createdAtMs),
        approvalId,
        note,
      });
    }
  }

  function rejectWaitersForHandoff(handoffId: string, error: unknown): void {
    const waiters = waitersByHandoffId.get(handoffId);
    if (!waiters) return;
    const copy = [...waiters];
    waitersByHandoffId.delete(handoffId);
    for (const waiter of copy) {
      waiter.reject(error);
    }
  }

  async function transitionDrainState(
    tabId: number,
    handoffId: string,
    next: { state: HandoffState; drainUnresolved: boolean },
  ): Promise<boolean> {
    const entry = entriesByTab.get(tabId);
    if (!entry?.open || entry.open.handoffId !== handoffId) return false;
    entry.open = {
      ...entry.open,
      state: next.state,
      drainUnresolved: next.drainUnresolved,
    };
    preHydrationTouchedTabs.add(tabId);
    notifyListeners(tabId, entry.open);
    await persistState();
    void refreshAttentionBadge();
    void notifyHandoff(entry.open);
    void syncOverlayForTab(tabId);
    return true;
  }

  async function requestHuman(input: RequestHumanHandoffInput): Promise<RequestHumanOutput> {
    const initialGlobalEpoch = options.getGlobalAuthorityEpoch?.();
    await ensureInit();

    const { tabId } = input.params;
    const clientSessionId = input.env.clientSessionId;
    const requestedTimeout =
      typeof input.params.timeoutMs === "number" && input.params.timeoutMs > 0
        ? input.params.timeoutMs
        : defaultTimeoutMs;
    const effectiveDeadline = Math.min(input.deadlineAtMs, now() + requestedTimeout);

    const existing = entriesByTab.get(tabId)?.open ?? null;
    if (existing) {
      if (existing.clientSessionId !== clientSessionId) {
        throw new PolicyError(
          makeProtocolError(
            "TAB_LEASE_CONFLICT",
            `Tab ${tabId} already has an active human handoff owned by another client.`,
            "not_started",
            false,
          ),
        );
      }
      // Same client re-attaches cleanly to the existing open handoff request.
      return awaitOpenHandoff(existing, effectiveDeadline, input.signal);
    }

    if (input.params.requireApproval && !options.createLinkedApproval) {
      throw new PolicyError(
        makeProtocolError(
          "ACTION_DENIED_BY_POLICY",
          "Cannot open a handoff requiring approval because no approval linker is configured.",
          "not_started",
          false,
        ),
      );
    }

    // Synchronous handoff_pending barrier + per-tab authorityRevision bump
    // BEFORE invoking any async drain callback or creating any linked approval.
    const createdAtMs = now();
    const handoffId = createId();
    const entry = getOrCreateEntry(tabId);
    const nextAuthorityRevision = entry.authorityRevision + 1;
    entry.authorityRevision = nextAuthorityRevision;

    const record: OpenHandoffRecord = {
      handoffId,
      tabId,
      clientSessionId,
      reason: truncate(input.params.reason, HANDOFF_REASON_MAX_CHARS),
      prompt: truncate(input.params.prompt, HANDOFF_PROMPT_MAX_CHARS),
      state: "handoff_pending",
      authorityRevision: nextAuthorityRevision,
      createdAtMs,
      expiresAtMs: effectiveDeadline,
      ...(input.params.requireApproval ? { requireApproval: true } : {}),
      drainUnresolved: false,
    };

    entry.open = record;
    preHydrationTouchedTabs.add(tabId);

    // Register the waiter BEFORE any awaits so concurrent UI resolution cannot race past us.
    const waiterPromise = awaitOpenHandoff(record, effectiveDeadline, input.signal);

    const rollbackHandoffSetup = async (cause: unknown): Promise<RequestHumanOutput> => {
      const failure = cause instanceof Error ? cause : new Error(String(cause));
      let cleared = false;
      await withTabResolveLock(tabId, async () => {
        const liveEntry = entriesByTab.get(tabId);
        if (liveEntry?.open && liveEntry.open.handoffId === handoffId) {
          liveEntry.open = null;
          preHydrationTouchedTabs.add(tabId);
          cleared = true;
          notifyListeners(tabId, null);
        }
      });
      if (!cleared) {
        return waiterPromise;
      }
      void waiterPromise.catch(() => undefined);
      rejectWaitersForHandoff(handoffId, failure);
      void clearHandoffNotification(handoffId);
      void refreshAttentionBadge();
      void syncOverlayForTab(tabId);
      await persistState().catch(() => undefined);
      throw failure;
    };

    const retireUnattachedApproval = async (
      approvalId: ApprovalId,
      reason: string,
    ): Promise<void> => {
      const retireFn = options.onLinkedApprovalRetired;
      if (!retireFn && !options.onLinkedApprovalResolved) return;
      let retired = false;
      let threw = false;
      try {
        const result = retireFn
          ? await retireFn(approvalId, reason)
          : await options.onLinkedApprovalResolved!(approvalId, "rejected", reason);
        retired = result !== false;
      } catch (err) {
        threw = true;
        console.warn("[agy-handoff] failed to retire late linked approval", err);
      }
      if (!retired) {
        if (!threw) {
          console.warn(
            `[agy-handoff] late linked approval retirement returned false (approvalId=${approvalId}, tabId=${tabId}, handoffId=${handoffId}, reason=${reason})`,
          );
        }
        try {
          await options.onLinkedApprovalRetirementFailed?.(
            approvalId,
            tabId,
            handoffId,
            reason,
          );
        } catch (err) {
          console.warn(
            "[agy-handoff] onLinkedApprovalRetirementFailed hook failed",
            err,
          );
        }
      }
    };

    // Synchronous barrier notification + persistence.
    notifyListeners(tabId, record);
    const initialPersist = persistState();
    initialPersist.catch(() => undefined);
    void refreshAttentionBadge();
    void syncOverlayForTab(tabId);

    if (options.onAuthorityBumped) {
      try {
        await options.onAuthorityBumped(tabId, nextAuthorityRevision, handoffId);
      } catch (err) {
        console.warn("[agy-handoff] onAuthorityBumped hook failed", err);
      }
    }

    try {
      await initialPersist;
    } catch (err) {
      return rollbackHandoffSetup(err);
    }

    // Run bounded drain callback while retaining handoff_pending barrier.
    if (options.drainTab) {
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      const drainController = new AbortController();
      const drainDeadlineAtMs = now() + Math.max(0, drainCeilingMs);

      const drainPromise = Promise.resolve().then(() =>
        options.drainTab!(tabId, {
          handoffId,
          authorityRevision: nextAuthorityRevision,
          deadlineAtMs: drainDeadlineAtMs,
          signal: drainController.signal,
        }),
      );

      let drainTimedOut = false;
      let drainFailed = false;

      const timeoutPromise = new Promise<"timeout">((resolve) => {
        drainTimer = setTimeout(() => {
          drainTimedOut = true;
          drainController.abort();
          resolve("timeout");
        }, Math.max(0, drainCeilingMs));
      });

      const outcome = await Promise.race([
        drainPromise.then(
          () => "settled" as const,
          () => {
            drainFailed = true;
            return "failed" as const;
          },
        ),
        timeoutPromise,
      ]);

      if (drainTimer !== null) {
        clearTimeout(drainTimer);
      }

      if (outcome === "timeout" || outcome === "failed" || drainTimedOut || drainFailed) {
        // Retain handoff_pending barrier and expose drainUnresolved: true to Popup/Side Panel.
        try {
          await transitionDrainState(tabId, handoffId, {
            state: "handoff_pending",
            drainUnresolved: true,
          });
        } catch (err) {
          return rollbackHandoffSetup(err);
        }

        // If the underlying drain promise settles later for the same handoff, advance cleanly.
        if (outcome === "timeout") {
          void drainPromise.then(
            () => {
              void transitionDrainState(tabId, handoffId, {
                state: "waiting_for_human",
                drainUnresolved: false,
              }).catch(() => undefined);
            },
            () => undefined,
          );
        }
      } else {
        try {
          await transitionDrainState(tabId, handoffId, {
            state: "waiting_for_human",
            drainUnresolved: false,
          });
        } catch (err) {
          return rollbackHandoffSetup(err);
        }
      }
    } else {
      try {
        await transitionDrainState(tabId, handoffId, {
          state: "waiting_for_human",
          drainUnresolved: false,
        });
      } catch (err) {
        return rollbackHandoffSetup(err);
      }
    }

    // Create linked approval strictly AFTER bumping per-tab authorityRevision.
    if (input.params.requireApproval) {
      const failClosed = async (cause: unknown): Promise<RequestHumanOutput> => {
        const failure =
          cause instanceof Error
            ? cause
            : new Error("Failed to create required linked approval for human handoff.");
        return rollbackHandoffSetup(failure);
      };

      const currentEntry = entriesByTab.get(tabId);
      if (currentEntry?.open && currentEntry.open.handoffId === handoffId) {
        let approvalId: ApprovalId | undefined;
        try {
          approvalId = await options.createLinkedApproval!({
            handoffId,
            tabId,
            clientSessionId,
            authorityRevision: nextAuthorityRevision,
            reason: record.reason,
            prompt: record.prompt,
            expiresAtMs: effectiveDeadline,
            initialGlobalEpoch,
            input,
          });
        } catch (err) {
          return failClosed(err);
        }

        if (!approvalId) {
          return failClosed(
            new PolicyError(
              makeProtocolError(
                "ACTION_DENIED_BY_POLICY",
                "Required linked approval creation returned no approvalId.",
                "not_started",
                false,
              ),
            ),
          );
        }

        let attached = false;
        let attachPersistFailed = false;
        let attachCleared = false;
        let attachPersistError: unknown = null;
        await withTabResolveLock(tabId, async () => {
          const liveEntry = entriesByTab.get(tabId);
          if (liveEntry?.open && liveEntry.open.handoffId === handoffId) {
            liveEntry.open = { ...liveEntry.open, approvalId };
            preHydrationTouchedTabs.add(tabId);
            attached = true;
            try {
              await persistState();
              // "published", undefined, "expired", and "unavailable" are all non-failure outcomes:
              // preserve liveEntry.open so the waiting_for_human barrier and Reject
              // recovery remain intact while waiters settle normally.
              const publishOutcome = await options.onLinkedApprovalPublished?.(
                approvalId,
                tabId,
                handoffId,
                { initialGlobalEpoch, fromStartupReconcile: false },
              );
              void publishOutcome;
              const stillOpen = entriesByTab.get(tabId)?.open;
              if (stillOpen && stillOpen.handoffId === handoffId) {
                notifyListeners(tabId, stillOpen);
                void refreshAttentionBadge();
              }
            } catch (err) {
              attachPersistFailed = true;
              attachPersistError = err;
              attached = false;
              const currentLiveEntry = entriesByTab.get(tabId);
              if (currentLiveEntry?.open && currentLiveEntry.open.handoffId === handoffId) {
                currentLiveEntry.open = null;
                preHydrationTouchedTabs.add(tabId);
                attachCleared = true;
                notifyListeners(tabId, null);
              }
            }
          }
        });
        if (attachPersistFailed) {
          if (!attachCleared) {
            await retireUnattachedApproval(approvalId, "handoff_attach_persist_failed");
            return waiterPromise;
          }
          const failure =
            attachPersistError instanceof Error
              ? attachPersistError
              : new Error("Failed to persist linked approval attachment for human handoff.");
          void waiterPromise.catch(() => undefined);
          rejectWaitersForHandoff(handoffId, failure);
          void clearHandoffNotification(handoffId);
          void refreshAttentionBadge();
          void syncOverlayForTab(tabId);
          await persistState().catch(() => undefined);
          await retireUnattachedApproval(approvalId, "handoff_attach_persist_failed");
          throw failure;
        }
        if (!attached) {
          await retireUnattachedApproval(approvalId, "handoff_already_resolved");
        }
      }
    }

    return waiterPromise;
  }

  async function markDrainSettled(tabId: number, handoffId: string): Promise<boolean> {
    await ensureInit();
    const entry = entriesByTab.get(tabId);
    if (!entry?.open || entry.open.handoffId !== handoffId) return false;
    if (entry.open.state !== "handoff_pending") return false;
    return transitionDrainState(tabId, handoffId, {
      state: "waiting_for_human",
      drainUnresolved: false,
    });
  }

  async function resolveFromUi(input: ResolveHandoffFromUiInput): Promise<boolean> {
    await ensureInit();
    return withTabResolveLock(input.tabId, async () => {
      const entry = entriesByTab.get(input.tabId);
      const open = entry?.open ?? null;
      if (!open) return false;
      // Exact handoffId guard prevents delayed UI actions from clearing a newer handoff.
      if (open.handoffId !== input.handoffId) return false;
      // Block resolution while the handoff drain barrier has not settled.
      if (open.state !== "waiting_for_human") return false;
      // Block non-rejection resolution if a required linked approval has not been created yet;
      // always allow Reject so an interrupted handoff never permanently wedges the tab.
      if (open.requireApproval && !open.approvalId && input.status !== "rejected") {
        return false;
      }

      const approvalId = open.approvalId ?? null;
      const note = input.note !== undefined ? input.note : null;

      if (approvalId && input.status === "completed") {
        return false;
      }

      if (
        approvalId &&
        options.onLinkedApprovalResolved &&
        (input.status === "approved" || input.status === "rejected")
      ) {
        try {
          const result = await options.onLinkedApprovalResolved(approvalId, input.status, input.note);
          if (result === false) {
            return false;
          }
        } catch (err) {
          console.warn("[agy-handoff] onLinkedApprovalResolved failed", err);
          return false;
        }
      }

      // Re-verify live handoff identity and state after awaiting linked approval resolution.
      const recheckedEntry = entriesByTab.get(input.tabId);
      if (
        recheckedEntry !== entry ||
        !recheckedEntry?.open ||
        recheckedEntry.open.handoffId !== input.handoffId ||
        recheckedEntry.open.state !== "waiting_for_human"
      ) {
        return false;
      }

      // Persist-before-clear: write proposed `open: null` snapshot while keeping live `entry.open`
      // non-null so `isAdmissionBlocked()` remains `true` throughout the async storage write.
      try {
        const persisted = await persistStateWithTabClear(input.tabId, input.handoffId);
        if (!persisted) return false;

        const postPersistEntry = entriesByTab.get(input.tabId);
        if (
          postPersistEntry !== entry ||
          !postPersistEntry?.open ||
          postPersistEntry.open.handoffId !== input.handoffId ||
          postPersistEntry.open.state !== "waiting_for_human"
        ) {
          return false;
        }

        postPersistEntry.open = null;
        preHydrationTouchedTabs.add(input.tabId);
      } finally {
        if (pendingClears.get(input.tabId) === input.handoffId) {
          pendingClears.delete(input.tabId);
        }
      }

      notifyListeners(input.tabId, null);
      resolveWaitersForHandoff(open.handoffId, input.tabId, input.status, approvalId, note);
      void clearHandoffNotification(open.handoffId);
      void refreshAttentionBadge();
      void syncOverlayForTab(input.tabId);
      return true;
    });
  }

  async function onTabClosed(tabId: number): Promise<void> {
    await ensureInit();
    await withTabResolveLock(tabId, async () => {
      const entry = entriesByTab.get(tabId);
      if (!entry) return;
      const open = entry.open;
      entriesByTab.delete(tabId);
      preHydrationTouchedTabs.add(tabId);
      if (open) {
        notifyListeners(tabId, null);
        resolveWaitersForHandoff(open.handoffId, tabId, "cancelled", open.approvalId ?? null, "Tab closed.");
        void clearHandoffNotification(open.handoffId);
      }
      await persistState();
      void refreshAttentionBadge();
    });
  }

  async function onGlobalPauseOrStop(_reason?: string): Promise<void> {
    await ensureInit();
    // Deliberately does NOT clear per-tab waiting_for_human / handoff_pending state.
    await refreshAttentionBadge();
    await syncAllOpenOverlays();
  }

  async function publishLinkedApprovalForOpenHandoff(
    tabId: number,
    handoffId: string,
    approvalId: ApprovalId,
  ): Promise<"published" | "expired" | "unavailable" | "not_open"> {
    const startGlobalEpoch = options.getGlobalAuthorityEpoch?.();
    await ensureInit();
    return withTabResolveLock(tabId, async () => {
      const liveOpen = entriesByTab.get(tabId)?.open ?? null;
      if (!liveOpen || liveOpen.handoffId !== handoffId || liveOpen.approvalId !== approvalId) {
        return "not_open";
      }
      const outcome = await options.onLinkedApprovalPublished?.(approvalId, tabId, handoffId, {
        initialGlobalEpoch: startGlobalEpoch,
        fromStartupReconcile: true,
      });
      if (outcome === "expired" || outcome === "unavailable") {
        return outcome;
      }
      return "published";
    });
  }

  function subscribe(listener: (tabId: number, record: OpenHandoffRecord | null) => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return {
    ensureInit,
    getTabState,
    getTabAuthorityRevision,
    getOpenHandoff,
    listOpenHandoffs,
    isAdmissionBlocked,
    isOperationAllowedDuringHandoff,
    requestHuman,
    resolveFromUi,
    onTabClosed,
    onGlobalPauseOrStop,
    subscribe,
    refreshAttentionBadge,
    notifyPendingApproval,
    clearApprovalNotification,
    markDrainSettled,
    publishLinkedApprovalForOpenHandoff,
    syncOverlayForTab,
    syncAllOpenOverlays,
  };
}
