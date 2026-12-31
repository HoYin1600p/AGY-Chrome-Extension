import type { WaitOutput } from "../shared/generated/protocol.js";
import { readTabWithBoundedAbort } from "./post-action-snapshot-guards.js";
import { getDisplayTabUrl, validateTabUrls } from "./tab-handlers-helpers.js";
import {
  type ActiveWaitContext,
  DIALOG_INTERRUPTED_SUMMARY,
  type WaitCondition,
  assertNotCancelled,
  isDialogInterrupted,
  makeWaitError,
  matchesUrlPattern,
  redactMatchedUrl,
} from "./wait-handlers-shared.js";

function bindUrlListeners(
  ctx: ActiveWaitContext,
  checkUrl: (url: string | undefined) => void,
): () => void {
  const { deps, tabId } = ctx;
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
  const webNavEvents = [
    deps.webNavigationApi?.onCommitted,
    deps.webNavigationApi?.onHistoryStateUpdated,
    deps.webNavigationApi?.onReferenceFragmentUpdated,
  ];

  deps.tabsApi?.onUpdated?.addListener(onTabUpdated);
  for (const evt of webNavEvents) {
    evt?.addListener(onWebNav);
  }
  const unsubCdp = deps.cdp.onEvent((event) => {
    if (event.source.tabId !== tabId || event.source.sessionId) return;
    if (event.method === "Page.navigatedWithinDocument") {
      const paramsObj = event.params as { frameId?: string; url?: string } | undefined;
      const rootFrameId = deps.targetResolver.getRootFrameId?.(tabId);
      if (rootFrameId && paramsObj?.frameId === rootFrameId) {
        checkUrl(paramsObj?.url);
      }
    } else if (event.method === "Page.frameNavigated") {
      const paramsObj = event.params as
        | { frame?: { parentId?: string; url?: string } }
        | undefined;
      if (!paramsObj?.frame?.parentId) {
        checkUrl(paramsObj?.frame?.url);
      }
    }
  });

  return (): void => {
    deps.tabsApi?.onUpdated?.removeListener(onTabUpdated);
    for (const evt of webNavEvents) {
      evt?.removeListener(onWebNav);
    }
    unsubCdp();
  };
}

