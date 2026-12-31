import type {
  ActionDelta,
  SnapshotOutput,
  SnapshotSkipReason,
  TabRuntimeState,
} from "../shared/generated/protocol.js";
import { sanitizeOutgoingString, truncateMetadata } from "../shared/metadata.js";
import { buildActionDelta } from "./action-delta.js";
import type { OperationContext } from "./m3-ports.js";
import type { LeaseRecord } from "./min-policy.js";
import {
  NAV_AUTO_FOLLOW_MAX_MS,
  POST_ACTION_PIPELINE_MAX_MS,
  type PreActionNavState,
  capturePreActionNavState,
  followPendingNavigation,
  hasNavigationDrift,
} from "./post-action-nav-follow.js";
import {
  type BaselineFence,
  type PostActionSnapshotDeps,
  type PostActionSnapshotRedactor,
  type ValidatedTabMeta,
  checkReadAuthorityFence,
  getLiveDocGen,
  isDialogActiveError,
  mapFailureReason,
  mapLaneAcquireError,
  utf8ByteLength,
} from "./post-action-snapshot-guards.js";
import { waitForDomQuiet } from "./post-action-snapshot-settle.js";

export type { PostActionSnapshotDeps, PostActionSnapshotRedactor, PreActionNavState };
export { NAV_AUTO_FOLLOW_MAX_MS, POST_ACTION_PIPELINE_MAX_MS, capturePreActionNavState };

export const INLINE_TARGET_RESPONSE_BYTES = 9_472;
export const INLINE_SPILL_CUTOFF_BYTES = 10_240;
export const INLINE_SNAPSHOT_MAX_STATIC_TEXT_CHARS = 160;
export const INLINE_SNAPSHOT_MAX_NODES = 400;
export const INLINE_SNAPSHOT_MAX_SERIALIZED_CONTENT_BYTES = 8_192;
export const MIN_INLINE_SNAPSHOT_DEADLINE_MS = 750;
export const MAX_INLINE_SNAPSHOT_TIMEOUT_MS = 2_500;
export const DIALOG_LANE_WAIT_MS = 400;
export const WAIT_LANE_WAIT_MS = 250;

export const INLINE_SNAPSHOT_PLACEHOLDER_ID = "00000000-0000-4000-8000-000000000000";

const DEADLINE_RESERVE_MS = 500;
// Covers hitPoint + startPoint + endPoint + focusedRef (~256 B); late post-capture dialogs are excluded.
const FOCUSED_REF_MARGIN_BYTES = 256;
// Accounts for the second JSON escaping pass in the MCP CallToolResult text wrapper:
// short links (e.g. `[@e1] link ""\n`) expand by up to ~1.29x vs single-pass JSON.
const INLINE_DOUBLE_ESCAPE_DIVISOR = 1.3;

export interface InlineSnapshotDeltaFields {
  readonly snapshot?: SnapshotOutput;
  readonly snapshotSettled?: boolean;
  readonly snapshotSkippedReason?: SnapshotSkipReason;
}

export type PostActionSnapshotOutcome =
  | { readonly snapshot: SnapshotOutput; readonly snapshotSettled: boolean }
  | { readonly snapshotSkippedReason: SnapshotSkipReason };

export interface CapturePostActionSnapshotInput {
  readonly deps: PostActionSnapshotDeps;
  readonly tabId: number;
  readonly lease: LeaseRecord;
  readonly deadlineAtMs: number;
  readonly signal: AbortSignal;
  readonly summary: string;
  readonly url: string;
  readonly title: string;
  readonly runtimeState: TabRuntimeState;
  readonly skipSnapshotSettle?: boolean;
  /** Present when caller already owns the tab's normal lane. */
  readonly ctx?: OperationContext;
  /** When true (and `ctx` omitted), acquire normal lane for up to `laneWaitMs`. */
  readonly acquireNormalLane?: boolean;
  readonly laneWaitMs?: number;
  readonly scriptedSelectFallback?: boolean;
  readonly zeroDeltaScroll?: boolean;
  readonly allowNavigationFollow?: boolean;
  readonly preActionNavState?: PreActionNavState;
  readonly authorityRevision?: number;
  readonly estimateCandidateResponse?: (candidateDelta: ActionDelta) => unknown;
}

