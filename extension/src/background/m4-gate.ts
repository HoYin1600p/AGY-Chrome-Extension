/**
 * Request-scoped M4 policy & approval gate (`M4GatePort`).
 *
 * Validates a supplied `approvalContinuation` even after policy relaxes to
 * `autonomous`, and emits wire-exact `APPROVAL_PENDING` errors with strictly
 * 3 detail keys (`approvalId`, `operationId`, `expiresAtMs`).
 *
 * Leaf-level module: MUST NOT import `action-executor`, `tab-scheduler`,
 * `target-resolver`, or `debugger-transport`.
 */

import type {
  ApprovalContinuation,
  ApprovalId,
  BrowserSessionId,
  OperationId,
  ProfileId,
  ProtocolError,
} from "../shared/generated/protocol.js";
import { isApprovalPendingError } from "../shared/metadata.js";
import type { RequesterContext } from "./m3-ports.js";
import { APPROVAL_PENDING_INVALID_DETAILS_MESSAGE } from "./m4-constants.js";
import type {
  ApprovalBindingTuple,
  ApprovalStorePort,
  CreateApprovalGrantInput,
  M4GateCheckInput,
  M4GatePort,
  PolicyEnginePort,
} from "./m4-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";

export interface ApprovalPendingTestFixture {
  readonly code: "APPROVAL_PENDING";
  readonly message: string;
  readonly outcome: "not_started";
  readonly retryable: false;
  readonly details: {
    readonly approvalId: ApprovalId;
    readonly operationId: OperationId;
    readonly expiresAtMs: number;
  };
}

export interface CreateM4GateOptions {
  readonly profileId: ProfileId;
  readonly browserSessionId: BrowserSessionId;
  readonly requester: RequesterContext;
  readonly approvalContinuation?: ApprovalContinuation | null;
  readonly policyEngine: PolicyEnginePort;
  readonly approvalStore: ApprovalStorePort;
  readonly ttlMs?: number;
}

/**
 * Constructs a wire-exact `APPROVAL_PENDING` `PolicyError` carrying strictly
 * the 3 required keys: `approvalId`, `operationId`, and `expiresAtMs`.
 */
export function buildApprovalPendingError(
  approvalId: ApprovalId,
  operationId: OperationId,
  expiresAtMs: number,
  message = "Human approval is required before executing this action.",
): PolicyError {
  const err = makeProtocolError(
    "APPROVAL_PENDING",
    message,
    "not_started",
    false,
    {
      approvalId,
      operationId,
      expiresAtMs,
    },
  );
  if (!isApprovalPendingError(err)) {
    return new PolicyError(
      makeProtocolError(
        "INTERNAL_ERROR",
        APPROVAL_PENDING_INVALID_DETAILS_MESSAGE,
        "not_started",
        false,
      ),
    );
  }
  return new PolicyError(err);
}

/**
 * Deterministic wire-exact `APPROVAL_PENDING` JSON test fixture matching the
 * Rust `crates/agy-protocol` `ApprovalPendingDetails` schema.
 */
export function buildApprovalPendingTestFixture(): ApprovalPendingTestFixture {
  return {
    code: "APPROVAL_PENDING",
    message: "Human approval is required before executing this action.",
    outcome: "not_started",
    retryable: false,
    details: {
      approvalId: "appr_0123456789abcdef0123456789abcdef",
      operationId: "op_fedcba9876543210fedcba9876543210",
      expiresAtMs: 1_767_060_120_000,
    },
  };
}

function buildBindingTuple(
  options: CreateM4GateOptions,
  clientSessionId: string,
  input: M4GateCheckInput,
  lazyLabel?: string,
): ApprovalBindingTuple {
  return {
    profileId: options.profileId,
    browserSessionId: options.browserSessionId,
    clientSessionId,
    tabId: input.tabId,
    leaseGeneration: input.leaseGeneration,
    attachmentGeneration: input.attachmentGeneration,
    topDocumentGeneration: input.topDocumentGeneration,
    targetFrameDocumentGeneration: input.targetFrameDocumentGeneration,
    authorityRevision: input.authorityRevision,
    origins: [...input.targetOrigins],
    commandName: input.commandName,
    normalizedParamsHash: input.normalizedParamsHash,
    resolvedTargets: input.resolvedTargets.map((t, idx) => ({
      ...t,
      ...(idx === 0 && lazyLabel !== undefined && t.label === undefined
        ? { label: lazyLabel }
        : {}),
      ancestorFrameDeps: t.ancestorFrameDeps.map((d) => ({ ...d })),
    })),
    policyRev: options.policyEngine.getPolicyRevision(),
  };
}

