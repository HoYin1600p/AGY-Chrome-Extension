import {
  DEFAULT_COMMAND_DEADLINE_MS,
  MAX_NATIVE_TO_EXT_BYTES,
  MAX_SAFE_INT,
} from "../shared/generated/limits.js";
import type {
  ActionDelta,
  ApprovalStatus,
  ClickInput,
  CommandName,
  DialogInfo,
  DocumentGeneration,
  DownloadState,
  ElementRef,
  ErrorCode,
  FillFormInput,
  MouseButton,
  PointerInput,
  PressKeyInput,
  ProtocolError,
  RefTarget,
  ScrollInput,
  TabRuntimeState,
  TypeInput,
  WaitInput,
} from "../shared/generated/protocol.js";
import { type ActionDeltaRedactor, buildActionDelta } from "./action-delta.js";
import {
  type CdpKeyEventParams,
  normalizeModifiers,
  resolveKeyDefinition,
} from "./key-definitions.js";
import type {
  ActionProgress,
  ActionTargetPort,
  ActionTargetResolverPort,
  AttachmentCoordinatorPort,
  CleanupDispatchContext,
  CompletionWitnessKind,
  DialogCoordinatorPort,
  LifecycleTrackerPort,
  OperationCleanupFn,
  OperationContext,
  RequestEnvelope,
  RequesterContext,
  TabSchedulerPort,
  ValidatedRecipient,
} from "./m3-ports.js";
import type {
  ApprovalHumanDetails,
  M4GatePort,
  ResolvedTargetBinding,
} from "./m4-ports.js";
import { type LeaseRecord, type MinPolicy, PolicyError, makeProtocolError } from "./min-policy.js";
import { computeNormalizedParamsHash } from "./policy-engine.js";
import { isSensitiveInputAttrs } from "./sensitive-input.js";
import type { TabsApiLike } from "./tab-handlers.js";
import type { OverlaySuppressor } from "./target-resolver.js";

export const MIN_CLICK_COUNT = 1;
export const MAX_CLICK_COUNT = 3;
export const MIN_DELAY_MS = 0;
export const MAX_DELAY_MS = 2000;
export const MAX_TYPING_TEXT_BYTES = MAX_NATIVE_TO_EXT_BYTES;
export const MAX_KEY_BYTES = 128;
export const MIN_FORM_FIELDS = 1;
export const MAX_FORM_FIELDS = 64;
export const MIN_POINTER_STEPS = 1;
export const MAX_POINTER_STEPS = 50;
export const MIN_WAIT_TIMEOUT_MS = 1;
export const MAX_WAIT_TIMEOUT_MS = 300_000;
export const DEFAULT_WAIT_TIMEOUT_MS = DEFAULT_COMMAND_DEADLINE_MS;
export const DEADLINE_RESERVE_MS = 1500;

const CANONICAL_U64_PATTERN = /^(?:0|[1-9][0-9]{0,19})$/;
const U64_MAX = 18446744073709551615n;
const ELEMENT_REF_PATTERN = /^@e[1-9][0-9]*$/;

const VALID_BUTTONS = new Set<MouseButton>(["left", "middle", "right"]);
const VALID_FORM_KINDS = new Set(["text", "select", "checkbox", "radio"]);
const VALID_POINTER_ACTIONS = new Set(["hover", "move", "drag"]);
const VALID_SCROLL_BEHAVIORS = new Set(["auto", "smooth", "instant"]);
const VALID_LOAD_STATES = new Set(["commit", "dom_content_loaded", "load", "network_idle"]);
const VALID_ELEMENT_WAIT_STATES = new Set(["visible", "hidden", "attached", "detached", "enabled"]);
const VALID_DOWNLOAD_STATES = new Set<DownloadState>(["in_progress", "complete", "interrupted"]);
const VALID_APPROVAL_STATUSES = new Set<ApprovalStatus>([
  "pending",
  "approved",
  "rejected",
  "consumed",
  "expired",
  "invalidated",
]);
const SAFE_TOKEN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const UTF8_ENCODER = new TextEncoder();

export interface ActionDispatchDeps {
  readonly policy: MinPolicy;
  readonly tabsApi?: TabsApiLike;
  readonly targetResolver: ActionTargetResolverPort;
  readonly actionTarget: ActionTargetPort;
  readonly attachmentCoordinator: AttachmentCoordinatorPort;
  readonly dialogCoordinator: DialogCoordinatorPort;
  readonly lifecycleTracker?: LifecycleTrackerPort;
  readonly scheduler: TabSchedulerPort;
  readonly isPaused?: () => boolean;
  readonly isMac?: boolean;
  readonly now?: () => number;
  readonly m4Gate?: M4GatePort;
  readonly getM4GateForEnv?: (env: RequestEnvelope) => M4GatePort | undefined;
  readonly getTabAuthorityRevision?: (tabId: number) => number;
  readonly redactor?: ActionDeltaRedactor;
  readonly overlaySuppressor?: OverlaySuppressor;
}

export interface ActionLaneHelpers {
  readonly heldInputs: HeldInputTracker;
  readonly requester: RequesterContext;
  readonly cachedMeta: CachedTabMeta;
  readonly attachmentGeneration?: string;
  readonly m4Gate?: M4GatePort;
  readonly authorityRevision?: number;
}

export interface DialogWitnessResult<T> {
  readonly value?: T;
  readonly dialog: DialogInfo | null;
  readonly dialogOpened: boolean;
}

export interface ActionRunResult<T> {
  readonly value: T;
  readonly delta: ActionDelta;
}

export interface CachedTabMeta {
  url: string;
  title: string;
}

function invalidParams(message: string): PolicyError {
  return new PolicyError(makeProtocolError("INVALID_PARAMS", message, "not_started", false));
}

function byteLength(str: string): number {
  return UTF8_ENCODER.encode(str).byteLength;
}

/** Validates a canonical decimal `u64` string (no leading zeros, <= u64::MAX). */
export function validateCanonicalU64(value: string, fieldName: string): string {
  if (typeof value !== "string" || !CANONICAL_U64_PATTERN.test(value)) {
    throw invalidParams(`${fieldName} must be a canonical decimal u64 string.`);
  }
  if (BigInt(value) > U64_MAX) {
    throw invalidParams(`${fieldName} exceeds u64::MAX.`);
  }
  return value;
}

export function validateDialogGeneration(dialogGeneration: string): string {
  return validateCanonicalU64(dialogGeneration, "dialogGeneration");
}

export function validateRefTarget(
  target: RefTarget | null | undefined,
  fieldName = "target",
): void {
  if (!target || typeof target !== "object") {
    throw invalidParams(`${fieldName} is required.`);
  }
  if (target.type === "ref") {
    if (typeof target.ref !== "string" || !ELEMENT_REF_PATTERN.test(target.ref)) {
      throw invalidParams(`${fieldName}.ref must match @e<N> (N >= 1).`);
    }
    validateCanonicalU64(
      target.expectedAttachmentGeneration,
      `${fieldName}.expectedAttachmentGeneration`,
    );
    if (
      target.expectedDocumentGeneration !== undefined &&
      target.expectedDocumentGeneration !== null
    ) {
      validateCanonicalU64(
        target.expectedDocumentGeneration,
        `${fieldName}.expectedDocumentGeneration`,
      );
    }
    return;
  }
  if (target.type === "coords") {
    if (typeof target.x !== "number" || !Number.isFinite(target.x)) {
      throw invalidParams(`${fieldName}.x must be a finite number.`);
    }
    if (typeof target.y !== "number" || !Number.isFinite(target.y)) {
      throw invalidParams(`${fieldName}.y must be a finite number.`);
    }
    validateCanonicalU64(
      target.expectedDocumentGeneration,
      `${fieldName}.expectedDocumentGeneration`,
    );
    return;
  }
  throw invalidParams(`${fieldName}.type must be "ref" or "coords".`);
}