function originFromUrlSafe(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : rawUrl;
  } catch {
    return rawUrl || "about:blank";
  }
}

function sanitizeInlineSnapshot(
  snapshot: SnapshotOutput,
  redactor: PostActionSnapshotRedactor | undefined,
): SnapshotOutput {
  const safeUrl = sanitizeOutgoingString(
    redactor ? redactor.redactUrl(snapshot.url) : snapshot.url,
  );
  const safeTitle = sanitizeOutgoingString(
    redactor ? redactor.redactText(snapshot.title) : snapshot.title,
  );
  const rawContent = redactor?.redactUntrusted
    ? redactor.redactUntrusted(snapshot.content)
    : {
        ...snapshot.content,
        content: redactor ? redactor.redactText(snapshot.content.content) : snapshot.content.content,
      };
  return {
    ...snapshot,
    url: safeUrl,
    title: safeTitle,
    content: {
      origin: sanitizeOutgoingString(rawContent.origin),
      boundary: sanitizeOutgoingString(rawContent.boundary),
      content: sanitizeOutgoingString(rawContent.content),
    },
    refs: [],
  };
}

function buildCandidateResponsePayload(
  input: CapturePostActionSnapshotInput,
  snapshot: SnapshotOutput,
  snapshotSettled: boolean,
  fence: BaselineFence,
  meta: {
    readonly url: string;
    readonly title: string;
    readonly urlTruncated?: boolean;
    readonly titleTruncated?: boolean;
  },
): unknown {
  const candidateDelta = buildActionDelta({
    attachmentGeneration: fence.attachmentGen ?? null,
    documentGeneration: fence.docGen,
    url: meta.url,
    urlTruncated: meta.urlTruncated,
    title: meta.title,
    titleTruncated: meta.titleTruncated,
    focusedRef: null,
    runtimeState: input.runtimeState,
    dialog: null,
    summary: input.summary,
    scriptedSelectFallback: input.scriptedSelectFallback,
    zeroDeltaScroll: input.zeroDeltaScroll,
    redactor: input.deps.redactor,
    snapshot,
    snapshotSettled,
  });
  return input.estimateCandidateResponse
    ? input.estimateCandidateResponse(candidateDelta)
    : {
        v: 1,
        kind: "response",
        id: INLINE_SNAPSHOT_PLACEHOLDER_ID,
        body: {
          status: "ok",
          result: { tool: "browser_action", data: { tabId: input.tabId, delta: candidateDelta } },
        },
      };
}

/**
 * Measures serialized MCP `CallToolResult` JSON byte length (matching
 * `crates/agy-mcp/src/tools/mod.rs:857-887`, including text-block wrapper
 * and double JSON escaping of quotes/backslashes/control chars).
 */
function measureMcpResponseBytes(candidatePayload: unknown): number {
  const innerJson = JSON.stringify(candidatePayload);
  return utf8ByteLength(
    JSON.stringify({
      content: [{ type: "text", text: innerJson }],
      isError: false,
    }),
  );
}

function measureResponseBytesWithSnapshot(
  input: CapturePostActionSnapshotInput,
  snapshot: SnapshotOutput,
  snapshotSettled: boolean,
  fence: BaselineFence,
): number {
  const candidatePayload = buildCandidateResponsePayload(input, snapshot, snapshotSettled, fence, {
    url: snapshot.url,
    urlTruncated: snapshot.urlTruncated,
    title: snapshot.title,
    titleTruncated: snapshot.titleTruncated,
  });
  return measureMcpResponseBytes(candidatePayload) + FOCUSED_REF_MARGIN_BYTES;
}

