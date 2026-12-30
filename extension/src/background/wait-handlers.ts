import type {
  ActionDelta,
  ElementWaitState,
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
  buildRequesterContext,
  delayWithAbort,
  readTabMetadataSafe,
  resolveLiveDocGen,
  validateWaitInput,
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
  WaitHandlersPort,
} from "./m3-ports.js";
import { type LeaseRecord, type MinPolicy, PolicyError, makeProtocolError } from "./min-policy.js";
import type { ApprovalStorePort, DownloadTrackerPort, RedactorPort } from "./m4-ports.js";
import type {
  WebNavigationCommittedEventLike,
} from "./navigation-wait.js";
import type { TabsApiLike } from "./tab-handlers.js";

const DEFAULT_POLL_INTERVAL_MS = 100;

export interface WaitWebNavigationApiLike {
  readonly onCommitted?: WebNavigationCommittedEventLike;
  readonly onHistoryStateUpdated?: WebNavigationCommittedEventLike;
  readonly onReferenceFragmentUpdated?: WebNavigationCommittedEventLike;
}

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
  readonly redactor?: ActionDeltaRedactor & Partial<Pick<RedactorPort, "redactUntrusted">>;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function isStaleElementError(err: unknown): boolean {
  return err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF";
}

function matchesUrlPattern(url: string, pattern: string, exact: boolean): boolean {
  return exact ? url === pattern : url.includes(pattern);
}

