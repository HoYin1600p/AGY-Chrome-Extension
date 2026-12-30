import type { DialogInfo, TypeInput } from "../shared/generated/protocol.js";

type KeyboardTarget = TypeInput["target"];
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  type PreparedApprovalTarget,
  assertApprovalLabelUnchanged,
  assertRecipientMatchesApprovalBinding,
  dispatchWithDialogWitness,
  prepareApprovalTarget,
  readRecipientApprovalLabel,
  recipientToApprovalBinding,
  verifyPostGateRecipient,
} from "./action-dispatch.js";
import { performVerifiedClick } from "./action-pointer.js";
import type { OperationContext, ValidatedRecipient } from "./m3-ports.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";

export type ExplicitLabelBaseline =
  | { readonly state: "unavailable" }
  | { readonly state: "captured"; readonly value: string | undefined };

export function dispatchKeyEventPayload(
  ctx: OperationContext,
  payload: object,
): Promise<unknown> {
  return ctx.scopedCdp.sendCommand(
    { tabId: ctx.tabId },
    "Input.dispatchKeyEvent",
    payload as Record<string, unknown>,
    ctx.getAttachmentGeneration(),
    ctx.signal,
  );
}

export async function dispatchInsertText(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  helpers: ActionLaneHelpers,
  text: string,
  withWitness: boolean,
): Promise<{ readonly dialog: DialogInfo | null; readonly dialogOpened: boolean }> {
  if (withWitness) {
    const witness = await dispatchWithDialogWitness(
      ctx,
      deps.dialogCoordinator,
      helpers.requester,
      () =>
        ctx.scopedCdp.sendCommand(
          { tabId: ctx.tabId },
          "Input.insertText",
          { text },
          ctx.getAttachmentGeneration(),
          ctx.signal,
        ),
      { markDecisive: true },
    );
    return { dialog: witness.dialog, dialogOpened: witness.dialogOpened };
  }
  ctx.progress.mutatingDispatched = true;
  ctx.progress.phase = "dispatched";
  await ctx.scopedCdp.sendCommand(
    { tabId: ctx.tabId },
    "Input.insertText",
    { text },
    ctx.getAttachmentGeneration(),
    ctx.signal,
  );
  return { dialog: null, dialogOpened: false };
}

export function assertFocusedNotSensitiveEscalated(
  recipient: ValidatedRecipient,
  focusedBinding: ResolvedTargetBinding | null,
  previousRecipient: ValidatedRecipient,
  enforceSensitive: boolean,
  outcome: "not_started" | "unknown",
  errorMessage: string,
): void {
  if (focusedBinding) {
    assertRecipientMatchesApprovalBinding(recipient, focusedBinding, outcome, "focused target");
    return;
  }
  if (enforceSensitive && recipient.sensitive === true && previousRecipient.sensitive !== true) {
    throw new PolicyError(
      makeProtocolError("ACTION_DENIED_BY_POLICY", errorMessage, outcome, false),
    );
  }
}

export interface ApprovalTargetResolution {
  readonly preparedTarget: PreparedApprovalTarget | undefined;
  readonly approvedBinding: ResolvedTargetBinding;
  readonly preFocusRecipient: ValidatedRecipient | undefined;
}

export async function resolveApprovalTargetAndBinding(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
  target: KeyboardTarget | undefined,
  liveDocGen: LeaseRecord["documentGeneration"],
  overlayTag: string,
): Promise<ApprovalTargetResolution> {
  if (target) {
    const preparedTarget = await prepareApprovalTarget(ctx, deps, lease, target, helpers, {
      force: false,
      allowLabelHit: true,
      overlayTag,
    });
    return {
      preparedTarget,
      approvedBinding: preparedTarget.approvedBinding,
      preFocusRecipient: undefined,
    };
  }
  const preFocus = await deps.actionTarget.resolveFocusedRecipient(
    ctx.tabId,
    liveDocGen,
    {
      requireEditable: false,
      expectedRecipient: null,
      expectedTarget: null,
    },
    ctx,
  );
  const focusLabel = await readRecipientApprovalLabel(ctx, preFocus);
  return {
    preparedTarget: undefined,
    approvedBinding: recipientToApprovalBinding(preFocus, focusLabel),
    preFocusRecipient: preFocus,
  };
}

export interface FocusAndResolveOptions {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly target: KeyboardTarget | undefined;
  readonly lease: LeaseRecord;
  readonly helpers: ActionLaneHelpers;
  readonly liveDocGen: LeaseRecord["documentGeneration"];
  readonly preparedTarget: PreparedApprovalTarget | undefined;
  readonly approvedBinding: ResolvedTargetBinding | null;
  readonly approvalConsumed: boolean;
  readonly requireEditable: boolean;
  readonly enforceSensitive: boolean;
  readonly targetLabel: string;
  readonly beforeDispatchLabel: string;
  readonly assertDocGen?: boolean;
}

export interface FocusAndResolveResult {
  readonly recipient: ValidatedRecipient;
  readonly approvedBinding: ResolvedTargetBinding | null;
  readonly focusedBinding: ResolvedTargetBinding | null;
  readonly pinnedDocGen: LeaseRecord["documentGeneration"];
}

function throwSensitiveAfterFocus(ctx: OperationContext, message: string): never {
  ctx.progress.mutatingDispatched = true;
  throw new PolicyError(
    makeProtocolError("ACTION_DENIED_BY_POLICY", message, "unknown", false),
  );
}

