import type { LeaseRecord } from "./min-policy.js";
import {
  type M1SharedDeps,
  detachTabDebugger,
  scheduleNextExpiryAlarm,
} from "./m1-handlers-shared.js";

function capturePreDetachEpochs(deps: M1SharedDeps): Map<number, number> {
  const preDetachEpochs = new Map<number, number>();
  for (const lease of deps.policy.listLeases()) {
    if (typeof deps.debuggerTransport.getDetachEpoch === "function") {
      preDetachEpochs.set(lease.tabId, deps.debuggerTransport.getDetachEpoch(lease.tabId));
    }
  }
  return preDetachEpochs;
}

function collectLiveTargets(liveTargets: readonly chrome.debugger.TargetInfo[]): {
  liveTabIds: Set<number>;
  liveAttachedTabIds: Set<number>;
} {
  const liveTabIds = new Set<number>();
  const liveAttachedTabIds = new Set<number>();
  for (const target of liveTargets) {
    if (typeof target.tabId === "number") {
      liveTabIds.add(target.tabId);
      if (target.attached) {
        liveAttachedTabIds.add(target.tabId);
      }
    }
  }
  return { liveTabIds, liveAttachedTabIds };
}

async function applyCoordinatorReconcileResult(
  deps: M1SharedDeps,
  lease: LeaseRecord,
  result: { mode: string; nextGeneration?: string },
  attachedTabIds: Set<number>,
): Promise<void> {
  if (result.mode === "warm_reconnect") {
    // Preserve physical attachment, active dialog, and drain state.
    attachedTabIds.add(lease.tabId);
    if (
      result.nextGeneration !== undefined &&
      lease.attachmentGeneration !== result.nextGeneration
    ) {
      await deps.policy.updateAttachmentGenerationIfMatches(
        lease.tabId,
        lease.attachmentGeneration,
        result.nextGeneration,
      );
    }
    return;
  }
  if (result.mode === "cold_adoption") {
    // Single owner of dialog adoption and generation persistence is attachmentCoordinator.reconcileAttachment.
    attachedTabIds.add(lease.tabId);
    return;
  }
  if (result.mode === "detached") {
    deps.targetResolver.onTabDetached(lease.tabId);
    if (lease.attachmentGeneration !== undefined) {
      await deps.policy.updateAttachmentGenerationIfMatches(
        lease.tabId,
        lease.attachmentGeneration,
        undefined,
      );
    }
    return;
  }
  if (result.mode === "none" && lease.attachmentGeneration !== undefined) {
    const readiness = deps.attachmentCoordinator?.getReadiness(lease.tabId);
    if (readiness !== "detaching" && readiness !== "detach_failed") {
      await deps.policy.updateAttachmentGenerationIfMatches(
        lease.tabId,
        lease.attachmentGeneration,
        undefined,
      );
    }
  }
}

async function reconcileWithAttachmentCoordinator(
  deps: M1SharedDeps,
  liveAttachedTabIds: ReadonlySet<number>,
  attachedTabIds: Set<number>,
  preDetachEpochs: ReadonlyMap<number, number>,
  isPortCurrent?: () => boolean,
): Promise<boolean> {
  for (const lease of deps.policy.listLeases()) {
    if (isPortCurrent && !isPortCurrent()) {
      return false;
    }
    const isLiveAttached = liveAttachedTabIds.has(lease.tabId);
    const result = await deps.attachmentCoordinator!.reconcileAttachment(
      lease.tabId,
      lease,
      isLiveAttached,
      preDetachEpochs.get(lease.tabId),
      isPortCurrent ? { isCurrent: isPortCurrent } : undefined,
    );
    if (isPortCurrent && !isPortCurrent()) {
      return false;
    }
    await applyCoordinatorReconcileResult(deps, lease, result, attachedTabIds);
  }
  return true;
}

async function reconcileWithoutCoordinator(
  deps: M1SharedDeps,
  liveTargets: readonly chrome.debugger.TargetInfo[],
  attachedTabIds: Set<number>,
  preDetachEpochs: ReadonlyMap<number, number>,
): Promise<void> {
  for (const target of liveTargets) {
    if (typeof target.tabId !== "number" || !target.attached || attachedTabIds.has(target.tabId)) {
      continue;
    }
    const lease = deps.policy.getLeaseForTab(target.tabId);
    // Only adopt an already-attached target when we previously recorded
    // an attachmentGeneration on the lease AND the user did not detach it.
    if (!lease?.attachmentGeneration || deps.debuggerTransport.isUserDetached?.(target.tabId)) {
      continue;
    }
    if (typeof deps.debuggerTransport.allocateRestoredAttachmentGeneration === "function") {
      const newGen = await deps.debuggerTransport.allocateRestoredAttachmentGeneration(
        target.tabId,
        preDetachEpochs.get(target.tabId),
      );
      if (newGen !== undefined) {
        attachedTabIds.add(target.tabId);
        await deps.policy.updateAttachmentGeneration(target.tabId, newGen);
      }
    } else {
      attachedTabIds.add(target.tabId);
      deps.debuggerTransport.restoreAttachment?.(target.tabId, lease.attachmentGeneration);
    }
  }
}

