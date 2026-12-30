import type { FillFormInput } from "../shared/generated/protocol.js";
import { summarizeFillForm } from "./action-delta.js";
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  assertApprovalLabelUnchanged,
  assertExplicitAriaLabelMatches,
  inspectApprovalTarget,
  runActionM4Gate,
} from "./action-dispatch.js";
import {
  type InspectedFieldPlan,
  assertFieldRecipientAndControlPolicy,
  resolveLabelOwnerExplicitAriaLabel,
  validateControlForField,
} from "./action-form-validation.js";
import type {
  FormControlInspection,
  OperationContext,
  ValidatedRecipient,
} from "./m3-ports.js";
import { REDACTED_MASK } from "./m4-constants.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import type { LeaseRecord } from "./min-policy.js";

export interface FillFormApprovalState {
  readonly fieldBindings: ResolvedTargetBinding[];
  readonly submitBinding: ResolvedTargetBinding | null;
  readonly approvalConsumed: boolean;
}

export interface InspectFillFormFieldsParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly params: FillFormInput;
  readonly liveDocGen: string;
  readonly fieldBindings: readonly ResolvedTargetBinding[];
  readonly approvalConsumed: boolean;
}

export interface PrepareFieldForExecutionParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly plan: InspectedFieldPlan;
  readonly fieldDocGen: string;
  readonly approvedBinding: ResolvedTargetBinding | undefined;
  readonly approvalConsumed: boolean;
}

export interface PreparedFieldExecution {
  readonly recipient: ValidatedRecipient;
  readonly control: FormControlInspection;
  readonly targetOptionIndex: number | undefined;
  readonly labelBackendNodeId: number;
  readonly baselineExplicitAriaLabel: string | undefined;
}

export async function prepareFillFormApproval(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: FillFormInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
): Promise<FillFormApprovalState> {
  const fieldBindings: ResolvedTargetBinding[] = [];
  let submitBinding: ResolvedTargetBinding | null = null;
  if (!helpers.m4Gate) {
    return { fieldBindings, submitBinding, approvalConsumed: false };
  }
  const maskedFields: Record<string, string> = {};
  const assignedKeys = new Set<string>();
  const labelCounts = new Map<string, number>();
  for (let i = 0; i < params.fields.length; i++) {
    ctx.assertActive();
    const entry = params.fields[i]!;
    const binding = await inspectApprovalTarget(ctx, deps, entry.target);
    fieldBindings.push(binding);
    const baseKey = binding.label ?? `field_${i}`;
    let seenCount = (labelCounts.get(baseKey) ?? 0) + 1;
    let key = seenCount === 1 ? baseKey : `${baseKey} (#${seenCount})`;
    while (assignedKeys.has(key)) {
      seenCount += 1;
      key = `${baseKey} (#${seenCount})`;
    }
    labelCounts.set(baseKey, seenCount);
    assignedKeys.add(key);
    maskedFields[key] = binding.sensitive
      ? REDACTED_MASK
      : entry.kind === "text"
        ? `[${Array.from(entry.value).length} chars]`
        : entry.value;
  }
  const allBindings = [...fieldBindings];
  if (params.submitTarget) {
    submitBinding = await inspectApprovalTarget(ctx, deps, params.submitTarget);
    allBindings.push(submitBinding);
  }
  const anySensitive = fieldBindings.some((b) => b.sensitive);
  const approvalConsumed = await runActionM4Gate(ctx, deps, lease, helpers, {
    commandName: "browser_fill_form",
    params,
    resolvedTargets: allBindings,
    sensitive: anySensitive,
    summary: summarizeFillForm(params.fields.length, {
      submitted: Boolean(params.submitTarget),
    }),
    actionDescription: anySensitive
      ? `Fill ${params.fields.length} form field(s) including sensitive input(s)`
      : `Fill ${params.fields.length} form field(s)`,
    maskedFields,
  });
  return { fieldBindings, submitBinding, approvalConsumed };
}

