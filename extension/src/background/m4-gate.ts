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
  policyRev: number,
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
      ...(idx === 0 && lazyLabel !== undefined ? { label: lazyLabel } : {}),
      ancestorFrameDeps: t.ancestorFrameDeps.map((d) => ({ ...d })),
    })),
    policyRev,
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
      | {
          readonly ok: true;
          readonly approvalConsumed: boolean;
          readonly resolvedLazyLabel?: string;
        }
      | { readonly ok: false; readonly error: ProtocolError }
    > {
      // Fail closed if single-target-only resolveLazyHumanLabel is misapplied.
      if (input.resolveLazyHumanLabel && input.resolvedTargets.length !== 1) {
        return {
          ok: false,
          error: makeProtocolError(
            "INTERNAL_ERROR",
            "resolveLazyHumanLabel requires exactly one resolved target.",
            "not_started",
            false,
          ),
        };
      }

      const evaluatePolicy = () =>
        options.policyEngine.evaluateCommand({
          commandName: input.commandName,
          context: input.context,
          url: input.origin,
          targetOrigins: input.targetOrigins,
          sensitive: input.sensitive,
          textInsertingKey: input.textInsertingKey,
          takeover: input.takeover,
          closeTab: input.closeTab,
        });

      const authorityChangedError = (isGrantCreation: boolean): ProtocolError =>
        options.policyEngine.isPaused()
          ? makeProtocolError(
              "PAUSED_BY_USER",
              options.policyEngine.isEmergencyStopLatched()
                ? "Browser automation is stopped by emergency stop."
                : "Browser automation is paused by the user.",
              "not_started",
              false,
            )
          : makeProtocolError(
              "APPROVAL_INVALIDATED",
              "Global authority state changed while resolving approval details.",
              "not_started",
              isGrantCreation,
            );

      const resolveWithFences = async (
        isGrantCreation: boolean,
      ): Promise<
        | {
            readonly kind: "proceed";
            readonly lazyLabel: string | undefined;
            readonly capturedPolicyRev: number;
            readonly capturedAuthorityEpoch: number;
            readonly pendingReason?: string;
          }
        | { readonly kind: "allow"; readonly lazyLabel: string | undefined }
        | { readonly kind: "deny"; readonly error: ProtocolError }
      > => {
        const capturedPolicyRev = options.policyEngine.getPolicyRevision();
        const capturedAuthorityEpoch = options.policyEngine.getGlobalAuthorityEpoch();
        if (!input.resolveLazyHumanLabel) {
          return {
            kind: "proceed",
            lazyLabel: undefined,
            capturedPolicyRev,
            capturedAuthorityEpoch,
          };
        }
        const lazyLabel = await input.resolveLazyHumanLabel();
        if (options.policyEngine.getGlobalAuthorityEpoch() !== capturedAuthorityEpoch) {
          return { kind: "deny", error: authorityChangedError(isGrantCreation) };
        }
        const postDecision = evaluatePolicy();
        if (postDecision.outcome === "deny") {
          return { kind: "deny", error: postDecision.error };
        }
        if (isGrantCreation && postDecision.outcome === "allow") {
          return { kind: "allow", lazyLabel };
        }
        if (options.policyEngine.getPolicyRevision() !== capturedPolicyRev) {
          return {
            kind: "deny",
            error: makeProtocolError(
              "APPROVAL_INVALIDATED",
              "Policy revision changed while resolving approval details.",
              "not_started",
              isGrantCreation,
            ),
          };
        }
        return {
          kind: "proceed",
          lazyLabel,
          capturedPolicyRev,
          capturedAuthorityEpoch,
          ...(postDecision.outcome === "require_approval"
            ? { pendingReason: postDecision.reason }
            : {}),
        };
      };

      // 1. Always enforce hard policy blocks, pause/stop, and upload root requirements first.
      const decision = evaluatePolicy();

      if (decision.outcome === "deny") {
        return { ok: false, error: decision.error };
      }

      // 2. Always validate a SUPPLIED approvalContinuation even if policy relaxed to `autonomous`.
      if (continuation) {
        if (!requester.clientSessionId) {
          return { ok: false, error: missingRequesterError() };
        }
        const resolved = await resolveWithFences(false);
        if (resolved.kind === "deny") {
          return { ok: false, error: resolved.error };
        }
        if (resolved.kind === "allow") {
          return {
            ok: false,
            error: makeProtocolError(
              "INTERNAL_ERROR",
              "Unexpected allow result while validating an approval continuation.",
              "not_started",
              false,
            ),
          };
        }
        const binding = buildBindingTuple(
          options,
          requester.clientSessionId,
          input,
          resolved.capturedPolicyRev,
          resolved.lazyLabel,
        );
        const consumed = await options.approvalStore.consume({
          continuation,
          binding,
        });
        if (!consumed.ok) {
          return { ok: false, error: consumed.error };
        }
        return {
          ok: true,
          approvalConsumed: true,
          ...(resolved.lazyLabel !== undefined
            ? { resolvedLazyLabel: resolved.lazyLabel }
            : {}),
        };
      }

      // 3. No continuation supplied: allow if policy allows.
      if (decision.outcome === "allow") {
        return { ok: true, approvalConsumed: false };
      }

      // 4. Policy requires approval: create single-use grant and emit wire-exact APPROVAL_PENDING.
      if (!requester.clientSessionId) {
        return { ok: false, error: missingRequesterError() };
      }
      const resolved = await resolveWithFences(true);
      if (resolved.kind === "deny") {
        return { ok: false, error: resolved.error };
      }
      if (resolved.kind === "allow") {
        return {
          ok: true,
          approvalConsumed: false,
          ...(resolved.lazyLabel !== undefined
            ? { resolvedLazyLabel: resolved.lazyLabel }
            : {}),
        };
      }
      const effectiveLabel = resolved.lazyLabel ?? input.resolvedTargets[0]?.label;
      const detailsPayload = input.buildHumanDetails
        ? input.buildHumanDetails(effectiveLabel)
        : { humanDetails: input.humanDetails, redactedSummary: input.redactedSummary };
      const binding = buildBindingTuple(
        options,
        requester.clientSessionId,
        input,
        resolved.capturedPolicyRev,
        resolved.lazyLabel,
      );
      const approvalStoreWithEpoch: ApprovalStoreWithAuthorityEpoch = options.approvalStore;
      const grant = await approvalStoreWithEpoch.createGrant({
        context: input.context,
        binding,
        humanDetails: detailsPayload.humanDetails,
        redactedSummary: detailsPayload.redactedSummary,
        ttlMs: options.ttlMs,
        createdAuthorityEpoch: resolved.capturedAuthorityEpoch,
      });

      const pendingErr = buildApprovalPendingError(
        grant.approvalId,
        grant.operationId,
        grant.expiresAtMs,
        resolved.pendingReason ?? decision.reason,
      );
      return { ok: false, error: pendingErr.protocolError };
    },
  };
}
