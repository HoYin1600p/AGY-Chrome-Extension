import {
  type AuthFrameEventRecord,
  type AuthNavEventRecord,
  type FrameEntry,
  type NavAuthorityResult,
  stripUrlFragment,
} from "./frame-reconciler-types.js";

/**
 * Returns `true` when an authoritative parent/nav event occurred after
 * `startSeq`, after any auth/DOM removal for `fId`, and matches
 * `targetIncarnation`.
 */
export function isEventAuthoritativeForFrame(
  ev: AuthFrameEventRecord | undefined,
  fId: string,
  targetIncarnation: number | null,
  startSeq: number,
  lastAuthRemovalSeqByFrame: ReadonlyMap<string, number>,
  lastDomRemovalSeqByFrame: ReadonlyMap<string, number>,
): boolean {
  if (ev === undefined) return false;
  return (
    ev.seq > startSeq &&
    ev.seq > (lastAuthRemovalSeqByFrame.get(fId) ?? 0) &&
    ev.seq > (lastDomRemovalSeqByFrame.get(fId) ?? 0) &&
    ev.sessionIncarnation === targetIncarnation
  );
}

/**
 * Resolves separate URL and parent authority from authoritative nav, metadata
 * URL, and parent events relative to `effStartSeq` and frame removal watermarks.
 */
export function resolveNavAuthority(
  navEvent: AuthNavEventRecord | undefined,
  urlEvent: AuthFrameEventRecord | undefined,
  parentEvent: AuthFrameEventRecord | undefined,
  frameId: string,
  targetIncarnation: number | null,
  effStartSeq: number,
  liveUrl: string,
  lastAuthRemovalSeqByFrame: ReadonlyMap<string, number>,
  lastDomRemovalSeqByFrame: ReadonlyMap<string, number>,
): NavAuthorityResult {
  const anyNavOccurred = isEventAuthoritativeForFrame(
    navEvent,
    frameId,
    targetIncarnation,
    effStartSeq,
    lastAuthRemovalSeqByFrame,
    lastDomRemovalSeqByFrame,
  );
  const urlEventValid = isEventAuthoritativeForFrame(
    urlEvent,
    frameId,
    targetIncarnation,
    effStartSeq,
    lastAuthRemovalSeqByFrame,
    lastDomRemovalSeqByFrame,
  );
  const metadataSupersededNav =
    urlEventValid &&
    urlEvent !== undefined &&
    navEvent !== undefined &&
    urlEvent.seq > navEvent.seq &&
    (navEvent.url === undefined || stripUrlFragment(liveUrl) !== stripUrlFragment(navEvent.url));
  const urlAuthoritative =
    anyNavOccurred &&
    navEvent !== undefined &&
    !metadataSupersededNav &&
    (navEvent.url === undefined
      ? !urlEventValid
      : stripUrlFragment(liveUrl) === stripUrlFragment(navEvent.url));
  const parentAuthoritative =
    (anyNavOccurred && navEvent?.hasExplicitParent === true) ||
    isEventAuthoritativeForFrame(
      parentEvent,
      frameId,
      targetIncarnation,
      effStartSeq,
      lastAuthRemovalSeqByFrame,
      lastDomRemovalSeqByFrame,
    );
  return { anyNavOccurred, urlAuthoritative, parentAuthoritative };
}

/**
 * Selects the preliminary URL to probe for an OOPIF session during frame-tree
 * refresh, ensuring fresh protected-origin verdicts from `rootTree` are never
 * downgraded by stale or exempt URLs from `Target.getTargets()`.
 */
export function selectPreliminaryOopifUrl(
  existing: Pick<FrameEntry, "url"> | undefined,
  liveTargetUrl: string,
  sessionUrl: string,
  isProtectedUrl: (url: string) => boolean,
  isPlaceholderUrl: (url: string) => boolean,
): string {
  if (existing?.url && isProtectedUrl(existing.url)) {
    return existing.url;
  }
  if (liveTargetUrl !== "" && isProtectedUrl(liveTargetUrl)) {
    return liveTargetUrl;
  }
  if (liveTargetUrl !== "" && !isPlaceholderUrl(liveTargetUrl)) {
    return liveTargetUrl;
  }
  if (existing?.url && !isPlaceholderUrl(existing.url)) {
    return existing.url;
  }
  if (sessionUrl !== "" && !isPlaceholderUrl(sessionUrl)) {
    return sessionUrl;
  }
  return liveTargetUrl || existing?.url || sessionUrl || "";
}
