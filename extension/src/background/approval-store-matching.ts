import type { ApprovalStatus } from "../shared/generated/protocol.js";
import type { ApprovalBindingTuple, ResolvedTargetBinding } from "./m4-ports.js";

function stringArraysEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function ancestorDepsEqual(
  a: ResolvedTargetBinding["ancestorFrameDeps"],
  b: ResolvedTargetBinding["ancestorFrameDeps"],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let j = 0; j < a.length; j++) {
    const dx = a[j]!;
    const dy = b[j]!;
    if (
      dx.frameId !== dy.frameId ||
      dx.sessionId !== dy.sessionId ||
      dx.sessionIncarnation !== dy.sessionIncarnation ||
      dx.childDocRevision !== dy.childDocRevision
    ) {
      return false;
    }
  }
  return true;
}

function targetsEqual(
  a: ReadonlyArray<ResolvedTargetBinding>,
  b: ReadonlyArray<ResolvedTargetBinding>,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.frameId !== y.frameId ||
      x.sessionId !== y.sessionId ||
      x.sessionIncarnation !== y.sessionIncarnation ||
      x.childDocRevision !== y.childDocRevision ||
      x.backendNodeId !== y.backendNodeId ||
      x.sensitive !== y.sensitive ||
      (x.label ?? "") !== (y.label ?? "") ||
      Boolean(x.associatedControlAbsent) !== Boolean(y.associatedControlAbsent) ||
      x.origin !== y.origin
    ) {
      return false;
    }
    if (!ancestorDepsEqual(x.ancestorFrameDeps, y.ancestorFrameDeps)) {
      return false;
    }
  }
  return true;
}

/**
 * Compares all 14 fields of `ApprovalBindingTuple` strictly.
 */
export function bindingsMatch(
  stored: ApprovalBindingTuple,
  candidate: ApprovalBindingTuple,
): boolean {
  return (
    stored.profileId === candidate.profileId &&
    stored.browserSessionId === candidate.browserSessionId &&
    stored.clientSessionId === candidate.clientSessionId &&
    stored.tabId === candidate.tabId &&
    stored.leaseGeneration === candidate.leaseGeneration &&
    stored.attachmentGeneration === candidate.attachmentGeneration &&
    stored.topDocumentGeneration === candidate.topDocumentGeneration &&
    stored.targetFrameDocumentGeneration === candidate.targetFrameDocumentGeneration &&
    stored.authorityRevision === candidate.authorityRevision &&
    stringArraysEqual(stored.origins, candidate.origins) &&
    stored.commandName === candidate.commandName &&
    stored.normalizedParamsHash === candidate.normalizedParamsHash &&
    targetsEqual(stored.resolvedTargets, candidate.resolvedTargets) &&
    stored.policyRev === candidate.policyRev
  );
}

/**
 * Exact observer transition evaluation from `docs/PROTOCOL.md` §5.3.
 *
 * Returns `null` when the observer must keep waiting.
 */
export function evaluateApprovalWaitTransition(
  currentStatus: ApprovalStatus,
  targetStatus?: ApprovalStatus | null,
): { readonly satisfied: boolean; readonly status: ApprovalStatus } | null {
  if (targetStatus === undefined || targetStatus === null) {
    if (currentStatus === "pending") return null;
    if (currentStatus === "approved" || currentStatus === "consumed") {
      return { satisfied: true, status: currentStatus };
    }
    return { satisfied: false, status: currentStatus };
  }

  if (currentStatus === targetStatus) {
    return { satisfied: true, status: currentStatus };
  }

  if (currentStatus === "pending") {
    return null;
  }

  if (
    currentStatus === "approved" &&
    (targetStatus === "consumed" ||
      targetStatus === "expired" ||
      targetStatus === "invalidated")
  ) {
    return null;
  }

  return { satisfied: false, status: currentStatus };
}
