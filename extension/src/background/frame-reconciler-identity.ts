import {
  type ConfirmedFrameIdentity,
  type FrameEntry,
  stripUrlFragment,
} from "./frame-reconciler-types.js";

/**
 * Returns `true` when `next` matches a previously recorded `confirmedIdentity`
 * (allowing reconfirmation across provisional intervals without retiring refs).
 */
export function matchesConfirmedIdentity(
  confirmed: ConfirmedFrameIdentity,
  next: FrameEntry,
): boolean {
  if (
    next.allowed !== true ||
    next.parentFrameId !== confirmed.parentFrameId ||
    next.origin !== confirmed.origin ||
    next.sessionId !== confirmed.sessionId ||
    next.sessionIncarnation !== confirmed.sessionIncarnation
  ) {
    return false;
  }
  if (confirmed.loaderId !== undefined && next.loaderId !== undefined) {
    return next.loaderId === confirmed.loaderId;
  }
  if ((confirmed.loaderId !== undefined) !== (next.loaderId !== undefined)) {
    return false;
  }
  return stripUrlFragment(next.url) === confirmed.url;
}

/**
 * Stamps `confirmedIdentity` on a committed frame entry: records fresh identity
 * when confirmed and allowed, or carries forward `prev.confirmedIdentity` across
 * provisional intervals on the same `(sessionId, sessionIncarnation)`.
 */
export function stampConfirmedIdentity(
  prev: FrameEntry | undefined,
  next: FrameEntry,
): FrameEntry {
  if (next.identityDegraded === true) {
    const rest = { ...next };
    delete rest.confirmedIdentity;
    return rest;
  }
  if (next.provisional !== true && next.allowed) {
    const confirmedIdentity: ConfirmedFrameIdentity = {
      parentFrameId: next.parentFrameId,
      origin: next.origin,
      url: stripUrlFragment(next.url),
      ...(next.loaderId !== undefined ? { loaderId: next.loaderId } : {}),
      sessionId: next.sessionId,
      sessionIncarnation: next.sessionIncarnation,
    };
    return { ...next, confirmedIdentity };
  }
  if (
    next.provisional === true &&
    prev?.confirmedIdentity !== undefined &&
    next.sessionId === prev.confirmedIdentity.sessionId &&
    next.sessionIncarnation === prev.confirmedIdentity.sessionIncarnation
  ) {
    return { ...next, confirmedIdentity: prev.confirmedIdentity };
  }
  const rest = { ...next };
  delete rest.confirmedIdentity;
  return rest;
}

/**
 * Returns `true` when `next` is the first authoritative confirmation of a
 * previously provisional frame (with no prior `confirmedIdentity`) on the same
 * `(sessionId, sessionIncarnation)` without changing document identity.
 */
export function isHarmlessProvisionalConfirmation(
  prev: FrameEntry,
  next: FrameEntry,
  isPlaceholderUrl: (url: string) => boolean,
): boolean {
  return (
    prev.confirmedIdentity === undefined &&
    prev.provisional === true &&
    next.provisional !== true &&
    next.identityDegraded !== true &&
    prev.sessionId === next.sessionId &&
    prev.sessionIncarnation === next.sessionIncarnation &&
    (isPlaceholderUrl(prev.url)
      ? !isPlaceholderUrl(next.url)
      : prev.origin === next.origin &&
        prev.allowed === next.allowed &&
        (prev.loaderId && next.loaderId
          ? prev.loaderId === next.loaderId
          : stripUrlFragment(prev.url) === stripUrlFragment(next.url)))
  );
}

/**
 * Returns `true` when committing `next` over `prev` represents a material
 * change (removal, policy/origin/parent/session change, or doc-identity change).
 */
export function isMaterialFrameChange(
  prev: FrameEntry,
  next: FrameEntry | undefined,
): boolean {
  if (!next) return true;
  if (
    prev.origin !== next.origin ||
    prev.allowed !== next.allowed ||
    prev.blockedCode !== next.blockedCode ||
    prev.parentFrameId !== next.parentFrameId ||
    prev.sessionId !== next.sessionId ||
    prev.sessionIncarnation !== next.sessionIncarnation ||
    (prev.provisional !== true && next.provisional === true) ||
    Boolean(prev.identityDegraded) !== Boolean(next.identityDegraded)
  ) {
    return true;
  }
  if (prev.url === "" || next.url === "") {
    return prev.url !== next.url;
  }
  if (prev.loaderId !== undefined && next.loaderId !== undefined) {
    return prev.loaderId !== next.loaderId;
  }
  if ((prev.loaderId !== undefined) !== (next.loaderId !== undefined) && prev.provisional !== true) {
    return true;
  }
  return stripUrlFragment(prev.url) !== stripUrlFragment(next.url);
}

export function isPureConfirmedToProvisional(prev: FrameEntry, next: FrameEntry): boolean {
  if (prev.provisional === true || next.provisional !== true) return false;
  if (prev.identityDegraded === true || next.identityDegraded === true) return false;
  if (
    prev.origin !== next.origin ||
    prev.allowed !== next.allowed ||
    prev.blockedCode !== next.blockedCode ||
    prev.parentFrameId !== next.parentFrameId ||
    prev.sessionId !== next.sessionId ||
    prev.sessionIncarnation !== next.sessionIncarnation
  ) {
    return false;
  }
  if (prev.url === "" || next.url === "") {
    return prev.url === next.url;
  }
  if (prev.loaderId !== undefined && next.loaderId !== undefined) {
    return prev.loaderId === next.loaderId;
  }
  if ((prev.loaderId !== undefined) !== (next.loaderId !== undefined)) {
    return (
      prev.loaderId !== undefined &&
      next.loaderId === undefined &&
      prev.confirmedIdentity?.loaderId === prev.loaderId &&
      next.confirmedIdentity?.loaderId === prev.loaderId &&
      stripUrlFragment(prev.url) === stripUrlFragment(next.url)
    );
  }
  return stripUrlFragment(prev.url) === stripUrlFragment(next.url);
}

export function framesHaveEqualPublishedFields(a: FrameEntry, b: FrameEntry): boolean {
  return (
    a.url === b.url &&
    a.origin === b.origin &&
    a.allowed === b.allowed &&
    a.blockedCode === b.blockedCode &&
    a.parentFrameId === b.parentFrameId &&
    a.sessionId === b.sessionId &&
    a.sessionIncarnation === b.sessionIncarnation &&
    a.loaderId === b.loaderId &&
    Boolean(a.provisional) === Boolean(b.provisional) &&
    (a.hasProtectedEvidence === true) === (b.hasProtectedEvidence === true) &&
    Boolean(a.identityDegraded) === Boolean(b.identityDegraded) &&
    a.degradedReason === b.degradedReason
  );
}
