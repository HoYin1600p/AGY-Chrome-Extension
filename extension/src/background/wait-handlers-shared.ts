import type {
  ActionDelta,
  ElementWaitState,
  ErrorCode,
  UntrustedPageContent,
  WaitInput,
  WaitOutput,
} from "../shared/generated/protocol.js";
import {
  type ActionDeltaRedactor,
  buildActionDelta,
  formatStrictUntrustedContent,
} from "./action-delta.js";
import {
  DEADLINE_RESERVE_MS,
  delayWithAbort,
  resolveLiveDocGen,
} from "./action-dispatch.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  ActionTargetPort,
  ActionTargetResolverPort,
  AttachmentCoordinatorPort,
  DialogCoordinatorPort,
  LifecycleTrackerPort,
  RefStateInspection,
  RequestEnvelope,
  RequesterContext,
  TabSchedulerPort,
} from "./m3-ports.js";
import type { ApprovalStorePort, DownloadTrackerPort, RedactorPort } from "./m4-ports.js";
import {
  type LeaseRecord,
  type MinPolicy,
  type OwnershipToken,
  PolicyError,
  makeProtocolError,
} from "./min-policy.js";
import type { PostActionSnapshotSettleConfig } from "./post-action-snapshot-settle.js";
import { readTabWithBoundedAbort } from "./post-action-snapshot-guards.js";
import type { WebNavigationCommittedEventLike } from "./navigation-wait-types.js";
import type { TabsApiLike } from "./tab-handlers.js";
import { getDisplayTabUrl, validateTabUrls } from "./tab-handlers-helpers.js";

export const DEFAULT_POLL_INTERVAL_MS = 100;
export const WAIT_META_READ_CAP_MS = 500;
export const DIALOG_INTERRUPTED_SUMMARY = "Wait interrupted: dialog active";

export interface WaitWebNavigationApiLike {
  readonly onCommitted?: WebNavigationCommittedEventLike;
  readonly onHistoryStateUpdated?: WebNavigationCommittedEventLike;
  readonly onReferenceFragmentUpdated?: WebNavigationCommittedEventLike;
}

export type WaitRedactor = ActionDeltaRedactor & Partial<Pick<RedactorPort, "redactUntrusted">>;

export interface WaitHandlersDeps {
  readonly policy: MinPolicy;
  readonly cdp: CdpPort;
  readonly tabsApi?: TabsApiLike;
  readonly webNavigationApi?: WaitWebNavigationApiLike;
  readonly targetResolver: ActionTargetResolverPort;
  readonly actionTarget: ActionTargetPort;
  readonly attachmentCoordinator: AttachmentCoordinatorPort;
  readonly dialogCoordinator: DialogCoordinatorPort;
  readonly lifecycleTracker: LifecycleTrackerPort;
  readonly scheduler: TabSchedulerPort;
  readonly approvalStore?: ApprovalStorePort;
  readonly downloadTracker?: DownloadTrackerPort;
  readonly getIdentity?: () => {
    readonly profileId: string;
    readonly browserSessionId: string;
  };
  readonly isPaused?: () => boolean;
  readonly now?: () => number;
  readonly perfNow?: () => number;
  readonly pollIntervalMs?: number;
  readonly redactor?: WaitRedactor;
  readonly getTabAuthorityRevision?: (tabId: number) => number;
  readonly snapshotSettleConfig?: PostActionSnapshotSettleConfig;
}

export type WaitCondition = WaitInput["condition"];

export interface ApprovalWaitContext {
  readonly deps: WaitHandlersDeps;
  readonly env: RequestEnvelope;
  readonly tabId: number;
  readonly condition: Extract<WaitCondition, { kind: "approval" }>;
  readonly requestedTimeoutMs: number;
  readonly deadlineAtMs: number;
  readonly signal: AbortSignal;
  readonly wallNow: () => number;
  readonly perfNow: () => number;
}

