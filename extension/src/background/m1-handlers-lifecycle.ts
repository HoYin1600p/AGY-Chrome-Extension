import type { Envelope } from "../shared/generated/protocol.js";
import type { LeaseRecord } from "./min-policy.js";
import { withTabLock } from "./tab-handlers.js";
import {
  type InFlightRequest,
  type M1SharedDeps,
  type RequestDispatchContext,
  createAbortError,
  detachTabDebugger,
  normalizeTopFrameUrl,
  scheduleNextExpiryAlarm,
} from "./m1-handlers-shared.js";

export function abortAllRequests(
  inFlight: ReadonlyMap<string, InFlightRequest>,
  reason = "Aborted by extension.",
): number {
  let count = 0;
  for (const entry of inFlight.values()) {
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(createAbortError(reason));
      count += 1;
    }
  }
  return count;
}

export function abortMatchingSessionRequests(
  inFlight: ReadonlyMap<string, InFlightRequest>,
  clientSessionId: string,
  session: string,
  reason = "Session displaced.",
  options?: { tabId?: number; excludeRequestId?: string },
): number {
  let count = 0;
  for (const entry of inFlight.values()) {
    if (
      entry.clientSessionId === clientSessionId &&
      entry.session === session &&
      (options?.tabId === undefined || entry.tabId === options.tabId) &&
      (options?.excludeRequestId === undefined ||
        entry.requestId !== options.excludeRequestId) &&
      !entry.controller.signal.aborted
    ) {
      entry.controller.abort(createAbortError(reason));
      count += 1;
    }
  }
  return count;
}

export function abortRequestsForHandoff(
  inFlight: ReadonlyMap<string, InFlightRequest>,
  tabId: number,
  reason = "Tab paused for human handoff.",
): number {
  let count = 0;
  for (const entry of inFlight.values()) {
    if (entry.tabId !== tabId || entry.controller.signal.aborted) continue;
    if (
      entry.category === "read" ||
      entry.category === "wait" ||
      entry.category === "dialog"
    ) {
      entry.controller.abort(createAbortError(reason));
      count += 1;
    }
  }
  return count;
}

export async function handleTopFrameCommittedImpl(
  deps: M1SharedDeps,
  tabId: number,
  url: string,
  source: "webnav" | "cdp",
): Promise<void> {
  const nowMs = deps.now();
  const normalizedUrl = normalizeTopFrameUrl(url);
  const prev = deps.lastTopFrameCommitByTab.get(tabId);
  if (
    prev &&
    prev.source !== source &&
    prev.url === normalizedUrl &&
    nowMs - prev.atMs < 500
  ) {
    // Consume the paired entry so a subsequent navigation starts fresh.
    deps.lastTopFrameCommitByTab.delete(tabId);
    return;
  }
  deps.lastTopFrameCommitByTab.set(tabId, { source, url: normalizedUrl, atMs: nowMs });
  deps.targetResolver.onDocumentNavigated(tabId);
  await deps.policy.bumpDocumentGeneration(tabId);
  await deps.approvalStore?.invalidateForTab(tabId, undefined, "top_frame_navigation");
}

