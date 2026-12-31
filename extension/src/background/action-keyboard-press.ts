import type { DialogInfo, PressKeyInput } from "../shared/generated/protocol.js";
import { summarizePressKey } from "./action-delta.js";
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  type ActionRunResult,
  type PreparedApprovalTarget,
  assertApprovalLabelUnchanged,
  assertRecipientIdentityAndPolicy,
  buildPostActionDelta,
  dispatchWithDialogWitness,
  resolveLiveDocGen,
  runActionM4Gate,
} from "./action-dispatch.js";
import {
  assertFocusedNotSensitiveEscalated,
  dispatchKeyEventPayload,
  focusAndResolveKeyboardRecipient,
  resolveApprovalTargetAndBinding,
} from "./action-keyboard-focus.js";
import { capturePreActionNavState } from "./post-action-nav-follow.js";
import {
  type KeyChordStep,
  buildKeyChordSequence,
  detectPlatformIsMac,
} from "./key-definitions.js";
import type { OperationContext, ValidatedRecipient } from "./m3-ports.js";
import { REDACTED_MASK } from "./m4-constants.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import type { LeaseRecord } from "./min-policy.js";
import { isTextInsertingKey } from "./policy-engine.js";

async function runPressKeyM4Gate(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: PressKeyInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
  liveDocGen: LeaseRecord["documentGeneration"],
  textInsertingKey: boolean,
): Promise<{
  readonly preparedTarget: PreparedApprovalTarget | undefined;
  readonly approvedBinding: ResolvedTargetBinding;
  readonly approvalConsumed: boolean;
}> {
  const { preparedTarget, approvedBinding } = await resolveApprovalTargetAndBinding(
    ctx,
    deps,
    lease,
    helpers,
    params.target,
    liveDocGen,
    "overlay:press-key-inspect",
  );
  const keySummary = summarizePressKey(params.key, params.modifiers ?? undefined, false);
  const approvalConsumed = await runActionM4Gate(ctx, deps, lease, helpers, {
    commandName: "browser_press_key",
    params,
    resolvedTargets: [approvedBinding],
    sensitive: approvedBinding.sensitive,
    textInsertingKey,
    summary: keySummary,
    actionDescription:
      approvedBinding.sensitive && textInsertingKey
        ? `Press text-inserting key on sensitive field (${approvedBinding.label ?? approvedBinding.frameId})`
        : approvedBinding.label
          ? `${keySummary} on ${approvedBinding.label}`
          : keySummary,
    maskedFields:
      approvedBinding.sensitive && textInsertingKey ? { key: REDACTED_MASK } : undefined,
  });
  return { preparedTarget, approvedBinding, approvalConsumed };
}

interface VerifyPostModifierOptions {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly liveDocGen: LeaseRecord["documentGeneration"];
  readonly focusedRecipient: ValidatedRecipient;
  readonly focusedKeyBinding: ResolvedTargetBinding | null;
  readonly approvalConsumed: boolean;
  readonly hasTarget: boolean;
  readonly textInsertingKey: boolean;
}

async function verifyPostModifierRecipient(options: VerifyPostModifierOptions): Promise<void> {
  const {
    ctx,
    deps,
    liveDocGen,
    focusedRecipient,
    focusedKeyBinding,
    approvalConsumed,
    hasTarget,
    textInsertingKey,
  } = options;
  const postModRecipient = await deps.actionTarget.resolveFocusedRecipient(
    ctx.tabId,
    liveDocGen,
    { requireEditable: false, expectedRecipient: focusedRecipient },
    ctx,
  );
  assertFocusedNotSensitiveEscalated(
    postModRecipient,
    focusedKeyBinding,
    focusedRecipient,
    textInsertingKey,
    "unknown",
    "Focus shifted to an unapproved sensitive field after modifier press.",
  );
  if (focusedKeyBinding && approvalConsumed && !hasTarget) {
    await assertApprovalLabelUnchanged(
      ctx,
      postModRecipient,
      focusedKeyBinding,
      "unknown",
      "focused target",
    );
  }
}

interface DispatchChordStepsOptions {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly helpers: ActionLaneHelpers;
  readonly chordSteps: readonly KeyChordStep[];
  readonly liveDocGen: LeaseRecord["documentGeneration"];
  readonly focusedRecipient: ValidatedRecipient;
  readonly focusedKeyBinding: ResolvedTargetBinding | null;
  readonly approvalConsumed: boolean;
  readonly hasTarget: boolean;
  readonly textInsertingKey: boolean;
}