async function preserveExistingTabsFromApi(
  deps: M1SharedDeps,
  liveTabIds: Set<number>,
): Promise<void> {
  if (!deps.tabsApi) return;
  for (const lease of deps.policy.listLeases()) {
    if (liveTabIds.has(lease.tabId)) continue;
    try {
      const tab = await deps.tabsApi.get(lease.tabId);
      if (typeof tab.id === "number") {
        liveTabIds.add(tab.id);
      }
    } catch {
      // Tab is closed — will be pruned below.
    }
  }
}

async function detachRemovedLeases(
  deps: M1SharedDeps,
  removed: readonly LeaseRecord[],
): Promise<void> {
  for (const lease of removed) {
    deps.targetResolver.onTabDetached(lease.tabId);
    await detachTabDebugger(deps, lease.tabId, "reconcile_removed", {
      origin: "programmatic",
      passExpectedLogicalGeneration: false,
    });
    if (!deps.policy.getLeaseForTab(lease.tabId)) {
      void deps.approvalStore
        ?.invalidateForLease(lease.tabId, lease.leaseGeneration, "reconcile_removed")
        .catch(() => undefined);
      deps.onLeaseChanged?.(lease.tabId, null, "reconcile_removed", lease.leaseGeneration);
      deps.onTabReleased?.(lease.tabId, true);
    }
  }
}

async function syncLegacyAttachments(
  deps: M1SharedDeps,
  liveTargets: readonly chrome.debugger.TargetInfo[],
  attachedTabIds: ReadonlySet<number>,
): Promise<void> {
  // Clear persisted attachmentGeneration and stale local attachment state
  // only for tabs that have NO attached target (never wipe an attached page
  // target just because an OOPIF/sub-target shares its tabId with attached: false).
  for (const target of liveTargets) {
    if (typeof target.tabId === "number" && !attachedTabIds.has(target.tabId)) {
      deps.targetResolver.onTabDetached(target.tabId);
      deps.debuggerTransport.clearLocalAttachment?.(target.tabId);
    }
  }
  for (const lease of deps.policy.listLeases()) {
    const isLiveAttached = attachedTabIds.has(lease.tabId);
    if (!isLiveAttached) {
      deps.targetResolver.onTabDetached(lease.tabId);
      deps.debuggerTransport.clearLocalAttachment?.(lease.tabId);
    }
    const liveGen = isLiveAttached
      ? deps.debuggerTransport.getAttachmentGeneration(lease.tabId)
      : undefined;
    if (lease.attachmentGeneration !== liveGen) {
      await deps.policy.updateAttachmentGeneration(lease.tabId, liveGen);
    }
  }
}

/**
 * Reconciles live CDP targets with persisted leases on startup/reconnect.
 * Propagates `getTargets()` errors so `NativeBridge` retries rather than
 * treating a transient failure as an empty target list.
 */
export async function reconcileTargetsAndLeases(
  deps: M1SharedDeps,
  isHostRestart = false,
  isPortCurrent?: () => boolean,
): Promise<void> {
  if (isPortCurrent && !isPortCurrent()) {
    return;
  }
  if (isHostRestart) {
    await deps.policy.freezeAllForHostRestart();
  }

  // Capture per-tab detach epochs before awaiting getTargets() so any
  // canceled_by_user detach occurring mid-IPC prevents stale restoration.
  const preDetachEpochs = capturePreDetachEpochs(deps);

  // Do NOT swallow getTargets() errors: fail/propagate so onReconcile retries.
  const liveTargets = await deps.debuggerTransport.getTargets();

  // Fence state mutation if the native port rotated during getTargets().
  if (isPortCurrent && !isPortCurrent()) {
    return;
  }

  const { liveTabIds, liveAttachedTabIds } = collectLiveTargets(liveTargets);
  const attachedTabIds = new Set<number>();

  if (deps.attachmentCoordinator) {
    const stillCurrent = await reconcileWithAttachmentCoordinator(
      deps,
      liveAttachedTabIds,
      attachedTabIds,
      preDetachEpochs,
      isPortCurrent,
    );
    if (!stillCurrent) return;
  } else {
    await reconcileWithoutCoordinator(deps, liveTargets, attachedTabIds, preDetachEpochs);
  }

  // Preserve leases for tabs that still exist in Chrome even if debugger is detached.
  await preserveExistingTabsFromApi(deps, liveTabIds);

  if (isPortCurrent && !isPortCurrent()) {
    return;
  }

  const removed = await deps.policy.reconcileWithTargets(liveTabIds);
  await detachRemovedLeases(deps, removed);

  if (!deps.attachmentCoordinator) {
    await syncLegacyAttachments(deps, liveTargets, attachedTabIds);
  }

  scheduleNextExpiryAlarm(deps);
}