export async function handleTabRemovedImpl(
  deps: M1SharedDeps,
  tabId: number,
): Promise<void> {
  deps.lastTopFrameCommitByTab.delete(tabId);
  deps.tabScheduler?.onTabRemoved(tabId);
  deps.lifecycleTracker?.onPhysicalDetach(tabId);
  deps.downloadTracker?.onTabClosed(tabId);
  void deps.humanHandoff?.onTabClosed(tabId).catch(() => undefined);
  void deps.approvalStore?.invalidateForTab(tabId, undefined, "tab_closed").catch(() => undefined);
  void deps.consoleBuffer?.clear(tabId).catch(() => undefined);
  void deps.networkBuffer?.clear(tabId).catch(() => undefined);
  await withTabLock(deps.tabClaimLocks, tabId, async () => {
    const existing = deps.policy.getLeaseForTab(tabId);
    const released = existing
      ? await deps.policy.releaseTabLease(
          tabId,
          existing.session,
          "tab_closed",
          existing.leaseGeneration,
        )
      : undefined;
    if (!deps.policy.getLeaseForTab(tabId)) {
      deps.policy.clearTabNavFloor(tabId);
    }
    deps.targetResolver.onTabDetached(tabId);
    await detachTabDebugger(deps, tabId, "tab_closed", {
      origin: "browser",
      passExpectedLogicalGeneration: true,
      notifyPhysicalDialogDetach: true,
    });
    if (released) {
      deps.onLeaseChanged?.(tabId, null, "tab_closed", released.leaseGeneration);
      deps.onSessionDisplaced?.(released, "tab_closed");
    }
    deps.onTabReleased?.(tabId, true);
  });
}

async function releaseExpiredLeaseCandidate(
  deps: M1SharedDeps,
  candidate: { tabId: number; leaseGeneration: string },
  expired: LeaseRecord[],
  onLeaseExpired?: (lease: LeaseRecord) => void,
): Promise<void> {
  await withTabLock(deps.tabClaimLocks, candidate.tabId, async () => {
    const current = deps.policy.getLeaseForTab(candidate.tabId);
    if (!current || current.leaseGeneration !== candidate.leaseGeneration) return;
    if (current.graceExpiresAtMs === undefined || deps.now() <= current.graceExpiresAtMs) {
      return;
    }
    const released = await deps.policy.releaseTabLease(
      candidate.tabId,
      current.session,
      "grace_expired",
      current.leaseGeneration,
    );
    if (!released) return;
    expired.push(released);
    void deps.approvalStore
      ?.invalidateForLease(candidate.tabId, released.leaseGeneration, "grace_expired")
      .catch(() => undefined);
    deps.onLeaseChanged?.(candidate.tabId, null, "grace_expired", released.leaseGeneration);
    if (!deps.policy.getLeaseForTab(candidate.tabId)) {
      deps.targetResolver.onTabDetached(candidate.tabId);
      await detachTabDebugger(deps, candidate.tabId, "grace_expired", {
        origin: "programmatic",
        passExpectedLogicalGeneration: true,
      });
      deps.onTabReleased?.(candidate.tabId, false);
    }
    onLeaseExpired?.(released);
  });
}

async function cleanupFallbackExpiredLease(
  deps: M1SharedDeps,
  lease: LeaseRecord,
): Promise<void> {
  await withTabLock(deps.tabClaimLocks, lease.tabId, async () => {
    if (deps.policy.getLeaseForTab(lease.tabId)) return;
    void deps.approvalStore
      ?.invalidateForLease(lease.tabId, lease.leaseGeneration, "grace_expired")
      .catch(() => undefined);
    deps.onLeaseChanged?.(lease.tabId, null, "grace_expired", lease.leaseGeneration);
    deps.targetResolver.onTabDetached(lease.tabId);
    await detachTabDebugger(deps, lease.tabId, "grace_expired", {
      origin: "programmatic",
      passExpectedLogicalGeneration: true,
    });
    deps.onTabReleased?.(lease.tabId, false);
  });
}

export async function sweepExpiredLeasesImpl(
  deps: M1SharedDeps,
  onLeaseExpired?: (lease: LeaseRecord) => void,
): Promise<LeaseRecord[]> {
  const nowMs = deps.now();
  const candidates: Array<{ tabId: number; leaseGeneration: string }> = [];
  for (const lease of deps.policy.listLeasesIncludingExpired()) {
    if (lease.graceExpiresAtMs !== undefined && nowMs > lease.graceExpiresAtMs) {
      candidates.push({ tabId: lease.tabId, leaseGeneration: lease.leaseGeneration });
    }
  }

  const expired: LeaseRecord[] = [];
  for (const candidate of candidates) {
    await releaseExpiredLeaseCandidate(deps, candidate, expired, onLeaseExpired);
  }

  if (candidates.length === 0) {
    // Fallback for any expired frozen lease not yet swept.
    const fallbackExpired = await deps.policy.expireFrozenLeases();
    for (const lease of fallbackExpired) {
      await cleanupFallbackExpiredLease(deps, lease);
      expired.push(lease);
      onLeaseExpired?.(lease);
    }
  }

  scheduleNextExpiryAlarm(deps);
  return expired;
}