export function validateClickInput(params: ClickInput): void {
  validateRefTarget(params.target, "target");
  if (params.button !== undefined && params.button !== null) {
    if (!VALID_BUTTONS.has(params.button)) {
      throw invalidParams(`Invalid mouse button "${String(params.button)}".`);
    }
  }
  if (params.clickCount !== undefined && params.clickCount !== null) {
    if (
      !Number.isInteger(params.clickCount) ||
      params.clickCount < MIN_CLICK_COUNT ||
      params.clickCount > MAX_CLICK_COUNT
    ) {
      throw invalidParams(
        `clickCount must be an integer between ${MIN_CLICK_COUNT} and ${MAX_CLICK_COUNT}.`,
      );
    }
  }
  normalizeModifiers(params.modifiers);
}

export function validateTypeDelayBudget(
  text: string,
  delayMs: number,
  remainingBudgetMs: number,
): void {
  if (delayMs <= 0) {
    return;
  }
  const charCount = Array.from(text).length;
  const requiredMs = delayMs * charCount;
  const usableBudgetMs = remainingBudgetMs - DEADLINE_RESERVE_MS;
  if (requiredMs > usableBudgetMs) {
    throw invalidParams(
      `Typing delay budget exceeded: ${charCount} chars * ${delayMs}ms = ${requiredMs}ms exceeds available budget (${Math.max(0, usableBudgetMs)}ms after ${DEADLINE_RESERVE_MS}ms reserve).`,
    );
  }
}

export function validateTypeInput(params: TypeInput, remainingBudgetMs?: number): void {
  if (params.target !== undefined && params.target !== null) {
    validateRefTarget(params.target, "target");
  }
  if (typeof params.text !== "string") {
    throw invalidParams("text must be a string.");
  }
  if (byteLength(params.text) > MAX_TYPING_TEXT_BYTES) {
    throw invalidParams(`text exceeds maximum size of ${MAX_TYPING_TEXT_BYTES} UTF-8 bytes.`);
  }
  const delayMs = params.delayMs ?? 0;
  if (!Number.isInteger(delayMs) || delayMs < MIN_DELAY_MS || delayMs > MAX_DELAY_MS) {
    throw invalidParams(`delayMs must be an integer between ${MIN_DELAY_MS} and ${MAX_DELAY_MS}.`);
  }
  if (remainingBudgetMs !== undefined) {
    validateTypeDelayBudget(params.text, delayMs, remainingBudgetMs);
  }
}

export function validatePressKeyInput(params: PressKeyInput): void {
  if (params.target !== undefined && params.target !== null) {
    validateRefTarget(params.target, "target");
  }
  if (typeof params.key !== "string" || params.key.length === 0) {
    throw invalidParams("key must be a non-empty string.");
  }
  if (byteLength(params.key) > MAX_KEY_BYTES) {
    throw invalidParams(`key exceeds maximum size of ${MAX_KEY_BYTES} UTF-8 bytes.`);
  }
  normalizeModifiers(params.modifiers);
  // Reject unknown multi-character keys before any side effect.
  resolveKeyDefinition(params.key);
}

export function validateFillFormInput(params: FillFormInput): void {
  if (!Array.isArray(params.fields)) {
    throw invalidParams("fields must be an array.");
  }
  if (params.fields.length < MIN_FORM_FIELDS || params.fields.length > MAX_FORM_FIELDS) {
    throw invalidParams(
      `fields must contain between ${MIN_FORM_FIELDS} and ${MAX_FORM_FIELDS} entries.`,
    );
  }
  for (let i = 0; i < params.fields.length; i++) {
    const field = params.fields[i]!;
    validateRefTarget(field.target, `fields[${i}].target`);
    if (!VALID_FORM_KINDS.has(field.kind)) {
      throw invalidParams(`fields[${i}].kind "${String(field.kind)}" is invalid.`);
    }
    if (typeof field.value !== "string") {
      throw invalidParams(`fields[${i}].value must be a string.`);
    }
    if (byteLength(field.value) > MAX_TYPING_TEXT_BYTES) {
      throw invalidParams(
        `fields[${i}].value exceeds maximum size of ${MAX_TYPING_TEXT_BYTES} UTF-8 bytes.`,
      );
    }
    if (field.kind === "radio" && field.value === "false") {
      throw invalidParams(
        `fields[${i}]: radio value "false" is not supported because a checked radio button cannot be unchecked by clicking.`,
      );
    }
    if (field.kind === "radio" && field.value !== "true") {
      throw invalidParams(`fields[${i}]: radio value must be "true".`);
    }
    if (field.kind === "checkbox" && field.value !== "true" && field.value !== "false") {
      throw invalidParams(`fields[${i}]: checkbox value must be "true" or "false".`);
    }
  }
  if (params.submitTarget !== undefined && params.submitTarget !== null) {
    validateRefTarget(params.submitTarget, "submitTarget");
  }
}

export function validatePointerInput(params: PointerInput): void {
  if (!VALID_POINTER_ACTIONS.has(params.action)) {
    throw invalidParams(`Invalid pointer action "${String(params.action)}".`);
  }
  validateRefTarget(params.target, "target");
  if (params.action === "drag") {
    if (!params.endTarget) {
      throw invalidParams('pointer action "drag" requires endTarget.');
    }
    validateRefTarget(params.endTarget, "endTarget");
  } else if (params.endTarget !== undefined && params.endTarget !== null) {
    throw invalidParams(`pointer action "${params.action}" does not accept endTarget.`);
  }
  if (params.steps !== undefined && params.steps !== null) {
    if (
      !Number.isInteger(params.steps) ||
      params.steps < MIN_POINTER_STEPS ||
      params.steps > MAX_POINTER_STEPS
    ) {
      throw invalidParams(
        `steps must be an integer between ${MIN_POINTER_STEPS} and ${MAX_POINTER_STEPS}.`,
      );
    }
  }
  normalizeModifiers(params.modifiers);
}

export function validateScrollInput(params: ScrollInput): void {
  if (typeof params.deltaX !== "number" || !Number.isFinite(params.deltaX)) {
    throw invalidParams("deltaX must be a finite number.");
  }
  if (typeof params.deltaY !== "number" || !Number.isFinite(params.deltaY)) {
    throw invalidParams("deltaY must be a finite number.");
  }
  if (params.behavior !== undefined && params.behavior !== null) {
    if (!VALID_SCROLL_BEHAVIORS.has(params.behavior)) {
      throw invalidParams(`Invalid scroll behavior "${String(params.behavior)}".`);
    }
  }
  if (params.target !== undefined && params.target !== null) {
    validateRefTarget(params.target, "target");
  }
}