function isRefStateSatisfied(state: ElementWaitState, inspection: RefStateInspection): boolean {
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

async function buildWaitDelta(
  deps: WaitHandlersDeps,
  tabId: number,
  lease: LeaseRecord,
  requester: RequesterContext,
  summary: string,
): Promise<ActionDelta> {
  const meta = await readTabMetadataSafe(deps.tabsApi, tabId, { url: "", title: "" });
  const dialog = deps.dialogCoordinator.getDialogInfoForRequester(tabId, requester);
  const runtimeState = deps.scheduler.getRuntimeStateSnapshot(tabId).state;
  const attachmentGeneration = deps.attachmentCoordinator.getAttachmentGeneration(tabId) ?? null;

  return buildActionDelta({
    attachmentGeneration,
    documentGeneration: resolveLiveDocGen(deps.policy, tabId, lease.documentGeneration),
    url: meta.url,
    title: meta.title,
    focusedRef: null,
    runtimeState,
    dialog,
    summary,
    redactor: deps.redactor,
  });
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

      // Dedicated approval-observer path: runs BEFORE pause, assertOwnership(),
      // attachment registration, or dialog-interruption subscription.
      if (condition.kind === "approval") {
        if (!deps.approvalStore) {
          throw new PolicyError(
            makeProtocolError(
              "INTERNAL_ERROR",
              "Approval store is not configured.",
              "not_started",
              false,
            ),
          );
        }
        const identity = deps.getIdentity?.();
        const profileId = env.profileId ?? identity?.profileId ?? "";
        const browserSessionId = identity?.browserSessionId ?? "";
        if (!env.clientSessionId || !profileId || !browserSessionId) {
          throw new PolicyError(
            makeProtocolError(
              "INVALID_PARAMS",
              "Approval wait requires authenticated clientSessionId, profileId, and browserSessionId.",
              "not_started",
              false,
            ),
          );
        }

        const startWallMs = wallNow();
        const startMonoMs = perfNow();
        const envelopeRemainingMs = Math.max(0, deadlineAtMs - startWallMs - DEADLINE_RESERVE_MS);
        const effectiveTimeoutMs = Math.min(requestedTimeoutMs, envelopeRemainingMs);
        const approvalDeadlineAtMs = startWallMs + effectiveTimeoutMs;
        const elapsedMs = (): number => Math.max(0, Math.round(perfNow() - startMonoMs));

        if (signal.aborted) {
          throw new PolicyError(
            makeProtocolError("CANCELLED", "Wait cancelled by caller.", "not_started", false),
          );
        }

        const approvalController = new AbortController();
        let approvalTimedOut = false;
        const onApprovalCallerAbort = (): void => {
          clearTimeout(approvalTimer);
          approvalController.abort(signal.reason ?? new DOMException("Aborted", "AbortError"));
        };
        signal.addEventListener("abort", onApprovalCallerAbort, { once: true });
        const approvalTimer = setTimeout(() => {
          if (signal.aborted) return;
          approvalTimedOut = true;
          approvalController.abort(new DOMException("Approval wait timed out", "AbortError"));
        }, effectiveTimeoutMs);

        try {
          const outcome = await deps.approvalStore.waitForStatus({
            approvalId: condition.approvalId,
            clientSessionId: env.clientSessionId,
            profileId,
            browserSessionId,
            tabId,
            targetStatus: condition.targetStatus ?? null,
            signal: approvalController.signal,
            deadlineAtMs: approvalDeadlineAtMs,
          });
          if (signal.aborted && !approvalTimedOut) {
            throw new PolicyError(
              makeProtocolError("CANCELLED", "Wait cancelled by caller.", "not_started", false),
            );
          }
          if (approvalTimedOut) {
            return {
              tabId,
              satisfied: false,
              elapsedMs: elapsedMs(),
              matchedValue: null,
              delta: null,
            };
          }
          return {
            tabId,
            satisfied: outcome.satisfied,
            elapsedMs: elapsedMs(),
            matchedValue: null,
            delta: null,
          };
        } catch (err) {
          if (err instanceof PolicyError) {
            if (err.protocolError.code === "CANCELLED" && approvalTimedOut && !signal.aborted) {
              return {
                tabId,
                satisfied: false,
                elapsedMs: elapsedMs(),
                matchedValue: null,
                delta: null,
              };
            }
            throw err;
          }
          if (approvalTimedOut) {
            return {
              tabId,
              satisfied: false,
              elapsedMs: elapsedMs(),
              matchedValue: null,
              delta: null,
            };
          }
          if (signal.aborted || isAbortError(err)) {
            throw new PolicyError(
              makeProtocolError("CANCELLED", "Wait cancelled by caller.", "not_started", false),
            );
          }
          throw err;
        } finally {
          clearTimeout(approvalTimer);
          signal.removeEventListener("abort", onApprovalCallerAbort);
        }
      }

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

      const requester = buildRequesterContext(env);
      const ownershipToken =
        typeof deps.policy.makeOwnershipToken === "function"
          ? deps.policy.makeOwnershipToken(lease)
          : undefined;

      const assertLeaseCurrent = (): void => {
        if (
          ownershipToken !== undefined &&
          typeof deps.policy.isLeaseCurrent === "function" &&
          !deps.policy.isLeaseCurrent(ownershipToken)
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
      };

      assertLeaseCurrent();

      // Convert wall-clock envelope deadline ONCE to a monotonic deadline minus reserve.
      const startWallMs = wallNow();
      const startMonoMs = perfNow();
      const envelopeRemainingMs = Math.max(0, deadlineAtMs - startWallMs - DEADLINE_RESERVE_MS);
      const effectiveTimeoutMs = Math.min(requestedTimeoutMs, envelopeRemainingMs);
      const monoDeadlineMs = startMonoMs + effectiveTimeoutMs;

      const elapsedMs = (): number => Math.max(0, Math.round(perfNow() - startMonoMs));
      const remainingMs = (): number => Math.max(0, monoDeadlineMs - perfNow());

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
      }, effectiveTimeoutMs);

      const unsubscribeDialogOpen =
        condition.kind !== "dialog"
          ? deps.dialogCoordinator.subscribeDialogOpening(tabId, () => {
              interruptedByDialog = true;
              waitController.abort(new DOMException("Dialog opened", "AbortError"));
            })
          : undefined;

      const makeResult = async (
        satisfied: boolean,
        summary: string,
        matchedValue: UntrustedPageContent | null = null,
      ): Promise<WaitOutput> => {
        assertLeaseCurrent();
        const delta = await buildWaitDelta(deps, tabId, lease, requester, summary);
        assertLeaseCurrent();
        return {
          tabId,
          satisfied,
          elapsedMs: elapsedMs(),
          matchedValue,
          delta,
        };
      };

      try {
        if (condition.kind !== "dialog" && deps.dialogCoordinator.hasActiveDialog(tabId)) {
          return await makeResult(false, "Wait interrupted: dialog active");
        }

        if (signal.aborted) {
          throw new PolicyError(
            makeProtocolError("CANCELLED", "Wait cancelled by caller.", "not_started", false),
          );
        }

        switch (condition.kind) {
          case "dialog": {
            assertLeaseCurrent();
            const alreadyActive = deps.dialogCoordinator.hasActiveDialog(tabId);
            if (alreadyActive && condition.active) {
              return await makeResult(true, "Dialog active");
            }
            if (!alreadyActive) {
              assertLeaseCurrent();
              await deps.attachmentCoordinator.ensureDialogObservable(
                tabId,
                lease,
                waitController.signal,
              );
              assertLeaseCurrent();
            }
            const info = await deps.dialogCoordinator.waitForDialogState(
              tabId,
              condition.active,
              waitController.signal,
            );
            assertLeaseCurrent();
            if (signal.aborted && !timedOut) {
              throw new PolicyError(
                makeProtocolError("CANCELLED", "Wait cancelled by caller.", "not_started", false),
              );
            }
            const detached = !deps.attachmentCoordinator.getAttachmentGeneration(tabId);
            const satisfied = condition.active
              ? !timedOut && !signal.aborted && !detached && info !== null
              : !timedOut &&
                !signal.aborted &&
                !detached &&
                !deps.dialogCoordinator.hasActiveDialog(tabId);
            return await makeResult(
              satisfied,
              satisfied
                ? `Dialog state matched (active=${String(condition.active)})`
                : detached
                  ? "Dialog wait interrupted: tab detached"
                  : "Dialog wait timed out",
            );
          }

          case "url": {
            const exact = Boolean(condition.exact);
            let matchedUrl: string | null = null;
            let resolveMatch: ((url: string) => void) | null = null;
            const matchPromise = new Promise<string>((resolve) => {
              resolveMatch = resolve;
            });

            const checkUrl = (url: string | undefined): void => {
              if (!url || matchedUrl !== null) return;
              if (
                ownershipToken !== undefined &&
                typeof deps.policy.isLeaseCurrent === "function" &&
                !deps.policy.isLeaseCurrent(ownershipToken)
              ) {
                waitController.abort(new DOMException("Lease lost", "AbortError"));
                return;
              }
              if (matchesUrlPattern(url, condition.pattern, exact)) {
                matchedUrl = url;
                resolveMatch?.(url);
              }
            };

            // Subscribe-before-check across tabs.onUpdated, webNavigation, and CDP in-doc nav.
            const onTabUpdated = (
              updatedTabId: number,
              changeInfo: chrome.tabs.OnUpdatedInfo,
              tab: chrome.tabs.Tab,
            ): void => {
              if (updatedTabId !== tabId) return;
              checkUrl(changeInfo.url ?? tab.url);
            };
            const onWebNav = (details: { tabId: number; frameId: number; url: string }): void => {
              if (details.tabId !== tabId || details.frameId !== 0) return;
              checkUrl(details.url);
            };
            deps.tabsApi?.onUpdated?.addListener(onTabUpdated);
            deps.webNavigationApi?.onCommitted?.addListener(onWebNav);
            deps.webNavigationApi?.onHistoryStateUpdated?.addListener(onWebNav);
            deps.webNavigationApi?.onReferenceFragmentUpdated?.addListener(onWebNav);
            const unsubCdp = deps.cdp.onEvent((event) => {
              if (event.source.tabId !== tabId) return;
              if (event.method === "Page.navigatedWithinDocument") {
                const paramsObj = event.params as { frameId?: string; url?: string } | undefined;
                if (!event.source.sessionId) {
                  const rootFrameId = deps.targetResolver.getRootFrameId?.(tabId);
                  if (rootFrameId && paramsObj?.frameId === rootFrameId) {
                    checkUrl(paramsObj?.url);
                  }
                }
              } else if (event.method === "Page.frameNavigated") {
                const paramsObj = event.params as { frame?: { parentId?: string; url?: string } } | undefined;
                if (!event.source.sessionId && !paramsObj?.frame?.parentId) {
                  checkUrl(paramsObj?.frame?.url);
                }
              }
            });

            try {
              const currentMeta = await readTabMetadataSafe(deps.tabsApi, tabId, { url: "", title: "" });
              checkUrl(currentMeta.url);

              if (matchedUrl === null) {
                await new Promise<void>((resolve, reject) => {
                  const onAbort = (): void => {
                    reject(waitController.signal.reason ?? new DOMException("Aborted", "AbortError"));
                  };
                  if (waitController.signal.aborted) {
                    onAbort();
                    return;
                  }
                  waitController.signal.addEventListener("abort", onAbort, { once: true });
                  matchPromise.then(() => {
                    waitController.signal.removeEventListener("abort", onAbort);
                    resolve();
                  });
                });
              }

              return await makeResult(
                true,
                "URL condition matched",
                matchedUrl
                  ? formatStrictUntrustedContent(
                      deps.redactor ? deps.redactor.redactUrl(matchedUrl) : matchedUrl,
                      deps.redactor ? deps.redactor.redactUrl(matchedUrl) : matchedUrl,
                    )
                  : null,
              );
            } finally {
              deps.tabsApi?.onUpdated?.removeListener(onTabUpdated);
              deps.webNavigationApi?.onCommitted?.removeListener(onWebNav);
              deps.webNavigationApi?.onHistoryStateUpdated?.removeListener(onWebNav);
              deps.webNavigationApi?.onReferenceFragmentUpdated?.removeListener(onWebNav);
              unsubCdp();
            }
          }

          case "load_state": {
            assertLeaseCurrent();
            await deps.attachmentCoordinator.ensureFullyPrepared(
              tabId,
              lease,
              deps.cdp,
              waitController.signal,
            );
            assertLeaseCurrent();
            const res = await deps.lifecycleTracker.waitForLoadState(
              tabId,
              condition.state,
              waitController.signal,
            );
            assertLeaseCurrent();
            if (signal.aborted && !timedOut) {
              throw new PolicyError(
                makeProtocolError("CANCELLED", "Wait cancelled by caller.", "not_started", false),
              );
            }
            return await makeResult(
              res.satisfied,
              res.satisfied
                ? `Load state "${condition.state}" reached`
                : `Load state "${condition.state}" not reached before timeout`,
            );
          }

          case "text": {
            assertLeaseCurrent();
            await deps.attachmentCoordinator.ensureFullyPrepared(
              tabId,
              lease,
              deps.cdp,
              waitController.signal,
            );
            assertLeaseCurrent();

            while (true) {
              assertLeaseCurrent();
              if (interruptedByDialog || deps.dialogCoordinator.hasActiveDialog(tabId)) {
                return await makeResult(false, "Wait interrupted: dialog active");
              }
              if (waitController.signal.aborted) {
                break;
              }

              // Pause polling while normal lane is busy to avoid contention.
              if (deps.scheduler.getExecutionState(tabId) === "idle") {
                try {
                  const liveDocGen = resolveLiveDocGen(
                    deps.policy,
                    tabId,
                    lease.documentGeneration,
                  );
                  const res = await deps.targetResolver.evaluateTextPredicate(
                    tabId,
                    liveDocGen,
                    condition.text,
                    deps.cdp,
                    waitController.signal,
                    ownershipToken,
                  );
                  assertLeaseCurrent();

                  if (condition.present && res.evaluationComplete && res.matched) {
                    const safeSnippet = res.matchedSnippet
                      ? deps.redactor?.redactUntrusted
                        ? deps.redactor.redactUntrusted(res.matchedSnippet)
                        : deps.redactor
                          ? {
                              ...res.matchedSnippet,
                              content: deps.redactor.redactText(res.matchedSnippet.content),
                            }
                          : res.matchedSnippet
                      : null;
                    return await makeResult(
                      true,
                      "Text present condition matched",
                      safeSnippet,
                    );
                  }
                  if (
                    !condition.present &&
                    res.evaluationComplete &&
                    !res.truncated &&
                    !res.matched
                  ) {
                    return await makeResult(true, "Text absent condition matched");
                  }
                } catch (err) {
                  if (isStaleElementError(err)) {
                    // Retry transient stale ref errors while budget remains.
                  } else if (interruptedByDialog || deps.dialogCoordinator.hasActiveDialog(tabId)) {
                    return await makeResult(false, "Wait interrupted: dialog active");
                  } else if (timedOut || isAbortError(err)) {
                    break;
                  } else {
                    // Incomplete/failed eval must NEVER satisfy `present: false`.
                    if (condition.present === false) {
                      // Continue polling until complete evaluation or deadline.
                    } else {
                      throw err;
                    }
                  }
                }
              }

              if (remainingMs() <= 0) {
                break;
              }
              const sleepMs = Math.min(pollIntervalMs, remainingMs());
              if (sleepMs <= 0) {
                break;
              }
              await delayWithAbort(sleepMs, waitController.signal);
            }

            if (interruptedByDialog || deps.dialogCoordinator.hasActiveDialog(tabId)) {
              return await makeResult(false, "Wait interrupted: dialog active");
            }
            if (signal.aborted && !timedOut) {
              throw new PolicyError(
                makeProtocolError("CANCELLED", "Wait cancelled by caller.", "not_started", false),
              );
            }
            return await makeResult(false, "Text condition timed out");
          }

          case "ref_state": {
            assertLeaseCurrent();
            const prepared = await deps.attachmentCoordinator.ensureFullyPrepared(
              tabId,
              lease,
              deps.cdp,
              waitController.signal,
            );
            assertLeaseCurrent();

            if (prepared.attachmentGeneration !== condition.expectedAttachmentGeneration) {
              throw new PolicyError(
                makeProtocolError(
                  "STALE_ELEMENT_REF",
                  `Element ref "${condition.ref}" expected attachment generation "${condition.expectedAttachmentGeneration}" but current generation is "${prepared.attachmentGeneration}".`,
                  "not_started",
                  true,
                ),
              );
            }

            const pinned = deps.targetResolver.pinRefIdentity(
              tabId,
              lease.documentGeneration,
              condition.ref,
              condition.expectedAttachmentGeneration,
            );

            while (true) {
              assertLeaseCurrent();
              if (interruptedByDialog || deps.dialogCoordinator.hasActiveDialog(tabId)) {
                return await makeResult(false, "Wait interrupted: dialog active");
              }
              if (waitController.signal.aborted) {
                break;
              }

              const liveAttGen = deps.attachmentCoordinator.getAttachmentGeneration(tabId);
              if (liveAttGen !== condition.expectedAttachmentGeneration) {
                throw new PolicyError(
                  makeProtocolError(
                    "STALE_ELEMENT_REF",
                    `Attachment generation changed while waiting on "${condition.ref}".`,
                    "not_started",
                    true,
                  ),
                );
              }

              if (deps.scheduler.getExecutionState(tabId) === "idle") {
                try {
                  const preDocGen = resolveLiveDocGen(
                    deps.policy,
                    tabId,
                    lease.documentGeneration,
                  );
                  const inspection = await deps.actionTarget.inspectRefState(
                    tabId,
                    preDocGen,
                    pinned,
                    deps.cdp,
                    waitController.signal,
                  );
                  assertLeaseCurrent();
                  const postAttGen = deps.attachmentCoordinator.getAttachmentGeneration(tabId);
                  if (postAttGen !== condition.expectedAttachmentGeneration) {
                    throw new PolicyError(
                      makeProtocolError(
                        "STALE_ELEMENT_REF",
                        `Attachment generation changed while inspecting "${condition.ref}".`,
                        "not_started",
                        true,
                      ),
                    );
                  }
                  const postDocGen = resolveLiveDocGen(
                    deps.policy,
                    tabId,
                    lease.documentGeneration,
                  );
                  if (postDocGen !== preDocGen) {
                    // Document generation changed mid-inspection; re-inspect instead of accepting stale state.
                    continue;
                  }

                  if (isRefStateSatisfied(condition.state, inspection)) {
                    return await makeResult(
                      true,
                      `Ref "${condition.ref}" reached state "${condition.state}"`,
                    );
                  }
                } catch (err) {
                  if (isStaleElementError(err)) {
                    const postErrGen = deps.attachmentCoordinator.getAttachmentGeneration(tabId);
                    if (postErrGen !== condition.expectedAttachmentGeneration) {
                      throw err;
                    }
                    // Otherwise retry transient stale ref inspection until deadline.
                  } else if (interruptedByDialog || deps.dialogCoordinator.hasActiveDialog(tabId)) {
                    return await makeResult(false, "Wait interrupted: dialog active");
                  } else if (timedOut || isAbortError(err)) {
                    break;
                  } else {
                    throw err;
                  }
                }
              }

              if (remainingMs() <= 0) {
                break;
              }
              const sleepMs = Math.min(pollIntervalMs, remainingMs());
              if (sleepMs <= 0) {
                break;
              }
              await delayWithAbort(sleepMs, waitController.signal);
            }

            if (interruptedByDialog || deps.dialogCoordinator.hasActiveDialog(tabId)) {
              return await makeResult(false, "Wait interrupted: dialog active");
            }
            if (signal.aborted && !timedOut) {
              throw new PolicyError(
                makeProtocolError("CANCELLED", "Wait cancelled by caller.", "not_started", false),
              );
            }
            return await makeResult(
              false,
              `Ref "${condition.ref}" did not reach state "${condition.state}" before timeout`,
            );
          }

          case "download": {
            assertLeaseCurrent();
            if (!deps.downloadTracker) {
              throw new PolicyError(
                makeProtocolError(
                  "INTERNAL_ERROR",
                  "Download tracker is not configured.",
                  "not_started",
                  false,
                ),
              );
            }
            const downloadResult = await deps.downloadTracker.waitForDownload({
              tabId,
              state: condition.state,
              filenameContains: condition.filenameContains ?? null,
              signal: waitController.signal,
              deadlineAtMs: startWallMs + effectiveTimeoutMs,
            });
            assertLeaseCurrent();
            if (interruptedByDialog || deps.dialogCoordinator.hasActiveDialog(tabId)) {
              return await makeResult(false, "Wait interrupted: dialog active");
            }
            if (signal.aborted && !timedOut) {
              throw new PolicyError(
                makeProtocolError("CANCELLED", "Wait cancelled by caller.", "not_started", false),
              );
            }
            if (timedOut) {
              return await makeResult(false, "Download wait timed out");
            }
            return await makeResult(
              downloadResult.satisfied,
              downloadResult.satisfied
                ? `Download state "${condition.state}" matched`
                : `Download state "${condition.state}" not reached before timeout`,
              downloadResult.matchedValue ?? null,
            );
          }
        }
      } catch (err) {
        if (err instanceof PolicyError) {
          throw err;
        }
        assertLeaseCurrent();
        if (interruptedByDialog || (condition.kind !== "dialog" && deps.dialogCoordinator.hasActiveDialog(tabId))) {
          return await makeResult(false, "Wait interrupted: dialog active");
        }
        if (timedOut) {
          return await makeResult(false, `Wait condition "${condition.kind}" timed out`);
        }
        if (signal.aborted || isAbortError(err)) {
          throw new PolicyError(
            makeProtocolError("CANCELLED", "Wait cancelled by caller.", "not_started", false),
          );
        }
        throw err;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onCallerAbort);
        unsubscribeDialogOpen?.();
        userToken.release();
      }
    },
  };
}
