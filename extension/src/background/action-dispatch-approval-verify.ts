import type { RefTarget } from "../shared/generated/protocol.js";
import {
  approvalAncestorDepsEqual,
  inspectApprovalTarget,
  recipientToApprovalBinding,
} from "./action-dispatch-approval.js";
import { acquireActionOverlaySuppression } from "./action-dispatch-guards.js";
import { readRecipientApprovalLabel } from "./action-dispatch-labels.js";
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  resolveLiveDocGen,
} from "./action-dispatch-types.js";
import type { OperationContext, ValidatedRecipient } from "./m3-ports.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";

export interface PreparedApprovalTarget {
  readonly approvedBinding: ResolvedTargetBinding;
  readonly preResolvedRecipient: ValidatedRecipient | undefined;
  readonly deferredOffscreen: boolean;
  readonly strictOffscreenBinding: boolean;
  readonly resolveLazyHumanLabel?: () => Promise<string | undefined>;
}

/**
 * Prepares a pre-gate approval binding for pointer/keyboard targets.
 *
 * For `@eN` refs when `resolvePointerTarget` is available, performs a
 * side-effect-free hit-test (`allowScroll: false, allowVisibilityRetry: false`)
 * under overlay suppression so
 * approval binding and execution agree on enclosing-label control identity and
 * sensitivity for both forced and non-forced calls. Offscreen or occluded refs
 * fall back to `inspectTargetForApproval` and defer scrolling until after the
 * gate.
 */
export async function prepareApprovalTarget(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  lease: LeaseRecord,
  target: RefTarget,
  helpers: ActionLaneHelpers,
  options: {
    readonly force: boolean;
    readonly allowLabelHit: boolean;
    readonly overlayTag: string;
    readonly lazyLabel?: boolean;
  },
): Promise<PreparedApprovalTarget> {
  if (
    target.type === "ref" &&
    typeof deps.actionTarget.resolvePointerTarget === "function"
  ) {
    let preResolvedRecipient: ValidatedRecipient | undefined;
    const releasePreOverlay = await acquireActionOverlaySuppression(
      ctx,
      deps,
      `${options.overlayTag}:${ctx.tabId}`,
    );
    try {
      const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);
      preResolvedRecipient = await deps.actionTarget.resolvePointerTarget(
        ctx.tabId,
        liveDocGen,
        target,
        {
          force: options.force,
          allowScroll: false,
          allowVisibilityRetry: false,
          allowLabelHit: options.allowLabelHit,
        },
        ctx,
      );
    } catch (err) {
      if (
        err instanceof PolicyError &&
        (err.protocolError.code === "ELEMENT_NOT_VISIBLE" ||
          err.protocolError.code === "ELEMENT_OCCLUDED")
      ) {
        releasePreOverlay();
        const approvedBinding = await inspectApprovalTarget(ctx, deps, target);
        return {
          approvedBinding,
          preResolvedRecipient: undefined,
          deferredOffscreen: true,
          strictOffscreenBinding: helpers.m4Gate?.getApprovalContinuation() !== undefined,
        };
      }
      throw err;
    } finally {
      releasePreOverlay();
    }
    const labelTargetNodeId =
      preResolvedRecipient.associatedControlBackendNodeId ??
      preResolvedRecipient.actionableOwnerBackendNodeId ??
      preResolvedRecipient.pinnedBackendNodeId ??
      preResolvedRecipient.backendNodeId;
    const readLabel = () =>
      readRecipientApprovalLabel(
        ctx,
        labelTargetNodeId === preResolvedRecipient.backendNodeId
          ? preResolvedRecipient
          : {
              ...preResolvedRecipient,
              backendNodeId: labelTargetNodeId,
              tagName: "",
              inputType: undefined,
            },
      );
    if (options.lazyLabel === true && helpers.m4Gate) {
      const approvedBinding = recipientToApprovalBinding(preResolvedRecipient);
      return {
        approvedBinding,
        preResolvedRecipient,
        deferredOffscreen: false,
        strictOffscreenBinding: false,
        resolveLazyHumanLabel: readLabel,
      };
    }
    const label = await readLabel();
    const approvedBinding = recipientToApprovalBinding(preResolvedRecipient, label);
    return {
      approvedBinding,
      preResolvedRecipient,
      deferredOffscreen: false,
      strictOffscreenBinding: false,
    };
  }

  const approvedBinding = await inspectApprovalTarget(ctx, deps, target);
  return {
    approvedBinding,
    preResolvedRecipient: undefined,
    deferredOffscreen: false,
    strictOffscreenBinding: false,
  };
}

/**
 * Verifies a resolved execution recipient against its pre-gate
 * `PreparedApprovalTarget` and returns the effective binding to enforce on
 * subsequent revalidations before dispatch.
 */