function computeAdaptiveContentBudgetBytes(
  input: CapturePostActionSnapshotInput,
  fence: BaselineFence,
  settled: boolean,
  meta: ValidatedTabMeta,
): number {
  const redactor = input.deps.redactor;
  const placeholderUrl = truncateMetadata(
    sanitizeOutgoingString(redactor ? redactor.redactUrl(meta.url) : meta.url),
  );
  const placeholderTitle = truncateMetadata(
    sanitizeOutgoingString(redactor ? redactor.redactText(meta.title) : meta.title),
  );
  const emptySnapshot: SnapshotOutput = {
    tabId: input.tabId,
    attachmentGeneration: fence.attachmentGen ?? "",
    documentGeneration: fence.docGen,
    url: placeholderUrl.value,
    urlTruncated: placeholderUrl.truncated,
    title: placeholderTitle.value,
    titleTruncated: placeholderTitle.truncated,
    nodeCount: 0,
    truncated: false,
    content: {
      origin: sanitizeOutgoingString(originFromUrlSafe(placeholderUrl.value)),
      boundary: "agy-untrusted-0000000000000000",
      content: "",
    },
    refs: [],
  };
  const measuredEnvelopeBytes = measureResponseBytesWithSnapshot(input, emptySnapshot, settled, fence);
  const available = INLINE_TARGET_RESPONSE_BYTES - measuredEnvelopeBytes;
  if (available <= 0) {
    return 0;
  }
  const conservativeBudget = Math.floor(available / INLINE_DOUBLE_ESCAPE_DIVISOR);
  if (conservativeBudget <= 0) {
    return 0;
  }
  return Math.min(INLINE_SNAPSHOT_MAX_SERIALIZED_CONTENT_BYTES, conservativeBudget);
}

function computeTighterRecaptureBudget(options: {
  readonly input: CapturePostActionSnapshotInput;
  readonly sanitized: SnapshotOutput;
  readonly settled: boolean;
  readonly fence: BaselineFence;
  readonly previousBudget: number;
  readonly actualBytes: number;
}): number {
  const { input, sanitized, settled, fence, previousBudget, actualBytes } = options;
  const emptyWithActualMeta = measureResponseBytesWithSnapshot(
    input,
    { ...sanitized, content: { ...sanitized.content, content: "" } },
    settled,
    fence,
  );
  const targetContentSpace = INLINE_TARGET_RESPONSE_BYTES - emptyWithActualMeta;
  const actualContentCost = actualBytes - emptyWithActualMeta;
  if (targetContentSpace <= 0 || actualContentCost <= 0 || previousBudget <= 1) {
    return 0;
  }
  const rawEscapedContentBytes = Math.max(
    0,
    utf8ByteLength(JSON.stringify(sanitized.content.content)) - 2,
  );
  const baseBytes = Math.min(
    previousBudget,
    rawEscapedContentBytes > 0 ? rawEscapedContentBytes : previousBudget,
  );
  const ratio = Math.min(1, targetContentSpace / actualContentCost);
  return Math.min(previousBudget - 1, Math.floor(baseBytes * ratio * 0.9));
}

function makeDeadlineController(parentSignal: AbortSignal, remainingMs: number) {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = (): void => {
    controller.abort(parentSignal.reason ?? new DOMException("Aborted", "AbortError"));
  };
  if (parentSignal.aborted) {
    onParentAbort();
  } else {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("Snapshot deadline reached", "AbortError"));
  }, Math.max(1, remainingMs));
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    abort: (reason: Error) => {
      if (!controller.signal.aborted) controller.abort(reason);
    },
    cancelTimer: () => {
      clearTimeout(timer);
    },
    dispose: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}

async function captureBoundedSnapshot(options: {
  readonly input: CapturePostActionSnapshotInput;
  readonly fence: BaselineFence;
  readonly liveMeta: ValidatedTabMeta;
  readonly settled: boolean;
  readonly captureDeadlineAtMs: number;
  readonly nowFn: () => number;
  readonly signal: AbortSignal;
  readonly parentSignal: AbortSignal;
  readonly didTimeout: () => boolean;
}): Promise<
  | { readonly ok: true; readonly sanitized: SnapshotOutput; readonly publish?: () => boolean }
  | { readonly ok: false; readonly reason: SnapshotSkipReason }
