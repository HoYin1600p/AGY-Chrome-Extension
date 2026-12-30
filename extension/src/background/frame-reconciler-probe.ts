import type {
  ChildProbeEvidence,
  MinimalFrameTreeNode,
  NormalizeChildProbeInput,
  StagedFrameEntry,
} from "./frame-reconciler-types.js";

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

function validateExistingDescendantOwnership(
  incomingParentById: ReadonlyMap<string, string>,
  expectedRootId: string,
  tabRootFrameId: string,
  existingFramesById: ReadonlyMap<string, StagedFrameEntry>,
): boolean {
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
  return true;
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
    return validateExistingDescendantOwnership(
      incomingParentById,
      expectedRootId,
      tabRootFrameId,
      existingFramesById,
    );
  }
  return true;
}