export interface ActiveWaitContext {
  readonly deps: WaitHandlersDeps;
  readonly tabId: number;
  readonly lease: LeaseRecord;
  readonly signal: AbortSignal;
  readonly waitSignal: AbortSignal;
  readonly ownershipToken: OwnershipToken | undefined;
  readonly pollIntervalMs: number;
  readonly wallDeadlineAtMs: number;
  readonly isTimedOut: () => boolean;
  readonly isInterruptedByDialog: () => boolean;
  readonly remainingMs: () => number;
  readonly isLeaseCurrent: () => boolean;
  readonly assertLeaseCurrent: () => void;
  readonly abortWait: (reason: unknown) => void;
  readonly recordCachedMeta: (meta: { readonly url: string; readonly title: string }) => void;
  readonly makeResult: (
    satisfied: boolean,
    summary: string,
    matchedValue?: UntrustedPageContent | null,
  ) => Promise<WaitOutput>;
}

export interface WaitBudget {
  readonly wallDeadlineAtMs: number;
  readonly effectiveTimeoutMs: number;
  readonly elapsedMs: () => number;
  readonly remainingMs: () => number;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function isStaleElementError(err: unknown): boolean {
  return err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF";
}

export function makeWaitError(
  code: ErrorCode,
  message: string,
  retryable = false,
): PolicyError {
  return new PolicyError(makeProtocolError(code, message, "not_started", retryable));
}

export function makeCancelledError(): PolicyError {
  return makeWaitError("CANCELLED", "Wait cancelled by caller.");
}

export function makeStaleRefError(message: string): PolicyError {
  return makeWaitError("STALE_ELEMENT_REF", message, true);
}

export function computeWaitBudget(
  wallNow: () => number,
  perfNow: () => number,
  deadlineAtMs: number,
  requestedTimeoutMs: number,
): WaitBudget {
  const startWallMs = wallNow();
  const startMonoMs = perfNow();
  const envelopeRemainingMs = Math.max(0, deadlineAtMs - startWallMs - DEADLINE_RESERVE_MS);
  const effectiveTimeoutMs = Math.min(requestedTimeoutMs, envelopeRemainingMs);
  const monoDeadlineMs = startMonoMs + effectiveTimeoutMs;
  return {
    wallDeadlineAtMs: startWallMs + effectiveTimeoutMs,
    effectiveTimeoutMs,
    elapsedMs: (): number => Math.max(0, Math.round(perfNow() - startMonoMs)),
    remainingMs: (): number => Math.max(0, monoDeadlineMs - perfNow()),
  };
}

export function isDialogInterrupted(ctx: ActiveWaitContext): boolean {
  return ctx.isInterruptedByDialog() || ctx.deps.dialogCoordinator.hasActiveDialog(ctx.tabId);
}

export function assertNotCancelled(ctx: ActiveWaitContext): void {
  if (ctx.signal.aborted && !ctx.isTimedOut()) {
    throw makeCancelledError();
  }
}

export function matchesUrlPattern(url: string, pattern: string, exact: boolean): boolean {
  return exact ? url === pattern : url.includes(pattern);
}

export function isRefStateSatisfied(
  state: ElementWaitState,
  inspection: RefStateInspection,
): boolean {
  switch (state) {
    case "attached":
      return inspection.attached;
    case "detached":
      return (
        !inspection.attached &&
        (inspection.reason === "disconnected" ||
          inspection.reason === "not_found" ||
          inspection.reason === "doc_replaced")
      );
    case "visible":
      return inspection.attached && inspection.visible;
    case "hidden":
      return (
        !inspection.visible &&
        (inspection.reason === "hidden" ||
          inspection.reason === "disconnected" ||
          inspection.reason === "not_found" ||
          inspection.reason === "doc_replaced")
      );
    case "enabled":
      return inspection.attached && inspection.enabled;
  }
}

export function redactMatchedUrl(
  redactor: WaitRedactor | undefined,
  matchedUrl: string | null,
): UntrustedPageContent | null {
  if (!matchedUrl) return null;
  const safeUrl = redactor ? redactor.redactUrl(matchedUrl) : matchedUrl;
  return formatStrictUntrustedContent(safeUrl, safeUrl);
}

export function redactTextSnippet(
  redactor: WaitRedactor | undefined,
  snippet: UntrustedPageContent | null | undefined,
): UntrustedPageContent | null {
  if (!snippet) return null;
  if (redactor?.redactUntrusted) {
    return redactor.redactUntrusted(snippet);
  }
  if (redactor) {
    return { ...snippet, content: redactor.redactText(snippet.content) };
  }
  return snippet;
}

export type WaitTabMetaStatus = "verified" | "blocked" | "unavailable";

export interface ValidatedWaitTabMeta {
  readonly url: string;
  readonly title: string;
  readonly status: WaitTabMetaStatus;
}

export interface WaitMetaReadOptions {
  readonly signal?: AbortSignal;
  readonly capMs?: number;
  readonly deadlineAtMs?: number;
}

/**
 * Reads tab metadata with a bounded abort-aware `tabs.get` and validates BOTH
 * committed `url` and `pendingUrl` against origin policy.
 * - `"verified"`: tab was read and passed URL policy checks.
 * - `"blocked"`: tab was read and failed URL policy checks; safe `fallback` is returned.
 * - `"unavailable"`: `tabsApi` is absent, read timed out/aborted/errored, or returned no tab;
 *   safe `fallback` is returned.
 */
export async function readValidatedWaitTabMeta(
  deps: Pick<WaitHandlersDeps, "policy" | "tabsApi" | "now">,
  tabId: number,
  fallback: { readonly url: string; readonly title: string } = { url: "", title: "" },
  options?: WaitMetaReadOptions,
): Promise<ValidatedWaitTabMeta> {
  if (!deps.tabsApi) {
    return { url: fallback.url, title: fallback.title, status: "unavailable" };
  }
  try {
    const readRes = await readTabWithBoundedAbort(
      deps.tabsApi,
      tabId,
      options?.signal,
      options?.capMs ?? WAIT_META_READ_CAP_MS,
      options?.deadlineAtMs,
      deps.now,
    );
    if (readRes.aborted || !readRes.tab) {
      return { url: fallback.url, title: fallback.title, status: "unavailable" };
    }
    if (!validateTabUrls(deps.policy, readRes.tab, true).ok) {
      return { url: fallback.url, title: fallback.title, status: "blocked" };
    }
    return {
      url: getDisplayTabUrl(readRes.tab, fallback.url),
      title: readRes.tab.title ?? fallback.title,
      status: "verified",
    };
  } catch {
    return { url: fallback.url, title: fallback.title, status: "unavailable" };
  }
}

export async function buildWaitDelta(
  deps: WaitHandlersDeps,
  tabId: number,
  lease: LeaseRecord,
  requester: RequesterContext,
  summary: string,
  extra?: {
    readonly snapshot?: import("../shared/generated/protocol.js").SnapshotOutput | null;
    readonly snapshotSettled?: boolean | null;
    readonly snapshotSkippedReason?: import("../shared/generated/protocol.js").SnapshotSkipReason | null;
  },
  metadataOverride?: {
    readonly url: string;
    readonly title: string;
    readonly docGen?: import("../shared/generated/protocol.js").DocumentGeneration;
    readonly urlTruncated?: boolean;
    readonly titleTruncated?: boolean;
  },
  fallbackMeta:
    | { readonly url: string; readonly title: string }
    | (() => { readonly url: string; readonly title: string }) = { url: "", title: "" },
  metaReadOptions?: WaitMetaReadOptions,
): Promise<ActionDelta> {
  const resolveFallback = (): { readonly url: string; readonly title: string } =>
    typeof fallbackMeta === "function" ? fallbackMeta() : fallbackMeta;
  let meta: {
    readonly url: string;
    readonly title: string;
    readonly urlTruncated?: boolean;
    readonly titleTruncated?: boolean;
  };
  if (metadataOverride) {
    meta = {
      url: metadataOverride.url,
      title: metadataOverride.title,
      urlTruncated: metadataOverride.urlTruncated,
      titleTruncated: metadataOverride.titleTruncated,
    };
  } else {
    const readMeta = await readValidatedWaitTabMeta(deps, tabId, { url: "", title: "" }, metaReadOptions);
    const fallback = resolveFallback();
    meta =
      readMeta.status === "verified"
        ? { url: readMeta.url, title: readMeta.title }
        : { url: fallback.url, title: fallback.title };
  }
  const dialog = deps.dialogCoordinator.getDialogInfoForRequester(tabId, requester);
  const runtimeState = deps.scheduler.getRuntimeStateSnapshot(tabId).state;
  const attachmentGeneration = deps.attachmentCoordinator.getAttachmentGeneration(tabId) ?? null;

  return buildActionDelta({
    attachmentGeneration,
    documentGeneration:
      metadataOverride?.docGen ?? resolveLiveDocGen(deps.policy, tabId, lease.documentGeneration),
    url: meta.url,
    urlTruncated: meta.urlTruncated,
    title: meta.title,
    titleTruncated: meta.titleTruncated,
    focusedRef: null,
    runtimeState,
    dialog,
    summary,
    redactor: deps.redactor,
    snapshot: extra?.snapshot,
    snapshotSettled: extra?.snapshotSettled,
    snapshotSkippedReason: extra?.snapshotSkippedReason,
  });
}

export type PollTickOutcome = WaitOutput | "retry_now" | "sleep";

export interface PollLoopOptions {
  readonly beforeTick?: () => void;
  readonly evaluate: () => Promise<PollTickOutcome>;
  readonly onStaleError?: (err: PolicyError) => void;
  readonly onOtherError?: (err: unknown) => boolean;
  readonly timeoutMessage: string;
}

export async function runPollLoop(
  ctx: ActiveWaitContext,
  options: PollLoopOptions,
): Promise<WaitOutput> {
  const { deps, tabId, waitSignal, pollIntervalMs, isTimedOut, remainingMs, assertLeaseCurrent } =
    ctx;

  while (true) {
    assertLeaseCurrent();
    if (isDialogInterrupted(ctx)) {
      return await ctx.makeResult(false, DIALOG_INTERRUPTED_SUMMARY);
    }
    if (waitSignal.aborted) {
      break;
    }

    options.beforeTick?.();

    // Pause polling while normal lane is busy to avoid contention.
    if (deps.scheduler.getExecutionState(tabId) === "idle") {
      try {
        const outcome = await options.evaluate();
        if (outcome === "retry_now") {
          continue;
        }
        if (outcome !== "sleep") {
          return outcome;
        }
      } catch (err) {
        if (isStaleElementError(err)) {
          options.onStaleError?.(err as PolicyError);
        } else if (isDialogInterrupted(ctx)) {
          return await ctx.makeResult(false, DIALOG_INTERRUPTED_SUMMARY);
        } else if (isTimedOut() || isAbortError(err)) {
          break;
        } else if (!options.onOtherError?.(err)) {
          throw err;
        }
      }
    }

    const leftMs = remainingMs();
    if (leftMs <= 0) {
      break;
    }
    const sleepMs = Math.min(pollIntervalMs, leftMs);
    if (sleepMs <= 0) {
      break;
    }
    await delayWithAbort(sleepMs, waitSignal);
  }

  if (isDialogInterrupted(ctx)) {
    return await ctx.makeResult(false, DIALOG_INTERRUPTED_SUMMARY);
  }
  assertNotCancelled(ctx);
  return await ctx.makeResult(false, options.timeoutMessage);
}
