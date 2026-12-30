/**
 * Label-control association, enclosing-label traversal, target correspondence
 * checks (including Shadow DOM boundaries and covering labels), and recipient
 * label enrichment helpers.
 */

import {
  JS_FIND_NEAREST_ENCLOSING_LABEL,
  JS_RECOVER_ACTIONABLE_OWNER,
  JS_RECOVER_COVERING_LABEL,
  JS_RECOVER_ENCLOSING_LABEL,
  JS_RESOLVE_LABEL_CONTROL,
  buildTargetCorrespondenceScript,
} from "./action-target-dom-scripts.js";
import type { FrameNodeScope } from "./action-target-frame-cdp.js";
import {
  createIsolatedWorldContext,
  releaseObjectQuietly,
  resolveObjectId,
} from "./action-target-frame-cdp.js";
import type {
  CdpDescribeNodeResult,
  CdpRuntimeEvalResult,
  EnclosingLabelLookupResult,
  LabelControlLookupResult,
  TargetCorrespondenceResult,
} from "./action-target-types.js";
import {
  attrsArrayToMap,
  extractObjectId,
  isNullEvalResult,
  makeTarget,
  rethrowIfAborted,
} from "./action-target-types.js";
import type { PinnedRefIdentity, ValidatedRecipient } from "./m3-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import { isSensitiveInputAttrs } from "./sensitive-input.js";

export interface TargetCorrespondenceQuery {
  readonly scope: FrameNodeScope;
  readonly targetBackendNodeId: number;
  readonly leafBackendNodeId: number;
  readonly allowLabelHit: boolean;
  readonly labelForBackendNodeId?: number;
}

type ErrorOutcome = "not_started" | "unknown";

function makeStaleError(message: string, outcome: ErrorOutcome = "not_started"): PolicyError {
  return new PolicyError(
    makeProtocolError("STALE_ELEMENT_REF", message, outcome, outcome === "not_started"),
  );
}

async function describeNodeObject(
  scope: FrameNodeScope,
  objectId: string,
): Promise<CdpDescribeNodeResult["node"] | undefined> {
  const desc = await scope.cdp.sendCommand<CdpDescribeNodeResult>(
    makeTarget(scope.tabId, scope.sessionId),
    "DOM.describeNode",
    { objectId, depth: 0 },
    scope.attachmentGeneration,
    scope.signal,
  );
  return desc?.node;
}

type NodeLookupOutcome =
  | { readonly status: "node"; readonly node: NonNullable<CdpDescribeNodeResult["node"]> }
  | { readonly status: "none" }
  | { readonly status: "error" };

async function runNodeLookupScript(
  scope: FrameNodeScope,
  backendNodeId: number,
  functionDeclaration: string,
): Promise<NodeLookupOutcome> {
  const objId = await resolveObjectId(scope, backendNodeId);
  if (!objId) return { status: "error" };
  try {
    let callRes: CdpRuntimeEvalResult | undefined;
    try {
      callRes = await scope.cdp.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(scope.tabId, scope.sessionId),
        "Runtime.callFunctionOn",
        { objectId: objId, functionDeclaration, returnByValue: false },
        scope.attachmentGeneration,
        scope.signal,
      );
    } catch (err) {
      rethrowIfAborted(err, scope.signal);
      return { status: "error" };
    }
    const resultObjectId = extractObjectId(callRes);
    try {
      if (!callRes || callRes.exceptionDetails || callRes.result === undefined) {
        return { status: "error" };
      }
      if (resultObjectId) {
        try {
          const node = await describeNodeObject(scope, resultObjectId);
          return node && typeof node.backendNodeId === "number"
            ? { status: "node", node }
            : { status: "error" };
        } catch (err) {
          rethrowIfAborted(err, scope.signal);
          return { status: "error" };
        }
      }
      if (callRes.result.value === "__exhausted" || callRes.result.type === "string") {
        return { status: "error" };
      }
      return isNullEvalResult(callRes) ? { status: "none" } : { status: "error" };
    } finally {
      if (resultObjectId) await releaseObjectQuietly(scope, resultObjectId);
    }
  } finally {
    await releaseObjectQuietly(scope, objId);
  }
}

