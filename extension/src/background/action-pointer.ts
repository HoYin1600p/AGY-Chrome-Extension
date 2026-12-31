import type {
  ClickInput,
  CoordinatePoint,
  DialogInfo,
  MouseButton,
  PointerInput,
} from "../shared/generated/protocol.js";
import { summarizeClick, summarizePointer } from "./action-delta.js";
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  type ActionRunResult,
  type HeldInputTracker,
  type PreparedApprovalTarget,
  acquireActionOverlaySuppression,
  assertRecipientIdentityAndPolicy,
  assertRecipientMatchesApprovalBinding,
  buildPostActionDelta,
  buttonToButtonsMask,
  dispatchWithDialogWitness,
  prepareApprovalTarget,
  resolveLiveDocGen,
  runActionM4Gate,
  verifyPostGateRecipient,
} from "./action-dispatch.js";
import {
  type PointerActionExecutionOutcome,
  type PointerActionExecutionParams,
  type PointerApprovalState,
  type PointerExecutionResult,
  executeDragSequence,
} from "./action-pointer-drag.js";
import {
  dispatchMouseEvent,
  pressModifiers,
  releaseModifiersReversed,
  requireHitPoint,
  revalidatePointerWithBinding,
} from "./action-pointer-helpers.js";
import { capturePreActionNavState } from "./post-action-nav-follow.js";
import { modifiersToBitmask, normalizeModifiers } from "./key-definitions.js";
import type { OperationContext, RequesterContext, ValidatedRecipient } from "./m3-ports.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import type { LeaseRecord } from "./min-policy.js";

export type { PointerExecutionResult };

export interface ClickExecutionResult {
  readonly hitPoint: CoordinatePoint;
}

/**
 * Shared click sequence used by `browser_click`, `action-keyboard` focus, and
 * `action-form` checkbox/radio/submit clicks.
 *
 * Order: resolve -> optional scroll -> 2 matching measurements -> hit-test ->
 * `mouseMoved` -> re-hit-test -> `mousePressed` (1..=3) -> `mouseReleased`
 * (decisive witness).
 */
