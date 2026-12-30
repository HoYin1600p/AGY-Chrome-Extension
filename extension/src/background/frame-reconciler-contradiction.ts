import {
  type AuthNavEventRecord,
  type ChildProbeContradictionInput,
  type ChildProbeEvidence,
  type FrameEntry,
  type ReconcileConflictResult,
  type StagedFrameEntry,
  stripUrlFragment,
} from "./frame-reconciler-types.js";

function hasParentProbeContradiction(input: ChildProbeContradictionInput): boolean {
  const { probe, stagedParentId, liveParentId, navParentAuthoritative } = input;
  return (
    !navParentAuthoritative &&
    probe.parentFrameId !== null &&
    ((stagedParentId !== null && probe.parentFrameId !== stagedParentId) ||
      (liveParentId !== null && probe.parentFrameId !== liveParentId))
  );
}

function hasPolicyOrFailureProbeContradiction(input: ChildProbeContradictionInput): boolean {
  const { probe, liveSessionAllowed, navUrlAuthoritative, isPlaceholderUrl } = input;
  return (
    !navUrlAuthoritative &&
    liveSessionAllowed &&
    (probe.outcome === "command_failed" ||
      probe.outcome === "mismatched_root" ||
      (!probe.allowed && !isPlaceholderUrl(probe.url)))
  );
}

function hasLoaderProbeContradiction(input: ChildProbeContradictionInput): boolean {
  const { probe, stagedLoaderId, liveLoaderId, navUrlAuthoritative, phase } = input;
  return (
    !navUrlAuthoritative &&
    phase === "response_time" &&
    probe.loaderId !== undefined &&
    ((stagedLoaderId !== undefined && probe.loaderId !== stagedLoaderId) ||
      (liveLoaderId !== undefined && probe.loaderId !== liveLoaderId))
  );
}

function hasUrlProbeContradiction(input: ChildProbeContradictionInput): boolean {
  const {
    probe,
    liveSessionAllowed,
    liveLoaderId,
    stagedLoaderId,
    stagedUrl,
    liveUrl,
    navUrlAuthoritative,
    phase,
    isPlaceholderUrl,
  } = input;

  if (navUrlAuthoritative || !liveSessionAllowed || isPlaceholderUrl(probe.url)) {
    return false;
  }
  const sameConfirmedLoaderPushState =
    phase === "post_probe" &&
    probe.outcome === "ok" &&
    probe.allowed &&
    probe.loaderId !== undefined &&
    liveLoaderId !== undefined &&
    probe.loaderId === liveLoaderId;

  const strippedProbeUrl = stripUrlFragment(probe.url);
  if (liveUrl !== "" && !isPlaceholderUrl(liveUrl)) {
    const liveDiffers = strippedProbeUrl !== stripUrlFragment(liveUrl);
    if (
      liveDiffers &&
      !sameConfirmedLoaderPushState &&
      (phase === "post_probe" || probe.loaderId === undefined || liveLoaderId === undefined)
    ) {
      return true;
    }
  }
  if (
    phase === "response_time" &&
    stagedUrl !== undefined &&
    stagedUrl !== "" &&
    !isPlaceholderUrl(stagedUrl) &&
    (probe.loaderId === undefined || stagedLoaderId === undefined) &&
    strippedProbeUrl !== stripUrlFragment(stagedUrl)
  ) {
    return true;
  }
  return false;
}

/**
 * Evaluates whether a child `Page.getFrameTree` probe contradicts staged or
 * live session/frame metadata during response handling or reconciliation.
 */
export function hasChildProbeContradiction(input: ChildProbeContradictionInput): boolean {
  if (input.probe.hasProtectedUrl && !input.isProtectedUrl(input.liveSessionUrl)) {
    return true;
  }
  return (
    hasParentProbeContradiction(input) ||
    hasPolicyOrFailureProbeContradiction(input) ||
    hasLoaderProbeContradiction(input) ||
    hasUrlProbeContradiction(input)
  );
}

export interface CompletedProbeConflictParams {
  probe: ChildProbeEvidence | undefined;
  targetIncarnation: number | null;
  liveSessionUrl: string;
  liveSessionAllowed: boolean;
  sessionHasProtectedEvidence?: boolean;
  staged: StagedFrameEntry | undefined;
  liveFrame: FrameEntry | undefined;
  liveUrl: string;
  anyNavOccurred?: boolean;
  navEvent?: AuthNavEventRecord;
  navUrlAuthoritative: boolean;
  navParentAuthoritative: boolean;
  isProtectedUrl: (url: string) => boolean;
  isPlaceholderUrl: (url: string) => boolean;
}

export function checkCompletedProbeConflict(
  params: CompletedProbeConflictParams,
): ReconcileConflictResult {
  const { probe, targetIncarnation } = params;
  const hasLiveProtectedEvidence =
    params.sessionHasProtectedEvidence === true ||
    (params.liveFrame?.hasProtectedEvidence === true &&
      params.liveFrame.sessionIncarnation === targetIncarnation);
  const hasAuthProtectedNav =
    params.anyNavOccurred === true &&
    params.navEvent?.url !== undefined &&
    params.isProtectedUrl(params.navEvent.url);
  if (
    (hasLiveProtectedEvidence || hasAuthProtectedNav) &&
    !params.isProtectedUrl(params.liveSessionUrl) &&
    params.liveSessionAllowed
  ) {
    return { protectedConflict: true, conflictReason: "protected" };
  }
  if (probe === undefined || probe.sessionIncarnation !== targetIncarnation) {
    return { protectedConflict: false };
  }
  const stagedParentId = params.staged?.parentFromTree === true ? params.staged.parentFrameId : null;
  const liveParentId =
    params.liveFrame !== undefined && params.liveFrame.provisional !== true
      ? params.liveFrame.parentFrameId
      : null;
  const stagedLoaderId = params.staged?.loaderId;
  const liveLoaderId = params.liveFrame?.loaderId ?? params.liveFrame?.confirmedIdentity?.loaderId;
  if (
    hasChildProbeContradiction({
      probe,
      liveSessionUrl: params.liveSessionUrl,
      liveSessionAllowed: params.liveSessionAllowed,
      stagedParentId,
      liveParentId,
      stagedLoaderId,
      liveLoaderId,
      stagedUrl: params.staged?.url,
      liveUrl: params.liveUrl,
      navUrlAuthoritative: params.navUrlAuthoritative,
      navParentAuthoritative: params.navParentAuthoritative,
      phase: "post_probe",
      isProtectedUrl: params.isProtectedUrl,
      isPlaceholderUrl: params.isPlaceholderUrl,
    })
  ) {
    return {
      protectedConflict: true,
      conflictReason: probe.hasProtectedUrl ? "protected" : "probe_contradiction",
    };
  }
  return { protectedConflict: false };
}
