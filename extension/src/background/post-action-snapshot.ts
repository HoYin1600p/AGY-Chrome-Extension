import type {
  ActionDelta,
  SnapshotOutput,
  SnapshotSkipReason,
  TabRuntimeState,
} from "../shared/generated/protocol.js";
import { sanitizeOutgoingString } from "../shared/metadata.js";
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
  checkReadAuthorityFence,
  getLiveDocGen,
  isDialogActiveError,
  mapFailureReason,
  mapLaneAcquireError,
  utf8ByteLength,
} from "./post-action-snapshot-guards.js";
import { waitForDomQuiet } from "./post-action-snapshot-settle.js";
import { validateTabUrls } from "./tab-handlers-helpers.js";

export type { PostActionSnapshotDeps, PostActionSnapshotRedactor, PreActionNavState };
export { NAV_AUTO_FOLLOW_MAX_MS, POST_ACTION_PIPELINE_MAX_MS, capturePreActionNavState };

export const INLINE_TARGET_RESPONSE_BYTES = 9_472;
export const INLINE_SNAPSHOT_MAX_STATIC_TEXT_CHARS = 160;
export const INLINE_SNAPSHOT_MIN_CONTENT_BYTES = 2_048;
export const INLINE_SNAPSHOT_MAX_NODES = 400;
export const INLINE_SNAPSHOT_MAX_SERIALIZED_CONTENT_BYTES = 8_192;
export const INLINE_ACTION_MAX_RESPONSE_BYTES = 40_960;
export const MIN_INLINE_SNAPSHOT_DEADLINE_MS = 750;
export const MAX_INLINE_SNAPSHOT_TIMEOUT_MS = 2_500;
export const DIALOG_LANE_WAIT_MS = 400;
export const WAIT_LANE_WAIT_MS = 250;

export const INLINE_SNAPSHOT_PLACEHOLDER_ID = "00000000-0000-4000-8000-000000000000";