export async function findNearestEnclosingLabel(
  scope: FrameNodeScope,
  leafBackendNodeId: number,
  knownTagName: string | undefined,
): Promise<EnclosingLabelLookupResult> {
  if (knownTagName?.toLowerCase() === "label") {
    return { status: "found", labelBackendNodeId: leafBackendNodeId };
  }
  const outcome = await runNodeLookupScript(
    scope,
    leafBackendNodeId,
    JS_FIND_NEAREST_ENCLOSING_LABEL,
  );
  if (outcome.status === "node") {
    return { status: "found", labelBackendNodeId: outcome.node.backendNodeId! };
  }
  return outcome;
}

export async function resolveLabelAssociatedControl(
  scope: FrameNodeScope,
  labelBackendNodeId: number,
): Promise<LabelControlLookupResult> {
  const outcome = await runNodeLookupScript(
    scope,
    labelBackendNodeId,
    JS_RESOLVE_LABEL_CONTROL,
  );
  if (outcome.status !== "node") return outcome;
  const { node } = outcome;
  return {
    status: "found",
    controlBackendNodeId: node.backendNodeId!,
    nodeName: typeof node.nodeName === "string" ? node.nodeName : "",
    attrMap: attrsArrayToMap(node.attributes),
  };
}

export async function findEnclosingLabelChecked(
  scope: FrameNodeScope,
  leafBackendNodeId: number,
  knownTagName: string | undefined,
  outcome: ErrorOutcome = "not_started",
): Promise<number | undefined> {
  const res = await findNearestEnclosingLabel(scope, leafBackendNodeId, knownTagName);
  if (res.status === "error") {
    throw makeStaleError("Target enclosing label could not be inspected.", outcome);
  }
  return res.status === "found" ? res.labelBackendNodeId : undefined;
}

export async function resolveLabelControlChecked(
  scope: FrameNodeScope,
  labelBackendNodeId: number,
  outcome: ErrorOutcome = "not_started",
): Promise<Exclude<LabelControlLookupResult, { readonly status: "error" }>> {
  let ctrl: LabelControlLookupResult;
  try {
    ctrl = await resolveLabelAssociatedControl(scope, labelBackendNodeId);
  } catch (err) {
    rethrowIfAborted(err, scope.signal);
    throw makeStaleError("Target label associated control could not be inspected.", outcome);
  }
  if (ctrl.status === "error") {
    throw makeStaleError("Target label associated control could not be inspected.", outcome);
  }
  return ctrl;
}

async function recoverLabelBackendNodeId(
  scope: FrameNodeScope,
  targetObjId: string,
  leafObjId: string,
  functionDeclaration: string,
  errorMessage: string,
): Promise<number> {
  let labelObjectId: string | undefined;
  try {
    const lblRes = await scope.cdp.sendCommand<CdpRuntimeEvalResult>(
      makeTarget(scope.tabId, scope.sessionId),
      "Runtime.callFunctionOn",
      {
        objectId: targetObjId,
        arguments: [{ objectId: leafObjId }],
        functionDeclaration,
        returnByValue: false,
      },
      scope.attachmentGeneration,
      scope.signal,
    );
    labelObjectId = extractObjectId(lblRes);
    if (lblRes?.exceptionDetails || !labelObjectId) {
      throw makeStaleError(errorMessage);
    }
    const node = await describeNodeObject(scope, labelObjectId);
    if (typeof node?.backendNodeId !== "number") {
      throw makeStaleError(errorMessage);
    }
    return node.backendNodeId;
  } catch (err) {
    if (err instanceof PolicyError) throw err;
    rethrowIfAborted(err, scope.signal);
    throw makeStaleError(errorMessage);
  } finally {
    if (labelObjectId) await releaseObjectQuietly(scope, labelObjectId);
  }
}

interface RawCorrespondenceObj {
  matched?: unknown;
  targetIsLabel?: unknown;
  matchedViaCoveringLabel?: unknown;
  coveringLabelIsLeaf?: unknown;
  hasEnclosingLabel?: unknown;
  enclosingLabelIsLeaf?: unknown;
  hasActionableOwner?: unknown;
  actionableOwnerIsLeaf?: unknown;
  labelActivationBlocked?: unknown;
  indeterminate?: unknown;
}

