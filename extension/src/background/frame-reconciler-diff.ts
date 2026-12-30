import {
  framesHaveEqualPublishedFields,
  isHarmlessProvisionalConfirmation,
  isMaterialFrameChange,
  isPureConfirmedToProvisional,
  matchesConfirmedIdentity,
} from "./frame-reconciler-identity.js";
import type {
  FrameCommitDiff,
  FrameEntry,
  ReconcileSessionSnapshot,
  StagedSessionFields,
} from "./frame-reconciler-types.js";

function propagateInvalidatedDescendants(
  prevFramesById: ReadonlyMap<string, FrameEntry>,
  nextFramesById: ReadonlyMap<string, FrameEntry>,
  invalidatedRefFrameIds: Set<string>,
): void {
  let added = true;
  while (added) {
    added = false;
    for (const [fId, entry] of prevFramesById.entries()) {
      if (
        !invalidatedRefFrameIds.has(fId) &&
        entry.parentFrameId !== null &&
        invalidatedRefFrameIds.has(entry.parentFrameId)
      ) {
        invalidatedRefFrameIds.add(fId);
        added = true;
      }
    }
    for (const [fId, entry] of nextFramesById.entries()) {
      if (
        !invalidatedRefFrameIds.has(fId) &&
        entry.parentFrameId !== null &&
        invalidatedRefFrameIds.has(entry.parentFrameId)
      ) {
        invalidatedRefFrameIds.add(fId);
        added = true;
      }
    }
  }
}

/**
 * Computes changed frame IDs (for `childDocRevisionByFrame`), transitively
 * invalidated ref frame IDs (excluding harmless provisional confirmations and
 * pure confirmed-to-provisional transitions), and whether any topology or
 * content field changed.
 */
export function computeFrameCommitDiff(
  prevFramesById: ReadonlyMap<string, FrameEntry>,
  nextFramesById: ReadonlyMap<string, FrameEntry>,
  isPlaceholderUrl: (url: string) => boolean,
): FrameCommitDiff {
  const changedFrameIds = new Set<string>();
  const refSeeds = new Set<string>();
  let anyTopologyOrContentChange = prevFramesById.size !== nextFramesById.size;

  for (const [fId, prev] of prevFramesById.entries()) {
    const next = nextFramesById.get(fId);
    if (!next) {
      changedFrameIds.add(fId);
      refSeeds.add(fId);
      anyTopologyOrContentChange = true;
      continue;
    }

    if (!framesHaveEqualPublishedFields(prev, next)) {
      anyTopologyOrContentChange = true;
    }

    const reconfirmedMatchingIdentity =
      prev.provisional === true &&
      prev.confirmedIdentity !== undefined &&
      next.provisional !== true &&
      matchesConfirmedIdentity(prev.confirmedIdentity, next);

    if (isMaterialFrameChange(prev, next)) {
      changedFrameIds.add(fId);
      if (
        !reconfirmedMatchingIdentity &&
        !isHarmlessProvisionalConfirmation(prev, next, isPlaceholderUrl) &&
        !isPureConfirmedToProvisional(prev, next)
      ) {
        refSeeds.add(fId);
      }
    }

    // Reconfirmation or drift against preserved confirmedIdentity across provisional intervals.
    if (prev.provisional === true && prev.confirmedIdentity !== undefined) {
      if (next.provisional !== true) {
        if (!matchesConfirmedIdentity(prev.confirmedIdentity, next)) {
          changedFrameIds.add(fId);
          refSeeds.add(fId);
        }
      } else if (
        next.origin !== prev.confirmedIdentity.origin ||
        next.sessionId !== prev.confirmedIdentity.sessionId ||
        next.sessionIncarnation !== prev.confirmedIdentity.sessionIncarnation ||
        (next.loaderId !== undefined &&
          prev.confirmedIdentity.loaderId !== undefined &&
          next.loaderId !== prev.confirmedIdentity.loaderId)
      ) {
        changedFrameIds.add(fId);
        refSeeds.add(fId);
      }
    }
  }

  if (!anyTopologyOrContentChange) {
    for (const fId of nextFramesById.keys()) {
      if (!prevFramesById.has(fId)) {
        anyTopologyOrContentChange = true;
        break;
      }
    }
  }

  const invalidatedRefFrameIds = new Set<string>(refSeeds);
  if (invalidatedRefFrameIds.size > 0) {
    propagateInvalidatedDescendants(prevFramesById, nextFramesById, invalidatedRefFrameIds);
  }

  return {
    changedFrameIds,
    invalidatedRefFrameIds,
    anyTopologyOrContentChange,
  };
}

/**
 * Returns `true` when staged frame and live-session updates match the currently
 * published state, allowing a refresh to proceed after an equivalent concurrent
 * publication.
 */
export function isStagedEquivalentToLive<S extends ReconcileSessionSnapshot>(
  liveFramesById: ReadonlyMap<string, FrameEntry>,
  sessionsById: ReadonlyMap<string, S>,
  nextFramesById: ReadonlyMap<string, FrameEntry>,
  stagedSessions: ReadonlyMap<S, StagedSessionFields>,
  startEventRevBySession: ReadonlyMap<S, number>,
): boolean {
  if (liveFramesById.size !== nextFramesById.size) {
    return false;
  }
  for (const [fId, next] of nextFramesById.entries()) {
    const live = liveFramesById.get(fId);
    if (!live) return false;
    if (!framesHaveEqualPublishedFields(live, next)) {
      return false;
    }
  }
  for (const [session, staged] of stagedSessions.entries()) {
    if (sessionsById.get(session.sessionId) !== session) {
      continue;
    }
    if (session.eventRevision !== startEventRevBySession.get(session)) {
      continue;
    }
    if (
      session.url !== staged.url ||
      session.origin !== staged.origin ||
      session.allowed !== staged.allowed ||
      session.blockedCode !== staged.blockedCode ||
      session.frameId !== staged.frameId ||
      (session.hasProtectedEvidence === true) !== (staged.hasProtectedEvidence === true)
    ) {
      return false;
    }
  }
  return true;
}
