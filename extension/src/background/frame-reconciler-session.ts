import { isEventAuthoritativeForFrame, resolveNavAuthority } from "./frame-reconciler-authority.js";
import { checkCompletedProbeConflict } from "./frame-reconciler-contradiction.js";
import { writeStagedFrame } from "./frame-reconciler-staging.js";
import {
  type FrameEntry,
  type ReconcileConflictResult,
  type ReconcileLiveSessionInput,
  type StagedFrameEntry,
  recordDegradedFrame,
  stripUrlFragment,
} from "./frame-reconciler-types.js";

function resolveLiveSessionParent(params: {
  parentEventValid: boolean;
  domRemoved: boolean;
  fId: string;
  rootFrameId: string;
  parentSessionRootFrameId?: string | null;
  existing: StagedFrameEntry | undefined;
  liveFrame: FrameEntry | undefined;
  preservedTreeParentByFrameId?: ReadonlyMap<string, string | null>;
}): { parentFrameId: string | null; authoritativeParent: boolean } {
  const {
    parentEventValid,
    domRemoved,
    fId,
    rootFrameId,
    parentSessionRootFrameId,
    existing,
    liveFrame,
    preservedTreeParentByFrameId,
  } = params;

  if (parentEventValid) {
    return {
      parentFrameId: liveFrame?.parentFrameId ?? rootFrameId,
      authoritativeParent: true,
    };
  }
  if (!domRemoved && existing?.parentFromTree === true) {
    return {
      parentFrameId: existing.parentFrameId,
      authoritativeParent: true,
    };
  }
  if (!domRemoved && preservedTreeParentByFrameId?.has(fId)) {
    return {
      parentFrameId: preservedTreeParentByFrameId.get(fId) ?? rootFrameId,
      authoritativeParent: true,
    };
  }
  return {
    parentFrameId: liveFrame?.parentFrameId ?? parentSessionRootFrameId ?? rootFrameId,
    authoritativeParent: false,
  };
}

/**
 * Reconciles a single live OOPIF session into `nextFramesById` while keeping
 * fresh tree-parent authority intact and flagging same-incarnation
 * protected-to-allowed conflicts.
 */
export function reconcileLiveSession(
  input: ReconcileLiveSessionInput,
): ReconcileConflictResult {
  const {
    session,
    rootFrameId,
    parentSessionRootFrameId,
    nextFramesById,
    liveFramesById,
    startLifecycleSeq,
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
  } = input;

  const fId = session.sessionRootFrameId;
  const existing = nextFramesById.get(fId);
  const liveFrame = liveFramesById.get(fId);

  if (
    existing !== undefined &&
    existing.sessionIncarnation === session.incarnation &&
    (existing.hasProtectedEvidence === true || isProtectedUrl(existing.url)) &&
    !isProtectedUrl(session.url) &&
    session.allowed
  ) {
    return { protectedConflict: true, conflictReason: "protected" };
  }

  const parentEventValid = isEventAuthoritativeForFrame(
    lastAuthParentEventByFrame.get(fId),
    fId,
    session.incarnation,
    startLifecycleSeq,
    lastAuthRemovalSeqByFrame,
    lastDomRemovalSeqByFrame,
  );
  const navEvent = lastAuthNavEventByFrame.get(fId);
  const navAuth = resolveNavAuthority(
    navEvent,
    lastAuthUrlEventByFrame?.get(fId),
    lastAuthParentEventByFrame.get(fId),
    fId,
    session.incarnation,
    startLifecycleSeq,
    session.url,
    lastAuthRemovalSeqByFrame,
    lastDomRemovalSeqByFrame,
  );

  const probeConflict = checkCompletedProbeConflict({
    probe: completedChildProbeByFrame?.get(fId),
    targetIncarnation: session.incarnation,
    liveSessionUrl: session.url,
    liveSessionAllowed: session.allowed,
    sessionHasProtectedEvidence: session.hasProtectedEvidence === true,
    staged: existing,
    liveFrame,
    liveUrl: session.url,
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
        session.incarnation,
        outcome === "command_failed" ? "command_failed" : "probe_contradiction",
      );
      return { protectedConflict: false };
    }
    return probeConflict;
  }

  const domRemoved = (lastDomRemovalSeqByFrame.get(fId) ?? 0) > startLifecycleSeq;
  const { parentFrameId, authoritativeParent } = resolveLiveSessionParent({
    parentEventValid,
    domRemoved,
    fId,
    rootFrameId,
    parentSessionRootFrameId,
    existing,
    liveFrame,
    preservedTreeParentByFrameId,
  });

  const copyLoaderId =
    liveFrame?.loaderId !== undefined &&
    liveFrame.sessionIncarnation === session.incarnation &&
    stripUrlFragment(liveFrame.url) === stripUrlFragment(session.url);

  const incoming: StagedFrameEntry = {
    frameId: fId,
    parentFrameId,
    parentFromTree: authoritativeParent,
    sessionId: session.sessionId,
    sessionIncarnation: session.incarnation,
    url: session.url,
    origin: session.origin,
    allowed: session.allowed,
    blockedCode: session.blockedCode,
    provisional: !authoritativeParent,
    ...(copyLoaderId ? { loaderId: liveFrame.loaderId } : {}),
  };

  writeStagedFrame(nextFramesById, incoming, {
    isProtectedUrl,
    authoritativeParent,
    preserveFreshLoader: !navAuth.anyNavOccurred,
    ignoreExistingParent: domRemoved,
  });

  return degradedFramesOut
    ? { protectedConflict: false, degradedFrames: Array.from(degradedFramesOut.values()) }
    : { protectedConflict: false };
}