export function validateWaitInput(params: WaitInput): number {
  const timeoutMs = params.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < MIN_WAIT_TIMEOUT_MS ||
    timeoutMs > MAX_WAIT_TIMEOUT_MS
  ) {
    throw invalidParams(
      `timeoutMs must be an integer between ${MIN_WAIT_TIMEOUT_MS} and ${MAX_WAIT_TIMEOUT_MS}.`,
    );
  }
  const condition = params.condition;
  if (!condition || typeof condition !== "object") {
    throw invalidParams("condition is required.");
  }
  switch (condition.kind) {
    case "download":
      if (!VALID_DOWNLOAD_STATES.has(condition.state)) {
        throw invalidParams(`Invalid wait download state "${String(condition.state)}".`);
      }
      if (
        condition.filenameContains !== undefined &&
        condition.filenameContains !== null
      ) {
        if (typeof condition.filenameContains !== "string") {
          throw invalidParams(
            'Wait condition "download" field "filenameContains" must be a string.',
          );
        }
        if (byteLength(condition.filenameContains) > MAX_TYPING_TEXT_BYTES) {
          throw invalidParams(
            `condition.filenameContains exceeds maximum size of ${MAX_TYPING_TEXT_BYTES} UTF-8 bytes.`,
          );
        }
      }
      break;
    case "approval":
      if (
        typeof condition.approvalId !== "string" ||
        !SAFE_TOKEN_ID_PATTERN.test(condition.approvalId)
      ) {
        throw invalidParams(
          'Wait condition "approval" requires a valid "approvalId".',
        );
      }
      if (condition.targetStatus !== undefined && condition.targetStatus !== null) {
        if (!VALID_APPROVAL_STATUSES.has(condition.targetStatus)) {
          throw invalidParams(
            `Invalid wait approval targetStatus "${String(condition.targetStatus)}".`,
          );
        }
      }
      break;
    case "dialog":
      if (typeof condition.active !== "boolean") {
        throw invalidParams('Wait condition "dialog" requires a boolean "active" field.');
      }
      break;
    case "url":
      if (typeof condition.pattern !== "string" || condition.pattern.length === 0) {
        throw invalidParams('Wait condition "url" requires a non-empty "pattern".');
      }
      if (byteLength(condition.pattern) > MAX_TYPING_TEXT_BYTES) {
        throw invalidParams(
          `condition.pattern exceeds maximum size of ${MAX_TYPING_TEXT_BYTES} UTF-8 bytes.`,
        );
      }
      break;
    case "load_state":
      if (!VALID_LOAD_STATES.has(condition.state)) {
        throw invalidParams(`Invalid wait load_state "${String(condition.state)}".`);
      }
      break;
    case "text":
      if (typeof condition.text !== "string" || condition.text.length === 0) {
        throw invalidParams('Wait condition "text" requires a non-empty "text".');
      }
      if (byteLength(condition.text) > MAX_TYPING_TEXT_BYTES) {
        throw invalidParams(
          `condition.text exceeds maximum size of ${MAX_TYPING_TEXT_BYTES} UTF-8 bytes.`,
        );
      }
      if (typeof condition.present !== "boolean") {
        throw invalidParams('Wait condition "text" requires a boolean "present" field.');
      }
      break;
    case "ref_state":
      if (typeof condition.ref !== "string" || !ELEMENT_REF_PATTERN.test(condition.ref)) {
        throw invalidParams('condition.ref must match @e<N> (N >= 1).');
      }
      if (!VALID_ELEMENT_WAIT_STATES.has(condition.state)) {
        throw invalidParams(`Invalid element wait state "${String(condition.state)}".`);
      }
      validateCanonicalU64(
        condition.expectedAttachmentGeneration,
        "condition.expectedAttachmentGeneration",
      );
      break;
    default:
      throw invalidParams(
        `Unsupported wait condition kind "${String((condition as { kind?: unknown }).kind)}".`,
      );
  }
  return timeoutMs;
}

export function createInitialProgress(
  witnessKind: CompletionWitnessKind = "decisive_dispatched_or_settled",
): ActionProgress {
  return {
    phase: "preparing",
    mutatingDispatched: false,
    decisiveDispatched: false,
    confirmed: false,
    witnessKind,
    stepsCompleted: 0,
  };
}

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

export function resolveLiveDocGen(
  policy: MinPolicy,
  tabId: number,
  fallback: DocumentGeneration,
): DocumentGeneration {
  if (typeof policy.getDocumentGeneration === "function") {
    return policy.getDocumentGeneration(tabId);
  }
  return fallback;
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
 * Tracks held mouse buttons, modifiers, non-modifier keys, and active drag
 * interception keyed by `physicalAttachId` via `TabScheduler.registerResource`.
 *
 * Cleanup hooks always resolve the live logical generation via
 * `CleanupDispatchContext.getCurrentAttachmentGeneration()` and defer without
 * dispatching CDP while a dialog is active on the tab.
 */
export class HeldInputTracker {
  private readonly scheduler: TabSchedulerPort;
  private readonly dialogCoordinator: DialogCoordinatorPort;

  constructor(scheduler: TabSchedulerPort, dialogCoordinator: DialogCoordinatorPort) {
    this.scheduler = scheduler;
    this.dialogCoordinator = dialogCoordinator;
  }

  private wrapDeferredCleanup(key: string, inner: OperationCleanupFn): OperationCleanupFn {
    const wrapped: OperationCleanupFn = async (cleanupCtx: CleanupDispatchContext) => {
      if (this.dialogCoordinator.hasActiveDialog(cleanupCtx.tabId)) {
        // Defer cleanup until dialog clears; re-register so scheduler retries later.
        this.scheduler.registerResource(
          cleanupCtx.tabId,
          cleanupCtx.physicalAttachId,
          key,
          wrapped,
        );
        return;
      }
      const liveGen = cleanupCtx.getCurrentAttachmentGeneration();
      if (!liveGen) {
        return;
      }
      await inner(cleanupCtx);
    };
    return wrapped;
  }

  public trackMouseButtonDown(
    ctx: OperationContext,
    button: MouseButton,
    x: number,
    y: number,
    modifiers: number,
  ): () => void {
    const key = `input:mouse:${button}`;
    const cleanup = this.wrapDeferredCleanup(key, async (cleanupCtx) => {
      const liveGen = cleanupCtx.getCurrentAttachmentGeneration();
      if (!liveGen) return;
      await cleanupCtx.cdp.sendCommand(
        { tabId: cleanupCtx.tabId },
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          x,
          y,
          button,
          buttons: 0,
          clickCount: 1,
          modifiers,
        },
        liveGen,
      );
    });
    this.scheduler.registerResource(ctx.tabId, ctx.physicalAttachId, key, cleanup);
    return () => {
      ctx.unregisterCleanup(key);
    };
  }

  public trackKeyDown(
    ctx: OperationContext,
    payload: CdpKeyEventParams,
    isModifier: boolean,
  ): () => void {
    const id = payload.code || payload.key;
    const key = isModifier ? `input:mod:${id}` : `input:key:${id}`;
    const releasePayload: Record<string, unknown> = {
      type: "keyUp",
      key: payload.key,
      code: payload.code,
      windowsVirtualKeyCode: payload.windowsVirtualKeyCode,
      nativeVirtualKeyCode: payload.nativeVirtualKeyCode,
      modifiers: 0,
    };
    if (payload.location !== undefined) {
      releasePayload.location = payload.location;
    }
    const cleanup = this.wrapDeferredCleanup(key, async (cleanupCtx) => {
      const liveGen = cleanupCtx.getCurrentAttachmentGeneration();
      if (!liveGen) return;
      await cleanupCtx.cdp.sendCommand(
        { tabId: cleanupCtx.tabId },
        "Input.dispatchKeyEvent",
        releasePayload,
        liveGen,
      );
    });
    this.scheduler.registerResource(ctx.tabId, ctx.physicalAttachId, key, cleanup);
    return () => {
      ctx.unregisterCleanup(key);
    };
  }

  public trackDragIntercept(
    ctx: OperationContext,
    getDragState: () => { x: number; y: number; data: Record<string, unknown> | null },
  ): () => void {
    const key = "input:drag_intercept";
    const cleanup = this.wrapDeferredCleanup(key, async (cleanupCtx) => {
      const liveGen = cleanupCtx.getCurrentAttachmentGeneration();
      if (!liveGen) return;
      const state = getDragState();
      if (state.data) {
        try {
          await cleanupCtx.cdp.sendCommand(
            { tabId: cleanupCtx.tabId },
            "Input.dispatchDragEvent",
            {
              type: "dragCancel",
              x: state.x,
              y: state.y,
              data: state.data,
            },
            liveGen,
          );
        } catch {
          // Best-effort drag cancellation.
        }
      }
      try {
        await cleanupCtx.cdp.sendCommand(
          { tabId: cleanupCtx.tabId },
          "Input.cancelDragging",
          {},
          liveGen,
        );
      } catch {
        // Best-effort cancelDragging.
      }
      try {
        await cleanupCtx.cdp.sendCommand(
          { tabId: cleanupCtx.tabId },
          "Input.setInterceptDrags",
          { enabled: false },
          liveGen,
        );
      } catch {
        // Best-effort intercept reset.
      }
    });
    this.scheduler.registerResource(ctx.tabId, ctx.physicalAttachId, key, cleanup);
    return () => {
      ctx.unregisterCleanup(key);
    };
  }
}

/**
 * Executes a decisive mutating command with the dialog completion witness:
 * "decisive event dispatched, and either it settled or a dialog opened after
 * that dispatch" -> OK with `delta.dialog`.
 */
