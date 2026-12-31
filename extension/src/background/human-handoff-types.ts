/**
 * Shared types, snapshot contracts, and record helpers for the human-handoff
 * subsystem. Leaf module with no runtime imports from sibling background files.
 */

import type {
  ApprovalId,
  AutonomyMode,
  HumanRequestStatus,
  RequestHumanOutput,
  Settings,
  TabRuntimeState,
} from "../shared/generated/protocol.js";
import type {
  ApprovalHumanDetails,
  HandoffState,
  HumanHandoffPort,
  OpenHandoffRecord,
  RequestHumanHandoffInput,
} from "./m4-ports.js";
import type { SessionStorageLike } from "./min-policy.js";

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
  | { readonly type: "ui.release_tab"; readonly tabId: number }
  | { readonly type: "ui.detach_tab"; readonly tabId: number };

// ---------------------------------------------------------------------------
// Privileged UI & Overlay Sender Verification Types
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

export type AuthenticatedMessageResult =
  | { readonly kind: "privileged_ui"; readonly contextType: PrivilegedUiContextType }
  | {
      readonly kind: "overlay_downgrade";
      readonly tabId: number;
      readonly type: "overlay.pause" | "overlay.stop";
    }
  | { readonly kind: "rejected"; readonly reason: string };

// ---------------------------------------------------------------------------
// Badge, Notifications & Dynamic Overlay Sync Types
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

// ---------------------------------------------------------------------------
// Persisted Per-Tab Handoff Barrier Types
// ---------------------------------------------------------------------------

export interface PersistedTabHandoffEntry {
  authorityRevision: number;
  open: OpenHandoffRecord | null;
}

export interface PersistedHandoffStore {
  byTab: Record<string, PersistedTabHandoffEntry>;
}

export interface ActiveHandoffWaiter {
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
  readonly onAuthorityBumped?: (
    tabId: number,
    authorityRevision: number,
    handoffId: string,
  ) => Promise<void> | void;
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

/** Shared mutable runtime state for a `HumanHandoffManager` instance. */
export interface HandoffManagerContext {
  readonly options: HumanHandoffManagerOptions;
  readonly storage: SessionStorageLike | undefined;
  readonly storageKey: string;
  readonly now: () => number;
  readonly createId: () => string;
  readonly drainCeilingMs: number;
  readonly defaultTimeoutMs: number;
  readonly isGloballyPaused: () => boolean;
  readonly getPendingApprovalCount: () => number;
  readonly actionBadge: ActionBadgeApiLike | undefined;
  readonly notifications: NotificationsApiLike | undefined;
  readonly notificationIconUrl: string;
  readonly overlaySync: OverlaySyncController | undefined;
  readonly entriesByTab: Map<number, PersistedTabHandoffEntry>;
  readonly waitersByHandoffId: Map<string, Set<ActiveHandoffWaiter>>;
  readonly listeners: Set<(tabId: number, record: OpenHandoffRecord | null) => void>;
  initPromise: Promise<void> | null;
  initialized: boolean;
  persistChain: Promise<void>;
  // Tabs with an in-flight persist-before-clear write (tabId -> handoffId); live entry.open remains non-null until write resolves.
  readonly pendingClears: Map<number, string>;
  // Per-tab resolution lock serializing concurrent resolveFromUi calls.
  readonly resolveChainByTab: Map<number, Promise<void>>;
  // Tabs mutated synchronously before hydration completed take precedence over hydrated snapshot.
  readonly preHydrationTouchedTabs: Set<number>;
}

// ---------------------------------------------------------------------------
// Shared Pure Helpers
// ---------------------------------------------------------------------------

export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

export function defaultCreateId(): string {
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

export function isValidHandoffState(value: unknown): value is HandoffState {
  return value === "active" || value === "handoff_pending" || value === "waiting_for_human";
}

function hasRequiredPersistedFields(r: Record<string, unknown>): boolean {
  return (
    typeof r.handoffId === "string" &&
    r.handoffId.length > 0 &&
    typeof r.tabId === "number" &&
    Number.isInteger(r.tabId) &&
    typeof r.clientSessionId === "string" &&
    typeof r.reason === "string" &&
    typeof r.prompt === "string" &&
    isValidHandoffState(r.state) &&
    typeof r.authorityRevision === "number" &&
    typeof r.createdAtMs === "number"
  );
}

export function sanitizePersistedRecord(raw: unknown): OpenHandoffRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!hasRequiredPersistedFields(r)) {
    return null;
  }
  return {
    handoffId: r.handoffId as string,
    tabId: r.tabId as number,
    clientSessionId: r.clientSessionId as string,
    reason: r.reason as string,
    prompt: r.prompt as string,
    state: r.state as HandoffState,
    authorityRevision: r.authorityRevision as number,
    createdAtMs: r.createdAtMs as number,
    ...(typeof r.expiresAtMs === "number" ? { expiresAtMs: r.expiresAtMs } : {}),
    ...(typeof r.approvalId === "string" ? { approvalId: r.approvalId } : {}),
    ...(typeof r.requireApproval === "boolean" ? { requireApproval: r.requireApproval } : {}),
    ...(typeof r.drainUnresolved === "boolean" ? { drainUnresolved: r.drainUnresolved } : {}),
  };
}