async function classifyMatchedCorrespondence(
  obj: RawCorrespondenceObj,
  query: TargetCorrespondenceQuery,
  targetObjId: string,
  leafObjId: string,
): Promise<TargetCorrespondenceResult> {
  const targetIsLabel = obj.targetIsLabel === true;
  const labelActivationBlocked = obj.labelActivationBlocked === true;
  const extra = labelActivationBlocked ? { labelActivationBlocked: true } : {};

  if (obj.matchedViaCoveringLabel === true) {
    const id =
      obj.coveringLabelIsLeaf === true
        ? query.leafBackendNodeId
        : await recoverLabelBackendNodeId(
            query.scope,
            targetObjId,
            leafObjId,
            JS_RECOVER_COVERING_LABEL,
            "Covering label identity could not be inspected.",
          );
    return {
      matched: true,
      targetIsLabel,
      matchedViaCoveringLabel: true,
      matchedLabelBackendNodeId: id,
    };
  }
  if (obj.hasEnclosingLabel === true) {
    const id =
      obj.enclosingLabelIsLeaf === true
        ? query.leafBackendNodeId
        : await recoverLabelBackendNodeId(
            query.scope,
            targetObjId,
            leafObjId,
            JS_RECOVER_ENCLOSING_LABEL,
            "Enclosing label identity could not be inspected.",
          );
    return { matched: true, targetIsLabel, ...extra, matchedLabelBackendNodeId: id };
  }
  if (obj.hasActionableOwner === true) {
    const id =
      obj.actionableOwnerIsLeaf === true
        ? query.leafBackendNodeId
        : await recoverLabelBackendNodeId(
            query.scope,
            targetObjId,
            leafObjId,
            JS_RECOVER_ACTIONABLE_OWNER,
            "Actionable descendant identity could not be inspected.",
          );
    return {
      matched: true,
      targetIsLabel,
      ...extra,
      matchedActionableOwnerBackendNodeId: id,
    };
  }
  return { matched: true, targetIsLabel, ...extra };
}

function indeterminateCorrespondence(): TargetCorrespondenceResult {
  return { matched: false, targetIsLabel: false, indeterminate: true };
}

/**
 * Checks whether `leafBackendNodeId` corresponds to `targetBackendNodeId`:
 * exact match, ordinary/open-shadow descendant, OR associated `<label>` for
 * checkbox/radio inputs when `allowLabelHit` is enabled.
 */
export async function checkTargetCorrespondence(
  query: TargetCorrespondenceQuery,
): Promise<TargetCorrespondenceResult> {
  const { scope, targetBackendNodeId, leafBackendNodeId, allowLabelHit, labelForBackendNodeId } =
    query;
  if (leafBackendNodeId === targetBackendNodeId) {
    return { matched: true, targetIsLabel: false };
  }
  let ctxId: number;
  try {
    ctxId = await createIsolatedWorldContext(scope);
  } catch (err) {
    rethrowIfAborted(err, scope.signal);
    return indeterminateCorrespondence();
  }
  let targetObjId: string | null = null;
  let leafObjId: string | null = null;
  try {
    targetObjId = await resolveObjectId(scope, targetBackendNodeId, ctxId);
    if (!targetObjId) return indeterminateCorrespondence();
    leafObjId = await resolveObjectId(scope, leafBackendNodeId, ctxId);
    if (!leafObjId) return indeterminateCorrespondence();
    let res: CdpRuntimeEvalResult | undefined;
    try {
      res = await scope.cdp.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(scope.tabId, scope.sessionId),
        "Runtime.callFunctionOn",
        {
          objectId: targetObjId,
          arguments: [{ objectId: leafObjId }],
          functionDeclaration: buildTargetCorrespondenceScript(allowLabelHit),
          returnByValue: true,
        },
        scope.attachmentGeneration,
        scope.signal,
      );
    } catch (err) {
      rethrowIfAborted(err, scope.signal);
      return indeterminateCorrespondence();
    }
    const resObjectId = extractObjectId(res);
    try {
      if (!res || res.exceptionDetails) return indeterminateCorrespondence();
      const rawVal = res.result?.value;
      if (rawVal === true) return { matched: true, targetIsLabel: false };
      if (rawVal === false) {
        return {
          matched:
            allowLabelHit &&
            labelForBackendNodeId !== undefined &&
            leafBackendNodeId === labelForBackendNodeId,
          targetIsLabel: false,
        };
      }
      if (!rawVal || typeof rawVal !== "object") return indeterminateCorrespondence();
      const obj = rawVal as RawCorrespondenceObj;
      if (obj.indeterminate === true) {
        return { matched: false, targetIsLabel: obj.targetIsLabel === true, indeterminate: true };
      }
      if (obj.matched === true) {
        return classifyMatchedCorrespondence(obj, query, targetObjId, leafObjId);
      }
      if (obj.matched === false) {
        const targetIsLabel = obj.targetIsLabel === true;
        return {
          matched:
            allowLabelHit &&
            labelForBackendNodeId !== undefined &&
            leafBackendNodeId === labelForBackendNodeId,
          targetIsLabel,
        };
      }
      return indeterminateCorrespondence();
    } finally {
      if (resObjectId) await releaseObjectQuietly(scope, resObjectId);
    }
  } finally {
    if (targetObjId) await releaseObjectQuietly(scope, targetObjId);
    if (leafObjId) await releaseObjectQuietly(scope, leafObjId);
  }
}