> {
  const {
    input,
    fence,
    liveMeta,
    settled,
    captureDeadlineAtMs,
    nowFn,
    signal,
    parentSignal,
    didTimeout,
  } = options;
  const classifyAbortOrDeadline = (): SnapshotSkipReason => {
    if (fence.isDialogOpened() || input.deps.dialogCoordinator.hasActiveDialog(input.tabId)) {
      return "dialog_active";
    }
    if (didTimeout() || (!parentSignal.aborted && nowFn() >= captureDeadlineAtMs)) {
      return "deadline_insufficient";
    }
    return "capture_failed";
  };
  const invokeCapture = (budget: number) =>
    input.deps.targetResolver.captureSnapshot(
      input.tabId,
      fence.docGen,
      {
        compact: true,
        maxNodes: INLINE_SNAPSHOT_MAX_NODES,
        maxSerializedContentBytes: budget,
        maxStaticTextChars: INLINE_SNAPSHOT_MAX_STATIC_TEXT_CHARS,
        inlineFallbackInteractive: true,
        deferPublish: true,
      },
      signal,
      fence.cdp,
    );

  const innerBudget = computeAdaptiveContentBudgetBytes(input, fence, settled, liveMeta);
  if (innerBudget <= 0) {
    return { ok: false, reason: "output_budget_exceeded" };
  }
  const captureRes = await invokeCapture(innerBudget);
  const sanitized = sanitizeInlineSnapshot(captureRes.snapshot, input.deps.redactor);
  if (sanitized.tabId !== input.tabId || sanitized.documentGeneration !== fence.docGen) {
    return { ok: false, reason: "navigation_pending" };
  }
  const actualBytes = measureResponseBytesWithSnapshot(input, sanitized, settled, fence);
  if (actualBytes <= INLINE_SPILL_CUTOFF_BYTES) {
    return { ok: true, sanitized, publish: captureRes.publish };
  }

  const tighterBudget = computeTighterRecaptureBudget({
    input,
    sanitized,
    settled,
    fence,
    previousBudget: innerBudget,
    actualBytes,
  });
  if (tighterBudget <= 0) {
    return { ok: false, reason: "output_budget_exceeded" };
  }
  if (signal.aborted || nowFn() >= captureDeadlineAtMs) {
    return { ok: false, reason: classifyAbortOrDeadline() };
  }
  const retryRes = await invokeCapture(tighterBudget);
  if (signal.aborted || nowFn() >= captureDeadlineAtMs) {
    return { ok: false, reason: classifyAbortOrDeadline() };
  }
  const retrySanitized = sanitizeInlineSnapshot(retryRes.snapshot, input.deps.redactor);
  if (retrySanitized.tabId !== input.tabId || retrySanitized.documentGeneration !== fence.docGen) {
    return { ok: false, reason: "navigation_pending" };
  }
  const retryBytes = measureResponseBytesWithSnapshot(input, retrySanitized, settled, fence);
  if (retryBytes > INLINE_SPILL_CUTOFF_BYTES) {
    return { ok: false, reason: "output_budget_exceeded" };
  }
  return { ok: true, sanitized: retrySanitized, publish: retryRes.publish };
}