export async function dispatchWithDialogWitness<T>(
  ctx: OperationContext,
  dialogCoordinator: DialogCoordinatorPort,
  requester: RequesterContext,
  dispatch: () => Promise<T>,
  options: { markDecisive?: boolean } = {},
): Promise<DialogWitnessResult<T>> {
  const markDecisive = options.markDecisive !== false;
  const expectedPhysId = ctx.physicalAttachId;
  const isOpTerminated = (): boolean =>
    typeof ctx.isTerminated === "function" && ctx.isTerminated();
  const isMatchingDialogPhys = (physId: string | undefined): boolean => {
    if (!physId || !expectedPhysId || expectedPhysId.startsWith("tab:")) return true;
    if (physId === `phys-unknown-${ctx.tabId}`) return true;
    return physId === expectedPhysId;
  };
  const hasGetActiveDialog = typeof dialogCoordinator.getActiveDialog === "function";
  const getLiveMatchingDialogRecord = () => {
    if (!hasGetActiveDialog) return undefined;
    const rec = dialogCoordinator.getActiveDialog(ctx.tabId);
    if (
      rec !== undefined &&
      isMatchingDialogPhys(rec.physicalAttachId) &&
      (rec.state === "open" || rec.state === "handling" || rec.state === "uncertain")
    ) {
      return rec;
    }
    return undefined;
  };
  const getMatchingRequesterDialog = (expectedDialogGen?: string): DialogInfo | null => {
    if (!hasGetActiveDialog) {
      return dialogCoordinator.getDialogInfoForRequester(ctx.tabId, requester);
    }
    const rec = getLiveMatchingDialogRecord();
    if (!rec) return null;
    if (expectedDialogGen !== undefined && rec.dialogGeneration !== expectedDialogGen) {
      return null;
    }
    return dialogCoordinator.getDialogInfoForRequester(ctx.tabId, requester);
  };
  const hadDialogBefore = hasGetActiveDialog
    ? getLiveMatchingDialogRecord() !== undefined
    : dialogCoordinator.hasActiveDialog(ctx.tabId);
  const witness: { opening: { dialogGeneration: string; physicalAttachId?: string } | null } = {
    opening: null,
  };

  const unsubscribe = dialogCoordinator.subscribeDialogOpening(ctx.tabId, (event) => {
    if (!isOpTerminated() && isMatchingDialogPhys(event?.physicalAttachId)) {
      witness.opening = event ?? { dialogGeneration: "" };
    }
  });

  try {
    ctx.progress.mutatingDispatched = true;
    if (markDecisive) {
      ctx.progress.decisiveDispatched = true;
    }
    ctx.progress.phase = "dispatched";

    const value = await dispatch();
    const liveRec = hasGetActiveDialog ? getLiveMatchingDialogRecord() : undefined;
    const dialogOpened =
      !isOpTerminated() &&
      (witness.opening !== null ||
        (!hadDialogBefore &&
          (hasGetActiveDialog
            ? liveRec !== undefined
            : dialogCoordinator.hasActiveDialog(ctx.tabId))));
    const expectedGen =
      witness.opening !== null && witness.opening.dialogGeneration !== ""
        ? witness.opening.dialogGeneration
        : liveRec?.dialogGeneration;
    const dialogAfter = dialogOpened ? getMatchingRequesterDialog(expectedGen) : null;

    if (markDecisive && ctx.progress.witnessKind !== "verified") {
      ctx.progress.confirmed = true;
      ctx.progress.phase = "confirmed";
    }
    if (dialogOpened && dialogAfter) {
      ctx.progress.interruptedByDialog = dialogAfter;
    }

    return {
      value,
      dialog: dialogOpened ? dialogAfter : null,
      dialogOpened,
    };
  } catch (err) {
    const dialogErr = extractDialogActiveInfo(err);
    const liveRec = hasGetActiveDialog ? getLiveMatchingDialogRecord() : undefined;
    const dialogOpenedNow = hasGetActiveDialog
      ? !isOpTerminated() &&
        (witness.opening !== null || (!hadDialogBefore && liveRec !== undefined))
      : !isOpTerminated() &&
        (witness.opening !== null ||
          (!hadDialogBefore && (dialogCoordinator.hasActiveDialog(ctx.tabId) || dialogErr.isDialog)));

    if (dialogOpenedNow && markDecisive) {
      const expectedGen =
        witness.opening !== null && witness.opening.dialogGeneration !== ""
          ? witness.opening.dialogGeneration
          : liveRec?.dialogGeneration;
      const dialogAfter = getMatchingRequesterDialog(expectedGen);
      if (ctx.progress.witnessKind !== "verified") {
        ctx.progress.confirmed = true;
        ctx.progress.phase = "confirmed";
      }
      if (dialogAfter) {
        ctx.progress.interruptedByDialog = dialogAfter;
      }
      return {
        dialog: dialogAfter,
        dialogOpened: true,
      };
    }
    throw err;
  } finally {
    unsubscribe();
  }
}

export function buildRequesterContext(env: RequestEnvelope): RequesterContext {
  return {
    clientSessionId: env.clientSessionId,
    connectionId: env.connectionId ?? undefined,
    session: env.session ?? undefined,
  };
}

export async function readTabMetadataSafe(
  tabsApi: TabsApiLike | undefined,
  tabId: number,
  fallback: CachedTabMeta,
  track?: OperationContext["trackRawOperation"],
): Promise<CachedTabMeta> {
  if (!tabsApi) {
    return fallback;
  }
  try {
    const tab = track
      ? await track("tabs.get", () => tabsApi.get(tabId), { kind: "other" })
      : await tabsApi.get(tabId);
    if (tab) {
      return {
        url: tab.url ?? fallback.url,
        title: tab.title ?? fallback.title,
      };
    }
  } catch {
    // Fall back to cached metadata if tab read fails.
  }
  return fallback;
}

export async function buildPostActionDelta(
  deps: ActionDispatchDeps,
  ctx: OperationContext,
  lease: LeaseRecord,
  requester: RequesterContext,
  cachedMeta: CachedTabMeta,
  summary: string,
  options: {
    dialogOverride?: DialogInfo | null;
    scriptedSelectFallback?: boolean;
    zeroDeltaScroll?: boolean;
  } = {},
): Promise<ActionDelta> {
  const meta = await readTabMetadataSafe(deps.tabsApi, ctx.tabId, cachedMeta, ctx.trackRawOperation);
  // Always re-gate dialog disclosure through requester authorization and concrete physical attachment match.
  const expectedPhysId = ctx.physicalAttachId;
  const hasConcretePhysicalId =
    typeof expectedPhysId === "string" &&
    expectedPhysId.length > 0 &&
    !expectedPhysId.startsWith("tab:") &&
    expectedPhysId !== `phys-unknown-${ctx.tabId}`;
  const resolveAuthorizedMatchingDialog = (expectedDialogGen?: string): DialogInfo | null => {
    if (!hasConcretePhysicalId) {
      return null;
    }
    if (typeof deps.dialogCoordinator.getActiveDialog === "function") {
      const rec = deps.dialogCoordinator.getActiveDialog(ctx.tabId);
      if (!rec || rec.physicalAttachId !== expectedPhysId) {
        return null;
      }
      if (expectedDialogGen !== undefined && rec.dialogGeneration !== expectedDialogGen) {
        return null;
      }
      if (rec.state !== "open" && rec.state !== "handling" && rec.state !== "uncertain") {
        return null;
      }
    }
    const authorized = deps.dialogCoordinator.getDialogInfoForRequester(ctx.tabId, requester);
    if (
      authorized &&
      expectedDialogGen !== undefined &&
      authorized.dialogGeneration !== expectedDialogGen
    ) {
      return null;
    }
    return authorized;
  };
  const dialog =
    options.dialogOverride !== undefined
      ? options.dialogOverride
        ? resolveAuthorizedMatchingDialog(options.dialogOverride.dialogGeneration)
        : null
      : resolveAuthorizedMatchingDialog();
  const hasDialog = dialog !== null || deps.dialogCoordinator.hasActiveDialog(ctx.tabId);
  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);

  let focusedRef: ElementRef | null = null;
  if (!hasDialog && !ctx.isTerminated()) {
    try {
      focusedRef = await deps.actionTarget.getFocusedRef(
        ctx.tabId,
        liveDocGen,
        ctx.scopedCdp,
        ctx.signal,
        ctx,
      );
    } catch {
      // Focused ref readback is best-effort post-confirmation.
      focusedRef = null;
    }
  }

  const rawRuntimeState: TabRuntimeState = deps.scheduler.getRuntimeStateSnapshot(ctx.tabId).state;
  const runtimeState: TabRuntimeState =
    (ctx.progress.phase === "confirmed" || ctx.progress.phase === "completed") &&
    !hasDialog &&
    rawRuntimeState.execution === "executing"
      ? { ...rawRuntimeState, execution: "idle" }
      : rawRuntimeState;
  const attachmentGeneration =
    ctx.getAttachmentGeneration() ?? deps.attachmentCoordinator.getAttachmentGeneration(ctx.tabId) ?? null;

  return buildActionDelta({
    attachmentGeneration,
    documentGeneration: liveDocGen,
    url: meta.url,
    title: meta.title,
    focusedRef,
    runtimeState,
    dialog,
    summary,
    scriptedSelectFallback: options.scriptedSelectFallback,
    zeroDeltaScroll: options.zeroDeltaScroll,
    redactor: deps.redactor,
  });
}

