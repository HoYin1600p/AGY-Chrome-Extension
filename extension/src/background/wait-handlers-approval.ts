import type { WaitOutput } from "../shared/generated/protocol.js";
import { PolicyError } from "./min-policy.js";
import {
  type ApprovalWaitContext,
  computeWaitBudget,
  isAbortError,
  makeCancelledError,
  makeWaitError,
} from "./wait-handlers-shared.js";

function resolveApprovalContext(ctx: ApprovalWaitContext): {
  readonly approvalStore: NonNullable<ApprovalWaitContext["deps"]["approvalStore"]>;
  readonly clientSessionId: string;
  readonly profileId: string;
  readonly browserSessionId: string;
} {
  if (!ctx.deps.approvalStore) {
    throw makeWaitError("INTERNAL_ERROR", "Approval store is not configured.");
  }
  const identity = ctx.deps.getIdentity?.();
  const profileId = ctx.env.profileId ?? identity?.profileId ?? "";
  const browserSessionId = identity?.browserSessionId ?? "";
  if (!ctx.env.clientSessionId || !profileId || !browserSessionId) {
    throw makeWaitError(
      "INVALID_PARAMS",
      "Approval wait requires authenticated clientSessionId, profileId, and browserSessionId.",
    );
  }
  return {
    approvalStore: ctx.deps.approvalStore,
    clientSessionId: ctx.env.clientSessionId,
    profileId,
    browserSessionId,
  };
}

function handleApprovalError(
  err: unknown,
  signal: AbortSignal,
  approvalTimedOut: boolean,
  makeApprovalResult: (satisfied: boolean) => WaitOutput,
): WaitOutput {
  if (err instanceof PolicyError) {
    if (err.protocolError.code === "CANCELLED" && approvalTimedOut && !signal.aborted) {
      return makeApprovalResult(false);
    }
    throw err;
  }
  if (approvalTimedOut) {
    return makeApprovalResult(false);
  }
  if (signal.aborted || isAbortError(err)) {
    throw makeCancelledError();
  }
  throw err;
}

// Dedicated approval-observer path: runs BEFORE pause, assertOwnership(),
// attachment registration, or dialog-interruption subscription.
export async function executeApprovalWait(ctx: ApprovalWaitContext): Promise<WaitOutput> {
  const { tabId, condition, requestedTimeoutMs, deadlineAtMs, signal, wallNow, perfNow } = ctx;
  const resolved = resolveApprovalContext(ctx);
  const budget = computeWaitBudget(wallNow, perfNow, deadlineAtMs, requestedTimeoutMs);
  const makeApprovalResult = (satisfied: boolean): WaitOutput => ({
    tabId,
    satisfied,
    elapsedMs: budget.elapsedMs(),
    matchedValue: null,
    delta: null,
  });

  if (signal.aborted) {
    throw makeCancelledError();
  }

  const approvalController = new AbortController();
  let approvalTimedOut = false;
  const onApprovalCallerAbort = (): void => {
    clearTimeout(approvalTimer);
    approvalController.abort(signal.reason ?? new DOMException("Aborted", "AbortError"));
  };
  signal.addEventListener("abort", onApprovalCallerAbort, { once: true });
  const approvalTimer = setTimeout(() => {
    if (signal.aborted) return;
    approvalTimedOut = true;
    approvalController.abort(new DOMException("Approval wait timed out", "AbortError"));
  }, budget.effectiveTimeoutMs);

  try {
    const outcome = await resolved.approvalStore.waitForStatus({
      approvalId: condition.approvalId,
      clientSessionId: resolved.clientSessionId,
      profileId: resolved.profileId,
      browserSessionId: resolved.browserSessionId,
      tabId,
      targetStatus: condition.targetStatus ?? null,
      signal: approvalController.signal,
      deadlineAtMs: budget.wallDeadlineAtMs,
    });
    if (signal.aborted && !approvalTimedOut) {
      throw makeCancelledError();
    }
    return makeApprovalResult(approvalTimedOut ? false : outcome.satisfied);
  } catch (err) {
    return handleApprovalError(err, signal, approvalTimedOut, makeApprovalResult);
  } finally {
    clearTimeout(approvalTimer);
    signal.removeEventListener("abort", onApprovalCallerAbort);
  }
}
