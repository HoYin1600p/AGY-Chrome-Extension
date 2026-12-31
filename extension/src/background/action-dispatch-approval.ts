import type {
  CommandName,
  DocumentGeneration,
  RefTarget,
} from "../shared/generated/protocol.js";
import { assertFrameDependency } from "./action-dispatch-guards.js";
import { readRecipientApprovalLabel } from "./action-dispatch-labels.js";
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  resolveLiveDocGen,
} from "./action-dispatch-types.js";
import type { OperationContext, ValidatedRecipient } from "./m3-ports.js";
import type {
  ApprovalHumanDetails,
  ResolvedTargetBinding,
} from "./m4-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import { computeNormalizedParamsHash } from "./policy-engine.js";
import { isSensitiveInputAttrs } from "./sensitive-input.js";

/**
 * Inspects a single target for M4 pre-approval binding using the
 * side-effect-free `inspectTargetForApproval` hook (zero scroll, zero focus,
 * zero click, zero viewport check for `@eN` refs).
 */
export async function inspectApprovalTarget(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  target: RefTarget,
): Promise<ResolvedTargetBinding> {
  const frameHint = target.type === "ref" ? (target.frameId ?? null) : null;
  if (typeof deps.actionTarget.inspectTargetForApproval === "function") {
    return deps.actionTarget.inspectTargetForApproval(
      ctx.tabId,
      target,
      frameHint,
      ctx.scopedCdp,
      ctx.signal,
      ctx,
    );
  }
  throw new PolicyError(
    makeProtocolError(
      "INTERNAL_ERROR",
      "actionTarget.inspectTargetForApproval is required for M4 approval gating.",
      "not_started",
      false,
    ),
  );
}

/**
 * Inspects a ref-targeted `browser_scroll` container for M4 pre-approval
 * binding WITHOUT redirecting `<label>` to its associated `<input>` control.
 */
