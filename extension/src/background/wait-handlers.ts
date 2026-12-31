import type {
  DocumentGeneration,
  SnapshotOutput,
  SnapshotSkipReason,
  UntrustedPageContent,
  WaitInput,
  WaitOutput,
} from "../shared/generated/protocol.js";
import {
  buildRequesterContext,
  resolveLiveDocGen,
  validateWaitInput,
} from "./action-dispatch.js";
import type { RequestEnvelope, WaitHandlersPort } from "./m3-ports.js";
import { type LeaseRecord, PolicyError } from "./min-policy.js";
import {
  INLINE_SNAPSHOT_PLACEHOLDER_ID,
  WAIT_LANE_WAIT_MS,
  capturePostActionSnapshot,
} from "./post-action-snapshot.js";
import { normalizeIncludeSnapshot } from "./post-action-snapshot-validate.js";
import { executeApprovalWait } from "./wait-handlers-approval.js";
import {
  waitForDialogCondition,
  waitForDownloadCondition,
  waitForLoadStateCondition,
  waitForUrlCondition,
} from "./wait-handlers-conditions.js";
import {
  waitForRefStateCondition,
  waitForTextCondition,
} from "./wait-handlers-polling.js";
import {
  type ActiveWaitContext,
  DEFAULT_POLL_INTERVAL_MS,
  DIALOG_INTERRUPTED_SUMMARY,
  WAIT_META_READ_CAP_MS,
  type WaitCondition,
  type WaitHandlersDeps,
  buildWaitDelta,
  computeWaitBudget,
  isAbortError,
  makeCancelledError,
  makeWaitError,
  readValidatedWaitTabMeta,
} from "./wait-handlers-shared.js";

export type { WaitHandlersDeps, WaitWebNavigationApiLike } from "./wait-handlers-shared.js";

function dispatchActiveWait(ctx: ActiveWaitContext, condition: WaitCondition): Promise<WaitOutput> {
  switch (condition.kind) {
    case "dialog":
      return waitForDialogCondition(ctx, condition);
    case "url":
      return waitForUrlCondition(ctx, condition);
    case "load_state":
      return waitForLoadStateCondition(ctx, condition);
    case "text":
      return waitForTextCondition(ctx, condition);
    case "ref_state":
      return waitForRefStateCondition(ctx, condition);
    case "download":
      return waitForDownloadCondition(ctx, condition);
    case "approval":
      throw makeWaitError("INTERNAL_ERROR", "Approval wait routed to active dispatcher.");
  }
}

function makeLeaseChecker(
  deps: WaitHandlersDeps,
  lease: LeaseRecord,
  tabId: number,
): {
  readonly ownershipToken: ActiveWaitContext["ownershipToken"];
  readonly isLeaseCurrent: () => boolean;
  readonly assertLeaseCurrent: () => void;
} {
  const ownershipToken =
    typeof deps.policy.makeOwnershipToken === "function"
      ? deps.policy.makeOwnershipToken(lease)
      : undefined;
  const isLeaseCurrent = (): boolean =>
    ownershipToken === undefined ||
    typeof deps.policy.isLeaseCurrent !== "function" ||
    deps.policy.isLeaseCurrent(ownershipToken);
  const assertLeaseCurrent = (): void => {
    if (!isLeaseCurrent()) {
      throw makeWaitError(
        "TAB_LEASE_CONFLICT",
        `Control lease for tab ${tabId} is no longer active.`,
      );
    }
  };
  return { ownershipToken, isLeaseCurrent, assertLeaseCurrent };
}

/**
 * Creates `WaitHandlersPort` running outside the normal lane.
 *
 * - Registers a `"wait"` user token with `AttachmentCoordinator`.
 * - Converts `deadlineAtMs` once into a monotonic `performance.now()` deadline
 *   minus the `1500ms` reserve.
 * - `dialog`: ensures `dialog_observable` first (unless dialog already known!)
 *   and uses subscribe-before-check on `DialogCoordinator`.
 * - `approval`: dedicated observer path running BEFORE `assertOwnership()`,
 *   `registerUser`, `isPaused`, and dialog interruption; returns `delta: null`.
 * - `download`: subscribe-before-check via optional `DownloadTrackerPort`.
 * - Non-`dialog`/`approval` waits promptly return `{ satisfied: false, delta }`
 *   with `delta.dialog` when a dialog opens.
 */
