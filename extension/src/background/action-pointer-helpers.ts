import type { CoordinatePoint, MouseButton } from "../shared/generated/protocol.js";
import {
  type ActionDispatchDeps,
  type HeldInputTracker,
  assertApprovalLabelUnchanged,
  assertRecipientMatchesApprovalBinding,
} from "./action-dispatch.js";
import { buildKeyChordSequence } from "./key-definitions.js";
import type { OperationContext, ValidatedRecipient } from "./m3-ports.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";

export interface RevalidatePointerTargetOptions {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly recipient: ValidatedRecipient;
  readonly binding?: ResolvedTargetBinding;
  readonly force?: boolean;
  readonly allowLabelHit?: boolean;
  readonly allowDifferentNode?: boolean;
  readonly approvalConsumed?: boolean;
  readonly checkLabel?: boolean;
  readonly outcome: "not_started" | "unknown";
  readonly label: string;
  readonly missingPointMessage: string;
}

export async function dispatchMouseEvent(
  ctx: OperationContext,
  payload: {
    type: "mouseMoved" | "mousePressed" | "mouseReleased";
    x: number;
    y: number;
    button: MouseButton | "none";
    buttons: number;
    modifiers: number;
    clickCount?: number;
  },
): Promise<void> {
  await ctx.scopedCdp.sendCommand(
    { tabId: ctx.tabId },
    "Input.dispatchMouseEvent",
    payload,
    ctx.getAttachmentGeneration(),
    ctx.signal,
  );
}

export async function dispatchDragEvent(
  ctx: OperationContext,
  payload: {
    type: "dragEnter" | "dragOver" | "drop";
    x: number;
    y: number;
    data: Record<string, unknown>;
    modifiers: number;
  },
): Promise<void> {
  await ctx.scopedCdp.sendCommand(
    { tabId: ctx.tabId },
    "Input.dispatchDragEvent",
    payload,
    ctx.getAttachmentGeneration(),
    ctx.signal,
  );
}

export function assertDragFrameAllowed(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  frameId: string,
  message: string,
): void {
  if (!deps.targetResolver.isFrameAndAncestorsAllowedById(ctx.tabId, frameId)) {
    throw new PolicyError(makeProtocolError("PROTECTED_ORIGIN", message, "unknown", false));
  }
}

export async function revalidatePointerWithBinding(
  options: RevalidatePointerTargetOptions,
): Promise<ValidatedRecipient> {
  const {
    ctx,
    deps,
    recipient,
    binding,
    force = false,
    allowLabelHit = true,
    allowDifferentNode,
    approvalConsumed,
    checkLabel,
    outcome,
    label,
    missingPointMessage,
  } = options;
  const validated = await deps.actionTarget.revalidatePointerTarget(
    ctx.tabId,
    recipient,
    {
      force,
      allowScroll: false,
      allowLabelHit,
      ...(allowDifferentNode !== undefined ? { allowDifferentNode } : {}),
    },
    ctx,
  );
  if (!validated.point) {
    throw new PolicyError(
      makeProtocolError("ELEMENT_NOT_VISIBLE", missingPointMessage, outcome, false),
    );
  }
  if (binding) {
    assertRecipientMatchesApprovalBinding(validated, binding, outcome, label);
    if (checkLabel && approvalConsumed) {
      await assertApprovalLabelUnchanged(ctx, validated, binding, outcome, label);
    }
  }
  return validated;
}

export function requireHitPoint(
  recipient: ValidatedRecipient,
  message: string,
): CoordinatePoint {
  if (!recipient.point) {
    throw new PolicyError(makeProtocolError("ELEMENT_NOT_VISIBLE", message, "not_started", false));
  }
  return recipient.point;
}

export async function pressModifiers(
  ctx: OperationContext,
  heldInputs: HeldInputTracker,
  modifiers: readonly ("alt" | "control" | "meta" | "shift")[],
  expectedDocGen?: string,
): Promise<Array<{ payload: Record<string, unknown>; release: () => void }>> {
  const pressed: Array<{ payload: Record<string, unknown>; release: () => void }> = [];
  if (modifiers.length === 0) {
    return pressed;
  }
  const modDowns = modifiers.map((mod) => {
    const keyName =
      mod === "alt" ? "Alt" : mod === "control" ? "Control" : mod === "meta" ? "Meta" : "Shift";
    return buildKeyChordSequence(keyName, [])[0]!;
  });
  let runningMask = 0;
  for (const step of modDowns) {
    ctx.assertActive();
    if (expectedDocGen !== undefined) {
      ctx.assertDocumentGeneration?.(expectedDocGen);
    }
    runningMask |= step.modifiersMask;
    const payload = { ...step.payload, modifiers: runningMask };
    const release = heldInputs.trackKeyDown(ctx, payload, true);
    ctx.progress.mutatingDispatched = true;
    ctx.progress.phase = "dispatched";
    await ctx.scopedCdp.sendCommand(
      { tabId: ctx.tabId },
      "Input.dispatchKeyEvent",
      payload as unknown as Record<string, unknown>,
      ctx.getAttachmentGeneration(),
      ctx.signal,
    );
    pressed.push({
      payload: {
        type: "keyUp",
        key: payload.key,
        code: payload.code,
        windowsVirtualKeyCode: payload.windowsVirtualKeyCode,
        nativeVirtualKeyCode: payload.nativeVirtualKeyCode,
        modifiers: runningMask & ~step.modifiersMask,
        ...(payload.location !== undefined ? { location: payload.location } : {}),
      },
      release,
    });
  }
  return pressed;
}

export async function releaseModifiersReversed(
  ctx: OperationContext,
  pressed: Array<{ payload: Record<string, unknown>; release: () => void }>,
): Promise<void> {
  for (let i = pressed.length - 1; i >= 0; i--) {
    const entry = pressed[i]!;
    await ctx.scopedCdp.sendCommand(
      { tabId: ctx.tabId },
      "Input.dispatchKeyEvent",
      entry.payload,
      ctx.getAttachmentGeneration(),
      ctx.signal,
    );
    entry.release();
  }
}