export async function inspectFillFormFields(
  options: InspectFillFormFieldsParams,
): Promise<InspectedFieldPlan[]> {
  const { ctx, deps, params, liveDocGen, fieldBindings, approvalConsumed } = options;
  const plans: InspectedFieldPlan[] = [];
  for (let i = 0; i < params.fields.length; i++) {
    ctx.assertActive();
    const entry = params.fields[i]!;
    const recipient = await deps.actionTarget.resolvePointerTarget(
      ctx.tabId,
      liveDocGen,
      entry.target,
      {
        force: false,
        allowScroll: entry.target.type === "ref",
        allowLabelHit: entry.kind === "checkbox" || entry.kind === "radio",
      },
      ctx,
    );
    const control = await deps.actionTarget.inspectFormControl(ctx.tabId, recipient, ctx);
    const approvedBinding = fieldBindings[i];
    assertFieldRecipientAndControlPolicy({
      recipient,
      control,
      approvedBinding,
      fieldIndex: i,
      outcome: "not_started",
    });
    validateControlForField(entry, control, i);
    const { labelOwnerBackendNodeId, explicitAriaLabel } =
      await resolveLabelOwnerExplicitAriaLabel({
        ctx,
        deps,
        entry,
        recipient,
        control,
        approvedBinding,
        approvalConsumed,
      });
    plans.push({
      index: i,
      entry,
      labelOwnerBackendNodeId,
      labelBaselineCaptured: true,
      initialExplicitAriaLabel: explicitAriaLabel,
    });
  }
  return plans;
}

export async function prepareFieldForExecution(
  options: PrepareFieldForExecutionParams,
): Promise<PreparedFieldExecution> {
  const { ctx, deps, plan, fieldDocGen, approvedBinding, approvalConsumed } = options;
  const { entry, index } = plan;
  const outcome = ctx.progress.mutatingDispatched ? "unknown" : "not_started";
  const recipient = await deps.actionTarget.resolvePointerTarget(
    ctx.tabId,
    fieldDocGen,
    entry.target,
    {
      force: false,
      allowScroll: entry.target.type === "ref",
      allowLabelHit: entry.kind === "checkbox" || entry.kind === "radio",
    },
    ctx,
  );
  const control = await deps.actionTarget.inspectFormControl(ctx.tabId, recipient, ctx);
  assertFieldRecipientAndControlPolicy({
    recipient,
    control,
    approvedBinding,
    fieldIndex: index,
    outcome,
  });
  if (approvedBinding && approvalConsumed) {
    await assertApprovalLabelUnchanged(ctx, recipient, approvedBinding, outcome, `fields[${index}]`);
  }
  const { labelOwnerBackendNodeId: labelBackendNodeId, explicitAriaLabel: currentOwnerExplicitAriaLabel } =
    await resolveLabelOwnerExplicitAriaLabel({
      ctx,
      deps,
      entry,
      recipient,
      control,
      approvedBinding,
      approvalConsumed,
    });
  if (
    approvalConsumed &&
    approvedBinding &&
    !approvedBinding.sensitive &&
    plan.labelBaselineCaptured &&
    labelBackendNodeId === plan.labelOwnerBackendNodeId
  ) {
    assertExplicitAriaLabelMatches(
      true,
      plan.initialExplicitAriaLabel,
      currentOwnerExplicitAriaLabel,
      approvedBinding,
      `fields[${index}]`,
      "between upfront inspection and execution",
      outcome,
    );
  }
  const baselineExplicitAriaLabel =
    plan.labelBaselineCaptured && labelBackendNodeId === plan.labelOwnerBackendNodeId
      ? plan.initialExplicitAriaLabel
      : currentOwnerExplicitAriaLabel;
  const targetOptionIndex = validateControlForField(entry, control, index);
  return {
    recipient,
    control,
    targetOptionIndex,
    labelBackendNodeId,
    baselineExplicitAriaLabel,
  };
}