/**
 * Inspects a single target for M4 pre-approval binding using the
 * side-effect-free `inspectTargetForApproval` hook (zero scroll, zero focus,
 * zero click, zero viewport check for `@eN` refs).
 */
export async function inspectApprovalTarget(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  target: RefTarget,
): Promise<ResolvedTargetBinding> {
  const frameHint = target.type === "ref" ? (target.frameId ?? null) : null;
  if (typeof deps.actionTarget.inspectTargetForApproval === "function") {
    return deps.actionTarget.inspectTargetForApproval(
      ctx.tabId,
      target,
      frameHint,
      ctx.scopedCdp,
      ctx.signal,
      ctx,
    );
  }
  throw new PolicyError(
    makeProtocolError(
      "INTERNAL_ERROR",
      "actionTarget.inspectTargetForApproval is required for M4 approval gating.",
      "not_started",
      false,
    ),
  );
}

/**
 * Inspects a ref-targeted `browser_scroll` container for M4 pre-approval
 * binding WITHOUT redirecting `<label>` to its associated `<input>` control.
 */
export async function inspectScrollRefApprovalBinding(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  target: Extract<RefTarget, { type: "ref" }>,
  liveDocGen: DocumentGeneration,
): Promise<ResolvedTargetBinding> {
  const docGen = target.expectedDocumentGeneration ?? liveDocGen;
  const pinned = deps.targetResolver.pinRefIdentity(
    ctx.tabId,
    docGen,
    target.ref,
    target.expectedAttachmentGeneration,
  );
  if (target.frameId && target.frameId !== pinned.frameId) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Element ref "${target.ref}" does not belong to frame "${target.frameId}".`,
        "not_started",
        false,
      ),
    );
  }
  assertFrameDependency(deps.targetResolver, ctx.tabId, pinned, "Frame", "not_started", true);
  for (const anc of pinned.ancestorFrameDeps) {
    assertFrameDependency(
      deps.targetResolver,
      ctx.tabId,
      anc,
      "Ancestor frame",
      "not_started",
      true,
    );
  }
  if (!deps.targetResolver.isFrameAndAncestorsAllowedById(ctx.tabId, pinned.frameId)) {
    throw new PolicyError(
      makeProtocolError(
        "PROTECTED_ORIGIN",
        `Frame "${pinned.frameId}" or one of its ancestors is no longer allowed by policy.`,
        "not_started",
        false,
      ),
    );
  }

  const targetSession: chrome.debugger.DebuggerSession = pinned.sessionId
    ? { tabId: ctx.tabId, sessionId: pinned.sessionId }
    : { tabId: ctx.tabId };
  const desc = await ctx.scopedCdp.sendCommand<{
    node?: {
      nodeName?: string;
      attributes?: string[];
    };
  }>(
    targetSession,
    "DOM.describeNode",
    { backendNodeId: pinned.backendNodeId, depth: 0 },
    ctx.getAttachmentGeneration(),
    ctx.signal,
  );
  const nodeName = (desc?.node?.nodeName ?? "").toLowerCase();
  const attrMap: Record<string, string> = {};
  const attrs = desc?.node?.attributes;
  if (Array.isArray(attrs)) {
    for (let i = 0; i + 1 < attrs.length; i += 2) {
      const k = attrs[i];
      const v = attrs[i + 1];
      if (typeof k === "string" && typeof v === "string") {
        attrMap[k.toLowerCase()] = v;
      }
    }
  }
  const sensitive = isSensitiveInputAttrs(nodeName, attrMap);
  const inputType = (attrMap.type ?? "").toLowerCase();
  const containerRecipient: ValidatedRecipient = {
    tabId: ctx.tabId,
    attachmentGeneration: target.expectedAttachmentGeneration,
    documentGeneration: docGen,
    frameId: pinned.frameId,
    sessionId: pinned.sessionId,
    sessionIncarnation: pinned.sessionIncarnation,
    origin: pinned.origin,
    backendNodeId: pinned.backendNodeId,
    pinnedBackendNodeId: pinned.backendNodeId,
    childDocRevision: pinned.childDocRevision,
    ancestorFrameDeps: pinned.ancestorFrameDeps,
    tagName: nodeName,
    ...(inputType ? { inputType } : {}),
    sensitive,
  };
  const label = await readRecipientApprovalLabel(ctx, containerRecipient);
  return {
    frameId: pinned.frameId,
    sessionId: pinned.sessionId,
    sessionIncarnation: pinned.sessionIncarnation,
    childDocRevision: pinned.childDocRevision,
    backendNodeId: pinned.backendNodeId,
    ancestorFrameDeps: pinned.ancestorFrameDeps,
    sensitive,
    ...(label !== undefined ? { label } : {}),
    origin: pinned.origin,
  };
}

function extractDescribeNodeText(
  node: { nodeType?: number; nodeValue?: string; children?: ReadonlyArray<{ nodeType?: number; nodeValue?: string }> } | undefined,
): string {
  if (!node?.children || node.children.length === 0) return "";
  const parts: string[] = [];
  for (const child of node.children) {
    if (child.nodeType === 3 && typeof child.nodeValue === "string") {
      const t = child.nodeValue.trim();
      if (t.length > 0) parts.push(t);
    }
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function makeLabelReleaseTimeoutSignal(): AbortSignal {
  return typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(500)
    : new AbortController().signal;
}

function registerDeferredLabelObjectRelease(
  ctx: OperationContext,
  sessionId: string | null,
  objectId: string,
): void {
  const target: chrome.debugger.DebuggerSession = sessionId
    ? { tabId: ctx.tabId, sessionId }
    : { tabId: ctx.tabId };
  ctx.registerCleanup(
    `release:${ctx.tabId}:${sessionId ?? "root"}:${objectId}`,
    async (c) => {
      const gen = c.getCurrentAttachmentGeneration();
      if (!gen) return;
      await c.cdp
        .sendCommand(
          target,
          "Runtime.releaseObject",
          { objectId },
          gen,
          makeLabelReleaseTimeoutSignal(),
        )
        .catch(() => undefined);
    },
  );
}

async function releaseLabelObjectQuietly(
  ctx: OperationContext,
  target: chrome.debugger.DebuggerSession,
  sessionId: string | null,
  objectId: string,
): Promise<void> {
  if (ctx.signal.aborted) {
    registerDeferredLabelObjectRelease(ctx, sessionId, objectId);
    return;
  }
  try {
    await ctx.scopedCdp.sendCommand(
      target,
      "Runtime.releaseObject",
      { objectId },
      ctx.getAttachmentGeneration(),
      ctx.signal,
    );
  } catch {
    if (ctx.signal.aborted) {
      registerDeferredLabelObjectRelease(ctx, sessionId, objectId);
    }
  }
}

/**
 * Reads a human-readable, side-effect-free approval label for a resolved
 * recipient without ever reading sensitive input values or text content.
 */
export async function readRecipientApprovalLabel(
  ctx: OperationContext,
  recipient: ValidatedRecipient,
): Promise<string | undefined> {
  const targetNodeId =
    recipient.associatedControlBackendNodeId ??
    recipient.actionableOwnerBackendNodeId ??
    recipient.backendNodeId;
  const target: chrome.debugger.DebuggerSession = recipient.sessionId
    ? { tabId: ctx.tabId, sessionId: recipient.sessionId }
    : { tabId: ctx.tabId };
  const redirected = targetNodeId !== recipient.backendNodeId;
  let nodeName = redirected ? "" : (recipient.tagName ?? "").toLowerCase();
  const attrMap: Record<string, string> = {};
  let childText = "";

  if (targetNodeId > 0) {
    try {
      const desc = await ctx.scopedCdp.sendCommand<{
        node?: {
          nodeName?: string;
          attributes?: string[];
          children?: Array<{ nodeType?: number; nodeValue?: string }>;
        };
      }>(
        target,
        "DOM.describeNode",
        { backendNodeId: targetNodeId, depth: recipient.sensitive ? 0 : 1 },
        ctx.getAttachmentGeneration(),
        ctx.signal,
      );
      if (typeof desc?.node?.nodeName === "string" && desc.node.nodeName !== "") {
        nodeName = desc.node.nodeName.toLowerCase();
      }
      const attrs = desc?.node?.attributes;
      if (Array.isArray(attrs)) {
        for (let i = 0; i + 1 < attrs.length; i += 2) {
          const k = attrs[i];
          const v = attrs[i + 1];
          if (typeof k === "string" && typeof v === "string") {
            attrMap[k.toLowerCase()] = v;
          }
        }
      }
      if (!recipient.sensitive) {
        childText = extractDescribeNodeText(desc?.node);
      }
    } catch (err) {
      if (ctx.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw err;
      }
      // Fall back to recipient tag/role metadata when describeNode is unavailable.
    }
  }

  const fromAttrs = (
    attrMap["aria-label"] ||
    attrMap.placeholder ||
    attrMap.name ||
    attrMap.title ||
    ""
  ).trim();
  if (fromAttrs.length > 0) return fromAttrs.slice(0, 128);

  const inputType = (attrMap.type ?? (redirected ? "" : recipient.inputType) ?? "").toLowerCase();
  const isSensitiveNode =
    recipient.sensitive === true ||
    inputType === "password" ||
    inputType === "hidden";
  if (!isSensitiveNode) {
    if (nodeName === "input") {
      if (inputType === "button" || inputType === "submit" || inputType === "reset") {
        const val = (attrMap.value ?? "").trim();
        if (val.length > 0) return val.slice(0, 128);
      }
    } else if (nodeName !== "textarea" && nodeName !== "select") {
      if (targetNodeId > 0 && recipient.frameId) {
        try {
          const worldRes = await ctx.scopedCdp.sendCommand<{ executionContextId?: number }>(
            target,
            "Page.createIsolatedWorld",
            { frameId: recipient.frameId, worldName: "agy-action-inspect" },
            ctx.getAttachmentGeneration(),
            ctx.signal,
          );
          if (typeof worldRes?.executionContextId === "number") {
            const resolved = await ctx.scopedCdp.sendCommand<{ object?: { objectId?: string } }>(
              target,
              "DOM.resolveNode",
              { backendNodeId: targetNodeId, executionContextId: worldRes.executionContextId },
              ctx.getAttachmentGeneration(),
              ctx.signal,
            );
            const objId =
              typeof resolved?.object?.objectId === "string" && resolved.object.objectId !== ""
                ? resolved.object.objectId
                : null;
            if (objId) {
              try {
                const evalRes = await ctx.scopedCdp.sendCommand<{ result?: { value?: unknown } }>(
                  target,
                  "Runtime.callFunctionOn",
                  {
                    objectId: objId,
                    functionDeclaration: `function() {
                      const el = this;
                      if (!el) return "";
                      const tag = (el.tagName || "").toLowerCase();
                      if (tag === "input" || tag === "textarea" || tag === "select") return "";
                      const raw = (typeof el.innerText === "string" && el.innerText.trim())
                        ? el.innerText
                        : (el.textContent || "");
                      return raw.replace(/\\s+/g, " ").trim().slice(0, 128);
                    }`,
                    returnByValue: true,
                  },
                  ctx.getAttachmentGeneration(),
                  ctx.signal,
                );
                const text =
                  typeof evalRes?.result?.value === "string" ? evalRes.result.value.trim() : "";
                if (text.length > 0) {
                  return text.slice(0, 128);
                }
              } finally {
                await releaseLabelObjectQuietly(ctx, target, recipient.sessionId, objId);
              }
            }
          }
        } catch (err) {
          if (ctx.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
            throw err;
          }
          // Fall back to direct child text or role/tag label when nested text inspection is unavailable.
        }
      }
      if (childText.length > 0) {
        return childText.slice(0, 128);
      }
    }
  }

  const role = (attrMap.role ?? "").trim().toLowerCase();
  const fallback = role || nodeName;
  return fallback.length > 0 ? fallback.slice(0, 128) : undefined;
}

/**
 * Converts a read-only `ValidatedRecipient` (from `resolveFocusedRecipient` or
 * pre-approval hit-testing) into a `ResolvedTargetBinding`.
 */
export function recipientToApprovalBinding(
  recipient: ValidatedRecipient,
  label?: string,
): ResolvedTargetBinding {
  const isLabelHit =
    recipient.tagName === "label" ||
    recipient.pinnedLabelBackendNodeId !== undefined;
  const associatedControlAbsent =
    isLabelHit && recipient.associatedControlBackendNodeId === undefined;
  return {
    frameId: recipient.frameId,
    sessionId: recipient.sessionId,
    sessionIncarnation: recipient.sessionIncarnation,
    childDocRevision: recipient.childDocRevision,
    backendNodeId:
      recipient.associatedControlBackendNodeId ??
      recipient.actionableOwnerBackendNodeId ??
      recipient.pinnedBackendNodeId ??
      recipient.backendNodeId,
    ancestorFrameDeps: recipient.ancestorFrameDeps,
    sensitive: recipient.sensitive === true,
    ...(label !== undefined ? { label } : {}),
    ...(associatedControlAbsent ? { associatedControlAbsent: true } : {}),
    origin: recipient.origin,
  };
}

function approvalAncestorDepsEqual(
  a: ResolvedTargetBinding["ancestorFrameDeps"],
  b: ResolvedTargetBinding["ancestorFrameDeps"],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const da = a[i]!;
    const db = b[i]!;
    if (
      da.frameId !== db.frameId ||
      da.sessionId !== db.sessionId ||
      da.sessionIncarnation !== db.sessionIncarnation ||
      da.childDocRevision !== db.childDocRevision
    ) {
      return false;
    }
  }
  return true;
}

export interface PreparedApprovalTarget {
  readonly approvedBinding: ResolvedTargetBinding;
  readonly preResolvedRecipient: ValidatedRecipient | undefined;
  readonly deferredOffscreen: boolean;
  readonly strictOffscreenBinding: boolean;
}

/**
 * Prepares a pre-gate approval binding for pointer/keyboard targets.
 *
 * For `@eN` refs when `resolvePointerTarget` is available, performs a
 * side-effect-free hit-test (`allowScroll: false`) under overlay suppression so
 * approval binding and execution agree on enclosing-label control identity and
 * sensitivity for both forced and non-forced calls. Offscreen or occluded refs
 * fall back to `inspectTargetForApproval` and defer scrolling until after the
 * gate.
 */
export async function prepareApprovalTarget(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  lease: LeaseRecord,
  target: RefTarget,
  helpers: ActionLaneHelpers,
  options: {
    readonly force: boolean;
    readonly allowLabelHit: boolean;
    readonly overlayTag: string;
  },
): Promise<PreparedApprovalTarget> {
  if (
    target.type === "ref" &&
    typeof deps.actionTarget.resolvePointerTarget === "function"
  ) {
    let preResolvedRecipient: ValidatedRecipient | undefined;
    const releasePreOverlay = await acquireActionOverlaySuppression(
      ctx,
      deps,
      `${options.overlayTag}:${ctx.tabId}`,
    );
    try {
      const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);
      preResolvedRecipient = await deps.actionTarget.resolvePointerTarget(
        ctx.tabId,
        liveDocGen,
        target,
        {
          force: options.force,
          allowScroll: false,
          allowLabelHit: options.allowLabelHit,
        },
        ctx,
      );
    } catch (err) {
      if (
        err instanceof PolicyError &&
        (err.protocolError.code === "ELEMENT_NOT_VISIBLE" ||
          err.protocolError.code === "ELEMENT_OCCLUDED")
      ) {
        releasePreOverlay();
        const approvedBinding = await inspectApprovalTarget(ctx, deps, target);
        return {
          approvedBinding,
          preResolvedRecipient: undefined,
          deferredOffscreen: true,
          strictOffscreenBinding: helpers.m4Gate?.getApprovalContinuation() !== undefined,
        };
      }
      throw err;
    } finally {
      releasePreOverlay();
    }
    const labelTargetNodeId =
      preResolvedRecipient.associatedControlBackendNodeId ??
      preResolvedRecipient.actionableOwnerBackendNodeId ??
      preResolvedRecipient.pinnedBackendNodeId ??
      preResolvedRecipient.backendNodeId;
    const label = await readRecipientApprovalLabel(
      ctx,
      labelTargetNodeId === preResolvedRecipient.backendNodeId
        ? preResolvedRecipient
        : {
            ...preResolvedRecipient,
            backendNodeId: labelTargetNodeId,
            tagName: "",
            inputType: undefined,
          },
    );
    const approvedBinding = recipientToApprovalBinding(preResolvedRecipient, label);
    return {
      approvedBinding,
      preResolvedRecipient,
      deferredOffscreen: false,
      strictOffscreenBinding: false,
    };
  }

  const approvedBinding = await inspectApprovalTarget(ctx, deps, target);
  return {
    approvedBinding,
    preResolvedRecipient: undefined,
    deferredOffscreen: false,
    strictOffscreenBinding: false,
  };
}

/**
 * Verifies a resolved execution recipient against its pre-gate
 * `PreparedApprovalTarget` and returns the effective binding to enforce on
 * subsequent revalidations before dispatch.
 */
export function verifyPostGateRecipient(
  recipient: ValidatedRecipient,
  prepared: PreparedApprovalTarget,
  options: {
    readonly force: boolean;
    readonly outcome: "not_started" | "unknown";
    readonly label: string;
  },
): ResolvedTargetBinding {
  if (!prepared.deferredOffscreen) {
    assertRecipientMatchesApprovalBinding(
      recipient,
      prepared.approvedBinding,
      options.outcome,
      options.label,
    );
    return prepared.approvedBinding;
  }

  if (recipient.sensitive === true && !prepared.approvedBinding.sensitive) {
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        "Scrolled target landed on an unapproved sensitive element.",
        options.outcome,
        false,
      ),
    );
  }

  if (prepared.strictOffscreenBinding || recipient.sensitive === true) {
    if (
      prepared.strictOffscreenBinding &&
      recipient.associatedControlBackendNodeId !== undefined &&
      recipient.associatedControlBackendNodeId !== prepared.approvedBinding.backendNodeId &&
      recipient.pinnedBackendNodeId === prepared.approvedBinding.backendNodeId
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Target scrolled into view and resolved to an associated form control; retry to approve the visible control.",
          options.outcome,
          options.outcome === "not_started",
        ),
      );
    }
    if (
      prepared.strictOffscreenBinding &&
      recipient.actionableOwnerBackendNodeId !== undefined &&
      recipient.actionableOwnerBackendNodeId !== prepared.approvedBinding.backendNodeId &&
      recipient.pinnedBackendNodeId === prepared.approvedBinding.backendNodeId
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Target scrolled into view and resolved to a nested interactive control; retry to approve the visible control.",
          options.outcome,
          options.outcome === "not_started",
        ),
      );
    }
    assertRecipientMatchesApprovalBinding(
      recipient,
      prepared.approvedBinding,
      options.outcome,
      options.label,
    );
    return prepared.approvedBinding;
  }

  const binding = prepared.approvedBinding;
  if (
    binding.associatedControlAbsent === true &&
    recipient.associatedControlBackendNodeId !== undefined &&
    (recipient.backendNodeId === binding.backendNodeId ||
      recipient.pinnedBackendNodeId === binding.backendNodeId ||
      recipient.pinnedLabelBackendNodeId === binding.backendNodeId)
  ) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Resolved ${options.label} changed after approval inspection.`,
        options.outcome,
        options.outcome === "not_started",
      ),
    );
  }

  if (!options.force) {
    const refMatches =
      recipient.pinnedBackendNodeId !== undefined
        ? binding.backendNodeId === recipient.pinnedBackendNodeId ||
          (recipient.associatedControlBackendNodeId !== undefined &&
            recipient.associatedControlBackendNodeId === binding.backendNodeId)
        : recipient.backendNodeId === binding.backendNodeId ||
          (recipient.associatedControlBackendNodeId !== undefined &&
            recipient.associatedControlBackendNodeId === binding.backendNodeId);
    if (
      recipient.frameId !== binding.frameId ||
      recipient.sessionId !== binding.sessionId ||
      recipient.sessionIncarnation !== binding.sessionIncarnation ||
      recipient.childDocRevision !== binding.childDocRevision ||
      !approvalAncestorDepsEqual(recipient.ancestorFrameDeps, binding.ancestorFrameDeps) ||
      !refMatches
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Resolved ${options.label} changed after approval inspection.`,
          options.outcome,
          options.outcome === "not_started",
        ),
      );
    }
  }

  return recipientToApprovalBinding(recipient);
}

/**
 * Verifies that a resolved execution recipient still matches the exact pinned
 * identity and sensitivity captured during pre-approval inspection.
 */
export function assertRecipientMatchesApprovalBinding(
  recipient: ValidatedRecipient,
  binding: ResolvedTargetBinding,
  outcome: "not_started" | "unknown",
  label = "target",
): void {
  const requiredOwnerId =
    recipient.associatedControlBackendNodeId ??
    recipient.actionableOwnerBackendNodeId;
  const backendMatches =
    requiredOwnerId !== undefined
      ? requiredOwnerId === binding.backendNodeId
      : recipient.backendNodeId === binding.backendNodeId ||
        (recipient.pinnedBackendNodeId !== undefined &&
          recipient.pinnedBackendNodeId === binding.backendNodeId);
  if (
    recipient.frameId !== binding.frameId ||
    recipient.sessionId !== binding.sessionId ||
    recipient.sessionIncarnation !== binding.sessionIncarnation ||
    recipient.childDocRevision !== binding.childDocRevision ||
    !approvalAncestorDepsEqual(recipient.ancestorFrameDeps, binding.ancestorFrameDeps) ||
    !backendMatches ||
    (binding.associatedControlAbsent === true &&
      recipient.associatedControlBackendNodeId !== undefined)
  ) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Resolved ${label} changed after approval inspection.`,
        outcome,
        outcome === "not_started",
      ),
    );
  }
  if (recipient.sensitive === true && !binding.sensitive) {
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        `Resolved ${label} became sensitive after approval inspection.`,
        outcome,
        false,
      ),
    );
  }
}

