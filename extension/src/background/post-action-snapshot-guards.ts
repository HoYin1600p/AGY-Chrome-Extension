import type {
  AttachmentGeneration,
  DocumentGeneration,
  SnapshotSkipReason,
} from "../shared/generated/protocol.js";
import type { ActionDeltaRedactor } from "./action-delta.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  ActionTargetResolverPort,
  AttachmentCoordinatorPort,
  DialogCoordinatorPort,
  LifecycleTrackerPort,
  OperationContext,
  TabSchedulerPort,
} from "./m3-ports.js";
import type { RedactorPort } from "./m4-ports.js";
import { type MinPolicy, type OwnershipToken, PolicyError } from "./min-policy.js";
import type { PostActionSnapshotSettleConfig } from "./post-action-snapshot-settle.js";
import { getDisplayTabUrl, validateTabUrls } from "./tab-handlers-helpers.js";
import type { TabsApiLike } from "./tab-handlers-types.js";

const UTF8_ENCODER = new TextEncoder();

export type PostActionSnapshotRedactor = ActionDeltaRedactor &
  Partial<Pick<RedactorPort, "redactUntrusted">>;

export interface PostActionSnapshotDeps {
  readonly policy: MinPolicy;
  readonly tabsApi?: TabsApiLike;
  readonly targetResolver: Pick<ActionTargetResolverPort, "captureSnapshot"> & {
    getTabNavRevision?(tabId: number): number;
    getRootFrameId?(tabId: number): string | undefined;
  };
  readonly attachmentCoordinator: AttachmentCoordinatorPort;
  readonly dialogCoordinator: DialogCoordinatorPort;
  readonly lifecycleTracker?: LifecycleTrackerPort;
  readonly scheduler?: TabSchedulerPort;
  readonly isPaused?: () => boolean;
  readonly isHandoffBlocked?: (tabId: number) => boolean;
  readonly getTabAuthorityRevision?: (tabId: number) => number;
  readonly now?: () => number;
  readonly redactor?: PostActionSnapshotRedactor;
  readonly cdp?: CdpPort;
  readonly snapshotSettleConfig?: PostActionSnapshotSettleConfig;
}

export interface BaselineFence {
  readonly tabId: number;
  readonly docGen: DocumentGeneration;
  readonly attachmentGen: AttachmentGeneration | undefined;
  readonly physicalAttachId: string | undefined;
  readonly navRev: number | undefined;
  readonly authorityRev: number | undefined;
  readonly token: OwnershipToken | undefined;
  readonly cdp: CdpPort | undefined;
  readonly isDialogOpened: () => boolean;
  readonly ctx?: OperationContext;
}

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

export function getLiveDocGen(
  policy: MinPolicy,
  tabId: number,
  fallback: DocumentGeneration,
): DocumentGeneration {
  return typeof policy.getDocumentGeneration === "function"
    ? policy.getDocumentGeneration(tabId)
    : fallback;
}

function isLeaseStillCurrent(policy: MinPolicy, token: OwnershipToken | undefined): boolean {
  return !token || typeof policy.isLeaseCurrent !== "function" || policy.isLeaseCurrent(token);
}

export function checkIdentityFence(
  deps: PostActionSnapshotDeps,
  fence: BaselineFence,
): SnapshotSkipReason | null {
  if (fence.isDialogOpened() || deps.dialogCoordinator.hasActiveDialog(fence.tabId)) {
    return "dialog_active";
  }
  const humanAuthority = deps.scheduler?.getRuntimeStateSnapshot(fence.tabId)?.state?.humanAuthority;
  if (
    deps.isPaused?.() ||
    (humanAuthority !== undefined && humanAuthority !== "active") ||
    deps.isHandoffBlocked?.(fence.tabId) ||
    !isLeaseStillCurrent(deps.policy, fence.token) ||
    fence.ctx?.isTerminated() ||
    (fence.authorityRev !== undefined &&
      deps.getTabAuthorityRevision?.(fence.tabId) !== fence.authorityRev)
  ) {
    return "authority_changed";
  }
  if (fence.cdp?.isUserDetached?.(fence.tabId)) {
    return "capture_failed";
  }
  const liveAttachGen =
    fence.ctx?.getAttachmentGeneration() ??
    deps.attachmentCoordinator.getAttachmentGeneration(fence.tabId);
  if (liveAttachGen === undefined) {
    return "capture_failed";
  }
  const livePhys = deps.attachmentCoordinator.getPhysicalAttachId?.(fence.tabId);
  const attachChanged =
    (fence.attachmentGen !== undefined && liveAttachGen !== fence.attachmentGen) ||
    (fence.physicalAttachId !== undefined && livePhys !== fence.physicalAttachId);
  return attachChanged ? "authority_changed" : null;
}

const ABORT_RACE_SENTINEL = Symbol("abort");

export interface ValidatedTabMeta {
  readonly url: string;
  readonly title: string;
}

export type ReadAuthorityFenceResult =
  | { readonly reason: SnapshotSkipReason }
  | { readonly reason: null; readonly meta?: ValidatedTabMeta };

/**
 * Fetches a tab via `tabsApi.get` raced against an `AbortSignal`.
 * Swallows late rejections when abort wins so they never leak unhandled.
 */
