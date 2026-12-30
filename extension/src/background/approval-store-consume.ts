import type { ApprovalId, ProtocolError } from "../shared/generated/protocol.js";
import type { ConsumeApprovalGrantInput } from "./m4-ports.js";
import { makeProtocolError } from "./min-policy.js";
import { bindingsMatch } from "./approval-store-matching.js";
import {
  isActiveStatus,
  isHiddenRecord,
  isSupersededByLiveAuthorityEpoch,
} from "./approval-store-records.js";
import { ensureStoreInit, rescheduleAlarm, runInTx } from "./approval-store-storage.js";
import {
  invalidateRecordFailClosedLocked,
  transitionLocked,
} from "./approval-store-transitions.js";
import type { ApprovalStoreState, StoredApprovalRecord } from "./approval-store-types.js";

function mapNonApprovedStatusError(current: StoredApprovalRecord): ProtocolError | null {
  switch (current.status) {
    case "pending":
      return makeProtocolError(
        "APPROVAL_PENDING",
        "Approval grant is still pending human review.",
        "not_started",
        false,
        {
          approvalId: current.approvalId,
          operationId: current.operationId,
          expiresAtMs: current.expiresAtMs,
        },
      );
    case "rejected":
      return makeProtocolError(
        "APPROVAL_REJECTED",
        "Approval grant was rejected by the user.",
        "not_started",
        false,
      );
    case "expired":
      return makeProtocolError(
        "APPROVAL_EXPIRED",
        "Approval grant has expired.",
        "not_started",
        false,
      );
    case "consumed":
      return makeProtocolError(
        "APPROVAL_INVALIDATED",
        "Approval grant has already been consumed.",
        "not_started",
        false,
      );
    case "invalidated":
      return makeProtocolError(
        "APPROVAL_INVALIDATED",
        "Approval grant is no longer valid.",
        "not_started",
        false,
      );
    case "approved":
      return null;
  }
}

export async function consumeGrantOp(
  state: ApprovalStoreState,
  input: ConsumeApprovalGrantInput,
): Promise<
  | { readonly ok: true; readonly approvalId: ApprovalId }
  | { readonly ok: false; readonly error: ProtocolError }
> {
  await ensureStoreInit(state);
  return runInTx(state, async () => {
    const { continuation, binding } = input;
    const current = state.grants.get(continuation.approvalId);
    if (!current) {
      return {
        ok: false,
        error: makeProtocolError(
          "APPROVAL_INVALIDATED",
          "Approval grant was not found or has already expired.",
          "not_started",
          false,
        ),
      };
    }

    // Authenticate requester identity & operationId BEFORE any status transition
    // so cross-client probing cannot mutate or invalidate another client's grant.
    if (
      current.operationId !== continuation.operationId ||
      current.binding.clientSessionId !== binding.clientSessionId ||
      current.binding.profileId !== binding.profileId ||
      current.binding.browserSessionId !== binding.browserSessionId ||
      current.binding.tabId !== binding.tabId
    ) {
      return {
        ok: false,
        error: makeProtocolError(
          "APPROVAL_INVALIDATED",
          "Approval continuation does not match requester identity or operationId.",
          "not_started",
          false,
        ),
      };
    }

    if (isHiddenRecord(current)) {
      return {
        ok: false,
        error: makeProtocolError(
          "APPROVAL_INVALIDATED",
          "Approval grant is no longer valid.",
          "not_started",
          false,
        ),
      };
    }

    const nowMs = state.now();
    if (
      isActiveStatus(current.status) &&
      isSupersededByLiveAuthorityEpoch(current, state.getCurrentAuthorityEpoch)
    ) {
      await invalidateRecordFailClosedLocked(
        state,
        current.approvalId,
        nowMs,
        "superseded_authority_epoch",
      );
      return {
        ok: false,
        error: makeProtocolError(
          "APPROVAL_INVALIDATED",
          "Approval grant was superseded by a global authority change.",
          "not_started",
          false,
        ),
      };
    }

    if (isActiveStatus(current.status) && current.expiresAtMs <= nowMs) {
      await transitionLocked(state, current.approvalId, "expired", nowMs, "expired");
      await rescheduleAlarm(state);
      return {
        ok: false,
        error: makeProtocolError(
          "APPROVAL_EXPIRED",
          "Approval grant has expired.",
          "not_started",
          false,
        ),
      };
    }

    const statusError = mapNonApprovedStatusError(current);
    if (statusError) {
      return { ok: false, error: statusError };
    }

    if (!bindingsMatch(current.binding, binding)) {
      await transitionLocked(
        state,
        current.approvalId,
        "invalidated",
        nowMs,
        "binding_mismatch",
      );
      await rescheduleAlarm(state);
      return {
        ok: false,
        error: makeProtocolError(
          "APPROVAL_INVALIDATED",
          "Approval grant binding no longer matches the current request context.",
          "not_started",
          false,
        ),
      };
    }

    // Atomic persist-before-commit `approved -> consumed`.
    // Any storage failure throws without consuming the grant in memory.
    await transitionLocked(state, current.approvalId, "consumed", nowMs);
    await rescheduleAlarm(state);

    return { ok: true, approvalId: current.approvalId };
  });
}
