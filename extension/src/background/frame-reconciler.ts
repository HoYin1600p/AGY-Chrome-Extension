import type { ErrorCode } from "../shared/generated/protocol.js";

export interface ConfirmedFrameIdentity {
  parentFrameId: string | null;
  origin: string;
  url: string;
  loaderId?: string;
  sessionId: string | null;
  sessionIncarnation: number | null;
}

export interface FrameEntry {
  frameId: string;
  parentFrameId: string | null;
  sessionId: string | null;
  sessionIncarnation: number | null;
  url: string;
  origin: string;
  allowed: boolean;
  blockedCode?: ErrorCode;
  loaderId?: string;
  provisional?: boolean;
  confirmedIdentity?: ConfirmedFrameIdentity;
  hasProtectedEvidence?: boolean;
  identityDegraded?: boolean;
  degradedReason?: string;
}

export type NonProtectedConflictKind =
  | "invalid_subtree"
  | "probe_contradiction"
  | "command_failed"
  | "missing_frame";

export interface DegradedFrameRecord {
  readonly frameId: string;
  readonly sessionIncarnation: number | null;
  readonly reason: NonProtectedConflictKind;
}

export function makeDegradedFrameKey(
  frameId: string,
  sessionIncarnation: number | null,
): string {
  return `${frameId}:${sessionIncarnation === null ? "null" : String(sessionIncarnation)}`;
}

export function recordDegradedFrame(
  map: Map<string, DegradedFrameRecord>,
  frameId: string,
  sessionIncarnation: number | null,
  reason: NonProtectedConflictKind,
): void {
  const key = makeDegradedFrameKey(frameId, sessionIncarnation);
  if (!map.has(key)) {
    map.set(key, { frameId, sessionIncarnation, reason });
  }
}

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

export interface StagedFrameEntry extends FrameEntry {
  parentFromTree: boolean;
}

export interface ReconcileSessionSnapshot {
  sessionId: string;
  sessionRootFrameId: string;
  incarnation: number;
  eventRevision: number;
  publicationRevision: number;
  url: string;
  origin: string;
  allowed: boolean;
  blockedCode?: ErrorCode;
  frameId: string | null;
  hasProtectedEvidence?: boolean;
}

export interface StagedSessionFields {
  url: string;
  origin: string;
  allowed: boolean;
  blockedCode?: ErrorCode;
  frameId: string;
  hasProtectedEvidence?: boolean;
}

export interface WriteStagedFrameOptions {
  isProtectedUrl: (url: string) => boolean;
  authoritativeParent: boolean;
  preserveFreshLoader?: boolean;
  ignoreExistingParent?: boolean;
}

export interface AuthFrameEventRecord {
  seq: number;
  sessionIncarnation: number | null;
}

export interface AuthNavEventRecord extends AuthFrameEventRecord {
  url?: string;
  hasExplicitParent?: boolean;
  loaderId?: string;
}

export type ChildProbeOutcome = "ok" | "policy_blocked" | "mismatched_root" | "command_failed";

export interface ChildProbeEvidence {
  outcome: ChildProbeOutcome;
  sessionIncarnation: number;
  parentFrameId: string | null;
  url: string;
  allowed: boolean;
  loaderId?: string;
  hasProtectedUrl: boolean;
}

export interface NormalizeChildProbeInput {
  sessionIncarnation: number;
  preliminaryUrl: string;
  preliminaryHasProtectedUrl: boolean;
  subtreeValid: boolean;
  returnedFrame: { id?: string; parentId?: string; loaderId?: string } | undefined;
  returnedUrl: string;
  returnedAllowed: boolean;
  treeHasProtectedUrl: boolean;
  overrideOutcome?: ChildProbeOutcome;
}

/**
 * Constructs normalized `ChildProbeEvidence` across success, policy-blocked,
 * mismatched-root/missing-frame, and command-failed probe outcomes.
 */