const DEADLINE_RESERVE_MS = 500;
// Covers hitPoint + startPoint + endPoint + focusedRef (~256 B); late post-capture dialogs are excluded.
const FOCUSED_REF_MARGIN_BYTES = 256;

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
  meta: { readonly url: string; readonly title: string },
): unknown {
  const candidateDelta = buildActionDelta({
    attachmentGeneration: fence.attachmentGen ?? null,
    documentGeneration: fence.docGen,
    url: meta.url,
    title: meta.title,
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

function computeAdaptiveContentBudgetBytes(
  input: CapturePostActionSnapshotInput,
  fence: BaselineFence,
  settled: boolean,
  meta: { readonly url: string; readonly title: string },
): number {
  const emptySnapshot: SnapshotOutput = {
    tabId: input.tabId,
    attachmentGeneration: fence.attachmentGen ?? "",
    documentGeneration: fence.docGen,
    url: sanitizeOutgoingString(
      input.deps.redactor ? input.deps.redactor.redactUrl(meta.url) : meta.url,
    ),
    urlTruncated: false,
    title: sanitizeOutgoingString(
      input.deps.redactor ? input.deps.redactor.redactText(meta.title) : meta.title,
    ),
    titleTruncated: false,
    nodeCount: 0,
    truncated: false,
    content: {
      origin: sanitizeOutgoingString(originFromUrlSafe(meta.url)),
      boundary: "agy-untrusted-0000000000000000",
      content: "",
    },
    refs: [],
  };
  const candidatePayload = buildCandidateResponsePayload(input, emptySnapshot, settled, fence, meta);
  const measuredEnvelopeBytes =
    utf8ByteLength(JSON.stringify(candidatePayload)) + FOCUSED_REF_MARGIN_BYTES;
  return Math.min(
    INLINE_SNAPSHOT_MAX_SERIALIZED_CONTENT_BYTES,
    Math.max(
      INLINE_SNAPSHOT_MIN_CONTENT_BYTES,
      INLINE_TARGET_RESPONSE_BYTES - measuredEnvelopeBytes,
    ),
  );
}

function exceedsResponseBudget(
  input: CapturePostActionSnapshotInput,
  snapshot: SnapshotOutput,
  snapshotSettled: boolean,
  fence: BaselineFence,
  meta: { readonly url: string; readonly title: string },
): boolean {
  const candidatePayload = buildCandidateResponsePayload(
    input,
    snapshot,
    snapshotSettled,
    fence,
    meta,
  );
  return (
    utf8ByteLength(JSON.stringify(candidatePayload)) + FOCUSED_REF_MARGIN_BYTES >
    INLINE_ACTION_MAX_RESPONSE_BYTES
  );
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

async function readAllowedPostFollowMeta(
  deps: PostActionSnapshotDeps,
  tabId: number,
  fallback: { readonly url: string; readonly title: string },
): Promise<{ readonly blocked: true } | { readonly blocked: false; readonly url: string; readonly title: string }> {
  if (!deps.tabsApi) {
    return { blocked: false, ...fallback };
  }
  try {
    const liveTab = await deps.tabsApi.get(tabId);
    if (!validateTabUrls(deps.policy, liveTab, true).ok) {
      return { blocked: true };
    }
    return {
      blocked: false,
      url: liveTab.url ?? liveTab.pendingUrl ?? fallback.url,
      title: liveTab.title ?? fallback.title,
    };
  } catch {
    return { blocked: false, ...fallback };
  }
}

async function runSingleCaptureAttempt(options: {
  readonly input: CapturePostActionSnapshotInput;
  readonly fence: BaselineFence;
  readonly meta: { readonly url: string; readonly title: string };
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

  const checkFence = async (): Promise<SnapshotSkipReason | null> => {
    if (dialogFired) {
      return "dialog_active";
    }
    const reason = await checkReadAuthorityFence(input.deps, fence, dl.signal);
    if (reason === null) {
      return null;
    }
    if (dialogFired) {
      return "dialog_active";
    }
    if (reason === "capture_failed" && dl.didTimeout()) {
      return "deadline_insufficient";
    }
    return reason;
  };

  try {
    if (!skipInitialPreCheck) {
      const preReason = await checkFence();
      if (preReason !== null) {
        return { snapshotSkippedReason: preReason };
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
    const postSettleReason = await checkFence();
    if (postSettleReason !== null) {
      return { snapshotSkippedReason: postSettleReason };
    }

    const innerBudget = computeAdaptiveContentBudgetBytes(input, fence, settled, meta);
    const captureRes = await input.deps.targetResolver.captureSnapshot(
      input.tabId,
      fence.docGen,
      {
        compact: true,
        maxNodes: INLINE_SNAPSHOT_MAX_NODES,
        maxSerializedContentBytes: innerBudget,
        maxStaticTextChars: INLINE_SNAPSHOT_MAX_STATIC_TEXT_CHARS,
        inlineFallbackInteractive: true,
        deferPublish: true,
      },
      dl.signal,
      fence.cdp,
    );
    const sanitized = sanitizeInlineSnapshot(captureRes.snapshot, input.deps.redactor);
    if (sanitized.tabId !== input.tabId || sanitized.documentGeneration !== fence.docGen) {
      return { snapshotSkippedReason: "navigation_pending" };
    }
    if (exceedsResponseBudget(input, sanitized, settled, fence, meta)) {
      return { snapshotSkippedReason: "output_budget_exceeded" };
    }
    const postCaptureReason = await checkFence();
    if (postCaptureReason !== null) {
      return { snapshotSkippedReason: postCaptureReason };
    }
    if (dl.signal.aborted || nowFn() >= captureDeadlineAtMs) {
      return {
        snapshotSkippedReason:
          dl.didTimeout() || nowFn() >= captureDeadlineAtMs
            ? "deadline_insufficient"
            : "capture_failed",
      };
    }
    if (captureRes.publish && !captureRes.publish()) {
      return { snapshotSkippedReason: "capture_failed" };
    }
    return { snapshot: sanitized, snapshotSettled: settled };
  } catch (err) {
    return {
      snapshotSkippedReason: dialogFired
        ? "dialog_active"
        : mapFailureReason(err, input.deps, fence, dl.didTimeout()),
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
  const postMeta = await readAllowedPostFollowMeta(input.deps, input.tabId, {
    url: input.url,
    title: input.title,
  });
  if (postMeta.blocked) {
    return { snapshotSkippedReason: "blocked_origin" };
  }
  return runSingleCaptureAttempt({
    input,
    fence: { ...fence, docGen: followOutcome.docGen, navRev: followOutcome.navRev },
    meta: postMeta,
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
  captureDeadlineAtMs: number,
  nowFn: () => number,
  parentSignal: AbortSignal,
  skipInitialPreCheck: boolean,
  preState: PreActionNavState | undefined,
): Promise<PostActionSnapshotOutcome> {
  const first = await runSingleCaptureAttempt({
    input,
    fence,
    meta: { url: input.url, title: input.title },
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
    try {
      initialPreReason = await checkReadAuthorityFence(deps, fence, preDl.signal);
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
      return await runCapturePipeline(input, fence, captureDeadlineAtMs, nowFn, signal, true, preState);
    }

    const waitMs = Math.min(
      input.laneWaitMs ?? WAIT_LANE_WAIT_MS,
      Math.max(1, captureDeadlineAtMs - nowFn()),
    );
    const acquireCtl = makeDeadlineController(signal, waitMs);
    let entered = false;
    try {
      return await deps.scheduler.runNormalLane(
        tabId,
        lease,
        captureDeadlineAtMs,
        acquireCtl.signal,
        async (laneCtx) => {
          entered = true;
          acquireCtl.cancelTimer();
          const laneFence: BaselineFence = { ...fence, cdp: laneCtx.scopedCdp, ctx: laneCtx };
          return runCapturePipeline(
            input,
            laneFence,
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
          ? mapFailureReason(err, deps, fence, false)
          : mapLaneAcquireError(err, deps, fence, acquireCtl.didTimeout()),
      };
    } finally {
      acquireCtl.dispose();
    }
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