export function handleCancelEnvelope(
  inFlight: ReadonlyMap<string, InFlightRequest>,
  env: Extract<Envelope, { kind: "cancel" }>,
  ctx: RequestDispatchContext,
): void {
  for (const entry of inFlight.values()) {
    if (
      entry.requestId === env.requestId &&
      entry.clientSessionId === env.clientSessionId &&
      (ctx.portGeneration === undefined || entry.portGeneration === ctx.portGeneration)
    ) {
      entry.controller.abort(createAbortError(env.reason ?? "Cancelled by client."));
    }
  }
}

export async function handleClientDisconnectedEnvelope(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "client_disconnected" }>,
): Promise<void> {
  // Retire synchronously before awaiting freezeForDisconnect so queued resume claims fail closed.
  deps.policy.retireConnection(env.clientSessionId, env.connectionId);
  for (const entry of deps.inFlight.values()) {
    if (
      entry.clientSessionId === env.clientSessionId &&
      entry.connectionId === env.connectionId
    ) {
      entry.controller.abort(createAbortError(`Client disconnected: ${env.reason}`));
    }
  }
  await deps.policy.freezeForDisconnect(env.clientSessionId, env.connectionId, env.reason);
  scheduleNextExpiryAlarm(deps);
}

function collectSessionClosedTabIds(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "session_closed" }>,
): Set<number> {
  const targetTabIds = new Set<number>(env.tabIds);
  if (env.session) {
    for (const lease of deps.policy.listLeases()) {
      if (lease.session === env.session && lease.clientSessionId === env.clientSessionId) {
        targetTabIds.add(lease.tabId);
      }
    }
  } else if (env.tabIds.length === 0) {
    for (const lease of deps.policy.listLeases()) {
      if (lease.clientSessionId === env.clientSessionId) {
        targetTabIds.add(lease.tabId);
      }
    }
  }
  return targetTabIds;
}

export async function handleSessionClosedEnvelope(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "session_closed" }>,
): Promise<void> {
  const targetTabIds = collectSessionClosedTabIds(deps, env);
  for (const tabId of targetTabIds) {
    await withTabLock(deps.tabClaimLocks, tabId, async () => {
      const lease = deps.policy.getLeaseForTab(tabId);
      if (!lease || lease.clientSessionId !== env.clientSessionId) return;
      if (env.session && lease.session !== env.session) return;
      if (env.leaseGeneration && lease.leaseGeneration !== env.leaseGeneration) return;
      // Only abort requests after verifying lease identity/generation matches.
      abortMatchingSessionRequests(deps.inFlight, lease.clientSessionId, lease.session, env.reason);
      const released = await deps.policy.releaseTabLease(
        tabId,
        lease.session,
        env.reason,
        lease.leaseGeneration,
      );
      if (released && !deps.policy.getLeaseForTab(tabId)) {
        void deps.approvalStore
          ?.invalidateForLease(tabId, lease.leaseGeneration, env.reason)
          .catch(() => undefined);
        deps.onLeaseChanged?.(tabId, null, env.reason, lease.leaseGeneration);
        deps.targetResolver.onTabDetached(tabId);
        await detachTabDebugger(deps, tabId, env.reason, {
          origin: "programmatic",
          passExpectedLogicalGeneration: true,
        });
        deps.onTabReleased?.(tabId, false);
      }
    });
  }
}
