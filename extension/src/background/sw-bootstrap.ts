// Authority persistence/transition control, storage isolation, and recoverable startup hydration.

import type { BridgeEvent } from "../shared/generated/protocol.js";
import type { ApprovalStore } from "./approval-store.js";
import type { AttachmentCoordinator } from "./attachment-coordinator.js";
import type { ConsoleBuffer } from "./console-buffer.js";
import type { DebuggerTransport } from "./debugger-transport.js";
import type { DialogCoordinator } from "./dialog-coordinator.js";
import type { DownloadTracker } from "./download-tracker.js";
import type { MinPolicy } from "./min-policy.js";
import type { NetworkBuffer } from "./network-buffer.js";
import type { PolicyEngine } from "./policy-engine.js";
import type { SettingsStore } from "./settings-store.js";
import type { TargetResolver } from "./target-resolver.js";
import {
  type HumanHandoffManager,
  type SwMutableRefs,
  broadcastUiStateChanged,
} from "./sw-types.js";

export interface AuthorityBootstrapDeps {
  refs: SwMutableRefs;
  policy: MinPolicy;
  approvalStore: ApprovalStore;
  settingsStore: SettingsStore;
  consoleBuffer: ConsoleBuffer;
  networkBuffer: NetworkBuffer;
  downloadTracker: DownloadTracker;
  debuggerTransport: DebuggerTransport;
  targetResolver: TargetResolver;
  dialogCoordinator: DialogCoordinator;
  attachmentCoordinator: AttachmentCoordinator;
  getPolicyEngine: () => PolicyEngine;
  getHumanHandoff: () => HumanHandoffManager;
  emitBrokerEvent: (event: BridgeEvent) => void;
}

export interface AuthorityBootstrapController {
  isEffectivelyPaused: () => boolean;
  getAuthorityPersistPromise: (transitionSeq: number) => Promise<void>;
  handleAuthorityChange: (
    epoch: number,
    paused: boolean,
    emergencyStop: boolean,
    reason?: string,
  ) => void;
  ensureAuthorityHydrated: () => Promise<void>;
  ensureInit: () => Promise<void>;
  hasPendingStartupReconcile: () => boolean;
  reconcileStartupHandoffGrants: () => Promise<void>;
  markSupersededInvalidation: (approvalId: string) => void;
  syncAllLeasedOverlays: () => Promise<void>;
  pauseGlobal: (reason?: string) => Promise<void>;
  triggerEmergencyStop: (reason?: string) => void;
  resumeGlobal: (
    expectedTransitionSeq: number,
  ) => Promise<"resumed" | "already_resumed" | "superseded">;
}

async function publishPendingStartupEntries(
  entries: Map<string, { tabId: number; handoffId: string }>,
  humanHandoff: HumanHandoffManager,
): Promise<void> {
  for (const [approvalId, entry] of Array.from(entries.entries())) {
    try {
      const outcome = await humanHandoff.publishLinkedApprovalForOpenHandoff(
        entry.tabId,
        entry.handoffId,
        approvalId,
      );
      if (
        outcome === "published" ||
        outcome === "expired" ||
        outcome === "unavailable" ||
        outcome === "not_open"
      ) {
        entries.delete(approvalId);
      }
    } catch (err) {
      console.warn(
        "[agy-chrome] startup linked handoff grant publish failed; will retry",
        err,
      );
    }
  }
}

async function invalidatePendingSupersededGrants(
  ids: Set<string>,
  approvalStore: ApprovalStore,
): Promise<void> {
  for (const approvalId of Array.from(ids)) {
    try {
      await approvalStore.invalidateGrant(approvalId, "superseded");
      ids.delete(approvalId);
    } catch (err) {
      console.warn(
        "[agy-chrome] superseded handoff grant invalidation failed; will retry",
        err,
      );
    }
  }
}

async function reconcilePendingOrphanGrants(
  orphanIds: Set<string>,
  humanHandoff: HumanHandoffManager,
  approvalStore: ApprovalStore,
): Promise<void> {
  if (orphanIds.size === 0) return;
  try {
    const currentLinkedIds = new Set<string>();
    for (const record of humanHandoff.listOpenHandoffs()) {
      if (record.approvalId) {
        currentLinkedIds.add(record.approvalId);
      }
    }
    await approvalStore.invalidateOrphanedCommandGrants(
      "browser_request_human",
      currentLinkedIds,
      "orphaned_handoff_grant",
      orphanIds,
    );
    orphanIds.clear();
  } catch (err) {
    console.warn(
      "[agy-chrome] orphaned handoff grant reconciliation failed; will retry",
      err,
    );
  }
}

