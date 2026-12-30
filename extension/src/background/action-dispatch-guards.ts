import { MAX_SAFE_INT } from "../shared/generated/limits.js";
import type { ErrorCode, ProtocolError } from "../shared/generated/protocol.js";
import {
  type ActionDispatchDeps,
  type ActionRunResult,
  type CachedTabMeta,
  HeldInputTracker,
  SAFE_TOKEN_ID_PATTERN,
  buildRequesterContext,
  readTabMetadataSafe,
} from "./action-dispatch-types.js";
import type {
  ActionProgress,
  ActionTargetResolverPort,
  CompletionWitnessKind,
  OperationContext,
  RequestEnvelope,
  RequesterContext,
  ValidatedRecipient,
} from "./m3-ports.js";
import type { M4GatePort } from "./m4-ports.js";
import { type LeaseRecord, type MinPolicy, PolicyError, makeProtocolError } from "./min-policy.js";

export function extractDialogActiveInfo(
  err: unknown,
): { isDialog: boolean; dialogGeneration?: string } {
  let protocolErr: ProtocolError | undefined;
  if (err instanceof PolicyError) {
    protocolErr = err.protocolError;
  } else if (
    typeof err === "object" &&
    err !== null &&
    "protocolError" in err &&
    typeof (err as { protocolError?: unknown }).protocolError === "object"
  ) {
    protocolErr = (err as { protocolError: ProtocolError }).protocolError;
  }
  if (!protocolErr) {
    return { isDialog: false };
  }
  const details =
    typeof protocolErr.details === "object" && protocolErr.details !== null
      ? (protocolErr.details as Record<string, unknown>)
      : undefined;
  if (details?.reason === "dialog_active") {
    return {
      isDialog: true,
      dialogGeneration:
        typeof details.dialogGeneration === "string" ? details.dialogGeneration : undefined,
    };
  }
  return { isDialog: false };
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function extractRawErrorInfo(err: unknown): {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details: Record<string, unknown>;
} {
  if (err instanceof PolicyError) {
    const pe = err.protocolError;
    const details =
      typeof pe.details === "object" && pe.details !== null && !Array.isArray(pe.details)
        ? { ...(pe.details as Record<string, unknown>) }
        : {};
    return {
      code: pe.code,
      message: pe.message,
      retryable: pe.retryable,
      details,
    };
  }
  if (
    typeof err === "object" &&
    err !== null &&
    "protocolError" in err &&
    typeof (err as { protocolError?: unknown }).protocolError === "object" &&
    (err as { protocolError: unknown }).protocolError !== null
  ) {
    const pe = (err as { protocolError: ProtocolError }).protocolError;
    const details =
      typeof pe.details === "object" && pe.details !== null && !Array.isArray(pe.details)
        ? { ...(pe.details as Record<string, unknown>) }
        : {};
    return {
      code: pe.code,
      message: pe.message,
      retryable: pe.retryable,
      details,
    };
  }
  if (isAbortError(err)) {
    const msg = err instanceof Error ? err.message : "Operation aborted.";
    if (/timeout|timed out|deadline/i.test(msg)) {
      return {
        code: "TIMEOUT",
        message: msg,
        retryable: false,
        details: {},
      };
    }
    return {
      code: "CANCELLED",
      message: msg,
      retryable: false,
      details: {},
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/timeout|timed out|deadline/i.test(msg)) {
    return {
      code: "TIMEOUT",
      message: msg,
      retryable: false,
      details: {},
    };
  }
  return {
    code: "CDP_COMMAND_FAILED",
    message: msg,
    retryable: false,
    details: {},
  };
}

function isValidApprovalPendingDetails(details: unknown): boolean {
  if (typeof details !== "object" || details === null || Array.isArray(details)) {
    return false;
  }
  const keys = Object.keys(details);
  if (keys.length !== 3) {
    return false;
  }
  const record = details as Record<string, unknown>;
  const { approvalId, operationId, expiresAtMs } = record;
  return (
    typeof approvalId === "string" &&
    SAFE_TOKEN_ID_PATTERN.test(approvalId) &&
    typeof operationId === "string" &&
    SAFE_TOKEN_ID_PATTERN.test(operationId) &&
    typeof expiresAtMs === "number" &&
    Number.isInteger(expiresAtMs) &&
    expiresAtMs >= 0 &&
    expiresAtMs <= MAX_SAFE_INT
  );
}

/**
 * Centralized progress-aware outcome mapper for all mutating action commands.
 *
 * Rules:
 * - Validated `APPROVAL_PENDING` `PolicyError` instances (when
 *   `mutatingDispatched === false`) are returned verbatim with their exact
 *   3-key `details` (`approvalId`, `operationId`, `expiresAtMs`).
 * - Post-confirmation failure (`confirmed` or `phase === "confirmed" | "completed"`):
 *   `outcome: "completed"`, `retryable: false`.
 * - Post-dispatch failure (`decisiveDispatched` or `mutatingDispatched`):
 *   `outcome: "unknown"`, `retryable: false`, preserving meaningful error code + progress.
 * - Pre-dispatch failure (including positioning scroll and `ELEMENT_OCCLUDED`):
 *   `outcome: "not_started"`, preserving original error code and `retryable` flag.
 */
export function mapActionError(err: unknown, progress: ActionProgress): PolicyError {
  if (err instanceof PolicyError && err.protocolError.code === "APPROVAL_PENDING") {
    if (progress.mutatingDispatched) {
      progress.lastErrorCode = "INTERNAL_ERROR";
      return new PolicyError(
        makeProtocolError(
          "INTERNAL_ERROR",
          "Cannot emit APPROVAL_PENDING after mutating dispatch has begun.",
          "unknown",
          false,
          {
            phase: progress.phase,
            mutatingDispatched: progress.mutatingDispatched,
            decisiveDispatched: progress.decisiveDispatched,
            stepsCompleted: progress.stepsCompleted,
          },
        ),
      );
    }
    if (
      err.protocolError.outcome !== "not_started" ||
      err.protocolError.retryable !== false ||
      !isValidApprovalPendingDetails(err.protocolError.details)
    ) {
      progress.lastErrorCode = "INTERNAL_ERROR";
      return new PolicyError(
        makeProtocolError(
          "INTERNAL_ERROR",
          "APPROVAL_PENDING error must include exactly approvalId, operationId, and expiresAtMs.",
          "not_started",
          false,
        ),
      );
    }
    progress.lastErrorCode = "APPROVAL_PENDING";
    return err;
  }

  const info = extractRawErrorInfo(err);
  const details: Record<string, unknown> = {
    ...info.details,
    phase: progress.phase,
    mutatingDispatched: progress.mutatingDispatched,
    decisiveDispatched: progress.decisiveDispatched,
    stepsCompleted: progress.stepsCompleted,
  };
  if (progress.charsTyped !== undefined) {
    details.charsTyped = progress.charsTyped;
  }
  if (progress.fieldsCompleted !== undefined) {
    details.fieldsCompleted = progress.fieldsCompleted;
  }
  if (progress.interruptedByDialog !== undefined) {
    details.dialogGeneration = progress.interruptedByDialog.dialogGeneration;
  }

  progress.lastErrorCode = info.code;

  if (
    progress.confirmed ||
    progress.phase === "confirmed" ||
    progress.phase === "completed"
  ) {
    return new PolicyError(
      makeProtocolError(info.code, info.message, "completed", false, details),
    );
  }

  if (progress.decisiveDispatched || progress.mutatingDispatched) {
    return new PolicyError(
      makeProtocolError(info.code, info.message, "unknown", false, details),
    );
  }

  return new PolicyError(
    makeProtocolError(info.code, info.message, "not_started", info.retryable, details),
  );
}

/**
 * Acquires a pointer-events-only overlay suppression token for click/drag/hit-test
 * paths and binds deferred cleanup via `ctx.registerCleanup` so a dialog or
 * abort never strands the HUD pill inert.
 */
export async function acquireActionOverlaySuppression(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  cleanupKey: string,
): Promise<() => void> {
  if (!deps.overlaySuppressor) {
    return () => undefined;
  }
  const releaseRaw = await deps.overlaySuppressor.acquire(ctx.tabId, { hidePixels: false });
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    ctx.unregisterCleanup(cleanupKey);
    releaseRaw();
  };
  ctx.registerCleanup(cleanupKey, async () => {
    if (released) return;
    released = true;
    releaseRaw();
  });
  return release;
}

export function assertTabUrlAllowed(
  policy: MinPolicy,
  url: string | undefined,
): void {
  if (!url) {
    return;
  }
  const check = policy.checkUrlAllowed(url);
  if (!check.ok) {
    throw new PolicyError(check.error);
  }
}

export interface FrameDependencyLike {
  readonly frameId: string;
  readonly sessionId: string | null;
  readonly sessionIncarnation: number | null;
  readonly childDocRevision: number;
}

export function assertFrameDependency(
  targetResolver: ActionTargetResolverPort,
  tabId: number,
  dep: FrameDependencyLike,
  label: string,
  outcome: "not_started" | "unknown",
  retryable: boolean,
): void {
  const frame = targetResolver.getFrameEntry(tabId, dep.frameId);
  if (!frame) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `${label} "${dep.frameId}" is no longer present in the frame tree.`,
        outcome,
        retryable,
      ),
    );
  }
  if (frame.blockedCode === "OWN_ORIGIN_BLOCKED") {
    throw new PolicyError(
      makeProtocolError(
        "OWN_ORIGIN_BLOCKED",
        `${label} "${dep.frameId}" is blocked by own-origin policy.`,
        outcome,
        false,
      ),
    );
  }
  if (frame.hasProtectedEvidence === true) {
    throw new PolicyError(
      makeProtocolError(
        "PROTECTED_ORIGIN",
        `${label} "${dep.frameId}" is blocked by origin policy.`,
        outcome,
        false,
      ),
    );
  }
  if (frame.provisional === true || frame.identityDegraded === true) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `${label} "${dep.frameId}" identity changed or degraded before input dispatch.`,
        outcome,
        retryable,
      ),
    );
  }
  if (!frame.allowed) {
    throw new PolicyError(
      makeProtocolError(
        frame.blockedCode ?? "PROTECTED_ORIGIN",
        `${label} "${dep.frameId}" is blocked by origin policy.`,
        outcome,
        false,
      ),
    );
  }
  if (
    frame.sessionId !== dep.sessionId ||
    frame.sessionIncarnation !== dep.sessionIncarnation
  ) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `${label} "${dep.frameId}" session changed before input dispatch.`,
        outcome,
        retryable,
      ),
    );
  }
  if (
    dep.sessionId !== null &&
    targetResolver.getSessionIncarnation(tabId, dep.sessionId) !== dep.sessionIncarnation
  ) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `${label} session "${dep.sessionId}" incarnation changed before input dispatch.`,
        outcome,
        retryable,
      ),
    );
  }
  if (targetResolver.getChildDocRevision(tabId, dep.frameId) !== dep.childDocRevision) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `${label} "${dep.frameId}" child document revision changed before input dispatch.`,
        outcome,
        retryable,
      ),
    );
  }
}

