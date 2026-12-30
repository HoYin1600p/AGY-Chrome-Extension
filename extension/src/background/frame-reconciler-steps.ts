import { isEventAuthoritativeForFrame, resolveNavAuthority } from "./frame-reconciler-authority.js";
import { checkCompletedProbeConflict } from "./frame-reconciler-contradiction.js";
import {
  capturePreservedTreeParents,
  pruneOrphanedDescendants,
  sweepDeadSessions,
  sweepRemovedFrames,
} from "./frame-reconciler-prune.js";
import { reconcileLiveSession } from "./frame-reconciler-session.js";
import { writeStagedFrame } from "./frame-reconciler-staging.js";
import {
  type ReconcileConflictResult,
  type ReconcileSessionSnapshot,
  type ReconcileStagedFramesInput,
  recordDegradedFrame,
} from "./frame-reconciler-types.js";

function reconcileUpdatedSessions<S extends ReconcileSessionSnapshot>(
  input: ReconcileStagedFramesInput<S>,
  preservedTreeParentByFrameId: ReadonlyMap<string, string | null>,
): ReconcileConflictResult {
  const {
    rootFrameId,
    nextFramesById,
    liveFramesById,
    sessionsById,
    startSessions,
    startEventRevBySession,
    startLifecycleSeq,
    probeStartSeqBySession,
    lastAuthUrlEventByFrame,
    lastAuthRemovalSeqByFrame,
    lastDomRemovalSeqByFrame,
    lastAuthParentEventByFrame,
    lastAuthNavEventByFrame,
    completedChildProbeByFrame,
    degradedFramesOut,
    isProtectedUrl,
    isPlaceholderUrl,
  } = input;

  for (const session of sessionsById.values()) {
    if (
      !startSessions.has(session) ||
      session.eventRevision !== startEventRevBySession.get(session) ||
      !nextFramesById.has(session.sessionRootFrameId)
    ) {
      const effectiveStartSeq = probeStartSeqBySession?.get(session) ?? startLifecycleSeq;
      const res = reconcileLiveSession({
        session,
        rootFrameId,
        nextFramesById,
        liveFramesById,
        startLifecycleSeq: effectiveStartSeq,
        lastAuthUrlEventByFrame,
        lastAuthRemovalSeqByFrame,
        lastDomRemovalSeqByFrame,
        lastAuthParentEventByFrame,
        lastAuthNavEventByFrame,
        preservedTreeParentByFrameId,
        completedChildProbeByFrame,
        degradedFramesOut,
        isProtectedUrl,
        isPlaceholderUrl,
      });
      if (res.protectedConflict) {
        return res;
      }
    }
  }
  return { protectedConflict: false };
}

function reconcileAuthoritativeEvents<S extends ReconcileSessionSnapshot>(
  input: ReconcileStagedFramesInput<S>,
): ReconcileConflictResult {
  const {
    nextFramesById,
    liveFramesById,
    sessionsById,
    startLifecycleSeq,
    probeStartSeqBySession,
    lastAuthUrlEventByFrame,
    lastAuthRemovalSeqByFrame,
    lastDomRemovalSeqByFrame,
    lastAuthParentEventByFrame,
    lastAuthNavEventByFrame,
    completedChildProbeByFrame,
    degradedFramesOut,
    isProtectedUrl,
    isPlaceholderUrl,
  } = input;

  const authCandidateIds = new Set<string>([
    ...lastAuthUrlEventByFrame.keys(),
    ...lastAuthParentEventByFrame.keys(),
  ]);
  for (const fId of authCandidateIds) {
    const liveEntry = liveFramesById.get(fId);
    if (!liveEntry) continue;
    const owningSession =
      liveEntry.sessionId !== null ? sessionsById.get(liveEntry.sessionId) : undefined;
    if (
      liveEntry.sessionId !== null &&
      (!owningSession || owningSession.incarnation !== liveEntry.sessionIncarnation)
    ) {
      continue;
    }
    const effStartSeq =
      owningSession && owningSession.incarnation === liveEntry.sessionIncarnation
        ? (probeStartSeqBySession?.get(owningSession) ?? startLifecycleSeq)
        : startLifecycleSeq;
    const targetIncarnation = liveEntry.sessionIncarnation;

    const urlEventValid = isEventAuthoritativeForFrame(
      lastAuthUrlEventByFrame.get(fId),
      fId,
      targetIncarnation,
      effStartSeq,
      lastAuthRemovalSeqByFrame,
      lastDomRemovalSeqByFrame,
    );
    const parentEventValid = isEventAuthoritativeForFrame(
      lastAuthParentEventByFrame.get(fId),
      fId,
      targetIncarnation,
      effStartSeq,
      lastAuthRemovalSeqByFrame,
      lastDomRemovalSeqByFrame,
    );
    if (!urlEventValid && !parentEventValid) continue;

    const stagedEntry = nextFramesById.get(fId);
    if (
      stagedEntry &&
      (stagedEntry.hasProtectedEvidence === true || isProtectedUrl(stagedEntry.url)) &&
      !isProtectedUrl(liveEntry.url)
    ) {
      if (urlEventValid && liveEntry.allowed) {
        return { protectedConflict: true, conflictReason: "protected" };
      }
      continue;
    }

    const navEvent = lastAuthNavEventByFrame.get(fId);
    const navAuth = resolveNavAuthority(
      navEvent,
      lastAuthUrlEventByFrame.get(fId),
      lastAuthParentEventByFrame.get(fId),
      fId,
      targetIncarnation,
      effStartSeq,
      liveEntry.url,
      lastAuthRemovalSeqByFrame,
      lastDomRemovalSeqByFrame,
    );
    const probeConflict = checkCompletedProbeConflict({
      probe: completedChildProbeByFrame?.get(fId),
      targetIncarnation: liveEntry.sessionIncarnation,
      liveSessionUrl: liveEntry.url,
      liveSessionAllowed: liveEntry.allowed,
      staged: stagedEntry,
      liveFrame: liveEntry,
      liveUrl: liveEntry.url,
      anyNavOccurred: navAuth.anyNavOccurred,
      navEvent,
      navUrlAuthoritative: navAuth.urlAuthoritative,
      navParentAuthoritative: navAuth.parentAuthoritative,
      isProtectedUrl,
      isPlaceholderUrl: isPlaceholderUrl ?? (() => false),
    });
    if (probeConflict.protectedConflict) {
      if (probeConflict.conflictReason === "probe_contradiction" && degradedFramesOut) {
        const outcome = completedChildProbeByFrame?.get(fId)?.outcome;
        recordDegradedFrame(
          degradedFramesOut,
          fId,
          liveEntry.sessionIncarnation,
          outcome === "command_failed" ? "command_failed" : "probe_contradiction",
        );
        continue;
      }
      return probeConflict;
    }
    writeStagedFrame(
      nextFramesById,
      { ...liveEntry, parentFromTree: parentEventValid },
      {
        isProtectedUrl,
        authoritativeParent: parentEventValid,
        preserveFreshLoader: !navAuth.anyNavOccurred,
      },
    );
  }
  return { protectedConflict: false };
}