export function normalizeChildProbeEvidence(
  input: NormalizeChildProbeInput,
): ChildProbeEvidence {
  const {
    sessionIncarnation,
    preliminaryUrl,
    preliminaryHasProtectedUrl,
    subtreeValid,
    returnedFrame,
    returnedUrl,
    returnedAllowed,
    treeHasProtectedUrl,
    overrideOutcome,
  } = input;

  if (overrideOutcome === "command_failed" || overrideOutcome === "policy_blocked") {
    return {
      outcome: overrideOutcome,
      sessionIncarnation,
      parentFrameId: null,
      url: preliminaryUrl,
      allowed: false,
      hasProtectedUrl: preliminaryHasProtectedUrl,
    };
  }

  if (!returnedFrame || !subtreeValid) {
    return {
      outcome: "mismatched_root",
      sessionIncarnation,
      parentFrameId: null,
      url: preliminaryUrl,
      allowed: false,
      hasProtectedUrl: preliminaryHasProtectedUrl || treeHasProtectedUrl,
    };
  }

  const parentFrameId =
    typeof returnedFrame.parentId === "string" && returnedFrame.parentId !== ""
      ? returnedFrame.parentId
      : null;
  const loaderId =
    typeof returnedFrame.loaderId === "string" && returnedFrame.loaderId !== ""
      ? returnedFrame.loaderId
      : undefined;

  return {
    outcome: returnedAllowed ? "ok" : "policy_blocked",
    sessionIncarnation,
    parentFrameId,
    url: returnedUrl,
    allowed: returnedAllowed,
    ...(loaderId !== undefined ? { loaderId } : {}),
    hasProtectedUrl: treeHasProtectedUrl,
  };
}

export interface MinimalFrameTreeNode {
  frame?: { id?: string; parentId?: string };
  childFrames?: ReadonlyArray<MinimalFrameTreeNode>;
}

/**
 * Validates that a child `Page.getFrameTree` response matches `expectedRootId`,
 * does not collide with `tabRootFrameId`, has unique non-empty frame IDs and
 * structurally consistent explicit `parentId` values across all descendants,
 * and (when `existingFramesById` is provided) does not claim already
 * tree-confirmed descendants owned outside `expectedRootId`.
 */
export function validateChildSubtreeIds(
  tree: MinimalFrameTreeNode | undefined,
  expectedRootId: string,
  tabRootFrameId: string,
  existingFramesById?: ReadonlyMap<string, StagedFrameEntry>,
): boolean {
  if (
    !tree?.frame ||
    expectedRootId === "" ||
    expectedRootId === tabRootFrameId ||
    tree.frame.id !== expectedRootId
  ) {
    return false;
  }
  const explicitRootParentId = tree.frame.parentId;
  if (typeof explicitRootParentId === "string" && explicitRootParentId === expectedRootId) {
    return false;
  }
  const seen = new Set<string>([expectedRootId]);
  const incomingParentById = new Map<string, string>();
  const walk = (
    nodes: ReadonlyArray<MinimalFrameTreeNode> | undefined,
    structuralParentId: string,
  ): boolean => {
    if (!nodes) return true;
    for (const node of nodes) {
      const id = node?.frame?.id;
      if (typeof id !== "string" || id === "" || id === tabRootFrameId || seen.has(id)) {
        return false;
      }
      const explicitParentId = node.frame?.parentId;
      if (
        typeof explicitParentId === "string" &&
        explicitParentId !== "" &&
        explicitParentId !== structuralParentId
      ) {
        return false;
      }
      seen.add(id);
      incomingParentById.set(id, structuralParentId);
      if (!walk(node.childFrames, id)) {
        return false;
      }
    }
    return true;
  };
  if (!walk(tree.childFrames, expectedRootId)) {
    return false;
  }
  if (
    typeof explicitRootParentId === "string" &&
    explicitRootParentId !== "" &&
    incomingParentById.has(explicitRootParentId)
  ) {
    return false;
  }

  if (existingFramesById) {
    for (const descendantId of incomingParentById.keys()) {
      const existing = existingFramesById.get(descendantId);
      if (!existing || existing.parentFromTree !== true) continue;
      if (existing.parentFrameId === null) return false;
      const walked = new Set<string>([descendantId]);
      let cur: string | null = existing.parentFrameId;
      while (cur !== null) {
        if (cur === expectedRootId) break;
        if (cur === tabRootFrameId || walked.has(cur)) return false;
        walked.add(cur);
        if (incomingParentById.has(cur)) {
          cur = incomingParentById.get(cur)!;
        } else if (existingFramesById.has(cur)) {
          cur = existingFramesById.get(cur)!.parentFrameId;
          if (cur === null) return false;
        } else {
          // Incomplete intermediate chain: do not falsely reject.
          break;
        }
      }
    }
  }
  return true;
}