/**
 * Verifies a ref-targeted scroll recipient matches the pinned container
 * identity and frame lineage captured during approval inspection.
 *
 * Deliberately ignores child `associatedControlBackendNodeId`, child
 * `actionableOwnerBackendNodeId`, and child `sensitive` because wheel
 * scrolling over a container neither activates a nested link/button/label nor
 * focuses or submits a password input.
 */
export function assertScrollContainerMatchesApprovalBinding(
  recipient: ValidatedRecipient,
  binding: ResolvedTargetBinding,
  outcome: "not_started" | "unknown",
  label = "scroll target",
): void {
  const containerMatches =
    recipient.backendNodeId === binding.backendNodeId ||
    recipient.pinnedBackendNodeId === binding.backendNodeId;
  if (
    recipient.frameId !== binding.frameId ||
    recipient.sessionId !== binding.sessionId ||
    recipient.sessionIncarnation !== binding.sessionIncarnation ||
    recipient.childDocRevision !== binding.childDocRevision ||
    !approvalAncestorDepsEqual(recipient.ancestorFrameDeps, binding.ancestorFrameDeps) ||
    !containerMatches
  ) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Resolved ${label} changed after approval inspection.`,
        outcome,
        outcome === "not_started",
      ),
    );
  }
}

/**
 * Re-reads the non-sensitive approval label at the final pre-input boundary
 * and aborts with `STALE_ELEMENT_REF` if the visible label drifted since
 * approval binding. No-op when unbound, sensitive, or no label was bound.
 */
export async function assertApprovalLabelUnchanged(
  ctx: OperationContext,
  recipient: ValidatedRecipient,
  binding: ResolvedTargetBinding | undefined,
  outcome: "not_started" | "unknown",
  label = "target",
): Promise<void> {
  if (!binding || binding.sensitive || binding.label === undefined) {
    return;
  }
  const labelTargetNodeId =
    recipient.associatedControlBackendNodeId ??
    recipient.actionableOwnerBackendNodeId ??
    recipient.pinnedBackendNodeId ??
    recipient.backendNodeId;
  const labelRecipient: ValidatedRecipient =
    labelTargetNodeId === recipient.backendNodeId
      ? recipient
      : {
          ...recipient,
          backendNodeId: labelTargetNodeId,
          tagName: "",
          inputType: undefined,
        };
  const freshLabel = await readRecipientApprovalLabel(ctx, labelRecipient);
  if ((freshLabel ?? "") !== binding.label) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Target approval label changed before action dispatch (${label}).`,
        outcome,
        outcome === "not_started",
      ),
    );
  }
}