export function createAuthorityBootstrapController(
  deps: AuthorityBootstrapDeps,
): AuthorityBootstrapController {
  // Keep the caught sequencing tail separate from the rejecting per-transition
  // promise so callers surface storage persistence failures without stalling future writes.
  let pausePersistQueue: Promise<void> = Promise.resolve();
  let lastAuthorityPersistTransitionSeq = -1;
  let lastAuthorityPersistPromise: Promise<void> = Promise.resolve();
  let suppressNextResumePersist = false;

  const pendingStartupPublishEntries = new Map<string, { tabId: number; handoffId: string }>();
  const pendingStartupOrphanIds = new Set<string>();
  const pendingSupersededInvalidationIds = new Set<string>();
  let startupReconcileInFlight: Promise<void> | null = null;

  let authorityHydratedPromise: Promise<void> | null = null;
  let initPromise: Promise<void> | null = null;

  function isEffectivelyPaused(): boolean {
    return deps.getPolicyEngine().isPaused() || deps.policy.isPaused();
  }

  function hasPendingStartupReconcile(): boolean {
    return (
      pendingStartupPublishEntries.size > 0 ||
      pendingStartupOrphanIds.size > 0 ||
      pendingSupersededInvalidationIds.size > 0
    );
  }

  function markSupersededInvalidation(approvalId: string): void {
    pendingSupersededInvalidationIds.add(approvalId);
  }

  function ensureAuthorityHydrated(): Promise<void> {
    if (!authorityHydratedPromise) {
      const attempt = (async () => {
        // Storage access isolation MUST run FIRST (fail closed if rejected).
        if (typeof chrome.storage?.local?.setAccessLevel === "function") {
          await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
        }
        if (typeof chrome.storage?.session?.setAccessLevel === "function") {
          await chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
        }

        await deps.policy.load();

        // Restore persisted pause state and monotonic authority epoch into the
        // single authoritative policyEngine without clearing a latched emergency stop
        // or overriding already-latched in-memory restrictive transitions.
        deps.getPolicyEngine().hydratePaused?.(
          deps.policy.isPaused(),
          deps.policy.isPaused() ? "persisted_pause" : undefined,
          deps.policy.getPersistedAuthorityEpoch(),
        );
      })().catch((err: unknown) => {
        if (authorityHydratedPromise === attempt) {
          authorityHydratedPromise = null;
        }
        throw err;
      });
      authorityHydratedPromise = attempt;
    }
    return authorityHydratedPromise;
  }

  function scheduleAuthorityPersist(
    transitionSeq: number,
    effectivePaused: boolean,
    reason: string | undefined,
  ): Promise<void> {
    const policyEngine = deps.getPolicyEngine();
    const persist = pausePersistQueue
      .then(() => ensureAuthorityHydrated())
      .then(() => {
        if (policyEngine.getAuthorityTransitionSeq() === transitionSeq) {
          return deps.policy.setPaused(
            effectivePaused,
            effectivePaused ? reason : undefined,
            policyEngine.getGlobalAuthorityEpoch(),
          );
        }
        return undefined;
      });
    pausePersistQueue = persist.catch(() => undefined);
    lastAuthorityPersistTransitionSeq = transitionSeq;
    lastAuthorityPersistPromise = persist;
    // Attach a catch observer so fire-and-forget emergency stop commands do not
    // emit unhandled rejections while awaited callers still observe the failure.
    void persist.catch(() => undefined);
    return persist;
  }

  function getAuthorityPersistPromise(transitionSeq: number): Promise<void> {
    return lastAuthorityPersistTransitionSeq === transitionSeq
      ? lastAuthorityPersistPromise
      : Promise.resolve();
  }

  function handleAuthorityChange(
    _epoch: number,
    paused: boolean,
    emergencyStop: boolean,
    reason?: string,
  ): void {
    const policyEngine = deps.getPolicyEngine();
    const effectivePaused = paused || emergencyStop;
    deps.refs.cdpSessionTracker?.onPauseChanged(effectivePaused);
    if (effectivePaused || !suppressNextResumePersist) {
      scheduleAuthorityPersist(
        policyEngine.getAuthorityTransitionSeq(),
        effectivePaused,
        effectivePaused
          ? (reason ?? (emergencyStop ? "emergency_stop" : "user_pause"))
          : undefined,
      );
    }
    if (effectivePaused) {
      void deps.approvalStore.invalidateAll(reason ?? "paused_or_stopped").catch(() => undefined);
      void deps.refs.humanHandoff?.onGlobalPauseOrStop(reason).catch(() => undefined);
    } else {
      void deps.refs.humanHandoff?.syncAllOpenOverlays().catch(() => undefined);
    }
    broadcastUiStateChanged();
  }

  function reconcileStartupHandoffGrants(): Promise<void> {
    if (startupReconcileInFlight) {
      return startupReconcileInFlight;
    }
    if (!hasPendingStartupReconcile()) {
      return Promise.resolve();
    }
    const humanHandoff = deps.getHumanHandoff();
    const run = (async () => {
      await publishPendingStartupEntries(pendingStartupPublishEntries, humanHandoff);
      await invalidatePendingSupersededGrants(pendingSupersededInvalidationIds, deps.approvalStore);
      await reconcilePendingOrphanGrants(
        pendingStartupOrphanIds,
        humanHandoff,
        deps.approvalStore,
      );
    })().finally(() => {
      if (startupReconcileInFlight === run) {
        startupReconcileInFlight = null;
      }
    });
    startupReconcileInFlight = run;
    return run;
  }

  function ensureInit(): Promise<void> {
    if (!initPromise) {
      const attempt = (async () => {
        await ensureAuthorityHydrated();
        const humanHandoff = deps.getHumanHandoff();
        const policyEngine = deps.getPolicyEngine();

        await Promise.all([
          deps.settingsStore.ensureInit(),
          deps.approvalStore.ensureInit(),
          humanHandoff.ensureInit(),
          deps.consoleBuffer.ensureInit(),
          deps.networkBuffer.ensureInit(),
          deps.downloadTracker.ensureInit(),
          deps.debuggerTransport.load(),
          deps.targetResolver.load(),
          deps.dialogCoordinator.load(),
        ]);

        // Invalidate any pending grant superseded by the restored authority epoch
        // before exposing approvals or reconciling startup handoff grants.
        await deps.approvalStore.invalidateSupersededByAuthorityEpoch(
          policyEngine.getGlobalAuthorityEpoch(),
          "superseded_authority_epoch",
        );

        // Reconcile startup unpublished linked grants and orphaned browser_request_human grants.
        const hydratedLinkedIds = new Set<string>();
        for (const record of humanHandoff.listOpenHandoffs()) {
          if (record.approvalId) {
            hydratedLinkedIds.add(record.approvalId);
            pendingStartupPublishEntries.set(record.approvalId, {
              tabId: record.tabId,
              handoffId: record.handoffId,
            });
          }
        }
        for (const approvalId of deps.approvalStore.listPendingIdsForCommand(
          "browser_request_human",
        )) {
          if (!hydratedLinkedIds.has(approvalId)) {
            pendingStartupOrphanIds.add(approvalId);
          }
        }
        await reconcileStartupHandoffGrants();

        // Restore human-control suppression windows for any open handoffs before
        // replaying buffered CDP events.
        for (const record of humanHandoff.listOpenHandoffs()) {
          deps.refs.cdpSessionTracker?.setHumanControlActive(record.tabId, true, record.createdAtMs);
          deps.consoleBuffer.setHumanControlActive(record.tabId, true);
          deps.networkBuffer.setHumanControlActive(record.tabId, true);
        }

        deps.networkBuffer.setBodiesEnabled(deps.settingsStore.get().captureResponseBodies);
        deps.debuggerTransport.finishHydrationBuffer?.();
      })().catch((err: unknown) => {
        if (initPromise === attempt) {
          initPromise = null;
        }
        throw err;
      });
      initPromise = attempt;
    }
    return initPromise;
  }

  async function syncAllLeasedOverlays(): Promise<void> {
    const humanHandoff = deps.getHumanHandoff();
    const tabIds = new Set<number>();
    for (const lease of deps.policy.listLeases()) {
      tabIds.add(lease.tabId);
    }
    for (const open of humanHandoff.listOpenHandoffs()) {
      tabIds.add(open.tabId);
    }
    await Promise.all(
      Array.from(tabIds, (tabId) =>
        humanHandoff.syncOverlayForTab(tabId).catch(() => false),
      ),
    );
  }

  function emitSessionPausedIfReady(reason: string): void {
    const id = deps.refs.bridge?.getIdentity();
    if (deps.refs.bridge?.getState() === "READY" && id) {
      deps.emitBrokerEvent({
        type: "session.paused",
        profileId: id.profileId,
        browserSessionId: id.browserSessionId,
        reason,
      });
    }
  }

  async function pauseGlobal(reason = "user_pause"): Promise<void> {
    await ensureAuthorityHydrated();
    const policyEngine = deps.getPolicyEngine();
    policyEngine.setPaused(true, reason);
    const myTransitionSeq = policyEngine.getAuthorityTransitionSeq();
    await getAuthorityPersistPromise(myTransitionSeq);
    if (policyEngine.getAuthorityTransitionSeq() !== myTransitionSeq) return;
    emitSessionPausedIfReady(reason);
    await syncAllLeasedOverlays();
    broadcastUiStateChanged();
  }

  function triggerEmergencyStop(reason = "emergency_stop_command"): void {
    // Latch synchronously and fan out independent parallel detaches immediately
    // without stalling on storage hydration or any single tab.
    deps.getPolicyEngine().triggerEmergencyStop(reason);
    deps.refs.handlers?.onEmergencyStop();
    void deps.attachmentCoordinator.emergencyDetachAll().catch(() => undefined);
    void syncAllLeasedOverlays();
    emitSessionPausedIfReady(reason);
    broadcastUiStateChanged();
  }

  async function resumeGlobal(
    expectedTransitionSeq: number,
  ): Promise<"resumed" | "already_resumed" | "superseded"> {
    await ensureAuthorityHydrated();
    const policyEngine = deps.getPolicyEngine();
    if (policyEngine.getAuthorityTransitionSeq() !== expectedTransitionSeq) {
      return isEffectivelyPaused() ? "superseded" : "already_resumed";
    }
    if (!isEffectivelyPaused()) {
      return "resumed";
    }
    const persist = pausePersistQueue
      .then(() => ensureAuthorityHydrated())
      .then(async () => {
        if (policyEngine.getAuthorityTransitionSeq() !== expectedTransitionSeq) {
          return false;
        }
        const nextEpoch =
          policyEngine.isPaused() || policyEngine.isEmergencyStopLatched()
            ? policyEngine.getGlobalAuthorityEpoch() + 1
            : policyEngine.getGlobalAuthorityEpoch();
        await deps.policy.setPaused(false, undefined, nextEpoch);
        return policyEngine.getAuthorityTransitionSeq() === expectedTransitionSeq;
      });
    pausePersistQueue = persist.then(
      () => undefined,
      () => undefined,
    );
    const committed = await persist;
    if (!committed || policyEngine.getAuthorityTransitionSeq() !== expectedTransitionSeq) {
      return isEffectivelyPaused() ? "superseded" : "already_resumed";
    }
    suppressNextResumePersist = true;
    try {
      policyEngine.resumeGlobal();
    } finally {
      suppressNextResumePersist = false;
    }
    void deps.approvalStore
      .invalidateSupersededByAuthorityEpoch(
        policyEngine.getGlobalAuthorityEpoch(),
        "resumed_authority_epoch",
      )
      .catch(() => undefined);
    const id = deps.refs.bridge?.getIdentity();
    if (deps.refs.bridge?.getState() === "READY" && id) {
      deps.emitBrokerEvent({
        type: "session.resumed",
        profileId: id.profileId,
        browserSessionId: id.browserSessionId,
      });
    }
    await syncAllLeasedOverlays();
    broadcastUiStateChanged();
    return "resumed";
  }

  return {
    isEffectivelyPaused,
    getAuthorityPersistPromise,
    handleAuthorityChange,
    ensureAuthorityHydrated,
    ensureInit,
    hasPendingStartupReconcile,
    reconcileStartupHandoffGrants,
    markSupersededInvalidation,
    syncAllLeasedOverlays,
    pauseGlobal,
    triggerEmergencyStop,
    resumeGlobal,
  };
}