function awaitMatchOrAbort(matchPromise: Promise<string>, waitSignal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      reject(waitSignal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    if (waitSignal.aborted) {
      onAbort();
      return;
    }
    waitSignal.addEventListener("abort", onAbort, { once: true });
    matchPromise.then(() => {
      waitSignal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

export async function waitForDialogCondition(
  ctx: ActiveWaitContext,
  condition: Extract<WaitCondition, { kind: "dialog" }>,
): Promise<WaitOutput> {
  const { deps, tabId, lease, signal, waitSignal, isTimedOut, assertLeaseCurrent, makeResult } =
    ctx;
  assertLeaseCurrent();
  const alreadyActive = deps.dialogCoordinator.hasActiveDialog(tabId);
  if (alreadyActive && condition.active) {
    return await makeResult(true, "Dialog active");
  }
  if (!alreadyActive) {
    assertLeaseCurrent();
    await deps.attachmentCoordinator.ensureDialogObservable(tabId, lease, waitSignal);
    assertLeaseCurrent();
  }
  const info = await deps.dialogCoordinator.waitForDialogState(
    tabId,
    condition.active,
    waitSignal,
  );
  assertLeaseCurrent();
  assertNotCancelled(ctx);
  const detached = !deps.attachmentCoordinator.getAttachmentGeneration(tabId);
  const activeOk = !isTimedOut() && !signal.aborted && !detached;
  const satisfied = condition.active
    ? activeOk && info !== null
    : activeOk && !deps.dialogCoordinator.hasActiveDialog(tabId);
  return await makeResult(
    satisfied,
    satisfied
      ? `Dialog state matched (active=${String(condition.active)})`
      : detached
        ? "Dialog wait interrupted: tab detached"
        : "Dialog wait timed out",
  );
}

export async function waitForUrlCondition(
  ctx: ActiveWaitContext,
  condition: Extract<WaitCondition, { kind: "url" }>,
): Promise<WaitOutput> {
  const {
    deps,
    tabId,
    signal,
    waitSignal,
    wallDeadlineAtMs,
    isTimedOut,
    isLeaseCurrent,
    assertLeaseCurrent,
    abortWait,
    recordCachedMeta,
    makeResult,
  } = ctx;
  const exact = Boolean(condition.exact);
  let matchedUrl: string | null = null;
  let resolveMatch: ((url: string) => void) | null = null;
  const matchPromise = new Promise<string>((resolve) => {
    resolveMatch = resolve;
  });

  const isTerminated = (): boolean =>
    isTimedOut() ||
    signal.aborted ||
    waitSignal.aborted ||
    isDialogInterrupted(ctx) ||
    ctx.remainingMs() <= 0;

  const checkUrl = (url: string | undefined): void => {
    if (!url || matchedUrl !== null || isTerminated()) return;
    if (!isLeaseCurrent()) {
      abortWait(new DOMException("Lease lost", "AbortError"));
      return;
    }
    if (matchesUrlPattern(url, condition.pattern, exact)) {
      matchedUrl = url;
      resolveMatch?.(url);
    }
  };

  // Subscribe-before-check across tabs.onUpdated, webNavigation, and CDP in-doc nav.
  const unbind = bindUrlListeners(ctx, checkUrl);
  const initialReadController = new AbortController();
  const onWaitAbort = (): void => {
    initialReadController.abort(waitSignal.reason);
  };
  if (waitSignal.aborted) {
    onWaitAbort();
  } else {
    waitSignal.addEventListener("abort", onWaitAbort, { once: true });
  }
  try {
    // Bounded current-URL sample runs asynchronously without delaying listener registration
    // or blocking transient URL matches observed while tabs.get is pending.
    if (deps.tabsApi && !isTerminated()) {
      void readTabWithBoundedAbort(
        deps.tabsApi,
        tabId,
        initialReadController.signal,
        Math.max(0, ctx.remainingMs()),
        wallDeadlineAtMs,
        deps.now,
      ).then(
        (readRes) => {
          if (readRes.aborted || !readRes.tab || isTerminated()) return;
          if (!isLeaseCurrent()) {
            abortWait(new DOMException("Lease lost", "AbortError"));
            return;
          }
          const displayUrl = getDisplayTabUrl(readRes.tab, "");
          if (validateTabUrls(deps.policy, readRes.tab, true).ok) {
            recordCachedMeta({ url: displayUrl, title: readRes.tab.title ?? "" });
          }
          checkUrl(readRes.tab.url);
        },
        () => undefined,
      );
    }
    if (matchedUrl === null) {
      await awaitMatchOrAbort(matchPromise, waitSignal);
    }
    // Recheck terminal state before accepting any match after async wait/metadata read.
    assertLeaseCurrent();
    if (isDialogInterrupted(ctx)) {
      return await makeResult(false, DIALOG_INTERRUPTED_SUMMARY);
    }
    if (isTimedOut() || matchedUrl === null) {
      return await makeResult(false, 'Wait condition "url" timed out');
    }
    assertNotCancelled(ctx);
    const safeMatchedUrl =
      matchedUrl !== null && deps.policy.checkUrlAllowed(matchedUrl).ok ? matchedUrl : null;
    return await makeResult(
      true,
      "URL condition matched",
      redactMatchedUrl(deps.redactor, safeMatchedUrl),
    );
  } finally {
    initialReadController.abort();
    waitSignal.removeEventListener("abort", onWaitAbort);
    unbind();
  }
}

export async function waitForLoadStateCondition(
  ctx: ActiveWaitContext,
  condition: Extract<WaitCondition, { kind: "load_state" }>,
): Promise<WaitOutput> {
  const { deps, tabId, lease, waitSignal, assertLeaseCurrent, makeResult } = ctx;
  assertLeaseCurrent();
  await deps.attachmentCoordinator.ensureFullyPrepared(tabId, lease, deps.cdp, waitSignal);
  assertLeaseCurrent();
  const res = await deps.lifecycleTracker.waitForLoadState(tabId, condition.state, waitSignal);
  assertLeaseCurrent();
  assertNotCancelled(ctx);
  return await makeResult(
    res.satisfied,
    res.satisfied
      ? `Load state "${condition.state}" reached`
      : `Load state "${condition.state}" not reached before timeout`,
  );
}

export async function waitForDownloadCondition(
  ctx: ActiveWaitContext,
  condition: Extract<WaitCondition, { kind: "download" }>,
): Promise<WaitOutput> {
  const { deps, tabId, waitSignal, wallDeadlineAtMs, isTimedOut, assertLeaseCurrent, makeResult } =
    ctx;
  assertLeaseCurrent();
  if (!deps.downloadTracker) {
    throw makeWaitError("INTERNAL_ERROR", "Download tracker is not configured.");
  }
  const downloadResult = await deps.downloadTracker.waitForDownload({
    tabId,
    state: condition.state,
    filenameContains: condition.filenameContains ?? null,
    signal: waitSignal,
    deadlineAtMs: wallDeadlineAtMs,
  });
  assertLeaseCurrent();
  if (isDialogInterrupted(ctx)) {
    return await makeResult(false, DIALOG_INTERRUPTED_SUMMARY);
  }
  assertNotCancelled(ctx);
  if (isTimedOut()) {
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