export function createWaitHandlers(deps: WaitHandlersDeps): WaitHandlersPort {
  const wallNow = deps.now ?? Date.now;
  const perfNow =
    deps.perfNow ??
    (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  return {
    async wait(
      env: RequestEnvelope,
      params: WaitInput,
      lease: LeaseRecord,
      deadlineAtMs: number,
      signal: AbortSignal,
    ): Promise<WaitOutput> {
      const requestedTimeoutMs = validateWaitInput(params);
      const tabId = params.tabId;
      const { condition } = params;

      if (condition.kind === "approval") {
        return await executeApprovalWait({
          deps,
          env,
          tabId,
          condition,
          requestedTimeoutMs,
          deadlineAtMs,
          signal,
          wallNow,
          perfNow,
        });
      }

      if (deps.isPaused?.()) {
        throw makeWaitError("PAUSED_BY_USER", "Browser automation is paused by the user.");
      }

      const requester = buildRequesterContext(env);
      const { ownershipToken, isLeaseCurrent, assertLeaseCurrent } = makeLeaseChecker(
        deps,
        lease,
        tabId,
      );
      assertLeaseCurrent();

      const budget = computeWaitBudget(wallNow, perfNow, deadlineAtMs, requestedTimeoutMs);
      const userToken = deps.attachmentCoordinator.registerUser(tabId, "wait");
      const waitController = new AbortController();
      let timedOut = false;
      let interruptedByDialog = false;

      const onCallerAbort = (): void => {
        waitController.abort(signal.reason ?? new DOMException("Aborted", "AbortError"));
      };
      if (signal.aborted) {
        onCallerAbort();
      } else {
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        waitController.abort(new DOMException("Wait timed out", "AbortError"));
      }, budget.effectiveTimeoutMs);

      const unsubscribeDialogOpen =
        condition.kind !== "dialog"
          ? deps.dialogCoordinator.subscribeDialogOpening(tabId, () => {
              interruptedByDialog = true;
              waitController.abort(new DOMException("Dialog opened", "AbortError"));
            })
          : undefined;

      const wantsSnapshot = normalizeIncludeSnapshot(params.includeSnapshot);
      const preWaitMetaController = new AbortController();
      const onWaitAbortForMeta = (): void => {
        preWaitMetaController.abort(waitController.signal.reason);
      };
      if (waitController.signal.aborted) {
        onWaitAbortForMeta();
      } else {
        waitController.signal.addEventListener("abort", onWaitAbortForMeta, { once: true });
      }
      let waitSettled = false;
      const stopPreWaitMeta = (): void => {
        waitSettled = true;
        preWaitMetaController.abort();
      };
      let cachedMeta: { readonly url: string; readonly title: string } = { url: "", title: "" };
      const recordCachedMeta = (meta: { readonly url: string; readonly title: string }): void => {
        if (!waitSettled && !waitController.signal.aborted) {
          cachedMeta = { url: meta.url, title: meta.title };
        }
      };
      const makeResult = async (
        satisfied: boolean,
        summary: string,
        matchedValue: UntrustedPageContent | null = null,
      ): Promise<WaitOutput> => {
        assertLeaseCurrent();
        // Record elapsed wait time BEFORE any optional post-wait snapshot capture.
        const elapsedMs = budget.elapsedMs();
        // Post-satisfaction and timeout reads use caller signal + bounded 500 ms cap +
        // full command deadline (reply reserve) so confirmed results preserve enrichment
        // and timed-out waits report current validated URL/title instead of stale pre-wait
        // metadata. Dialog interruptions abort immediately via waitController.signal.
        const usePromptFallback = !satisfied && interruptedByDialog;
        const resultMetaOptions = {
          signal: usePromptFallback ? waitController.signal : signal,
          capMs: WAIT_META_READ_CAP_MS,
          deadlineAtMs,
        };
        let snapshot: SnapshotOutput | undefined;
        let snapshotSettled: boolean | undefined;
        let snapshotSkippedReason: SnapshotSkipReason | undefined;
        let sampledMeta:
          | {
              readonly url: string;
              readonly title: string;
              readonly docGen: DocumentGeneration;
              readonly urlTruncated?: boolean;
              readonly titleTruncated?: boolean;
            }
          | undefined;

        if (wantsSnapshot) {
          const dialogActiveOutcome =
            interruptedByDialog ||
            (satisfied && condition.kind === "dialog" && condition.active === true);
          if (dialogActiveOutcome) {
            stopPreWaitMeta();
            snapshotSkippedReason = "dialog_active";
          } else if (satisfied) {
            const meta = await readValidatedWaitTabMeta(
              deps,
              tabId,
              { url: "", title: "" },
              resultMetaOptions,
            );
            stopPreWaitMeta();
            const docGen = resolveLiveDocGen(deps.policy, tabId, lease.documentGeneration);
            if (meta.status === "blocked") {
              snapshotSkippedReason = "blocked_origin";
              sampledMeta = { url: cachedMeta.url, title: cachedMeta.title, docGen };
            } else {
              const safeUrl = meta.status === "verified" ? meta.url : cachedMeta.url;
              const safeTitle = meta.status === "verified" ? meta.title : cachedMeta.title;
              sampledMeta = { url: safeUrl, title: safeTitle, docGen };
              const outcome = await capturePostActionSnapshot({
                deps: {
                  policy: deps.policy,
                  tabsApi: deps.tabsApi,
                  targetResolver: deps.targetResolver,
                  attachmentCoordinator: deps.attachmentCoordinator,
                  dialogCoordinator: deps.dialogCoordinator,
                  lifecycleTracker: deps.lifecycleTracker,
                  scheduler: deps.scheduler,
                  isPaused: deps.isPaused,
                  getTabAuthorityRevision: deps.getTabAuthorityRevision,
                  now: wallNow,
                  redactor: deps.redactor,
                  cdp: deps.cdp,
                  snapshotSettleConfig: deps.snapshotSettleConfig,
                },
                tabId,
                lease,
                deadlineAtMs,
                signal,
                summary,
                url: safeUrl,
                title: safeTitle,
                runtimeState: deps.scheduler.getRuntimeStateSnapshot(tabId).state,
                skipSnapshotSettle: true,
                acquireNormalLane: true,
                laneWaitMs: WAIT_LANE_WAIT_MS,
                estimateCandidateResponse: (candidateDelta) => ({
                  v: 1,
                  kind: "response",
                  id: INLINE_SNAPSHOT_PLACEHOLDER_ID,
                  body: {
                    status: "ok",
                    result: {
                      tool: "browser_wait",
                      data: {
                        tabId,
                        satisfied,
                        elapsedMs,
                        matchedValue,
                        delta: candidateDelta,
                      },
                    },
                  },
                }),
              });
              if ("snapshot" in outcome) {
                snapshot = outcome.snapshot;
                snapshotSettled = outcome.snapshotSettled;
                sampledMeta = {
                  url: outcome.snapshot.url,
                  urlTruncated: outcome.snapshot.urlTruncated,
                  title: outcome.snapshot.title,
                  titleTruncated: outcome.snapshot.titleTruncated,
                  docGen,
                };
              } else {
                snapshotSkippedReason = outcome.snapshotSkippedReason;
                if (outcome.snapshotSkippedReason === "blocked_origin") {
                  sampledMeta = { url: cachedMeta.url, title: cachedMeta.title, docGen };
                }
              }
            }
          }
          // Unsatisfied non-dialog timeout omits all 3 snapshot fields.
        }

        const delta = await buildWaitDelta(
          deps,
          tabId,
          lease,
          requester,
          summary,
          {
            snapshot,
            snapshotSettled,
            snapshotSkippedReason,
          },
          sampledMeta,
          () => cachedMeta,
          resultMetaOptions,
        );
        stopPreWaitMeta();
        assertLeaseCurrent();
        return {
          tabId,
          satisfied,
          elapsedMs,
          matchedValue,
          delta,
        };
      };

      const activeCtx: ActiveWaitContext = {
        deps,
        tabId,
        lease,
        signal,
        waitSignal: waitController.signal,
        ownershipToken,
        pollIntervalMs,
        wallDeadlineAtMs: budget.wallDeadlineAtMs,
        isTimedOut: () => timedOut,
        isInterruptedByDialog: () => interruptedByDialog,
        remainingMs: budget.remainingMs,
        isLeaseCurrent,
        assertLeaseCurrent,
        abortWait: (reason: unknown) => waitController.abort(reason),
        recordCachedMeta,
        makeResult,
      };

      try {
        if (condition.kind !== "dialog" && deps.dialogCoordinator.hasActiveDialog(tabId)) {
          interruptedByDialog = true;
          waitController.abort(new DOMException("Dialog active", "AbortError"));
          return await makeResult(false, DIALOG_INTERRUPTED_SUMMARY);
        }
        if (signal.aborted) {
          throw makeCancelledError();
        }
        // For non-URL waits, sample policy-validated pre-wait metadata asynchronously
        // without blocking observer registration. URL waits handle current-URL sampling
        // after synchronously binding URL listeners.
        if (condition.kind !== "url" && deps.tabsApi) {
          void readValidatedWaitTabMeta(deps, tabId, cachedMeta, {
            signal: preWaitMetaController.signal,
            capMs: WAIT_META_READ_CAP_MS,
            deadlineAtMs: budget.wallDeadlineAtMs,
          }).then(
            (meta) => {
              if (meta.status === "verified") {
                recordCachedMeta(meta);
              }
            },
            () => undefined,
          );
        }
        return await dispatchActiveWait(activeCtx, condition);
      } catch (err) {
        if (err instanceof PolicyError) {
          throw err;
        }
        assertLeaseCurrent();
        if (
          interruptedByDialog ||
          (condition.kind !== "dialog" && deps.dialogCoordinator.hasActiveDialog(tabId))
        ) {
          return await makeResult(false, DIALOG_INTERRUPTED_SUMMARY);
        }
        if (timedOut) {
          return await makeResult(false, `Wait condition "${condition.kind}" timed out`);
        }
        if (signal.aborted || isAbortError(err)) {
          throw makeCancelledError();
        }
        throw err;
      } finally {
        stopPreWaitMeta();
        waitController.signal.removeEventListener("abort", onWaitAbortForMeta);
        clearTimeout(timer);
        signal.removeEventListener("abort", onCallerAbort);
        unsubscribeDialogOpen?.();
        userToken.release();
      }
    },
  };
}