export async function readTabWithAbort(
  tabsApi: TabsApiLike,
  tabId: number,
  signal?: AbortSignal,
): Promise<{ readonly aborted: true } | { readonly aborted: false; readonly tab: chrome.tabs.Tab }> {
  if (signal?.aborted) {
    return { aborted: true };
  }
  const tabPromise = tabsApi.get(tabId);
  if (!signal) {
    return { aborted: false, tab: await tabPromise };
  }
  void tabPromise.catch(() => undefined);
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<typeof ABORT_RACE_SENTINEL>((resolve) => {
    onAbort = () => resolve(ABORT_RACE_SENTINEL);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const raced = await Promise.race([tabPromise, abortPromise]);
    return raced === ABORT_RACE_SENTINEL ? { aborted: true } : { aborted: false, tab: raced };
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Fetches a tab via `tabsApi.get` bounded by `capMs` and optional `deadlineAtMs`,
 * linked to `parentSignal`. Swallows late rejections when abort wins and cleans
 * up timer + abort listener deterministically in `finally`.
 */
export async function readTabWithBoundedAbort(
  tabsApi: TabsApiLike,
  tabId: number,
  parentSignal: AbortSignal | undefined,
  capMs: number,
  deadlineAtMs?: number,
  now: () => number = Date.now,
): Promise<{ readonly aborted: true } | { readonly aborted: false; readonly tab: chrome.tabs.Tab }> {
  if (parentSignal?.aborted || capMs <= 0) {
    return { aborted: true };
  }
  const remainingMs = deadlineAtMs !== undefined ? deadlineAtMs - now() : capMs;
  if (remainingMs <= 0) {
    return { aborted: true };
  }
  const timeoutMs = Math.min(capMs, remainingMs);
  const childController = new AbortController();
  let onParentAbort: (() => void) | undefined;
  if (parentSignal) {
    onParentAbort = () => childController.abort(parentSignal.reason);
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    childController.abort(new DOMException("Tab metadata read timed out", "AbortError"));
  }, timeoutMs);
  try {
    return await readTabWithAbort(tabsApi, tabId, childController.signal);
  } finally {
    clearTimeout(timer);
    if (onParentAbort) {
      parentSignal?.removeEventListener("abort", onParentAbort);
    }
  }
}

export async function checkReadAuthorityFence(
  deps: PostActionSnapshotDeps,
  fence: BaselineFence,
  signal?: AbortSignal,
): Promise<ReadAuthorityFenceResult> {
  const idReason = checkIdentityFence(deps, fence);
  if (idReason !== null) {
    return { reason: idReason };
  }
  const hasDialog = (): boolean =>
    fence.isDialogOpened() || deps.dialogCoordinator.hasActiveDialog(fence.tabId);
  if (signal?.aborted) {
    return { reason: hasDialog() ? "dialog_active" : "capture_failed" };
  }
  let meta: ValidatedTabMeta | undefined;
  if (deps.tabsApi) {
    try {
      const readRes = await readTabWithAbort(deps.tabsApi, fence.tabId, signal);
      if (readRes.aborted) {
        return { reason: hasDialog() ? "dialog_active" : "capture_failed" };
      }
      if (!validateTabUrls(deps.policy, readRes.tab, true).ok) {
        return { reason: "blocked_origin" };
      }
      const url = getDisplayTabUrl(readRes.tab, "");
      if (url !== "") {
        meta = { url, title: readRes.tab.title ?? "" };
      }
    } catch {
      return { reason: hasDialog() ? "dialog_active" : "capture_failed" };
    }
  }
  const navChanged =
    Boolean(deps.lifecycleTracker?.hasUnresolvedNavigation(fence.tabId)) ||
    getLiveDocGen(deps.policy, fence.tabId, fence.docGen) !== fence.docGen ||
    (fence.navRev !== undefined &&
      deps.targetResolver.getTabNavRevision !== undefined &&
      deps.targetResolver.getTabNavRevision(fence.tabId) !== fence.navRev);
  if (navChanged) {
    return { reason: "navigation_pending" };
  }
  const finalReason = checkIdentityFence(deps, fence);
  return finalReason !== null ? { reason: finalReason } : { reason: null, meta };
}

export function isDialogActiveError(err: unknown): boolean {
  if (!(err instanceof PolicyError)) {
    return false;
  }
  const details = err.protocolError.details;
  return (
    typeof details === "object" &&
    details !== null &&
    (details as Record<string, unknown>).reason === "dialog_active"
  );
}

export function mapFailureReason(
  err: unknown,
  deps: PostActionSnapshotDeps,
  fence: BaselineFence,
  deadlineTimedOut: boolean,
): SnapshotSkipReason {
  if (
    fence.isDialogOpened() ||
    deps.dialogCoordinator.hasActiveDialog(fence.tabId) ||
    isDialogActiveError(err)
  ) {
    return "dialog_active";
  }
  if (err instanceof PolicyError) {
    const code = err.protocolError.code;
    if (code === "PROTECTED_ORIGIN" || code === "OWN_ORIGIN_BLOCKED") return "blocked_origin";
    if (code === "PAUSED_BY_USER" || code === "TAB_LEASE_CONFLICT") return "authority_changed";
    if (code === "STALE_ELEMENT_REF") return "navigation_pending";
  }
  return checkIdentityFence(deps, fence) ?? (deadlineTimedOut ? "deadline_insufficient" : "capture_failed");
}

export function mapLaneAcquireError(
  err: unknown,
  deps: PostActionSnapshotDeps,
  fence: BaselineFence,
  laneTimedOut: boolean,
): SnapshotSkipReason {
  if (laneTimedOut) {
    return "tab_busy";
  }
  const base = mapFailureReason(err, deps, fence, false);
  if (base === "dialog_active" || base === "authority_changed" || base === "blocked_origin") {
    return base;
  }
  return err instanceof PolicyError && err.protocolError.code === "CANCELLED"
    ? "tab_busy"
    : "capture_failed";
}
