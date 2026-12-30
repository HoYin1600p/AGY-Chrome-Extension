import type {
  ReconcileSessionSnapshot,
  ReconcileStagedFramesInput,
} from "./frame-reconciler-types.js";

/**
 * Step 1: Capture tree-derived parents whose DOM node was not removed.
 */
export function capturePreservedTreeParents(
  nextFramesById: ReadonlyMap<string, { parentFromTree: boolean; parentFrameId: string | null }>,
  lastDomRemovalSeqByFrame: ReadonlyMap<string, number>,
  startLifecycleSeq: number,
): Map<string, string | null> {
  const preservedTreeParentByFrameId = new Map<string, string | null>();
  for (const [fId, entry] of nextFramesById.entries()) {
    if (
      entry.parentFromTree &&
      (lastDomRemovalSeqByFrame.get(fId) ?? 0) <= startLifecycleSeq
    ) {
      preservedTreeParentByFrameId.set(fId, entry.parentFrameId);
    }
  }
  return preservedTreeParentByFrameId;
}

/**
 * Step 2: Dead-session sweep by `(sessionId, incarnation)`.
 */
export function sweepDeadSessions<S extends ReconcileSessionSnapshot>(
  nextFramesById: Map<string, { sessionId: string | null; sessionIncarnation: number | null }>,
  sessionsById: ReadonlyMap<string, S>,
): Set<string> {
  const removedFrameIds = new Set<string>();
  for (const [fId, entry] of nextFramesById.entries()) {
    if (entry.sessionId !== null) {
      const liveSession = sessionsById.get(entry.sessionId);
      if (!liveSession || liveSession.incarnation !== entry.sessionIncarnation) {
        nextFramesById.delete(fId);
        removedFrameIds.add(fId);
      }
    }
  }
  return removedFrameIds;
}

/**
 * Step 3: Authoritative removal & DOM removal sweep using monotonic lifecycleSeq.
 */
export function sweepRemovedFrames<S extends ReconcileSessionSnapshot>(
  input: Pick<
    ReconcileStagedFramesInput<S>,
    | "nextFramesById"
    | "liveFramesById"
    | "sessionsById"
    | "startSessions"
    | "startLifecycleSeq"
    | "probeStartSeqBySession"
    | "lastAuthRemovalSeqByFrame"
    | "lastDomRemovalSeqByFrame"
    | "isProtectedUrl"
  >,
  removedFrameIds: Set<string>,
): void {
  const {
    nextFramesById,
    liveFramesById,
    sessionsById,
    startSessions,
    startLifecycleSeq,
    probeStartSeqBySession,
    lastAuthRemovalSeqByFrame,
    lastDomRemovalSeqByFrame,
    isProtectedUrl,
  } = input;

  const removalCandidateIds = new Set<string>([
    ...lastAuthRemovalSeqByFrame.keys(),
    ...lastDomRemovalSeqByFrame.keys(),
  ]);
  for (const fId of removalCandidateIds) {
    const lastAuthRem = lastAuthRemovalSeqByFrame.get(fId) ?? 0;
    const lastDomRem = lastDomRemovalSeqByFrame.get(fId) ?? 0;
    const authRemoved = lastAuthRem > startLifecycleSeq;
    const domRemoved = lastDomRem > startLifecycleSeq;
    if (!authRemoved && !domRemoved) continue;
    const staged = nextFramesById.get(fId);
    const live = liveFramesById.get(fId);
    if (staged) {
      if (staged.sessionId !== null) {
        const stagedSession = sessionsById.get(staged.sessionId);
        if (
          stagedSession &&
          stagedSession.incarnation === staged.sessionIncarnation &&
          startSessions.has(stagedSession)
        ) {
          const effStartSeq = probeStartSeqBySession?.get(stagedSession) ?? startLifecycleSeq;
          if (lastAuthRem <= effStartSeq && lastDomRem <= effStartSeq) {
            continue;
          }
          if (!domRemoved && isProtectedUrl(staged.url)) {
            continue;
          }
          nextFramesById.delete(fId);
          removedFrameIds.add(fId);
          continue;
        }
      }
      if (!domRemoved && isProtectedUrl(staged.url)) {
        continue;
      }
      if (
        domRemoved ||
        !live ||
        staged.sessionId === null ||
        staged.sessionIncarnation !== live.sessionIncarnation
      ) {
        nextFramesById.delete(fId);
        removedFrameIds.add(fId);
      }
    } else if (!live) {
      removedFrameIds.add(fId);
    }
  }
}

/**
 * Step 4: Orphaned staged-descendant prune.
 * Only independently live OOPIF session roots are exempt; inherited-routing
 * same-process descendants must be pruned when their parent is removed.
 */
export function pruneOrphanedDescendants<S extends ReconcileSessionSnapshot>(
  rootFrameId: string,
  nextFramesById: Map<
    string,
    { parentFrameId: string | null; sessionId: string | null; sessionIncarnation: number | null }
  >,
  sessionsById: ReadonlyMap<string, S>,
  removedFrameIds: Set<string>,
): void {
  let pruned = true;
  while (pruned) {
    pruned = false;
    for (const [fId, entry] of nextFramesById.entries()) {
      if (fId === rootFrameId) continue;
      const pId = entry.parentFrameId;
      if (pId === null || !removedFrameIds.has(pId)) continue;
      if (entry.sessionId !== null) {
        const liveSession = sessionsById.get(entry.sessionId);
        if (
          liveSession &&
          liveSession.incarnation === entry.sessionIncarnation &&
          liveSession.sessionRootFrameId === fId
        ) {
          continue;
        }
      }
      nextFramesById.delete(fId);
      removedFrameIds.add(fId);
      pruned = true;
    }
  }
}
