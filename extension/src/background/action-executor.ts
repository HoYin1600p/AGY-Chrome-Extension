import type {
  ClickInput,
  ClickOutput,
  FillFormInput,
  FillFormOutput,
  PointerInput,
  PointerOutput,
  PressKeyInput,
  PressKeyOutput,
  ScrollInput,
  ScrollOutput,
  TypeInput,
  TypeOutput,
} from "../shared/generated/protocol.js";
import {
  type ActionDispatchDeps,
  executeActionInNormalLane,
  validateClickInput,
  validateFillFormInput,
  validatePointerInput,
  validatePressKeyInput,
  validateScrollInput,
  validateTypeInput,
} from "./action-dispatch.js";
import { executeFillForm } from "./action-form.js";
import { executePressKey, executeType } from "./action-keyboard.js";
import { executeClick, executePointer } from "./action-pointer.js";
import { executeScroll } from "./action-scroll.js";
import type { ActionExecutorPort, RequestEnvelope } from "./m3-ports.js";
import type { LeaseRecord } from "./min-policy.js";

export type ActionExecutorDeps = ActionDispatchDeps;

/**
 * Thin facade implementing `ActionExecutorPort` for the 6 trusted M3 action
 * commands. All inputs undergo semantic range validation before entering the
 * per-tab normal lane.
 */
export function createActionExecutor(deps: ActionExecutorDeps): ActionExecutorPort {
  const nowFn = deps.now ?? Date.now;

  return {
    async click(
      env: RequestEnvelope,
      params: ClickInput,
      lease: LeaseRecord,
      deadlineAtMs: number,
      signal: AbortSignal,
    ): Promise<ClickOutput> {
      validateClickInput(params);
      const res = await executeActionInNormalLane(
        deps,
        env,
        params.tabId,
        lease,
        deadlineAtMs,
        signal,
        "decisive_dispatched_or_settled",
        (ctx, helpers) => executeClick(ctx, deps, params, lease, helpers),
      );
      return {
        tabId: params.tabId,
        hitPoint: res.value.hitPoint,
        delta: res.delta,
      };
    },

    async type(
      env: RequestEnvelope,
      params: TypeInput,
      lease: LeaseRecord,
      deadlineAtMs: number,
      signal: AbortSignal,
    ): Promise<TypeOutput> {
      validateTypeInput(params, deadlineAtMs - nowFn());
      const res = await executeActionInNormalLane(
        deps,
        env,
        params.tabId,
        lease,
        deadlineAtMs,
        signal,
        "decisive_dispatched_or_settled",
        (ctx, helpers) => executeType(ctx, deps, params, lease, helpers),
      );
      return {
        tabId: params.tabId,
        charsTyped: res.value.charsTyped,
        delta: res.delta,
      };
    },

    async pressKey(
      env: RequestEnvelope,
      params: PressKeyInput,
      lease: LeaseRecord,
      deadlineAtMs: number,
      signal: AbortSignal,
    ): Promise<PressKeyOutput> {
      validatePressKeyInput(params);
      const res = await executeActionInNormalLane(
        deps,
        env,
        params.tabId,
        lease,
        deadlineAtMs,
        signal,
        "decisive_dispatched_or_settled",
        (ctx, helpers) => executePressKey(ctx, deps, params, lease, helpers),
      );
      return {
        tabId: params.tabId,
        delta: res.delta,
      };
    },

    async fillForm(
      env: RequestEnvelope,
      params: FillFormInput,
      lease: LeaseRecord,
      deadlineAtMs: number,
      signal: AbortSignal,
    ): Promise<FillFormOutput> {
      validateFillFormInput(params);
      const res = await executeActionInNormalLane(
        deps,
        env,
        params.tabId,
        lease,
        deadlineAtMs,
        signal,
        "verified",
        (ctx, helpers) => executeFillForm(ctx, deps, params, lease, helpers),
      );
      return {
        tabId: params.tabId,
        filledCount: res.value.filledCount,
        delta: res.delta,
      };
    },

    async pointer(
      env: RequestEnvelope,
      params: PointerInput,
      lease: LeaseRecord,
      deadlineAtMs: number,
      signal: AbortSignal,
    ): Promise<PointerOutput> {
      validatePointerInput(params);
      const witnessKind =
        params.action === "drag" ? "decisive_dispatched_or_settled" : "settled";
      const res = await executeActionInNormalLane(
        deps,
        env,
        params.tabId,
        lease,
        deadlineAtMs,
        signal,
        witnessKind,
        (ctx, helpers) => executePointer(ctx, deps, params, lease, helpers),
      );
      return {
        tabId: params.tabId,
        startPoint: res.value.startPoint,
        endPoint: res.value.endPoint,
        delta: res.delta,
      };
    },

    async scroll(
      env: RequestEnvelope,
      params: ScrollInput,
      lease: LeaseRecord,
      deadlineAtMs: number,
      signal: AbortSignal,
    ): Promise<ScrollOutput> {
      validateScrollInput(params);
      const res = await executeActionInNormalLane(
        deps,
        env,
        params.tabId,
        lease,
        deadlineAtMs,
        signal,
        "decisive_dispatched_or_settled",
        (ctx, helpers) => executeScroll(ctx, deps, params, lease, helpers),
      );
      return {
        tabId: params.tabId,
        scrollX: res.value.scrollX,
        scrollY: res.value.scrollY,
        delta: res.delta,
      };
    },
  };
}
