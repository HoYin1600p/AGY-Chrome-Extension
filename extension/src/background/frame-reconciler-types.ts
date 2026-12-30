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

export interface MinimalFrameTreeNode {
  frame?: { id?: string; parentId?: string };
  childFrames?: ReadonlyArray<MinimalFrameTreeNode>;
}

export interface NavAuthorityResult {
  anyNavOccurred: boolean;
  urlAuthoritative: boolean;
  parentAuthoritative: boolean;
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

export interface ReconcileConflictResult {
  protectedConflict: boolean;
  conflictReason?: "protected" | "probe_contradiction";
  degradedFrames?: ReadonlyArray<DegradedFrameRecord>;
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
