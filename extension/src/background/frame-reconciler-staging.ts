import {
  type DegradedFrameRecord,
  type FrameEntry,
  type StagedFrameEntry,
  type WriteStagedFrameOptions,
  stripUrlFragment,
} from "./frame-reconciler-types.js";

export function applyDegradedFlagsToStagedFrames(
  nextFramesById: Map<string, StagedFrameEntry>,
  degradedMap: ReadonlyMap<string, DegradedFrameRecord>,
  liveFramesById?: ReadonlyMap<string, FrameEntry>,
): void {
  for (const record of degradedMap.values()) {
    const staged = nextFramesById.get(record.frameId);
    if (staged && staged.sessionIncarnation === record.sessionIncarnation) {
      staged.identityDegraded = true;
      staged.degradedReason = record.reason;
    } else if (liveFramesById) {
      const live = liveFramesById.get(record.frameId);
      if (live && live.sessionIncarnation === record.sessionIncarnation) {
        nextFramesById.set(record.frameId, {
          ...live,
          parentFromTree: false,
          provisional: live.provisional ?? true,
          identityDegraded: true,
          degradedReason: record.reason,
        });
      }
    }
  }
}

function resolveMergedParent(
  existing: StagedFrameEntry | undefined,
  incoming: StagedFrameEntry,
  options: WriteStagedFrameOptions,
): { parentFrameId: string | null; parentFromTree: boolean } {
  if (incoming.parentFromTree || options.authoritativeParent) {
    return { parentFrameId: incoming.parentFrameId, parentFromTree: true };
  }
  if (!options.ignoreExistingParent && existing?.parentFromTree === true) {
    return { parentFrameId: existing.parentFrameId, parentFromTree: true };
  }
  return {
    parentFrameId:
      incoming.parentFrameId ?? (options.ignoreExistingParent ? null : existing?.parentFrameId) ?? null,
    parentFromTree: false,
  };
}

function resolveDegradedState(
  existing: StagedFrameEntry | undefined,
  incoming: StagedFrameEntry,
  options: WriteStagedFrameOptions,
): { keepDegraded: boolean; degradedReason: string | undefined } {
  const keepDegraded =
    incoming.identityDegraded === true ||
    (existing?.identityDegraded === true && !options.authoritativeParent && !incoming.parentFromTree);
  const degradedReason =
    incoming.identityDegraded === true
      ? incoming.degradedReason
      : keepDegraded
        ? existing?.degradedReason
        : undefined;
  return { keepDegraded, degradedReason };
}

/**
 * Writes a cloned entry into the staged frame map while independently enforcing
 * tree-parent authority precedence and protected-origin non-downgrade.
 */
export function writeStagedFrame(
  nextFramesById: Map<string, StagedFrameEntry>,
  incoming: StagedFrameEntry,
  options: WriteStagedFrameOptions,
): void {
  const existing = nextFramesById.get(incoming.frameId);
  const { parentFrameId: mergedParentFrameId, parentFromTree: mergedParentFromTree } =
    resolveMergedParent(existing, incoming, options);
  const keepProtectedEvidence =
    existing?.hasProtectedEvidence === true || incoming.hasProtectedEvidence === true;
  const { keepDegraded, degradedReason } = resolveDegradedState(existing, incoming, options);
  const preserveProtected =
    existing !== undefined &&
    (existing.hasProtectedEvidence === true || options.isProtectedUrl(existing.url)) &&
    !options.isProtectedUrl(incoming.url);

  if (preserveProtected) {
    const next: StagedFrameEntry = {
      ...incoming,
      parentFrameId: mergedParentFrameId,
      parentFromTree: mergedParentFromTree,
      provisional: !mergedParentFromTree,
      url: existing.url,
      origin: existing.origin,
      allowed: false,
      blockedCode: existing.blockedCode ?? "PROTECTED_ORIGIN",
      ...(keepProtectedEvidence ? { hasProtectedEvidence: true } : {}),
      ...(keepDegraded ? { identityDegraded: true } : {}),
      ...(keepDegraded && degradedReason !== undefined ? { degradedReason } : {}),
    };
    if (existing.loaderId !== undefined) {
      next.loaderId = existing.loaderId;
    } else {
      delete next.loaderId;
    }
    nextFramesById.set(incoming.frameId, next);
    return;
  }

  const next: StagedFrameEntry = {
    ...incoming,
    parentFrameId: mergedParentFrameId,
    parentFromTree: mergedParentFromTree,
    provisional: !mergedParentFromTree,
    ...(keepProtectedEvidence ? { hasProtectedEvidence: true } : {}),
    ...(keepDegraded ? { identityDegraded: true } : {}),
    ...(keepDegraded && degradedReason !== undefined ? { degradedReason } : {}),
  };
  if (!keepDegraded) {
    delete next.identityDegraded;
    delete next.degradedReason;
  }
  if (
    options.preserveFreshLoader === true &&
    existing?.loaderId !== undefined &&
    stripUrlFragment(existing.url) === stripUrlFragment(incoming.url) &&
    existing.sessionIncarnation === incoming.sessionIncarnation
  ) {
    next.loaderId = existing.loaderId;
  }
  nextFramesById.set(incoming.frameId, next);
}
