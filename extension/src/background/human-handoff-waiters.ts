/**
 * In-memory waiter registration, timeout/abort handling, and settlement helpers
 * for active `browser_request_human` calls.
 */

import type {
  ApprovalId,
  HumanRequestStatus,
  RequestHumanOutput,
} from "../shared/generated/protocol.js";
import type { OpenHandoffRecord } from "./m4-ports.js";
import type { ActiveHandoffWaiter, HandoffManagerContext } from "./human-handoff-types.js";

function buildUnsettledOutput(
  ctx: HandoffManagerContext,
  record: OpenHandoffRecord,
  startMs: number,
  status: "cancelled" | "timed_out",
): RequestHumanOutput {
  const latest = ctx.entriesByTab.get(record.tabId)?.open;
  return {
    tabId: record.tabId,
    status,
    elapsedMs: Math.max(0, ctx.now() - startMs),
    approvalId: latest?.handoffId === record.handoffId ? (latest.approvalId ?? null) : null,
    note: null,
  };
}

export function awaitOpenHandoff(
  ctx: HandoffManagerContext,
  record: OpenHandoffRecord,
  deadlineAtMs: number,
  signal: AbortSignal,
): Promise<RequestHumanOutput> {
  const startMs = ctx.now();
  return new Promise<RequestHumanOutput>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const waiter: ActiveHandoffWaiter = {
      handoffId: record.handoffId,
      tabId: record.tabId,
      clientSessionId: record.clientSessionId,
      createdAtMs: startMs,
      resolve: (result) => {
        finish(result);
      },
      reject: (err) => {
        fail(err);
      },
    };

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal.removeEventListener("abort", onAbort);
      const set = ctx.waitersByHandoffId.get(record.handoffId);
      if (set) {
        set.delete(waiter);
        if (set.size === 0) ctx.waitersByHandoffId.delete(record.handoffId);
      }
    };

    const finish = (result: RequestHumanOutput) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      finish(buildUnsettledOutput(ctx, record, startMs, "cancelled"));
    };

    if (signal.aborted) {
      onAbort();
      return;
    }

    let set = ctx.waitersByHandoffId.get(record.handoffId);
    if (!set) {
      set = new Set();
      ctx.waitersByHandoffId.set(record.handoffId, set);
    }
    set.add(waiter);
    signal.addEventListener("abort", onAbort, { once: true });

    const remainingMs = Math.max(0, deadlineAtMs - ctx.now());
    timer = setTimeout(() => {
      // Timeout does NOT clear the per-tab waiting_for_human / handoff_pending barrier!
      finish(buildUnsettledOutput(ctx, record, startMs, "timed_out"));
    }, remainingMs);
  });
}

export function resolveWaitersForHandoff(
  ctx: HandoffManagerContext,
  handoffId: string,
  tabId: number,
  status: HumanRequestStatus,
  approvalId: ApprovalId | null,
  note: string | null,
): void {
  const waiters = ctx.waitersByHandoffId.get(handoffId);
  if (!waiters) return;
  const copy = [...waiters];
  ctx.waitersByHandoffId.delete(handoffId);
  const ts = ctx.now();
  for (const waiter of copy) {
    waiter.resolve({
      tabId,
      status,
      elapsedMs: Math.max(0, ts - waiter.createdAtMs),
      approvalId,
      note,
    });
  }
}

export function rejectWaitersForHandoff(
  ctx: HandoffManagerContext,
  handoffId: string,
  error: unknown,
): void {
  const waiters = ctx.waitersByHandoffId.get(handoffId);
  if (!waiters) return;
  const copy = [...waiters];
  ctx.waitersByHandoffId.delete(handoffId);
  for (const waiter of copy) {
    waiter.reject(error);
  }
}