/**
 * Synchronous pre-dispatch fence verifying attachment generation, document
 * generation, frame topology/provisional/degraded flags, session incarnations,
 * child doc revisions, all ancestor frame deps, and origin policy.
 *
 * Classifies missing/provisional/degraded/drifted frames as `STALE_ELEMENT_REF`
 * (`retryable: outcome === "not_started"`) before falling back to
 * `OWN_ORIGIN_BLOCKED` / `PROTECTED_ORIGIN` (`retryable: false`).
 */
export function assertRecipientIdentityAndPolicy(
  targetResolver: ActionTargetResolverPort,
  ctx: OperationContext,
  recipient: ValidatedRecipient,
): void {
  const outcome = ctx.progress.mutatingDispatched ? "unknown" : "not_started";
  const retryable = outcome === "not_started";

  ctx.assertActive();

  if (ctx.getAttachmentGeneration() !== recipient.attachmentGeneration) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Attachment generation changed before dispatching input to frame "${recipient.frameId}".`,
        outcome,
        retryable,
      ),
    );
  }

  ctx.assertDocumentGeneration?.(recipient.documentGeneration);

  assertFrameDependency(targetResolver, ctx.tabId, recipient, "Frame", outcome, retryable);
  for (const anc of recipient.ancestorFrameDeps) {
    assertFrameDependency(targetResolver, ctx.tabId, anc, "Ancestor frame", outcome, retryable);
  }

  if (!targetResolver.isFrameAndAncestorsAllowedById(ctx.tabId, recipient.frameId)) {
    throw new PolicyError(
      makeProtocolError(
        "PROTECTED_ORIGIN",
        `Frame "${recipient.frameId}" or one of its ancestors is no longer allowed by policy.`,
        outcome,
        false,
      ),
    );
  }
}

export async function executeActionInNormalLane<T>(
  deps: ActionDispatchDeps,
  env: RequestEnvelope,
  tabId: number,
  lease: LeaseRecord,
  deadlineAtMs: number,
  signal: AbortSignal,
  witnessKind: CompletionWitnessKind,
  runner: (
    ctx: OperationContext,
    helpers: {
      heldInputs: HeldInputTracker;
      requester: RequesterContext;
      cachedMeta: CachedTabMeta;
      attachmentGeneration: string;
      m4Gate?: M4GatePort;
      authorityRevision: number;
    },
  ) => Promise<ActionRunResult<T>>,
): Promise<ActionRunResult<T>> {
  if (deps.isPaused?.()) {
    throw new PolicyError(
      makeProtocolError(
        "PAUSED_BY_USER",
        "Browser automation is paused by the user.",
        "not_started",
        false,
      ),
    );
  }

  const cachedMeta = await readTabMetadataSafe(deps.tabsApi, tabId, { url: "", title: "" });
  assertTabUrlAllowed(deps.policy, cachedMeta.url);

  const requester = buildRequesterContext(env);
  const heldInputs = new HeldInputTracker(deps.scheduler, deps.dialogCoordinator);
  const m4Gate = deps.getM4GateForEnv?.(env) ?? deps.m4Gate;
  const authorityRevision = deps.getTabAuthorityRevision?.(tabId) ?? 0;

  return deps.scheduler.runNormalLane(tabId, lease, deadlineAtMs, signal, async (ctx) => {
    ctx.progress.witnessKind = witnessKind;
    try {
      if (
        typeof deps.policy.isLeaseCurrent === "function" &&
        !deps.policy.isLeaseCurrent({
          tabId,
          session: lease.session,
          connectionId: lease.ownerConnectionId,
          leaseGeneration: lease.leaseGeneration,
        })
      ) {
        throw new PolicyError(
          makeProtocolError(
            "TAB_LEASE_CONFLICT",
            `Control lease for tab ${tabId} is no longer active.`,
            "not_started",
            false,
          ),
        );
      }

      const prepared = await deps.attachmentCoordinator.ensureFullyPrepared(
        tabId,
        lease,
        ctx.scopedCdp,
        ctx.signal,
      );
      ctx.assertActive();

      const result = await runner(ctx, {
        heldInputs,
        requester,
        cachedMeta,
        attachmentGeneration: prepared.attachmentGeneration,
        m4Gate,
        authorityRevision,
      });

      ctx.progress.phase = "completed";
      return result;
    } catch (err) {
      throw mapActionError(err, ctx.progress);
    }
  });
}
