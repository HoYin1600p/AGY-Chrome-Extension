import type {
  DialogInfo,
  FillFormInput,
  FormFieldEntry,
} from "../shared/generated/protocol.js";
import { summarizeFillForm } from "./action-delta.js";
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  type ActionRunResult,
  assertRecipientMatchesApprovalBinding,
  buildPostActionDelta,
  resolveLiveDocGen,
} from "./action-dispatch.js";
import {
  inspectFillFormFields,
  prepareFieldForExecution,
  prepareFillFormApproval,
} from "./action-form-inspect.js";
import { executeSelectField } from "./action-form-select.js";
import { executeTextField } from "./action-form-text.js";
import {
  throwFieldDialogActiveError,
  verifyPostMutationControl,
} from "./action-form-validation.js";
import {
  type PreActionNavState,
  capturePreActionNavState,
} from "./post-action-nav-follow.js";
import { performVerifiedClick } from "./action-pointer.js";
import { detectPlatformIsMac } from "./key-definitions.js";
import type {
  FormControlInspection,
  OperationContext,
  ValidatedRecipient,
} from "./m3-ports.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import type { LeaseRecord } from "./min-policy.js";

export interface FillFormExecutionResult {
  readonly filledCount: number;
}

interface ExecuteToggleFieldParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly helpers: ActionLaneHelpers;
  readonly lease: LeaseRecord;
  readonly entry: FormFieldEntry;
  readonly index: number;
  readonly isFinalField: boolean;
  readonly recipient: ValidatedRecipient;
  readonly control: FormControlInspection;
  readonly approvedBinding: ResolvedTargetBinding | undefined;
  readonly approvalConsumed: boolean;
}

interface SubmitFillFormParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly helpers: ActionLaneHelpers;
  readonly lease: LeaseRecord;
  readonly liveDocGen: string;
  readonly submitTarget: NonNullable<FillFormInput["submitTarget"]>;
  readonly submitBinding: ResolvedTargetBinding | null;
  readonly approvalConsumed: boolean;
  readonly anyFieldChanged: boolean;
}

async function executeToggleField(
  params: ExecuteToggleFieldParams,
): Promise<boolean> {
  const {
    ctx,
    deps,
    helpers,
    lease,
    entry,
    index,
    isFinalField,
    recipient,
    control,
    approvedBinding,
    approvalConsumed,
  } = params;
  const desiredChecked = entry.value === "true";
  if (Boolean(control.checked) === desiredChecked) {
    return false;
  }
  const clickRes = await performVerifiedClick(
    ctx,
    deps,
    helpers.heldInputs,
    helpers.requester,
    lease,
    entry.target,
    {
      button: "left",
      clickCount: 1,
      force: false,
      allowLabelHit: true,
      decisiveWitness: isFinalField,
      preResolvedRecipient: recipient,
      approvedBinding,
      checkApprovalLabel: approvalConsumed,
    },
  );
  if (clickRes.dialogOpened) {
    throwFieldDialogActiveError(index, `${entry.kind} verification completed`, clickRes.dialog);
  }
  const after = await deps.actionTarget.inspectFormControl(ctx.tabId, recipient, ctx);
  verifyPostMutationControl(
    entry,
    after,
    index,
    `${entry.kind} checked state verification failed after click.`,
  );
  return true;
}

async function submitFillForm(
  params: SubmitFillFormParams,
): Promise<{ dialog: DialogInfo | null; dialogOpened: boolean }> {
  const {
    ctx,
    deps,
    helpers,
    lease,
    liveDocGen,
    submitTarget,
    submitBinding,
    approvalConsumed,
    anyFieldChanged,
  } = params;
  let preResolvedSubmit: ValidatedRecipient | undefined;
  if (submitBinding) {
    const resolvedSubmit = await deps.actionTarget.resolvePointerTarget(
      ctx.tabId,
      resolveLiveDocGen(deps.policy, ctx.tabId, liveDocGen),
      submitTarget,
      {
        force: false,
        allowScroll: submitTarget.type === "ref",
        allowLabelHit: true,
      },
      ctx,
    );
    assertRecipientMatchesApprovalBinding(
      resolvedSubmit,
      submitBinding,
      ctx.progress.mutatingDispatched ? "unknown" : "not_started",
      "submitTarget",
    );
    preResolvedSubmit = resolvedSubmit;
  }
  const submitRes = await performVerifiedClick(
    ctx,
    deps,
    helpers.heldInputs,
    helpers.requester,
    lease,
    submitTarget,
    {
      button: "left",
      clickCount: 1,
      force: false,
      allowLabelHit: true,
      decisiveWitness: true,
      preResolvedRecipient: preResolvedSubmit,
      approvedBinding: submitBinding ?? undefined,
      checkApprovalLabel: approvalConsumed && !anyFieldChanged,
    },
  );
  return { dialog: submitRes.dialog, dialogOpened: submitRes.dialogOpened };
}

