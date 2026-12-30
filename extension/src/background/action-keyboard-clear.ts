import {
  type ActionDispatchDeps,
  type HeldInputTracker,
  assertExplicitAriaLabelMatches,
  assertRecipientIdentityAndPolicy,
} from "./action-dispatch.js";
import {
  type ExplicitLabelBaseline,
  dispatchKeyEventPayload,
} from "./action-keyboard-focus.js";
import {
  buildSelectAllKeyEvents,
  detectPlatformIsMac,
  resolveKeyDefinition,
} from "./key-definitions.js";
import type {
  ExpectedExplicitAriaLabel,
  FormControlInspection,
  OperationContext,
  ValidatedRecipient,
  VerifySelectionOptions,
} from "./m3-ports.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";

export async function inspectAndValidateFocusedKeyboardTarget(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  recipient: ValidatedRecipient,
  opts: {
    readonly phase: string;
    readonly allowedSensitive: boolean;
    readonly checkSameControlLabel: boolean;
    readonly approvedBinding: ResolvedTargetBinding | null;
    readonly labelBaseline: ExplicitLabelBaseline;
    readonly skipValue?: boolean;
  },
): Promise<{
  readonly ctrl: FormControlInspection;
  readonly nextBaseline: ExplicitLabelBaseline;
}> {
  const ctrl = await deps.actionTarget.inspectFormControl(
    ctx.tabId,
    recipient,
    ctx,
    opts.skipValue === false
      ? { deferRelease: true, skipEditableValue: true, skipLabelRedirect: true }
      : { deferRelease: true, skipValue: true, skipLabelRedirect: true },
  );
  const outcome: "not_started" | "unknown" = ctx.progress.mutatingDispatched
    ? "unknown"
    : "not_started";
  if (ctrl.isFocused === false) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `type target lost focus ${opts.phase}.`,
        outcome,
        false,
      ),
    );
  }
  if (ctrl.sensitive === true && !opts.allowedSensitive) {
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        `Target became an unapproved sensitive control ${opts.phase}.`,
        outcome,
        false,
      ),
    );
  }
  let nextBaseline = opts.labelBaseline;
  if (opts.checkSameControlLabel && opts.approvedBinding) {
    assertExplicitAriaLabelMatches(
      opts.labelBaseline.state === "captured",
      opts.labelBaseline.state === "captured" ? opts.labelBaseline.value : undefined,
      ctrl.explicitAriaLabel,
      opts.approvedBinding,
      "type target",
      opts.phase,
      outcome,
    );
    if (opts.labelBaseline.state === "unavailable") {
      nextBaseline = { state: "captured", value: ctrl.explicitAriaLabel };
    }
  }
  return { ctrl, nextBaseline };
}

function buildVerifySelectionOptions(
  expectedExplicitAriaLabel: ExpectedExplicitAriaLabel | undefined,
  allowedSensitive: boolean | undefined,
): VerifySelectionOptions | undefined {
  if (expectedExplicitAriaLabel === undefined && allowedSensitive === undefined) {
    return undefined;
  }
  return {
    ...(expectedExplicitAriaLabel !== undefined ? { expectedExplicitAriaLabel } : {}),
    ...(allowedSensitive !== undefined ? { allowedSensitive } : {}),
  };
}

function makeSimpleKeyEvent(
  def: ReturnType<typeof resolveKeyDefinition>,
  type: "rawKeyDown" | "keyUp",
) {
  return {
    type,
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.windowsVirtualKeyCode,
    nativeVirtualKeyCode: def.nativeVirtualKeyCode,
    modifiers: 0,
  };
}

/**
 * Shared `clearFirst` sequence used by `browser_type` and `browser_fill_form`
 * text fields:
 * 1. `rawKeyDown` `KeyA` w/ platform modifier + `commands: ["selectAll"]` (no `text`).
 * 2. `keyUp` `KeyA` (no `text`, no `commands`).
 * 3. `verifyFullSelectionOwned` before destructive `Backspace`!
 * 4. `Backspace` `keyDown` + `keyUp`.
 */
export async function performClearFirst(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  heldInputs: HeldInputTracker,
  recipient: ValidatedRecipient,
  options: {
    currentValue?: string;
    readonly expectedExplicitAriaLabel?: ExpectedExplicitAriaLabel;
    readonly allowedSensitive?: boolean;
  } = {},
): Promise<void> {
  // Skip destructive Backspace when the control value is already known to be empty.
  if (options.currentValue === "") {
    return;
  }

  const isMac = deps.isMac ?? detectPlatformIsMac();
  const selectAll = buildSelectAllKeyEvents(isMac);

  assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, recipient);
  const releaseKeyA = heldInputs.trackKeyDown(ctx, selectAll.keyDown, false);
  ctx.progress.mutatingDispatched = true;
  ctx.progress.phase = "dispatched";

  await dispatchKeyEventPayload(ctx, selectAll.keyDown);
  await dispatchKeyEventPayload(ctx, selectAll.keyUp);
  releaseKeyA();

  const verifyOpts = buildVerifySelectionOptions(
    options.expectedExplicitAriaLabel,
    options.allowedSensitive,
  );
  const ownsFullSelection = await deps.actionTarget.verifyFullSelectionOwned(
    ctx.tabId,
    recipient,
    ctx,
    verifyOpts,
  );
  if (!ownsFullSelection) {
    throw new PolicyError(
      makeProtocolError(
        "CDP_COMMAND_FAILED",
        "Refusing to dispatch Backspace because the target editable does not own the full selection.",
        "unknown",
        false,
      ),
    );
  }

  assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, recipient);
  const backspaceDef = resolveKeyDefinition("Backspace");
  const backspaceDown = makeSimpleKeyEvent(backspaceDef, "rawKeyDown");
  const backspaceUp = makeSimpleKeyEvent(backspaceDef, "keyUp");

  const releaseBs = heldInputs.trackKeyDown(ctx, backspaceDown, false);
  await dispatchKeyEventPayload(ctx, backspaceDown);
  await dispatchKeyEventPayload(ctx, backspaceUp);
  releaseBs();
}
