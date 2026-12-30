import type { ApprovalStatus } from "../shared/generated/protocol.js";
import type { ApprovalWaitOutcome, WaitApprovalStatusInput } from "./m4-ports.js";
import { invalidateMatching } from "./approval-store-invalidation.js";
import { evaluateApprovalWaitTransition } from "./approval-store-matching.js";
import {
  cloneSummary,
  isActiveStatus,
  isHiddenRecord,
} from "./approval-store-records.js";
import { ensureStoreInit } from "./approval-store-storage.js";
import type {
  ApprovalStoreState,
  StatusObserver,
  StoredApprovalRecord,
} from "./approval-store-types.js";

function matchesWaitRequester(
  rec: StoredApprovalRecord,
  input: WaitApprovalStatusInput,
): boolean {
  return (
    rec.binding.clientSessionId === input.clientSessionId &&
    rec.binding.profileId === input.profileId &&
    rec.binding.browserSessionId === input.browserSessionId &&
    rec.binding.tabId === input.tabId
  );
}

function buildWaitOutcome(
  rec: StoredApprovalRecord,
  satisfied: boolean,
  status: ApprovalStatus,
): ApprovalWaitOutcome {
  if (isHiddenRecord(rec) && rec.status === "pending") {
    return { satisfied, status };
  }
  return {
    satisfied,
    status,
    summary: cloneSummary(rec.summary),
  };
}

export function waitForStatusOp(
  state: ApprovalStoreState,
  input: WaitApprovalStatusInput,
): Promise<ApprovalWaitOutcome> {
  const { approvalId, targetStatus, signal, deadlineAtMs } = input;

  // Fast-path already-aborted callers before registering observers or listeners.
  if (signal.aborted) {
    const current = state.grants.get(approvalId);
    if (!current || !matchesWaitRequester(current, input)) {
      return Promise.resolve({ satisfied: false, status: "not_found" });
    }
    return Promise.resolve(buildWaitOutcome(current, false, current.status));
  }

  // Subscribe-before-check so no status transition can be missed across `await ensureInit()`.
  let resolveWait!: (outcome: ApprovalWaitOutcome) => void;
  let rejectWait!: (err: unknown) => void;
  let settled = false;
  let cleanedUp = false;
  let expiryInFlight = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const waitPromise = new Promise<ApprovalWaitOutcome>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });

  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    state.internalWaiters.delete(observer);
    signal.removeEventListener("abort", onAbort);
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const finish = (outcome: ApprovalWaitOutcome): void => {
    if (settled) return;
    settled = true;
    cleanup();
    resolveWait(outcome);
  };

  const fail = (err: unknown): void => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectWait(err);
  };

  const handleExpiry = (atMs: number): void => {
    if (settled || expiryInFlight) return;
    expiryInFlight = true;
    void invalidateMatching(
      state,
      (rec) => rec.expiresAtMs <= atMs,
      "expired",
      "expired",
      atMs,
    ).then(
      () => {
        expiryInFlight = false;
        if (settled) return;
        const post = state.grants.get(approvalId);
        if (!post || !matchesWaitRequester(post, input)) {
          finish({ satisfied: false, status: "not_found" });
          return;
        }
        if (isHiddenRecord(post) && post.status === "pending" && targetStatus === "pending") {
          finish(buildWaitOutcome(post, false, post.status));
          return;
        }
        const step = evaluateApprovalWaitTransition(post.status, targetStatus);
        finish(
          buildWaitOutcome(
            post,
            step ? step.satisfied : false,
            step ? step.status : post.status,
          ),
        );
      },
      (err: unknown) => {
        expiryInFlight = false;
        fail(err);
      },
    );
  };

  const scheduleTimer = (): void => {
    if (settled) return;
    const latest = state.grants.get(approvalId);
    if (!latest || !matchesWaitRequester(latest, input)) {
      finish({ satisfied: false, status: "not_found" });
      return;
    }
    const tNow = state.now();
    if (isActiveStatus(latest.status) && latest.expiresAtMs <= tNow) {
      handleExpiry(tNow);
      return;
    }
    const remDeadline = deadlineAtMs - tNow;
    if (remDeadline <= 0) {
      finish(buildWaitOutcome(latest, false, latest.status));
      return;
    }
    const remExpiry = isActiveStatus(latest.status)
      ? latest.expiresAtMs - tNow
      : remDeadline;
    const wakeMs = Math.max(1, Math.min(remDeadline, remExpiry));

    timer = setTimeout(() => {
      timer = undefined;
      if (settled) return;
      const wNow = state.now();
      const cur = state.grants.get(approvalId);
      if (!cur || !matchesWaitRequester(cur, input)) {
        finish({ satisfied: false, status: "not_found" });
        return;
      }
      if (isActiveStatus(cur.status) && cur.expiresAtMs <= wNow) {
        handleExpiry(wNow);
        return;
      }
      if (wNow >= deadlineAtMs) {
        finish(buildWaitOutcome(cur, false, cur.status));
        return;
      }
      // Woke early (e.g., timer jitter before expiresAtMs or deadlineAtMs): reschedule cleanly.
      scheduleTimer();
    }, wakeMs);
  };

  const observer: StatusObserver = (rec) => {
    if (rec.approvalId !== approvalId) return;
    if (!matchesWaitRequester(rec, input)) {
      finish({ satisfied: false, status: "not_found" });
      return;
    }
    if (isActiveStatus(rec.status)) {
      const obsNow = state.now();
      if (rec.expiresAtMs <= obsNow) {
        handleExpiry(obsNow);
        return;
      }
      if (expiryInFlight) {
        return;
      }
    }
    if (isHiddenRecord(rec) && rec.status === "pending" && targetStatus === "pending") {
      return;
    }
    const step = evaluateApprovalWaitTransition(rec.status, targetStatus);
    if (step) {
      finish(buildWaitOutcome(rec, step.satisfied, step.status));
    }
  };

  const onAbort = (): void => {
    const current = state.grants.get(approvalId);
    if (!current || !matchesWaitRequester(current, input)) {
      finish({ satisfied: false, status: "not_found" });
      return;
    }
    finish(buildWaitOutcome(current, false, current.status));
  };

  state.internalWaiters.add(observer);
  signal.addEventListener("abort", onAbort, { once: true });

  void (async () => {
    try {
      await ensureStoreInit(state);
      if (settled) return;

      const current = state.grants.get(approvalId);
      if (!current || !matchesWaitRequester(current, input)) {
        finish({ satisfied: false, status: "not_found" });
        return;
      }

      const nowMs = state.now();
      if (isActiveStatus(current.status) && current.expiresAtMs <= nowMs) {
        handleExpiry(nowMs);
        return;
      }

      const immediate =
        isHiddenRecord(current) && current.status === "pending" && targetStatus === "pending"
          ? null
          : evaluateApprovalWaitTransition(current.status, targetStatus);
      if (immediate) {
        finish(buildWaitOutcome(current, immediate.satisfied, immediate.status));
        return;
      }

      if (signal.aborted) {
        finish(buildWaitOutcome(current, false, current.status));
        return;
      }

      const remainingMs = Math.max(0, deadlineAtMs - nowMs);
      if (remainingMs === 0) {
        finish(buildWaitOutcome(current, false, current.status));
        return;
      }

      scheduleTimer();
    } catch (err) {
      fail(err);
    }
  })();

  return waitPromise;
}