async function dispatchChordSteps(
  options: DispatchChordStepsOptions,
): Promise<{ readonly dialog: DialogInfo | null; readonly dialogOpened: boolean }> {
  const {
    ctx,
    deps,
    helpers,
    chordSteps,
    liveDocGen,
    focusedRecipient,
    focusedKeyBinding,
    approvalConsumed,
    hasTarget,
    textInsertingKey,
  } = options;
  const heldReleases = new Map<string, () => void>();
  let dialog: DialogInfo | null = null;
  let dialogOpened = false;
  let dispatchedModifier = false;

  for (const step of chordSteps) {
    ctx.assertActive();
    const keyId = `${step.isModifier ? "mod" : "key"}:${step.payload.code || step.payload.key}`;

    if (step.type !== "keyDown" && step.type !== "rawKeyDown") {
      await dispatchKeyEventPayload(ctx, step.payload);
      const release = heldReleases.get(keyId);
      if (release) {
        release();
        heldReleases.delete(keyId);
      }
      continue;
    }

    if (step.isMainKey && dispatchedModifier) {
      await verifyPostModifierRecipient({
        ctx,
        deps,
        liveDocGen,
        focusedRecipient,
        focusedKeyBinding,
        approvalConsumed,
        hasTarget,
        textInsertingKey,
      });
    }
    assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, focusedRecipient);
    heldReleases.set(keyId, helpers.heldInputs.trackKeyDown(ctx, step.payload, step.isModifier));

    if (step.isMainKey) {
      const witness = await dispatchWithDialogWitness(
        ctx,
        deps.dialogCoordinator,
        helpers.requester,
        () => dispatchKeyEventPayload(ctx, step.payload),
        { markDecisive: true },
      );
      dialog = witness.dialog;
      dialogOpened = witness.dialogOpened;
      ctx.progress.stepsCompleted += 1;
      if (dialogOpened) {
        // Leave main key and modifiers tracked for deferred cleanup after dialog closes.
        break;
      }
    } else {
      ctx.progress.mutatingDispatched = true;
      ctx.progress.phase = "dispatched";
      dispatchedModifier = true;
      await dispatchKeyEventPayload(ctx, step.payload);
      ctx.progress.stepsCompleted += 1;
    }
  }

  return { dialog, dialogOpened };
}

export async function executePressKey(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: PressKeyInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
): Promise<ActionRunResult<Record<string, never>>> {
  const isMac = deps.isMac ?? detectPlatformIsMac();
  const chordSteps = buildKeyChordSequence(params.key, params.modifiers, { isMac });
  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);
  const textInsertingKey = isTextInsertingKey(params.key, params.modifiers);

  // Stage 1 (M4): Pre-click / pre-focus-emulation side-effect-free approval gate.
  const gate = helpers.m4Gate
    ? await runPressKeyM4Gate(ctx, deps, params, lease, helpers, liveDocGen, textInsertingKey)
    : { preparedTarget: undefined, approvedBinding: null, approvalConsumed: false };

  const focused = await focusAndResolveKeyboardRecipient({
    ctx,
    deps,
    target: params.target,
    lease,
    helpers,
    liveDocGen,
    preparedTarget: gate.preparedTarget,
    approvedBinding: gate.approvedBinding,
    approvalConsumed: gate.approvalConsumed,
    requireEditable: false,
    enforceSensitive: textInsertingKey,
    targetLabel: "pressKey target",
    beforeDispatchLabel: "before key dispatch",
  });

  const mods = params.modifiers ?? [];
  const allowNavigationFollow =
    params.key === "Enter" ||
    ((params.key === "ArrowLeft" || params.key === "ArrowRight") &&
      mods.length === 1 &&
      mods[0] === "alt");
  const preActionNavState = allowNavigationFollow
    ? capturePreActionNavState(deps, ctx.tabId, liveDocGen)
    : undefined;

  const { dialog, dialogOpened } = await dispatchChordSteps({
    ctx,
    deps,
    helpers,
    chordSteps,
    liveDocGen,
    focusedRecipient: focused.recipient,
    focusedKeyBinding: focused.focusedBinding,
    approvalConsumed: gate.approvalConsumed,
    hasTarget: Boolean(params.target),
    textInsertingKey,
  });

  const delta = await buildPostActionDelta(
    deps,
    ctx,
    lease,
    helpers.requester,
    helpers.cachedMeta,
    summarizePressKey(params.key, params.modifiers ?? undefined, dialogOpened),
    {
      dialogOverride: dialogOpened ? dialog : undefined,
      includeSnapshot: params.includeSnapshot,
      allowNavigationFollow,
      preActionNavState,
      authorityRevision: helpers.authorityRevision,
    },
  );

  return { value: {}, delta };
}