function reconcileSwapOnlyEvents<S extends ReconcileSessionSnapshot>(
  input: ReconcileStagedFramesInput<S>,
): void {
  const {
    nextFramesById,
    liveFramesById,
    sessionsById,
    startLifecycleSeq,
    probeStartSeqBySession,
    lastSwapSeqByFrame,
    lastAuthUrlEventByFrame,
    lastAuthRemovalSeqByFrame,
    lastDomRemovalSeqByFrame,
    isProtectedUrl,
  } = input;

  for (const [fId, swapSeq] of lastSwapSeqByFrame.entries()) {
    const liveEntry = liveFramesById.get(fId);
    if (!liveEntry) continue;
    const owningSession =
      liveEntry.sessionId !== null ? sessionsById.get(liveEntry.sessionId) : undefined;
    if (
      liveEntry.sessionId !== null &&
      (!owningSession || owningSession.incarnation !== liveEntry.sessionIncarnation)
    ) {
      continue;
    }
    const effStartSeq =
      owningSession && owningSession.incarnation === liveEntry.sessionIncarnation
        ? (probeStartSeqBySession?.get(owningSession) ?? startLifecycleSeq)
        : startLifecycleSeq;
    if (swapSeq <= effStartSeq) continue;
    if (
      isEventAuthoritativeForFrame(
        lastAuthUrlEventByFrame.get(fId),
        fId,
        liveEntry.sessionIncarnation,
        effStartSeq,
        lastAuthRemovalSeqByFrame,
        lastDomRemovalSeqByFrame,
      ) ||
      (lastAuthRemovalSeqByFrame.get(fId) ?? 0) > effStartSeq
    ) {
      continue;
    }
    const stagedEntry = nextFramesById.get(fId);
    const liveProtected = liveEntry.hasProtectedEvidence === true || isProtectedUrl(liveEntry.url);
    const stagedProtected =
      stagedEntry !== undefined &&
      (stagedEntry.hasProtectedEvidence === true || isProtectedUrl(stagedEntry.url));
    if (liveProtected && !stagedProtected) {
      writeStagedFrame(
        nextFramesById,
        { ...liveEntry, parentFromTree: false },
        {
          isProtectedUrl,
          authoritativeParent: false,
        },
      );
    }
  }
}

/**
 * Applies the 7-step deterministic reconciliation pass over staged frames
 * against live session/event revisions before ancestry validation and commit.
 */
export function reconcileStagedFrames<S extends ReconcileSessionSnapshot>(
  input: ReconcileStagedFramesInput<S>,
): ReconcileConflictResult {
  // Step 1: Capture tree-derived parents whose DOM node was not removed.
  const preservedTreeParentByFrameId = capturePreservedTreeParents(
    input.nextFramesById,
    input.lastDomRemovalSeqByFrame,
    input.startLifecycleSeq,
  );

  // Step 2: Dead-session sweep by (sessionId, incarnation).
  const removedFrameIds = sweepDeadSessions(input.nextFramesById, input.sessionsById);

  // Step 3: Authoritative removal & DOM removal sweep using monotonic lifecycleSeq.
  sweepRemovedFrames(input, removedFrameIds);

  // Step 4: Orphaned staged-descendant prune.
  pruneOrphanedDescendants(
    input.rootFrameId,
    input.nextFramesById,
    input.sessionsById,
    removedFrameIds,
  );

  // Step 5: Reconcile new, event-updated, or missing-from-staged live sessions.
  const sessionRes = reconcileUpdatedSessions(input, preservedTreeParentByFrameId);
  if (sessionRes.protectedConflict) {
    return sessionRes;
  }

  // Step 6: Reconcile authoritative URL/parent/nav events unified on AuthFrameEventRecord + effStartSeq.
  const authRes = reconcileAuthoritativeEvents(input);
  if (authRes.protectedConflict) {
    return authRes;
  }

  // Step 7: Reconcile explicit swap-only events using monotonic lastSwapSeqByFrame.
  reconcileSwapOnlyEvents(input);

  return input.degradedFramesOut
    ? { protectedConflict: false, degradedFrames: Array.from(input.degradedFramesOut.values()) }
    : { protectedConflict: false };
}