export function normalizeApprovalLabelForComparison(label: string): string {
  return label.replace(/\s+/g, " ").trim();
}

export function assertExplicitAriaLabelMatches(
  baselineCaptured: boolean,
  baselineExplicitAriaLabel: string | undefined,
  currentExplicitAriaLabel: string | undefined,
  approvedBinding: ResolvedTargetBinding,
  subject: string,
  phase: string,
  outcome: "not_started" | "unknown" = "unknown",
): void {
  if (baselineCaptured) {
    if (baselineExplicitAriaLabel !== undefined) {
      if (currentExplicitAriaLabel !== baselineExplicitAriaLabel) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            `${subject} explicit aria-label changed ${phase}.`,
            outcome,
            false,
          ),
        );
      }
      return;
    }
    if (
      currentExplicitAriaLabel !== undefined &&
      approvedBinding.label !== undefined &&
      (currentExplicitAriaLabel.length > 128 ||
        currentExplicitAriaLabel !== normalizeApprovalLabelForComparison(approvedBinding.label))
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `${subject} explicit aria-label changed ${phase}.`,
          outcome,
          false,
        ),
      );
    }
    return;
  }
  if (currentExplicitAriaLabel !== undefined && approvedBinding.label !== undefined) {
    const normalizedApproved = normalizeApprovalLabelForComparison(approvedBinding.label);
    const same =
      approvedBinding.label.length >= 128
        ? currentExplicitAriaLabel.startsWith(normalizedApproved)
        : currentExplicitAriaLabel.length <= 128 &&
          currentExplicitAriaLabel === normalizedApproved;
    if (!same) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `${subject} explicit aria-label changed ${phase}.`,
          outcome,
          false,
        ),
      );
    }
  }
}