async function runSingleCaptureAttempt(options: {
  readonly input: CapturePostActionSnapshotInput;
  readonly fence: BaselineFence;
  readonly meta: ValidatedTabMeta;
  readonly captureDeadlineAtMs: number;
  readonly nowFn: () => number;
  readonly parentSignal: AbortSignal;
  readonly skipInitialPreCheck: boolean;
  readonly forceSettle: boolean;
}): Promise<PostActionSnapshotOutcome> {
  const { input, fence, meta, captureDeadlineAtMs, nowFn, parentSignal, skipInitialPreCheck, forceSettle } =
    options;
  const remainingMs = captureDeadlineAtMs - nowFn();
  if (remainingMs <= 0) {
    return { snapshotSkippedReason: "deadline_insufficient" };
  }

  const dl = makeDeadlineController(parentSignal, remainingMs);
  let dialogFired = false;
  const unsubDialog = input.deps.dialogCoordinator.subscribeDialogOpening(input.tabId, () => {
    dialogFired = true;
    dl.abort(new DOMException("Dialog opened", "AbortError"));
  });

  const checkFence = async (): Promise<{
    readonly reason: SnapshotSkipReason | null;
    readonly meta?: ValidatedTabMeta;
  }> => {
    if (dialogFired) {
      return { reason: "dialog_active" };
    }
    const res = await checkReadAuthorityFence(input.deps, fence, dl.signal);
    if (res.reason === null) {
      return res;
    }
    if (dialogFired) {
      return { reason: "dialog_active" };
    }
    if (res.reason === "capture_failed" && dl.didTimeout()) {
      return { reason: "deadline_insufficient" };
    }
    return { reason: res.reason };
  };

  try {
    let liveMeta = meta;
    if (!skipInitialPreCheck) {
      const preCheck = await checkFence();
      if (preCheck.reason !== null) {
        return { snapshotSkippedReason: preCheck.reason };
      }
      if (preCheck.meta) {
        liveMeta = preCheck.meta;
      }
    }

    let settled = false;
    const shouldSettle = forceSettle || !input.skipSnapshotSettle;
    if (shouldSettle && fence.cdp) {
      settled = (
        await waitForDomQuiet({
          tabId: input.tabId,
          cdp: fence.cdp,
          attachmentGeneration: fence.attachmentGen,
          frameId: input.deps.targetResolver.getRootFrameId?.(input.tabId),
          signal: dl.signal,
          remainingMs: captureDeadlineAtMs - nowFn(),
          config: input.deps.snapshotSettleConfig,
          shouldAbortSettle: () => dialogFired || hasNavigationDrift(input.deps, fence),
        })
      ).settled;
    }
    const postSettle = await checkFence();
    if (postSettle.reason !== null) {
      return { snapshotSkippedReason: postSettle.reason };
    }
    if (postSettle.meta) {
      liveMeta = postSettle.meta;
    }

    const bounded = await captureBoundedSnapshot({
      input,
      fence,
      liveMeta,
      settled,
      captureDeadlineAtMs,
      nowFn,
      signal: dl.signal,
      parentSignal,
      didTimeout: dl.didTimeout,
    });
    if (!bounded.ok) {
      return { snapshotSkippedReason: dialogFired ? "dialog_active" : bounded.reason };
    }
    const postCapture = await checkFence();
    if (postCapture.reason !== null) {
      return { snapshotSkippedReason: postCapture.reason };
    }
    if (dl.signal.aborted || nowFn() >= captureDeadlineAtMs) {
      return {
        snapshotSkippedReason:
          dl.didTimeout() || nowFn() >= captureDeadlineAtMs
            ? "deadline_insufficient"
            : "capture_failed",
      };
    }
    if (bounded.publish && !bounded.publish()) {
      return { snapshotSkippedReason: "capture_failed" };
    }
    return { snapshot: bounded.sanitized, snapshotSettled: settled };
  } catch (err) {
    return {
      snapshotSkippedReason: dialogFired
        ? "dialog_active"
        : mapFailureReason(
            err,
            input.deps,
            fence,
            dl.didTimeout() || (!parentSignal.aborted && nowFn() >= captureDeadlineAtMs),
          ),
    };
  } finally {
    unsubDialog();
    dl.dispose();
  }
}

async function followAndRecapture(options: {
  readonly input: CapturePostActionSnapshotInput;
  readonly fence: BaselineFence;
  readonly preState: PreActionNavState;
  readonly captureDeadlineAtMs: number;
  readonly nowFn: () => number;
  readonly parentSignal: AbortSignal;
}): Promise<PostActionSnapshotOutcome> {
  const { input, fence, preState, captureDeadlineAtMs, nowFn, parentSignal } = options;
  const followOutcome = await followPendingNavigation({
    deps: input.deps,
    fence,
    preState,
    pipelineDeadlineAtMs: captureDeadlineAtMs,
    parentSignal,
  });
  if (followOutcome.kind === "skip") {
    return { snapshotSkippedReason: followOutcome.reason };
  }
  // skipInitialPreCheck: false runs abort-aware checkReadAuthorityFence raced against
  // parentSignal and captureDeadlineAtMs, returning validated live metadata (or blocked_origin)
  // without any un-raced tabs.get call.
  return runSingleCaptureAttempt({
    input,
    fence: { ...fence, docGen: followOutcome.docGen, navRev: followOutcome.navRev },
    meta: { url: input.url, title: input.title },
    captureDeadlineAtMs,
    nowFn,
    parentSignal,
    skipInitialPreCheck: false,
    forceSettle: true,
  });
}