export function verifyPostGateRecipient(
  recipient: ValidatedRecipient,
  prepared: PreparedApprovalTarget,
  options: {
    readonly force: boolean;
    readonly outcome: "not_started" | "unknown";
    readonly label: string;
  },
): ResolvedTargetBinding {
  if (!prepared.deferredOffscreen) {
    assertRecipientMatchesApprovalBinding(
      recipient,
      prepared.approvedBinding,
      options.outcome,
      options.label,
    );
    return prepared.approvedBinding;
  }

  if (recipient.sensitive === true && !prepared.approvedBinding.sensitive) {
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        "Scrolled target landed on an unapproved sensitive element.",
        options.outcome,
        false,
      ),
    );
  }

  if (prepared.strictOffscreenBinding || recipient.sensitive === true) {
    if (
      prepared.strictOffscreenBinding &&
      recipient.associatedControlBackendNodeId !== undefined &&
      recipient.associatedControlBackendNodeId !== prepared.approvedBinding.backendNodeId &&
      recipient.pinnedBackendNodeId === prepared.approvedBinding.backendNodeId
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Target scrolled into view and resolved to an associated form control; retry to approve the visible control.",
          options.outcome,
          options.outcome === "not_started",
        ),
      );
    }
    if (
      prepared.strictOffscreenBinding &&
      recipient.actionableOwnerBackendNodeId !== undefined &&
      recipient.actionableOwnerBackendNodeId !== prepared.approvedBinding.backendNodeId &&
      recipient.pinnedBackendNodeId === prepared.approvedBinding.backendNodeId
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Target scrolled into view and resolved to a nested interactive control; retry to approve the visible control.",
          options.outcome,
          options.outcome === "not_started",
        ),
      );
    }
    assertRecipientMatchesApprovalBinding(
      recipient,
      prepared.approvedBinding,
      options.outcome,
      options.label,
    );
    return prepared.approvedBinding;
  }

  const binding = prepared.approvedBinding;
  if (
    binding.associatedControlAbsent === true &&
    recipient.associatedControlBackendNodeId !== undefined &&
    (recipient.backendNodeId === binding.backendNodeId ||
      recipient.pinnedBackendNodeId === binding.backendNodeId ||
      recipient.pinnedLabelBackendNodeId === binding.backendNodeId)
  ) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Resolved ${options.label} changed after approval inspection.`,
        options.outcome,
        options.outcome === "not_started",
      ),
    );
  }

  if (!options.force) {
    const refMatches =
      recipient.pinnedBackendNodeId !== undefined
        ? binding.backendNodeId === recipient.pinnedBackendNodeId ||
          (recipient.associatedControlBackendNodeId !== undefined &&
            recipient.associatedControlBackendNodeId === binding.backendNodeId)
        : recipient.backendNodeId === binding.backendNodeId ||
          (recipient.associatedControlBackendNodeId !== undefined &&
            recipient.associatedControlBackendNodeId === binding.backendNodeId);
    if (
      recipient.frameId !== binding.frameId ||
      recipient.sessionId !== binding.sessionId ||
      recipient.sessionIncarnation !== binding.sessionIncarnation ||
      recipient.childDocRevision !== binding.childDocRevision ||
      !approvalAncestorDepsEqual(recipient.ancestorFrameDeps, binding.ancestorFrameDeps) ||
      !refMatches
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Resolved ${options.label} changed after approval inspection.`,
          options.outcome,
          options.outcome === "not_started",
        ),
      );
    }
  }

  return recipientToApprovalBinding(recipient);
}

/**
 * Verifies that a resolved execution recipient still matches the exact pinned
 * identity and sensitivity captured during pre-approval inspection.
 */