export interface NavAuthorityResult {
  anyNavOccurred: boolean;
  urlAuthoritative: boolean;
  parentAuthoritative: boolean;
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

export interface ChildProbeContradictionInput {
  probe: ChildProbeEvidence;
  liveSessionUrl: string;
  liveSessionAllowed: boolean;
  stagedParentId: string | null;
  liveParentId: string | null;
  stagedLoaderId?: string;
  liveLoaderId?: string;
  stagedUrl?: string;
  liveUrl: string;
  navUrlAuthoritative: boolean;
  navParentAuthoritative: boolean;
  phase: "response_time" | "post_probe";
  isProtectedUrl: (url: string) => boolean;
  isPlaceholderUrl: (url: string) => boolean;
}

/**
 * Evaluates whether a child `Page.getFrameTree` probe contradicts staged or
 * live session/frame metadata during response handling or reconciliation.
 */
export function hasChildProbeContradiction(input: ChildProbeContradictionInput): boolean {
  const {
    probe,
    liveSessionUrl,
    liveSessionAllowed,
    stagedParentId,
    liveParentId,
    stagedLoaderId,
    liveLoaderId,
    stagedUrl,
    liveUrl,
    navUrlAuthoritative,
    navParentAuthoritative,
    phase,
    isProtectedUrl,
    isPlaceholderUrl,
  } = input;

  if (probe.hasProtectedUrl && !isProtectedUrl(liveSessionUrl)) {
    return true;
  }

  const parentContradicts =
    !navParentAuthoritative &&
    probe.parentFrameId !== null &&
    ((stagedParentId !== null && probe.parentFrameId !== stagedParentId) ||
      (liveParentId !== null && probe.parentFrameId !== liveParentId));

  const policyOrFailureContradicts =
    !navUrlAuthoritative &&
    liveSessionAllowed &&
    (probe.outcome === "command_failed" ||
      probe.outcome === "mismatched_root" ||
      (!probe.allowed && !isPlaceholderUrl(probe.url)));

  const loaderContradicts =
    !navUrlAuthoritative &&
    phase === "response_time" &&
    probe.loaderId !== undefined &&
    ((stagedLoaderId !== undefined && probe.loaderId !== stagedLoaderId) ||
      (liveLoaderId !== undefined && probe.loaderId !== liveLoaderId));

  const sameConfirmedLoaderPushState =
    phase === "post_probe" &&
    probe.outcome === "ok" &&
    probe.allowed &&
    probe.loaderId !== undefined &&
    liveLoaderId !== undefined &&
    probe.loaderId === liveLoaderId;

  let urlContradicts = false;
  if (!navUrlAuthoritative && liveSessionAllowed && !isPlaceholderUrl(probe.url)) {
    const strippedProbeUrl = stripUrlFragment(probe.url);
    if (liveUrl !== "" && !isPlaceholderUrl(liveUrl)) {
      const liveDiffers = strippedProbeUrl !== stripUrlFragment(liveUrl);
      if (
        liveDiffers &&
        !sameConfirmedLoaderPushState &&
        (phase === "post_probe" || probe.loaderId === undefined || liveLoaderId === undefined)
      ) {
        urlContradicts = true;
      }
    }
    if (
      !urlContradicts &&
      phase === "response_time" &&
      stagedUrl !== undefined &&
      stagedUrl !== "" &&
      !isPlaceholderUrl(stagedUrl) &&
      (probe.loaderId === undefined || stagedLoaderId === undefined) &&
      strippedProbeUrl !== stripUrlFragment(stagedUrl)
    ) {
      urlContradicts = true;
    }
  }

  return parentContradicts || policyOrFailureContradicts || loaderContradicts || urlContradicts;
}

export interface ReconcileConflictResult {
  protectedConflict: boolean;
  conflictReason?: "protected" | "probe_contradiction";
  degradedFrames?: ReadonlyArray<DegradedFrameRecord>;
}

function checkCompletedProbeConflict(params: {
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
}): ReconcileConflictResult {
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

export interface ReconcileLiveSessionInput {
  session: ReconcileSessionSnapshot;
  rootFrameId: string;
  parentSessionRootFrameId?: string | null;
  nextFramesById: Map<string, StagedFrameEntry>;
  liveFramesById: ReadonlyMap<string, FrameEntry>;
  startLifecycleSeq: number;
  lastAuthUrlEventByFrame?: ReadonlyMap<string, AuthFrameEventRecord>;
  lastAuthRemovalSeqByFrame: ReadonlyMap<string, number>;
  lastDomRemovalSeqByFrame: ReadonlyMap<string, number>;
  lastAuthParentEventByFrame: ReadonlyMap<string, AuthFrameEventRecord>;
  lastAuthNavEventByFrame: ReadonlyMap<string, AuthNavEventRecord>;
  preservedTreeParentByFrameId?: ReadonlyMap<string, string | null>;
  completedChildProbeByFrame?: ReadonlyMap<string, ChildProbeEvidence>;
  degradedFramesOut?: Map<string, DegradedFrameRecord>;
  isProtectedUrl: (url: string) => boolean;
  isPlaceholderUrl?: (url: string) => boolean;
}

export interface ReconcileStagedFramesInput<S extends ReconcileSessionSnapshot> {
  rootFrameId: string;
  nextFramesById: Map<string, StagedFrameEntry>;
  liveFramesById: ReadonlyMap<string, FrameEntry>;
  sessionsById: ReadonlyMap<string, S>;
  startSessions: ReadonlySet<S>;
  startEventRevBySession: ReadonlyMap<S, number>;
  startLifecycleSeq: number;
  probeStartSeqBySession?: ReadonlyMap<S, number>;
  lastSwapSeqByFrame: ReadonlyMap<string, number>;
  lastAuthUrlEventByFrame: ReadonlyMap<string, AuthFrameEventRecord>;
  lastAuthRemovalSeqByFrame: ReadonlyMap<string, number>;
  lastDomRemovalSeqByFrame: ReadonlyMap<string, number>;
  lastAuthParentEventByFrame: ReadonlyMap<string, AuthFrameEventRecord>;
  lastAuthNavEventByFrame: ReadonlyMap<string, AuthNavEventRecord>;
  completedChildProbeByFrame?: ReadonlyMap<string, ChildProbeEvidence>;
  degradedFramesOut?: Map<string, DegradedFrameRecord>;
  isProtectedUrl: (url: string) => boolean;
  isPlaceholderUrl?: (url: string) => boolean;
}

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

export interface FrameCommitDiff {
  changedFrameIds: Set<string>;
  invalidatedRefFrameIds: Set<string>;
  anyTopologyOrContentChange: boolean;
}

/**
 * Strips any `#...` fragment for document-identity comparisons when CDP
 * `loaderId` is unavailable.
 */
export function stripUrlFragment(url: string): string {
  const hashIndex = url.indexOf("#");
  return hashIndex >= 0 ? url.slice(0, hashIndex) : url;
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
  let mergedParentFrameId: string | null;
  let mergedParentFromTree: boolean;

  if (incoming.parentFromTree || options.authoritativeParent) {
    mergedParentFrameId = incoming.parentFrameId;
    mergedParentFromTree = true;
  } else if (!options.ignoreExistingParent && existing?.parentFromTree === true) {
    mergedParentFrameId = existing.parentFrameId;
    mergedParentFromTree = true;
  } else {
    mergedParentFrameId =
      incoming.parentFrameId ?? (options.ignoreExistingParent ? null : existing?.parentFrameId) ?? null;
    mergedParentFromTree = false;
  }

  const keepProtectedEvidence =
    existing?.hasProtectedEvidence === true || incoming.hasProtectedEvidence === true;
  const keepDegraded =
    incoming.identityDegraded === true ||
    (existing?.identityDegraded === true && !options.authoritativeParent && !incoming.parentFromTree);
  const degradedReason =
    incoming.identityDegraded === true
      ? incoming.degradedReason
      : keepDegraded
        ? existing?.degradedReason
        : undefined;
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

  let parentFrameId: string | null;
  let authoritativeParent: boolean;
  if (parentEventValid) {
    parentFrameId = liveFrame?.parentFrameId ?? rootFrameId;
    authoritativeParent = true;
  } else if (!domRemoved && existing?.parentFromTree === true) {
    parentFrameId = existing.parentFrameId;
    authoritativeParent = true;
  } else if (!domRemoved && preservedTreeParentByFrameId?.has(fId)) {
    parentFrameId = preservedTreeParentByFrameId.get(fId) ?? rootFrameId;
    authoritativeParent = true;
  } else {
    parentFrameId = liveFrame?.parentFrameId ?? parentSessionRootFrameId ?? rootFrameId;
    authoritativeParent = false;
  }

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

/**
 * Applies the 7-step deterministic reconciliation pass over staged frames
 * against live session/event revisions before ancestry validation and commit.
 */
export function reconcileStagedFrames<S extends ReconcileSessionSnapshot>(
  input: ReconcileStagedFramesInput<S>,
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
    lastSwapSeqByFrame,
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

  // Step 1: Capture tree-derived parents whose DOM node was not removed.
  const preservedTreeParentByFrameId = new Map<string, string | null>();
  for (const [fId, entry] of nextFramesById.entries()) {
    if (
      entry.parentFromTree &&
      (lastDomRemovalSeqByFrame.get(fId) ?? 0) <= startLifecycleSeq
    ) {
      preservedTreeParentByFrameId.set(fId, entry.parentFrameId);
    }
  }

  // Step 2: Dead-session sweep by (sessionId, incarnation).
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

  // Step 3: Authoritative removal & DOM removal sweep using monotonic lifecycleSeq.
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

  // Step 4: Orphaned staged-descendant prune.
  // Only independently live OOPIF session roots are exempt; inherited-routing
  // same-process descendants must be pruned when their parent is removed.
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

  // Step 5: Reconcile new, event-updated, or missing-from-staged live sessions.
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

  // Step 6: Reconcile authoritative URL/parent/nav events unified on AuthFrameEventRecord + effStartSeq.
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

  // Step 7: Reconcile explicit swap-only events using monotonic lastSwapSeqByFrame.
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

  return degradedFramesOut
    ? { protectedConflict: false, degradedFrames: Array.from(degradedFramesOut.values()) }
    : { protectedConflict: false };
}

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

function isPureConfirmedToProvisional(prev: FrameEntry, next: FrameEntry): boolean {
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

function framesHaveEqualPublishedFields(a: FrameEntry, b: FrameEntry): boolean {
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