export async function performVerifiedClick(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  heldInputs: HeldInputTracker,
  requester: RequesterContext,
  lease: LeaseRecord,
  target: ClickInput["target"],
  options: {
    button?: MouseButton;
    clickCount?: number;
    modifiers?: ClickInput["modifiers"];
    force?: boolean;
    allowLabelHit?: boolean;
    decisiveWitness?: boolean;
    preResolvedRecipient?: ValidatedRecipient;
    preparedTarget?: PreparedApprovalTarget;
    approvedBinding?: ResolvedTargetBinding;
    checkApprovalLabel?: boolean;
  } = {},
): Promise<{
  hitPoint: CoordinatePoint;
  dialog: DialogInfo | null;
  dialogOpened: boolean;
  recipient: ValidatedRecipient;
}> {
  const button: MouseButton = options.button ?? "left";
  const clickCount = options.clickCount ?? 1;
  const modifiers = normalizeModifiers(options.modifiers);
  const modMask = modifiersToBitmask(modifiers);
  const buttonsMask = buttonToButtonsMask(button);
  const force = Boolean(options.force);
  const allowLabelHit = options.allowLabelHit ?? true;
  const decisiveWitness = options.decisiveWitness !== false;

  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);
  const releaseOverlay = await acquireActionOverlaySuppression(ctx, deps, `overlay:click:${ctx.tabId}`);
  let dialog: DialogInfo | null = null;
  let dialogOpened = false;

  try {
    const reusedRecipient =
      options.preResolvedRecipient ?? options.preparedTarget?.preResolvedRecipient;
    let recipient =
      reusedRecipient ??
      (await deps.actionTarget.resolvePointerTarget(
        ctx.tabId,
        liveDocGen,
        target,
        { force, allowScroll: target.type === "ref", allowLabelHit },
        ctx,
      ));

    let effectiveBinding = options.preparedTarget?.approvedBinding ?? options.approvedBinding;
    if (options.preparedTarget) {
      effectiveBinding = verifyPostGateRecipient(recipient, options.preparedTarget, {
        force,
        outcome: "not_started",
        label: "click target",
      });
    } else if (options.approvedBinding) {
      assertRecipientMatchesApprovalBinding(recipient, options.approvedBinding, "not_started", "click target");
    }

    requireHitPoint(recipient, "Target element does not have a valid hit point.");

    await deps.scheduler.ensureFocusEmulation(ctx.tabId, ctx);
    ctx.assertActive();

    recipient = await revalidatePointerWithBinding({
      ctx,
      deps,
      recipient,
      binding: effectiveBinding,
      force,
      allowLabelHit,
      approvalConsumed: options.checkApprovalLabel === true,
      checkLabel: options.checkApprovalLabel === true,
      outcome: "not_started",
      label: "click target",
      missingPointMessage: "Target element lost its valid hit point after focus emulation.",
    });

    await dispatchMouseEvent(ctx, {
      type: "mouseMoved",
      x: recipient.point!.x,
      y: recipient.point!.y,
      button: "none",
      buttons: 0,
      modifiers: modMask,
    });

    let latestRecipient = await revalidatePointerWithBinding({
      ctx,
      deps,
      recipient,
      binding: effectiveBinding,
      force,
      allowLabelHit,
      approvalConsumed: options.checkApprovalLabel === true,
      checkLabel: options.checkApprovalLabel === true,
      outcome: "not_started",
      label: "click target",
      missingPointMessage: "Target element lost its valid hit point during re-hit-test.",
    });
    let hitPoint = latestRecipient.point!;
    const pressedMods = await pressModifiers(ctx, heldInputs, modifiers, latestRecipient.documentGeneration);

    for (let i = 1; i <= clickCount; i++) {
      ctx.assertActive();
      if (i > 1 || pressedMods.length > 0) {
        latestRecipient = await revalidatePointerWithBinding({
          ctx,
          deps,
          recipient: latestRecipient,
          binding: effectiveBinding,
          force,
          allowLabelHit,
          approvalConsumed: options.checkApprovalLabel === true,
          checkLabel: options.checkApprovalLabel === true,
          outcome: ctx.progress.mutatingDispatched ? "unknown" : "not_started",
          label: "click target",
          missingPointMessage:
            i === 1
              ? "Target element lost its valid hit point after modifier press."
              : "Target element lost its valid hit point between clicks.",
        });
        hitPoint = latestRecipient.point!;
      }
      assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, latestRecipient);
      const releaseBtn = heldInputs.trackMouseButtonDown(ctx, button, hitPoint.x, hitPoint.y, modMask);
      ctx.progress.mutatingDispatched = true;
      ctx.progress.phase = "dispatched";

      await dispatchMouseEvent(ctx, {
        type: "mousePressed",
        x: hitPoint.x,
        y: hitPoint.y,
        button,
        buttons: buttonsMask,
        clickCount: i,
        modifiers: modMask,
      });

      const sendRelease = () =>
        dispatchMouseEvent(ctx, {
          type: "mouseReleased",
          x: hitPoint.x,
          y: hitPoint.y,
          button,
          buttons: 0,
          clickCount: i,
          modifiers: modMask,
        });
      if (i === clickCount && decisiveWitness) {
        const witness = await dispatchWithDialogWitness(ctx, deps.dialogCoordinator, requester, sendRelease, {
          markDecisive: true,
        });
        dialog = witness.dialog;
        dialogOpened = witness.dialogOpened;
      } else {
        await sendRelease();
      }
      releaseBtn();
      ctx.progress.stepsCompleted += 1;
      if (dialogOpened) {
        return { hitPoint, dialog, dialogOpened, recipient: latestRecipient };
      }
    }

    if (pressedMods.length > 0 && !deps.dialogCoordinator.hasActiveDialog(ctx.tabId)) {
      await releaseModifiersReversed(ctx, pressedMods);
    }
    return { hitPoint, dialog, dialogOpened, recipient: latestRecipient };
  } finally {
    if (!dialogOpened) {
      releaseOverlay();
    }
  }
}