export async function inspectScrollRefApprovalBinding(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  target: Extract<RefTarget, { type: "ref" }>,
  liveDocGen: DocumentGeneration,
): Promise<ResolvedTargetBinding> {
  const docGen = target.expectedDocumentGeneration ?? liveDocGen;
  const pinned = deps.targetResolver.pinRefIdentity(
    ctx.tabId,
    docGen,
    target.ref,
    target.expectedAttachmentGeneration,
  );
  if (target.frameId && target.frameId !== pinned.frameId) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Element ref "${target.ref}" does not belong to frame "${target.frameId}".`,
        "not_started",
        false,
      ),
    );
  }
  assertFrameDependency(deps.targetResolver, ctx.tabId, pinned, "Frame", "not_started", true);
  for (const anc of pinned.ancestorFrameDeps) {
    assertFrameDependency(
      deps.targetResolver,
      ctx.tabId,
      anc,
      "Ancestor frame",
      "not_started",
      true,
    );
  }
  if (!deps.targetResolver.isFrameAndAncestorsAllowedById(ctx.tabId, pinned.frameId)) {
    throw new PolicyError(
      makeProtocolError(
        "PROTECTED_ORIGIN",
        `Frame "${pinned.frameId}" or one of its ancestors is no longer allowed by policy.`,
        "not_started",
        false,
      ),
    );
  }

  const targetSession: chrome.debugger.DebuggerSession = pinned.sessionId
    ? { tabId: ctx.tabId, sessionId: pinned.sessionId }
    : { tabId: ctx.tabId };
  const desc = await ctx.scopedCdp.sendCommand<{
    node?: {
      nodeName?: string;
      attributes?: string[];
    };
  }>(
    targetSession,
    "DOM.describeNode",
    { backendNodeId: pinned.backendNodeId, depth: 0 },
    ctx.getAttachmentGeneration(),
    ctx.signal,
  );
  const nodeName = (desc?.node?.nodeName ?? "").toLowerCase();
  const attrMap: Record<string, string> = {};
  const attrs = desc?.node?.attributes;
  if (Array.isArray(attrs)) {
    for (let i = 0; i + 1 < attrs.length; i += 2) {
      const k = attrs[i];
      const v = attrs[i + 1];
      if (typeof k === "string" && typeof v === "string") {
        attrMap[k.toLowerCase()] = v;
      }
    }
  }
  const sensitive = isSensitiveInputAttrs(nodeName, attrMap);
  const inputType = (attrMap.type ?? "").toLowerCase();
  const containerRecipient: ValidatedRecipient = {
    tabId: ctx.tabId,
    attachmentGeneration: target.expectedAttachmentGeneration,
    documentGeneration: docGen,
    frameId: pinned.frameId,
    sessionId: pinned.sessionId,
    sessionIncarnation: pinned.sessionIncarnation,
    origin: pinned.origin,
    backendNodeId: pinned.backendNodeId,
    pinnedBackendNodeId: pinned.backendNodeId,
    childDocRevision: pinned.childDocRevision,
    ancestorFrameDeps: pinned.ancestorFrameDeps,
    tagName: nodeName,
    ...(inputType ? { inputType } : {}),
    sensitive,
  };
  const label = await readRecipientApprovalLabel(ctx, containerRecipient);
  return {
    frameId: pinned.frameId,
    sessionId: pinned.sessionId,
    sessionIncarnation: pinned.sessionIncarnation,
    childDocRevision: pinned.childDocRevision,
    backendNodeId: pinned.backendNodeId,
    ancestorFrameDeps: pinned.ancestorFrameDeps,
    sensitive,
    ...(label !== undefined ? { label } : {}),
    origin: pinned.origin,
  };
}

/**
 * Converts a read-only `ValidatedRecipient` (from `resolveFocusedRecipient` or
 * pre-approval hit-testing) into a `ResolvedTargetBinding`.
 */
export function recipientToApprovalBinding(
  recipient: ValidatedRecipient,
  label?: string,
): ResolvedTargetBinding {
  const isLabelHit =
    recipient.tagName === "label" ||
    recipient.pinnedLabelBackendNodeId !== undefined;
  const associatedControlAbsent =
    isLabelHit && recipient.associatedControlBackendNodeId === undefined;
  return {
    frameId: recipient.frameId,
    sessionId: recipient.sessionId,
    sessionIncarnation: recipient.sessionIncarnation,
    childDocRevision: recipient.childDocRevision,
    backendNodeId:
      recipient.associatedControlBackendNodeId ??
      recipient.actionableOwnerBackendNodeId ??
      recipient.pinnedBackendNodeId ??
      recipient.backendNodeId,
    ancestorFrameDeps: recipient.ancestorFrameDeps,
    sensitive: recipient.sensitive === true,
    ...(label !== undefined ? { label } : {}),
    ...(associatedControlAbsent ? { associatedControlAbsent: true } : {}),
    origin: recipient.origin,
  };
}

export function approvalAncestorDepsEqual(
  a: ResolvedTargetBinding["ancestorFrameDeps"],
  b: ResolvedTargetBinding["ancestorFrameDeps"],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const da = a[i]!;
    const db = b[i]!;
    if (
      da.frameId !== db.frameId ||
      da.sessionId !== db.sessionId ||
      da.sessionIncarnation !== db.sessionIncarnation ||
      da.childDocRevision !== db.childDocRevision
    ) {
      return false;
    }
  }
  return true;
}

export interface RunActionM4GateInput {
  readonly commandName: CommandName;
  readonly params: unknown;
  readonly resolvedTargets: ReadonlyArray<ResolvedTargetBinding>;
  readonly sensitive?: boolean;
  readonly textInsertingKey?: boolean;
  readonly summary: string;
  readonly actionDescription: string;
  readonly maskedFields?: Readonly<Record<string, string>>;
  readonly resolveLazyHumanLabel?: () => Promise<string | undefined>;
  readonly buildHumanDetails?: (label: string | undefined) => {
    readonly summary?: string;
    readonly actionDescription: string;
  };
  readonly onResolvedLazyLabel?: (label: string | undefined) => void;
}

/**
 * Evaluates and consumes (or issues `APPROVAL_PENDING` for) a normal-lane
 * action via the request-scoped `M4GatePort`. No-op when `helpers.m4Gate` is
 * absent (preserves full backwards compatibility with M1–M3 tests).
 */
export async function runActionM4Gate(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
  input: RunActionM4GateInput,
): Promise<boolean> {
  if (!helpers.m4Gate) {
    return false;
  }
  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);
  const attachmentGeneration =
    helpers.attachmentGeneration ??
    ctx.getAttachmentGeneration() ??
    deps.attachmentCoordinator.getAttachmentGeneration(ctx.tabId) ??
    null;

  const originSet = new Set<string>();
  for (const t of input.resolvedTargets) {
    if (t.origin && t.origin !== "opaque") {
      originSet.add(t.origin);
    }
  }
  if (originSet.size === 0 && helpers.cachedMeta.url) {
    originSet.add(helpers.cachedMeta.url);
  }
  const targetOrigins = Array.from(originSet);
  const origin =
    input.resolvedTargets[0]?.origin && input.resolvedTargets[0].origin !== "opaque"
      ? input.resolvedTargets[0].origin
      : helpers.cachedMeta.url;

  const normalizedParamsHash = await computeNormalizedParamsHash(
    input.commandName,
    input.params,
  );

  const humanDetails: Omit<
    ApprovalHumanDetails,
    "approvalId" | "operationId" | "expiresAtMs"
  > = {
    commandName: input.commandName,
    context: "normal_lane",
    tabId: ctx.tabId,
    origin,
    targetOrigins,
    summary: input.summary,
    actionDescription: input.actionDescription,
    ...(input.sensitive !== undefined ? { sensitiveField: input.sensitive } : {}),
    ...(input.maskedFields !== undefined ? { maskedFields: input.maskedFields } : {}),
  };

  const useLazyLabel =
    input.resolveLazyHumanLabel !== undefined &&
    input.resolvedTargets.length === 1;
  const buildDetailsForLabel = input.buildHumanDetails;

  const gateResult = await helpers.m4Gate.checkOrConsume({
    context: "normal_lane",
    tabId: ctx.tabId,
    commandName: input.commandName,
    origin,
    targetOrigins,
    normalizedParamsHash,
    resolvedTargets: input.resolvedTargets,
    leaseGeneration: lease.leaseGeneration,
    attachmentGeneration,
    topDocumentGeneration: liveDocGen,
    targetFrameDocumentGeneration: liveDocGen,
    authorityRevision:
      helpers.authorityRevision ?? deps.getTabAuthorityRevision?.(ctx.tabId) ?? 0,
    ...(input.sensitive !== undefined ? { sensitive: input.sensitive } : {}),
    ...(input.textInsertingKey !== undefined ? { textInsertingKey: input.textInsertingKey } : {}),
    humanDetails,
    redactedSummary: input.summary,
    ...(useLazyLabel
      ? {
          resolveLazyHumanLabel: input.resolveLazyHumanLabel,
          ...(buildDetailsForLabel
            ? {
                buildHumanDetails: (label: string | undefined) => {
                  const built = buildDetailsForLabel(label);
                  const nextSummary = built.summary ?? input.summary;
                  return {
                    humanDetails: {
                      ...humanDetails,
                      summary: nextSummary,
                      actionDescription: built.actionDescription,
                    },
                    redactedSummary: nextSummary,
                  };
                },
              }
            : {}),
        }
      : {}),
  });

  if (!gateResult.ok) {
    throw new PolicyError(gateResult.error);
  }
  if (gateResult.resolvedLazyLabel !== undefined) {
    input.onResolvedLazyLabel?.(gateResult.resolvedLazyLabel);
  }
  return gateResult.approvalConsumed ?? Boolean(helpers.m4Gate.getApprovalContinuation());
}