/**
 * Executes `browser_fill_form`:
 * - Phase 1: Upfront inspection of ALL fields (disabled, `multiple`, missing or
 *   disabled options) BEFORE mutating field 1!
 * - Phase 2: Sequential execution tracking `fieldsCompleted` with post-action
 *   value verification.
 * - `select`: already-selected no-op; 1-step non-macOS single `<select>` uses
 *   ONE trusted `ArrowDown`/`ArrowUp` + verify (never falling back after a
 *   potentially effective dispatch!); multi-step or macOS uses isolated-world
 *   `selectedIndex` + ONE `input`/`change` under dialog race + summary tag.
 */
export async function executeFillForm(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: FillFormInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
): Promise<ActionRunResult<FillFormExecutionResult>> {
  const isMac = deps.isMac ?? detectPlatformIsMac();
  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);

  const { fieldBindings, submitBinding, approvalConsumed } = await prepareFillFormApproval(
    ctx,
    deps,
    params,
    lease,
    helpers,
  );

  const plans = await inspectFillFormFields({
    ctx,
    deps,
    params,
    liveDocGen,
    fieldBindings,
    approvalConsumed,
  });

  ctx.progress.fieldsCompleted = 0;
  await deps.scheduler.ensureFocusEmulation(ctx.tabId, ctx);
  ctx.assertActive();

  let scriptedSelectFallback = false;
  let anyFieldChanged = false;
  let dialog: DialogInfo | null = null;
  let dialogOpened = false;
  let submitted = false;
  let preActionNavState: PreActionNavState | undefined;

  for (const plan of plans) {
    ctx.assertActive();
    const { entry, index } = plan;
    const isFinalField = index === plans.length - 1 && !params.submitTarget;
    const fieldDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, liveDocGen);
    const approvedBinding = fieldBindings[index];

    const prepared = await prepareFieldForExecution({
      ctx,
      deps,
      plan,
      fieldDocGen,
      approvedBinding,
      approvalConsumed,
    });
    const { recipient, control, targetOptionIndex, labelBackendNodeId, baselineExplicitAriaLabel } =
      prepared;

    if (entry.kind === "text") {
      const textOutcome = await executeTextField({
        ctx,
        deps,
        helpers,
        lease,
        fieldDocGen,
        entry,
        index,
        isFinalField,
        recipient,
        control,
        approvedBinding,
        approvalConsumed,
        labelBackendNodeId,
        baselineExplicitAriaLabel,
      });
      dialog = textOutcome.dialog;
      dialogOpened = textOutcome.dialogOpened;
      if (textOutcome.changed) anyFieldChanged = true;
    } else if (entry.kind === "checkbox" || entry.kind === "radio") {
      const changed = await executeToggleField({
        ctx,
        deps,
        helpers,
        lease,
        entry,
        index,
        isFinalField,
        recipient,
        control,
        approvedBinding,
        approvalConsumed,
      });
      if (changed) anyFieldChanged = true;
    } else if (entry.kind === "select") {
      const selectOutcome = await executeSelectField({
        ctx,
        deps,
        helpers,
        recipient,
        control,
        entry,
        index,
        targetIndex: targetOptionIndex!,
        fieldDocGen,
        isMac,
        isFinalField,
        approvedBinding,
        approvalConsumed,
        baselineExplicitAriaLabel,
      });
      dialog = selectOutcome.dialog;
      dialogOpened = selectOutcome.dialogOpened;
      if (selectOutcome.scriptedSelectFallback) scriptedSelectFallback = true;
      if (selectOutcome.changed) anyFieldChanged = true;
    }

    ctx.progress.fieldsCompleted = index + 1;
    ctx.progress.stepsCompleted += 1;
  }

  if (params.submitTarget && !dialogOpened) {
    preActionNavState = capturePreActionNavState(deps, ctx.tabId, liveDocGen);
    const submitOutcome = await submitFillForm({
      ctx,
      deps,
      helpers,
      lease,
      liveDocGen,
      submitTarget: params.submitTarget,
      submitBinding,
      approvalConsumed,
      anyFieldChanged,
    });
    submitted = true;
    dialog = submitOutcome.dialog;
    dialogOpened = submitOutcome.dialogOpened;
  }

  const filledCount = ctx.progress.fieldsCompleted ?? 0;
  ctx.progress.confirmed = true;
  ctx.progress.phase = "confirmed";

  const delta = await buildPostActionDelta(
    deps,
    ctx,
    lease,
    helpers.requester,
    helpers.cachedMeta,
    summarizeFillForm(filledCount, { submitted, dialogOpened }),
    {
      dialogOverride: dialogOpened ? dialog : undefined,
      scriptedSelectFallback,
      includeSnapshot: params.includeSnapshot,
      allowNavigationFollow: submitted,
      preActionNavState,
      authorityRevision: helpers.authorityRevision,
    },
  );

  return {
    value: { filledCount },
    delta,
  };
}