export interface RunActionM4GateInput {
  readonly commandName: CommandName;
  readonly params: unknown;
  readonly resolvedTargets: ReadonlyArray<ResolvedTargetBinding>;
  readonly sensitive?: boolean;
  readonly textInsertingKey?: boolean;
  readonly summary: string;
  readonly actionDescription: string;
  readonly maskedFields?: Readonly<Record<string, string>>;
}

/**
 * Evaluates and consumes (or issues `APPROVAL_PENDING` for) a normal-lane
 * action via the request-scoped `M4GatePort`. No-op when `helpers.m4Gate` is
 * absent (preserves full backwards compatibility with M1–M3 tests).
 */
export async function runActionM4Gate(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
  input: RunActionM4GateInput,
): Promise<boolean> {
  if (!helpers.m4Gate) {
    return false;
  }
  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);
  const attachmentGeneration =
    helpers.attachmentGeneration ??
    ctx.getAttachmentGeneration() ??
    deps.attachmentCoordinator.getAttachmentGeneration(ctx.tabId) ??
    null;

  const originSet = new Set<string>();
  for (const t of input.resolvedTargets) {
    if (t.origin && t.origin !== "opaque") {
      originSet.add(t.origin);
    }
  }
  if (originSet.size === 0 && helpers.cachedMeta.url) {
    originSet.add(helpers.cachedMeta.url);
  }
  const targetOrigins = Array.from(originSet);
  const origin =
    input.resolvedTargets[0]?.origin && input.resolvedTargets[0].origin !== "opaque"
      ? input.resolvedTargets[0].origin
      : helpers.cachedMeta.url;

  const normalizedParamsHash = await computeNormalizedParamsHash(
    input.commandName,
    input.params,
  );

  const humanDetails: Omit<
    ApprovalHumanDetails,
    "approvalId" | "operationId" | "expiresAtMs"
  > = {
    commandName: input.commandName,
    context: "normal_lane",
    tabId: ctx.tabId,
    origin,
    targetOrigins,
    summary: input.summary,
    actionDescription: input.actionDescription,
    ...(input.sensitive !== undefined ? { sensitiveField: input.sensitive } : {}),
    ...(input.maskedFields !== undefined ? { maskedFields: input.maskedFields } : {}),
  };

  const gateResult = await helpers.m4Gate.checkOrConsume({
    context: "normal_lane",
    tabId: ctx.tabId,
    commandName: input.commandName,
    origin,
    targetOrigins,
    normalizedParamsHash,
    resolvedTargets: input.resolvedTargets,
    leaseGeneration: lease.leaseGeneration,
    attachmentGeneration,
    topDocumentGeneration: liveDocGen,
    targetFrameDocumentGeneration: liveDocGen,
    authorityRevision:
      helpers.authorityRevision ?? deps.getTabAuthorityRevision?.(ctx.tabId) ?? 0,
    ...(input.sensitive !== undefined ? { sensitive: input.sensitive } : {}),
    ...(input.textInsertingKey !== undefined ? { textInsertingKey: input.textInsertingKey } : {}),
    humanDetails,
    redactedSummary: input.summary,
  });

  if (!gateResult.ok) {
    throw new PolicyError(gateResult.error);
  }
  return gateResult.approvalConsumed ?? Boolean(helpers.m4Gate.getApprovalContinuation());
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

interface FrameDependencyLike {
  readonly frameId: string;
  readonly sessionId: string | null;
  readonly sessionIncarnation: number | null;
  readonly childDocRevision: number;
}

function assertFrameDependency(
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

export function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  if (signal.aborted) {
    const reason = signal.reason;
    return Promise.reject(
      reason instanceof Error ? reason : new DOMException("Aborted", "AbortError"),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      const reason = signal.reason;
      reject(reason instanceof Error ? reason : new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function buttonToButtonsMask(button: MouseButton): number {
  switch (button) {
    case "left":
      return 1;
    case "right":
      return 2;
    case "middle":
      return 4;
  }
}