async function runCapturePipeline(
  input: CapturePostActionSnapshotInput,
  fence: BaselineFence,
  meta: ValidatedTabMeta,
  captureDeadlineAtMs: number,
  nowFn: () => number,
  parentSignal: AbortSignal,
  skipInitialPreCheck: boolean,
  preState: PreActionNavState | undefined,
): Promise<PostActionSnapshotOutcome> {
  const first = await runSingleCaptureAttempt({
    input,
    fence,
    meta,
    captureDeadlineAtMs,
    nowFn,
    parentSignal,
    skipInitialPreCheck,
    forceSettle: false,
  });
  if (
    "snapshot" in first ||
    first.snapshotSkippedReason !== "navigation_pending" ||
    !input.allowNavigationFollow ||
    !preState
  ) {
    return first;
  }
  return followAndRecapture({ input, fence, preState, captureDeadlineAtMs, nowFn, parentSignal });
}

async function runWithOptionalNormalLane(options: {
  readonly input: CapturePostActionSnapshotInput;
  readonly fence: BaselineFence;
  readonly initialMeta: ValidatedTabMeta;
  readonly captureDeadlineAtMs: number;
  readonly nowFn: () => number;
  readonly signal: AbortSignal;
  readonly preState: PreActionNavState | undefined;
}): Promise<PostActionSnapshotOutcome> {
  const { input, fence, initialMeta, captureDeadlineAtMs, nowFn, signal, preState } = options;
  const waitMs = Math.min(
    input.laneWaitMs ?? WAIT_LANE_WAIT_MS,
    Math.max(1, captureDeadlineAtMs - nowFn()),
  );
  const acquireCtl = makeDeadlineController(signal, waitMs);
  let entered = false;
  try {
    return await input.deps.scheduler!.runNormalLane(
      input.tabId,
      input.lease,
      captureDeadlineAtMs,
      acquireCtl.signal,
      async (laneCtx) => {
        entered = true;
        acquireCtl.cancelTimer();
        const laneFence: BaselineFence = { ...fence, cdp: laneCtx.scopedCdp, ctx: laneCtx };
        return runCapturePipeline(
          input,
          laneFence,
          initialMeta,
          captureDeadlineAtMs,
          nowFn,
          laneCtx.signal,
          false,
          preState,
        );
      },
    );
  } catch (err) {
    return {
      snapshotSkippedReason: entered
        ? mapFailureReason(err, input.deps, fence, false)
        : mapLaneAcquireError(err, input.deps, fence, acquireCtl.didTimeout()),
    };
  } finally {
    acquireCtl.dispose();
  }
}

/**
 * Captures an optional, compact, bounded post-action snapshot with full
 * read-authority fencing, adaptive response budgeting, optional single
 * navigation auto-follow, and prepare-and-publish ref semantics.
 *
 * Strictly non-throwing: an already-confirmed action is never failed by
 * inline snapshot capture.
 */