async function clickTargetToFocus(
  options: FocusAndResolveOptions,
): Promise<{
  readonly clickedRecipient: ValidatedRecipient | null;
  readonly approvedBinding: ResolvedTargetBinding | null;
}> {
  const { ctx, deps, target, lease, helpers, preparedTarget, approvalConsumed } = options;
  if (!target) {
    return { clickedRecipient: null, approvedBinding: options.approvedBinding };
  }
  const clickRes = await performVerifiedClick(
    ctx,
    deps,
    helpers.heldInputs,
    helpers.requester,
    lease,
    target,
    {
      button: "left",
      clickCount: 1,
      force: false,
      allowLabelHit: true,
      decisiveWitness: false,
      preResolvedRecipient: preparedTarget?.preResolvedRecipient,
      preparedTarget,
      checkApprovalLabel: approvalConsumed,
    },
  );
  if (clickRes.dialogOpened) {
    throw new PolicyError(
      makeProtocolError(
        "CDP_COMMAND_FAILED",
        "A JavaScript dialog opened while focusing the target element.",
        "unknown",
        false,
        clickRes.dialog ? { dialogGeneration: clickRes.dialog.dialogGeneration } : undefined,
      ),
    );
  }
  const clickedRecipient = clickRes.recipient;
  let approvedBinding = options.approvedBinding;
  if (preparedTarget?.deferredOffscreen && clickedRecipient) {
    approvedBinding = verifyPostGateRecipient(clickedRecipient, preparedTarget, {
      force: false,
      outcome: "unknown",
      label: options.targetLabel,
    });
  } else if (
    approvedBinding &&
    options.enforceSensitive &&
    clickedRecipient.sensitive === true &&
    !approvedBinding.sensitive
  ) {
    throwSensitiveAfterFocus(
      ctx,
      "Focus landed on an unapproved sensitive field after clicking target.",
    );
  }
  return { clickedRecipient, approvedBinding };
}

function buildFocusedQueryOptions(
  target: KeyboardTarget | undefined,
  requireEditable: boolean,
  clickedRecipient: ValidatedRecipient | null,
  expectedControlId: number | undefined,
) {
  if (expectedControlId !== undefined && clickedRecipient) {
    return {
      requireEditable,
      expectedRecipient: {
        ...clickedRecipient,
        backendNodeId: expectedControlId,
      },
      allowAncestorMatch: false,
      expectedTarget: null,
    };
  }
  if (target?.type === "ref") {
    return {
      requireEditable,
      expectedTarget: target,
      expectedRecipient: null,
    };
  }
  if (target?.type === "coords") {
    return {
      requireEditable,
      expectedRecipient: clickedRecipient,
      allowAncestorMatch: true,
      expectedTarget: null,
    };
  }
  return {
    requireEditable,
    expectedRecipient: null,
    expectedTarget: null,
  };
}

export async function focusAndResolveKeyboardRecipient(
  options: FocusAndResolveOptions,
): Promise<FocusAndResolveResult> {
  const { ctx, deps, target, liveDocGen, requireEditable, enforceSensitive, approvalConsumed } =
    options;
  const clickOut = await clickTargetToFocus(options);
  const clickedRecipient = clickOut.clickedRecipient;
  const approvedBinding = clickOut.approvedBinding;

  const expectedControlId =
    clickedRecipient?.associatedControlBackendNodeId ??
    clickedRecipient?.actionableOwnerBackendNodeId;
  let recipient = await deps.actionTarget.resolveFocusedRecipient(
    ctx.tabId,
    liveDocGen,
    buildFocusedQueryOptions(target, requireEditable, clickedRecipient, expectedControlId),
    ctx,
  );

  if (approvedBinding && enforceSensitive && recipient.sensitive === true && !approvedBinding.sensitive) {
    throwSensitiveAfterFocus(
      ctx,
      `Focused element became an unapproved sensitive field ${options.beforeDispatchLabel}.`,
    );
  }

  // Re-bind coords-child inside a contentEditable ancestor to the verified focused
  // recipient while preserving approved sensitivity so escalation still aborts strictly.
  let focusedBinding: ResolvedTargetBinding | null = approvedBinding;
  if (
    approvedBinding &&
    expectedControlId === undefined &&
    target?.type === "coords" &&
    clickedRecipient &&
    recipient.backendNodeId !== clickedRecipient.backendNodeId
  ) {
    focusedBinding = {
      ...approvedBinding,
      backendNodeId: recipient.backendNodeId,
      origin: recipient.origin,
    };
  }

  await deps.scheduler.ensureFocusEmulation(ctx.tabId, ctx);
  ctx.assertActive();
  const pinnedDocGen = liveDocGen;
  if (options.assertDocGen) {
    ctx.assertDocumentGeneration?.(pinnedDocGen);
  }

  if (focusedBinding && !target) {
    recipient = await deps.actionTarget.resolveFocusedRecipient(
      ctx.tabId,
      pinnedDocGen,
      {
        requireEditable,
        expectedRecipient: recipient,
      },
      ctx,
    );
    if (enforceSensitive && recipient.sensitive === true && !focusedBinding.sensitive) {
      throwSensitiveAfterFocus(
        ctx,
        "Focus shifted to an unapproved sensitive field during focus emulation.",
      );
    }
    const outcome = ctx.progress.mutatingDispatched ? "unknown" : "not_started";
    assertRecipientMatchesApprovalBinding(recipient, focusedBinding, outcome, "focused target");
    if (approvalConsumed) {
      await assertApprovalLabelUnchanged(ctx, recipient, focusedBinding, outcome, "focused target");
    }
  }

  return { recipient, approvedBinding, focusedBinding, pinnedDocGen };
}