export async function executeClick(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: ClickInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
): Promise<ActionRunResult<ClickExecutionResult>> {
  const button: MouseButton = params.button ?? "left";
  const clickCount = params.clickCount ?? 1;

  let preparedTarget: PreparedApprovalTarget | undefined;
  let approvalConsumed = false;
  if (helpers.m4Gate) {
    preparedTarget = await prepareApprovalTarget(ctx, deps, lease, params.target, helpers, {
      force: params.force ?? false,
      allowLabelHit: true,
      overlayTag: "overlay:click-inspect",
      lazyLabel: true,
    });
    const approvedBinding = preparedTarget.approvedBinding;
    const clickDescPrefix = `Click (${button}${clickCount > 1 ? ` x${clickCount}` : ""}) on `;
    let resolvedLazyLabel: string | undefined;
    approvalConsumed = await runActionM4Gate(ctx, deps, lease, helpers, {
      commandName: "browser_click",
      params,
      resolvedTargets: [approvedBinding],
      sensitive: approvedBinding.sensitive,
      summary: summarizeClick(button, clickCount, false),
      actionDescription: `${clickDescPrefix}${approvedBinding.label ?? approvedBinding.frameId}`,
      ...(preparedTarget.resolveLazyHumanLabel
        ? {
            resolveLazyHumanLabel: preparedTarget.resolveLazyHumanLabel,
            buildHumanDetails: (label) => ({
              actionDescription: `${clickDescPrefix}${label ?? approvedBinding.frameId}`,
            }),
            onResolvedLazyLabel: (label) => {
              resolvedLazyLabel = label;
            },
          }
        : {}),
    });
    if (resolvedLazyLabel !== undefined) {
      preparedTarget = {
        ...preparedTarget,
        approvedBinding: { ...preparedTarget.approvedBinding, label: resolvedLazyLabel },
      };
    }
  }

  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);
  const preActionNavState = capturePreActionNavState(deps, ctx.tabId, liveDocGen);

  const result = await performVerifiedClick(ctx, deps, helpers.heldInputs, helpers.requester, lease, params.target, {
    button,
    clickCount,
    modifiers: params.modifiers,
    force: params.force ?? false,
    allowLabelHit: true,
    decisiveWitness: true,
    preResolvedRecipient: preparedTarget?.preResolvedRecipient,
    preparedTarget,
    checkApprovalLabel: approvalConsumed,
  });

  const delta = await buildPostActionDelta(
    deps,
    ctx,
    lease,
    helpers.requester,
    helpers.cachedMeta,
    summarizeClick(button, clickCount, result.dialogOpened),
    {
      dialogOverride: result.dialogOpened ? result.dialog : undefined,
      includeSnapshot: params.includeSnapshot,
      allowNavigationFollow: true,
      preActionNavState,
      authorityRevision: helpers.authorityRevision,
    },
  );

  return { value: { hitPoint: result.hitPoint }, delta };
}

async function preparePointerApproval(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: PointerInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
): Promise<PointerApprovalState> {
  if (!helpers.m4Gate) {
    return { approvalConsumed: false };
  }
  const isDrag = params.action === "drag" && Boolean(params.endTarget);
  let startPrepared = await prepareApprovalTarget(ctx, deps, lease, params.target, helpers, {
    force: false,
    allowLabelHit: true,
    overlayTag: "overlay:pointer-inspect-start",
    ...(isDrag ? {} : { lazyLabel: true }),
  });
  let startBinding = startPrepared.approvedBinding;
  let endPrepared: PreparedApprovalTarget | undefined;
  let endBinding: ResolvedTargetBinding | undefined;
  if (isDrag && params.endTarget) {
    endPrepared = await prepareApprovalTarget(ctx, deps, lease, params.endTarget, helpers, {
      force: false,
      allowLabelHit: true,
      overlayTag: "overlay:pointer-inspect-end",
    });
    endBinding = endPrepared.approvedBinding;
  }
  const bindings = endBinding ? [startBinding, endBinding] : [startBinding];
  const lazyResolver =
    bindings.length === 1 ? startPrepared.resolveLazyHumanLabel : undefined;
  let resolvedLazyLabel: string | undefined;
  const approvalConsumed = await runActionM4Gate(ctx, deps, lease, helpers, {
    commandName: "browser_pointer",
    params,
    resolvedTargets: bindings,
    sensitive: bindings.some((b) => b.sensitive),
    summary: summarizePointer(params.action, { steps: params.steps ?? undefined }),
    actionDescription:
      params.action === "drag"
        ? `Drag pointer across ${bindings.length} target(s)`
        : `${params.action} pointer on ${startBinding.label ?? startBinding.frameId}`,
    ...(lazyResolver
      ? {
          resolveLazyHumanLabel: lazyResolver,
          buildHumanDetails: (label) => ({
            actionDescription: `${params.action} pointer on ${label ?? startBinding.frameId}`,
          }),
          onResolvedLazyLabel: (label) => {
            resolvedLazyLabel = label;
          },
        }
      : {}),
  });
  if (resolvedLazyLabel !== undefined) {
    startBinding = { ...startBinding, label: resolvedLazyLabel };
    startPrepared = { ...startPrepared, approvedBinding: startBinding };
  }
  return { startPrepared, endPrepared, startBinding, endBinding, approvalConsumed };
}