export function assertRecipientMatchesApprovalBinding(
  recipient: ValidatedRecipient,
  binding: ResolvedTargetBinding,
  outcome: "not_started" | "unknown",
  label = "target",
): void {
  const requiredOwnerId =
    recipient.associatedControlBackendNodeId ??
    recipient.actionableOwnerBackendNodeId;
  const backendMatches =
    requiredOwnerId !== undefined
      ? requiredOwnerId === binding.backendNodeId
      : recipient.backendNodeId === binding.backendNodeId ||
        (recipient.pinnedBackendNodeId !== undefined &&
          recipient.pinnedBackendNodeId === binding.backendNodeId);
  if (
    recipient.frameId !== binding.frameId ||
    recipient.sessionId !== binding.sessionId ||
    recipient.sessionIncarnation !== binding.sessionIncarnation ||
    recipient.childDocRevision !== binding.childDocRevision ||
    !approvalAncestorDepsEqual(recipient.ancestorFrameDeps, binding.ancestorFrameDeps) ||
    !backendMatches ||
    (binding.associatedControlAbsent === true &&
      recipient.associatedControlBackendNodeId !== undefined)
  ) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Resolved ${label} changed after approval inspection.`,
        outcome,
        outcome === "not_started",
      ),
    );
  }
  if (recipient.sensitive === true && !binding.sensitive) {
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        `Resolved ${label} became sensitive after approval inspection.`,
        outcome,
        false,
      ),
    );
  }
}

/**
 * Verifies a ref-targeted scroll recipient matches the pinned container
 * identity and frame lineage captured during approval inspection.
 *
 * Deliberately ignores child `associatedControlBackendNodeId`, child
 * `actionableOwnerBackendNodeId`, and child `sensitive` because wheel
 * scrolling over a container neither activates a nested link/button/label nor
 * focuses or submits a password input.
 */
export function assertScrollContainerMatchesApprovalBinding(
  recipient: ValidatedRecipient,
  binding: ResolvedTargetBinding,
  outcome: "not_started" | "unknown",
  label = "scroll target",
): void {
  const containerMatches =
    recipient.backendNodeId === binding.backendNodeId ||
    recipient.pinnedBackendNodeId === binding.backendNodeId;
  if (
    recipient.frameId !== binding.frameId ||
    recipient.sessionId !== binding.sessionId ||
    recipient.sessionIncarnation !== binding.sessionIncarnation ||
    recipient.childDocRevision !== binding.childDocRevision ||
    !approvalAncestorDepsEqual(recipient.ancestorFrameDeps, binding.ancestorFrameDeps) ||
    !containerMatches
  ) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Resolved ${label} changed after approval inspection.`,
        outcome,
        outcome === "not_started",
      ),
    );
  }
}

/**
 * Re-reads the non-sensitive approval label at the final pre-input boundary
 * and aborts with `STALE_ELEMENT_REF` if the visible label drifted since
 * approval binding. No-op when unbound, sensitive, or no label was bound.
 */
export async function assertApprovalLabelUnchanged(
  ctx: OperationContext,
  recipient: ValidatedRecipient,
  binding: ResolvedTargetBinding | undefined,
  outcome: "not_started" | "unknown",
  label = "target",
): Promise<void> {
  if (!binding || binding.sensitive || binding.label === undefined) {
    return;
  }
  const labelTargetNodeId =
    recipient.associatedControlBackendNodeId ??
    recipient.actionableOwnerBackendNodeId ??
    recipient.pinnedBackendNodeId ??
    recipient.backendNodeId;
  const labelRecipient: ValidatedRecipient =
    labelTargetNodeId === recipient.backendNodeId
      ? recipient
      : {
          ...recipient,
          backendNodeId: labelTargetNodeId,
          tagName: "",
          inputType: undefined,
        };
  const freshLabel = await readRecipientApprovalLabel(ctx, labelRecipient);
  if ((freshLabel ?? "") !== binding.label) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Target approval label changed before action dispatch (${label}).`,
        outcome,
        outcome === "not_started",
      ),
    );
  }
}

export function normalizeApprovalLabelForComparison(label: string): string {
  return label.replace(/\s+/g, " ").trim();
}

export function assertExplicitAriaLabelMatches(
  baselineCaptured: boolean,
  baselineExplicitAriaLabel: string | undefined,
  currentExplicitAriaLabel: string | undefined,
  approvedBinding: ResolvedTargetBinding,
  subject: string,
  phase: string,
  outcome: "not_started" | "unknown" = "unknown",
): void {
  if (baselineCaptured) {
    if (baselineExplicitAriaLabel !== undefined) {
      if (currentExplicitAriaLabel !== baselineExplicitAriaLabel) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            `${subject} explicit aria-label changed ${phase}.`,
            outcome,
            false,
          ),
        );
      }
      return;
    }
    if (
      currentExplicitAriaLabel !== undefined &&
      approvedBinding.label !== undefined &&
      (currentExplicitAriaLabel.length > 128 ||
        currentExplicitAriaLabel !== normalizeApprovalLabelForComparison(approvedBinding.label))
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `${subject} explicit aria-label changed ${phase}.`,
          outcome,
          false,
        ),
      );
    }
    return;
  }
  if (currentExplicitAriaLabel !== undefined && approvedBinding.label !== undefined) {
    const normalizedApproved = normalizeApprovalLabelForComparison(approvedBinding.label);
    const same =
      approvedBinding.label.length >= 128
        ? currentExplicitAriaLabel.startsWith(normalizedApproved)
        : currentExplicitAriaLabel.length <= 128 &&
          currentExplicitAriaLabel === normalizedApproved;
    if (!same) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `${subject} explicit aria-label changed ${phase}.`,
          outcome,
          false,
        ),
      );
    }
  }
}