interface ApprovalStoreWithAuthorityEpoch extends ApprovalStorePort {
  createGrant(
    input: CreateApprovalGrantInput & { readonly createdAuthorityEpoch?: number },
  ): ReturnType<ApprovalStorePort["createGrant"]>;
}

/**
 * Creates a request-scoped `M4GatePort`.
 */
export function createM4Gate(options: CreateM4GateOptions): M4GatePort {
  const continuation =
    options.approvalContinuation !== null && options.approvalContinuation !== undefined
      ? {
          approvalId: options.approvalContinuation.approvalId,
          operationId: options.approvalContinuation.operationId,
        }
      : undefined;

  const requester: RequesterContext = { ...options.requester };

  const missingRequesterError = (): ProtocolError =>
    makeProtocolError(
      "INVALID_PARAMS",
      "Authenticated clientSessionId is required for approval-gated operations.",
      "not_started",
      false,
    );

  return {
    getApprovalContinuation(): ApprovalContinuation | undefined {
      return continuation ? { ...continuation } : undefined;
    },

    getRequester(): RequesterContext {
      return { ...requester };
    },

    async validateContinuationIfPresent(
      binding: ApprovalBindingTuple,
    ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: ProtocolError }> {
      if (!continuation) {
        return { ok: true };
      }
      if (!requester.clientSessionId) {
        return { ok: false, error: missingRequesterError() };
      }
      const consumed = await options.approvalStore.consume({
        continuation,
        binding,
      });
      if (!consumed.ok) {
        return { ok: false, error: consumed.error };
      }
      return { ok: true };
    },

    async checkOrConsume(
      input: M4GateCheckInput,
    ): Promise<
      | { readonly ok: true; readonly approvalConsumed: boolean }
      | { readonly ok: false; readonly error: ProtocolError }
    > {
      // 1. Always enforce hard policy blocks, pause/stop, and upload root requirements first.
      const decision = options.policyEngine.evaluateCommand({
        commandName: input.commandName,
        context: input.context,
        url: input.origin,
        targetOrigins: input.targetOrigins,
        sensitive: input.sensitive,
        textInsertingKey: input.textInsertingKey,
        takeover: input.takeover,
        closeTab: input.closeTab,
      });

      if (decision.outcome === "deny") {
        return { ok: false, error: decision.error };
      }

      // 2. Always validate a SUPPLIED approvalContinuation even if policy relaxed to `autonomous`.
      if (continuation) {
        if (!requester.clientSessionId) {
          return { ok: false, error: missingRequesterError() };
        }
        const lazyLabel = input.resolveLazyHumanLabel
          ? await input.resolveLazyHumanLabel()
          : undefined;
        const binding = buildBindingTuple(options, requester.clientSessionId, input, lazyLabel);
        const consumed = await options.approvalStore.consume({
          continuation,
          binding,
        });
        if (!consumed.ok) {
          return { ok: false, error: consumed.error };
        }
        return { ok: true, approvalConsumed: true };
      }

      // 3. No continuation supplied: allow if policy allows.
      if (decision.outcome === "allow") {
        return { ok: true, approvalConsumed: false };
      }

      // 4. Policy requires approval: create single-use grant and emit wire-exact APPROVAL_PENDING.
      if (!requester.clientSessionId) {
        return { ok: false, error: missingRequesterError() };
      }
      const lazyLabel = input.resolveLazyHumanLabel
        ? await input.resolveLazyHumanLabel()
        : undefined;
      const binding = buildBindingTuple(options, requester.clientSessionId, input, lazyLabel);
      const approvalStoreWithEpoch: ApprovalStoreWithAuthorityEpoch = options.approvalStore;
      const grant = await approvalStoreWithEpoch.createGrant({
        context: input.context,
        binding,
        humanDetails: input.humanDetails,
        redactedSummary: input.redactedSummary,
        ttlMs: options.ttlMs,
        createdAuthorityEpoch: options.policyEngine.getGlobalAuthorityEpoch(),
      });

      const pendingErr = buildApprovalPendingError(
        grant.approvalId,
        grant.operationId,
        grant.expiresAtMs,
        decision.reason,
      );
      return { ok: false, error: pendingErr.protocolError };
    },
  };
}