async function executeHoverOrMove(
  options: PointerActionExecutionParams,
): Promise<PointerActionExecutionOutcome> {
  const { ctx, deps, params, lease, helpers, liveDocGen, modifiers, modMask, approval } = options;
  const { startPrepared, approvalConsumed } = approval;
  let { startBinding } = approval;

  const reusedStart = startPrepared?.preResolvedRecipient;
  let recipient =
    reusedStart ??
    (await deps.actionTarget.resolvePointerTarget(
      ctx.tabId,
      liveDocGen,
      params.target,
      { force: false, allowScroll: params.target.type === "ref", allowLabelHit: true },
      ctx,
    ));
  requireHitPoint(recipient, "Pointer target does not have a valid hit point.");
  if (startPrepared) {
    startBinding = verifyPostGateRecipient(recipient, startPrepared, {
      force: false,
      outcome: "not_started",
      label: "pointer target",
    });
  }
  if (reusedStart) {
    recipient = await revalidatePointerWithBinding({
      ctx,
      deps,
      recipient,
      binding: startBinding,
      outcome: "not_started",
      label: "pointer target",
      missingPointMessage: "Pointer target lost its valid hit point before dispatch.",
    });
  }

  await deps.scheduler.ensureFocusEmulation(ctx.tabId, ctx);
  ctx.assertActive();

  recipient = await revalidatePointerWithBinding({
    ctx,
    deps,
    recipient,
    binding: startBinding,
    approvalConsumed,
    checkLabel: true,
    outcome: "not_started",
    label: "pointer target",
    missingPointMessage: "Pointer target lost its valid hit point before dispatch.",
  });

  const pressedMods = await pressModifiers(ctx, helpers.heldInputs, modifiers, recipient.documentGeneration);
  ctx.assertDocumentGeneration?.(recipient.documentGeneration);
  if (pressedMods.length > 0) {
    recipient = await revalidatePointerWithBinding({
      ctx,
      deps,
      recipient,
      binding: startBinding,
      approvalConsumed,
      checkLabel: true,
      outcome: ctx.progress.mutatingDispatched ? "unknown" : "not_started",
      label: "pointer target",
      missingPointMessage: "Pointer target lost its valid hit point before dispatch.",
    });
  }

  const witness = await dispatchWithDialogWitness(
    ctx,
    deps.dialogCoordinator,
    helpers.requester,
    () =>
      dispatchMouseEvent(ctx, {
        type: "mouseMoved",
        x: recipient.point!.x,
        y: recipient.point!.y,
        button: "none",
        buttons: 0,
        modifiers: modMask,
      }),
    { markDecisive: true },
  );
  ctx.progress.stepsCompleted += 1;

  if (!witness.dialogOpened && pressedMods.length > 0 && !deps.dialogCoordinator.hasActiveDialog(ctx.tabId)) {
    await releaseModifiersReversed(ctx, pressedMods);
  }

  const delta = await buildPostActionDelta(
    deps,
    ctx,
    lease,
    helpers.requester,
    helpers.cachedMeta,
    summarizePointer(params.action, { dialogOpened: witness.dialogOpened }),
    {
      dialogOverride: witness.dialogOpened ? witness.dialog : undefined,
      includeSnapshot: params.includeSnapshot,
    },
  );
  return { result: { value: { startPoint: recipient.point!, endPoint: null }, delta }, dialogOpened: witness.dialogOpened };
}

export async function executePointer(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: PointerInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
): Promise<ActionRunResult<PointerExecutionResult>> {
  const modifiers = normalizeModifiers(params.modifiers);
  const modMask = modifiersToBitmask(modifiers);
  const approval = await preparePointerApproval(ctx, deps, params, lease, helpers);

  const releaseOverlay = await acquireActionOverlaySuppression(ctx, deps, `overlay:pointer:${ctx.tabId}`);
  let pointerDialogOpened = false;

  try {
    const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);
    const execParams: PointerActionExecutionParams = {
      ctx,
      deps,
      params,
      lease,
      helpers,
      liveDocGen,
      modifiers,
      modMask,
      approval,
    };
    const outcome =
      params.action === "hover" || params.action === "move"
        ? await executeHoverOrMove(execParams)
        : await executeDragSequence(execParams);
    pointerDialogOpened = outcome.dialogOpened;
    return outcome.result;
  } finally {
    if (!pointerDialogOpened) {
      releaseOverlay();
    }
  }
}