export async function capturePostActionSnapshot(
  input: CapturePostActionSnapshotInput,
): Promise<PostActionSnapshotOutcome> {
  const { deps, tabId, lease, deadlineAtMs, signal } = input;
  const nowFn = deps.now ?? Date.now;
  let dialogOpened = false;
  let onDialogOpenedAbort: (() => void) | undefined;
  const unsubDialog = deps.dialogCoordinator.subscribeDialogOpening(tabId, () => {
    dialogOpened = true;
    onDialogOpenedAbort?.();
  });

  try {
    if (deadlineAtMs - nowFn() < MIN_INLINE_SNAPSHOT_DEADLINE_MS) {
      return { snapshotSkippedReason: "deadline_insufficient" };
    }
    const maxPipelineMs = input.allowNavigationFollow
      ? POST_ACTION_PIPELINE_MAX_MS
      : MAX_INLINE_SNAPSHOT_TIMEOUT_MS;
    const captureDeadlineAtMs = Math.min(
      deadlineAtMs - DEADLINE_RESERVE_MS,
      nowFn() + maxPipelineMs,
    );
    const token = deps.policy.makeOwnershipToken?.(lease);
    const fence: BaselineFence = {
      tabId,
      docGen: getLiveDocGen(deps.policy, tabId, lease.documentGeneration),
      attachmentGen:
        input.ctx?.getAttachmentGeneration() ??
        deps.attachmentCoordinator.getAttachmentGeneration(tabId),
      physicalAttachId: deps.attachmentCoordinator.getPhysicalAttachId?.(tabId),
      navRev: deps.targetResolver.getTabNavRevision?.(tabId),
      authorityRev: input.authorityRevision ?? deps.getTabAuthorityRevision?.(tabId),
      token,
      cdp: input.ctx?.scopedCdp ?? deps.cdp,
      isDialogOpened: () => dialogOpened,
      ctx: input.ctx,
    };
    const preState: PreActionNavState | undefined = input.allowNavigationFollow
      ? (input.preActionNavState ?? {
          loaderId: deps.lifecycleTracker?.getCurrentLoaderId(tabId) ?? null,
          docGen: fence.docGen,
          navRev: fence.navRev,
          dispatchTs: nowFn(),
        })
      : undefined;

    const initialRemainingMs = captureDeadlineAtMs - nowFn();
    if (initialRemainingMs <= 0) {
      return { snapshotSkippedReason: "deadline_insufficient" };
    }
    const preDl = makeDeadlineController(signal, initialRemainingMs);
    onDialogOpenedAbort = () => preDl.abort(new DOMException("Dialog opened", "AbortError"));
    let initialPreReason: SnapshotSkipReason | null;
    let initialMeta: ValidatedTabMeta = { url: input.url, title: input.title };
    try {
      const preCheck = await checkReadAuthorityFence(deps, fence, preDl.signal);
      initialPreReason = preCheck.reason;
      if (preCheck.reason === null && preCheck.meta) {
        initialMeta = preCheck.meta;
      }
      if (initialPreReason !== null) {
        if (dialogOpened) {
          initialPreReason = "dialog_active";
        } else if (initialPreReason === "capture_failed" && preDl.didTimeout()) {
          initialPreReason = "deadline_insufficient";
        }
      }
    } finally {
      onDialogOpenedAbort = undefined;
      preDl.dispose();
    }
    if (initialPreReason !== null && !(initialPreReason === "navigation_pending" && input.allowNavigationFollow)) {
      return { snapshotSkippedReason: initialPreReason };
    }
    if (!input.acquireNormalLane || input.ctx || !deps.scheduler) {
      if (initialPreReason === "navigation_pending" && input.allowNavigationFollow && preState) {
        return await followAndRecapture({
          input,
          fence,
          preState,
          captureDeadlineAtMs,
          nowFn,
          parentSignal: signal,
        });
      }
      return await runCapturePipeline(
        input,
        fence,
        initialMeta,
        captureDeadlineAtMs,
        nowFn,
        signal,
        true,
        preState,
      );
    }

    return await runWithOptionalNormalLane({
      input,
      fence,
      initialMeta,
      captureDeadlineAtMs,
      nowFn,
      signal,
      preState,
    });
  } catch (err) {
    return {
      snapshotSkippedReason:
        dialogOpened || isDialogActiveError(err) ? "dialog_active" : "capture_failed",
    };
  } finally {
    unsubDialog();
  }
}

/**
 * Normalizes a `PostActionSnapshotOutcome` into optional `ActionDelta` fields
 * so callers avoid duplicating `"snapshot" in outcome` branching.
 */
export async function captureInlineSnapshotFields(
  input: CapturePostActionSnapshotInput,
): Promise<InlineSnapshotDeltaFields> {
  const outcome = await capturePostActionSnapshot(input);
  return "snapshot" in outcome
    ? { snapshot: outcome.snapshot, snapshotSettled: outcome.snapshotSettled }
    : { snapshotSkippedReason: outcome.snapshotSkippedReason };
}

/**
 * Runs `captureInlineSnapshotFields` only when `includeSnapshot` is enabled,
 * passing through the caller's post-action delta context.
 */
export async function captureOptionalPostActionSnapshotFields(
  enabled: boolean,
  input: CapturePostActionSnapshotInput,
): Promise<InlineSnapshotDeltaFields> {
  if (!enabled) {
    return {};
  }
  return captureInlineSnapshotFields(input);
}

/**
 * Normalizes tab execution state to `"idle"` for confirmed/completed actions
 * when no dialog is active so response budgets and final deltas agree.
 */
export function resolvePostActionRuntimeState(
  rawState: TabRuntimeState,
  phase: string,
  hasDialog: boolean,
): TabRuntimeState {
  return (phase === "confirmed" || phase === "completed") &&
    !hasDialog &&
    rawState.execution === "executing"
    ? { ...rawState, execution: "idle" }
    : rawState;
}