export async function checkCorrespondenceSafe(
  query: TargetCorrespondenceQuery,
): Promise<TargetCorrespondenceResult> {
  try {
    return await checkTargetCorrespondence(query);
  } catch (err) {
    if (err instanceof PolicyError) throw err;
    rethrowIfAborted(err, query.scope.signal);
    return indeterminateCorrespondence();
  }
}

export async function enrichLabelRecipient(
  scope: FrameNodeScope,
  recipient: ValidatedRecipient,
  labelBackendNodeId: number = recipient.backendNodeId,
): Promise<ValidatedRecipient> {
  const ctrl = await resolveLabelControlChecked(scope, labelBackendNodeId);
  const associatedControlBackendNodeId =
    ctrl.status === "found" ? ctrl.controlBackendNodeId : undefined;
  const controlSensitive =
    ctrl.status === "found" ? isSensitiveInputAttrs(ctrl.nodeName, ctrl.attrMap) : false;
  return {
    ...recipient,
    pinnedLabelBackendNodeId: labelBackendNodeId,
    ...(associatedControlBackendNodeId !== undefined ? { associatedControlBackendNodeId } : {}),
    sensitive: recipient.sensitive === true || controlSensitive,
  };
}

export async function enrichEnclosingLabelRecipient(
  scope: FrameNodeScope,
  recipient: ValidatedRecipient,
): Promise<ValidatedRecipient> {
  const labelBackendNodeId = await findEnclosingLabelChecked(
    scope,
    recipient.backendNodeId,
    recipient.tagName,
  );
  if (labelBackendNodeId === undefined) return recipient;
  return enrichLabelRecipient(scope, recipient, labelBackendNodeId);
}

export async function finalizeMatchedLabelRecipient(
  scope: FrameNodeScope,
  pinned: PinnedRefIdentity,
  recipient: ValidatedRecipient,
  corr: TargetCorrespondenceResult,
  pinnedIsLabel: boolean,
): Promise<ValidatedRecipient> {
  let labelNodeId =
    corr.matchedLabelBackendNodeId !== undefined
      ? corr.matchedLabelBackendNodeId
      : pinnedIsLabel && corr.labelActivationBlocked !== true
        ? pinned.backendNodeId
        : recipient.tagName === "label"
          ? recipient.backendNodeId
          : undefined;
  const requiresCoveringControlMatch = corr.matchedViaCoveringLabel === true;
  if (labelNodeId === undefined && !pinnedIsLabel) {
    labelNodeId = await findEnclosingLabelChecked(
      scope,
      recipient.backendNodeId,
      recipient.tagName,
    );
  }
  let associatedControlBackendNodeId: number | undefined;
  let controlSensitive = false;
  if (labelNodeId !== undefined) {
    const lookup = await resolveLabelControlChecked(scope, labelNodeId);
    if (
      requiresCoveringControlMatch &&
      (lookup.status !== "found" || lookup.controlBackendNodeId !== pinned.backendNodeId)
    ) {
      throw makeStaleError("Covering label is no longer associated with the pinned control.");
    }
    if (lookup.status === "found") {
      associatedControlBackendNodeId = lookup.controlBackendNodeId;
      controlSensitive = isSensitiveInputAttrs(lookup.nodeName, lookup.attrMap);
    }
  } else if (requiresCoveringControlMatch) {
    throw makeStaleError("Covering label is no longer associated with the pinned control.");
  }
  return {
    ...recipient,
    pinnedBackendNodeId: pinned.backendNodeId,
    ...(labelNodeId !== undefined ? { pinnedLabelBackendNodeId: labelNodeId } : {}),
    ...(associatedControlBackendNodeId !== undefined ? { associatedControlBackendNodeId } : {}),
    ...(corr.matchedActionableOwnerBackendNodeId !== undefined &&
    associatedControlBackendNodeId === undefined
      ? { actionableOwnerBackendNodeId: corr.matchedActionableOwnerBackendNodeId }
      : {}),
    sensitive: recipient.sensitive === true || controlSensitive,
  };
}
