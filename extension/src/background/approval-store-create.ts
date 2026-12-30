import type {
  ApprovalId,
  ApprovalSummary,
  OperationId,
} from "../shared/generated/protocol.js";
import { APPROVAL_SUMMARY_MAX_CHARS, MAX_PENDING_APPROVALS } from "./m4-constants.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import {
  buildMaskedHumanDetails,
  cloneBinding,
  cloneSummary,
  isActiveStatus,
  isHiddenRecord,
  isValidAuthorityEpoch,
  truncateChars,
} from "./approval-store-records.js";
import {
  cloneGrantsMap,
  commitGrantsMap,
  ensureStoreInit,
  notifyObservers,
  persistSnapshot,
  rescheduleAlarm,
  runInTx,
  trimTerminalGrants,
} from "./approval-store-storage.js";
import type {
  ApprovalStoreState,
  CreateApprovalGrantInputWithOptions,
  StoredApprovalRecord,
} from "./approval-store-types.js";

export async function createGrantOp(
  state: ApprovalStoreState,
  input: CreateApprovalGrantInputWithOptions,
): Promise<{
  readonly approvalId: ApprovalId;
  readonly operationId: OperationId;
  readonly expiresAtMs: number;
  readonly summary: ApprovalSummary;
}> {
  await ensureStoreInit(state);
  return runInTx(state, async () => {
    const nowMs = state.now();
    const next = cloneGrantsMap(state);

    // Prune expired active grants before checking the active pending cap.
    const expiredRecords: StoredApprovalRecord[] = [];
    for (const rec of next.values()) {
      if (isActiveStatus(rec.status) && rec.expiresAtMs <= nowMs) {
        rec.status = "expired";
        rec.summary.status = "expired";
        rec.updatedAtMs = nowMs;
        rec.statusReason = "expired";
        expiredRecords.push(rec);
      }
    }

    let activePendingCount = 0;
    for (const rec of next.values()) {
      if (rec.status === "pending") {
        activePendingCount += 1;
      }
    }
    if (activePendingCount >= MAX_PENDING_APPROVALS) {
      if (expiredRecords.length > 0) {
        trimTerminalGrants(state, next, nowMs);
        await persistSnapshot(state, next);
        commitGrantsMap(state, next, true);
        for (const rec of expiredRecords) {
          notifyObservers(state, rec);
        }
        await rescheduleAlarm(state);
      }
      throw new PolicyError(
        makeProtocolError(
          "ACTION_DENIED_BY_POLICY",
          `Cannot create approval grant: maximum of ${MAX_PENDING_APPROVALS} active pending approvals reached.`,
          "not_started",
          false,
        ),
      );
    }

    const ttlMs =
      input.ttlMs !== undefined && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? Math.floor(input.ttlMs)
        : state.defaultTtlMs;
    const expiresAtMs = nowMs + ttlMs;
    const approvalId = `appr_${state.randomHex(16)}`;
    const operationId = `op_${state.randomHex(16)}`;

    const redactedOrigin =
      input.humanDetails.origin === "opaque"
        ? "opaque"
        : state.redactor.redactUrl(input.humanDetails.origin);
    const redactedSummary = truncateChars(
      state.redactor.redactText(input.redactedSummary),
      APPROVAL_SUMMARY_MAX_CHARS,
    );

    const summary: ApprovalSummary = {
      approvalId,
      operationId,
      commandName: input.binding.commandName,
      tabId: input.binding.tabId,
      origin: redactedOrigin,
      status: "pending",
      summary: redactedSummary,
      expiresAtMs,
    };

    const humanDetails = buildMaskedHumanDetails(
      input.humanDetails,
      approvalId,
      operationId,
      expiresAtMs,
      state.redactor,
    );

    const record: StoredApprovalRecord = {
      approvalId,
      operationId,
      status: "pending",
      binding: cloneBinding(input.binding),
      humanDetails,
      summary,
      createdAtMs: nowMs,
      expiresAtMs,
      updatedAtMs: nowMs,
      ...(input.exemptFromTopFrameNavigation ? { exemptFromTopFrameNavigation: true } : {}),
      ...(input.unpublished === true ? { unpublished: true as const } : {}),
      ...(isValidAuthorityEpoch(input.createdAuthorityEpoch)
        ? { createdAuthorityEpoch: input.createdAuthorityEpoch }
        : {}),
    };

    trimTerminalGrants(state, next, nowMs);
    next.set(approvalId, record);

    // Persist BEFORE mutating in-memory map.
    await persistSnapshot(state, next);

    commitGrantsMap(state, next, true);
    for (const rec of expiredRecords) {
      notifyObservers(state, rec);
    }
    if (!isHiddenRecord(record)) {
      notifyObservers(state, record);
    }
    await rescheduleAlarm(state);

    return {
      approvalId,
      operationId,
      expiresAtMs,
      summary: cloneSummary(summary),
    };
  });
}
