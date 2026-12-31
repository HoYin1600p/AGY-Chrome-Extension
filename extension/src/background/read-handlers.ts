import type {
  Envelope,
  ReadTextInput,
  ReadTextOutput,
  ScreenshotInput,
  ScreenshotOutput,
  SnapshotInput,
  SnapshotOutput,
} from "../shared/generated/protocol.js";
import type { AttachmentUserToken } from "./m3-ports.js";
import { validateOptionalBoolean } from "./post-action-snapshot-validate.js";
import { ensureAttachedForRead, withReadSession } from "./read-handlers-attach.js";
import {
  assertLeaseCurrent,
  assertTabAccessible,
  decrementActiveTabCount,
  incrementActiveTabCount,
  makeScreenshotUnavailableError,
  validateClipRect,
} from "./read-handlers-guards.js";
import {
  resolveEffectiveScreenshotOptions,
  subscribeExplicitlyBlocked,
} from "./read-handlers-metrics.js";
import {
  createScreenshotLifecycle,
  encodeAndFinalizeScreenshot,
  handleScreenshotError,
  runScreenshotCdpPhase,
} from "./read-handlers-screenshot-capture.js";
import {
  type CallerState,
  type ReadHandlerDeps,
  type ScreenshotGuardContext,
  ScreenshotConcurrencyGate,
  type TargetResolverLike,
  createAbortError,
} from "./read-handlers-types.js";

export { ScreenshotConcurrencyGate, type ReadHandlerDeps, type TargetResolverLike };

export async function handleSnapshot(
  deps: ReadHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: SnapshotInput,
  signal: AbortSignal,
): Promise<SnapshotOutput> {
  validateOptionalBoolean(params.compact, "compact");
  const snapshot = await withReadSession(
    deps,
    env,
    params.tabId,
    signal,
    async (startDocGen, cdp, opSignal) => {
      const options = {
        compact: params.compact ?? undefined,
        frameId: params.frameId ?? undefined,
        includeHidden: params.includeHidden ?? undefined,
        interactiveOnly: params.interactiveOnly ?? undefined,
        maxDepth: params.maxDepth ?? undefined,
        maxNodes: params.maxNodes ?? undefined,
      };
      const { snapshot: captured } =
        cdp !== undefined
          ? await deps.targetResolver.captureSnapshot(
              params.tabId,
              startDocGen,
              options,
              opSignal,
              cdp,
            )
          : await deps.targetResolver.captureSnapshot(
              params.tabId,
              startDocGen,
              options,
              opSignal,
            );
      return captured;
    },
  );
  if (deps.redactor) {
    const r = deps.redactor;
    return {
      ...snapshot,
      url: r.redactUrl(snapshot.url),
      title: r.redactText(snapshot.title),
      content: snapshot.content ? r.redactUntrusted(snapshot.content) : snapshot.content,
      refs: snapshot.refs.map((ref) => ({
        ...ref,
        name: ref.name ? r.redactUntrusted(ref.name) : ref.name,
      })),
    };
  }
  return snapshot;
}

export async function handleReadText(
  deps: ReadHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: ReadTextInput,
  signal: AbortSignal,
): Promise<ReadTextOutput> {
  const result = await withReadSession(
    deps,
    env,
    params.tabId,
    signal,
    (startDocGen, cdp, opSignal) => {
      const options = {
        frameId: params.frameId ?? undefined,
        maxBytes: params.maxBytes ?? undefined,
        target: params.target ?? undefined,
      };
      return cdp !== undefined
        ? deps.targetResolver.readText(params.tabId, startDocGen, options, opSignal, cdp)
        : deps.targetResolver.readText(params.tabId, startDocGen, options, opSignal);
    },
  );
  if (deps.redactor && result.content) {
    return {
      ...result,
      content: deps.redactor.redactUntrusted(result.content),
    };
  }
  return result;
}

export async function handleScreenshot(
  deps: ReadHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: ScreenshotInput,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<ScreenshotOutput> {
  deps.assertNotPaused();
  const lease = deps.assertOwnership(params.tabId, env);
  const token = deps.policy.makeOwnershipToken(lease);

  if (params.clip) {
    validateClipRect(params.clip);
  }

  // Enforce max 1 in-flight screenshot capture per tab without consuming a global slot.
  if (deps.inFlightCaptureTabs.has(params.tabId)) {
    throw makeScreenshotUnavailableError(
      `Tab ${params.tabId} already has an in-flight screenshot capture.`,
    );
  }
  deps.inFlightCaptureTabs.add(params.tabId);

  const callerState: CallerState = { decremented: false };
  const ownTokenIds = new Set<string>();
  let userToken: AttachmentUserToken | null = null;
  incrementActiveTabCount(deps, params.tabId);

  const lifecycle = createScreenshotLifecycle(deps, params.tabId, ownTokenIds);
  const opController = new AbortController();
  const opSignal = opController.signal;
  let opTimedOut = false;
  const opTimeoutMs = Math.max(
    10,
    Math.min(deps.screenshotTimeoutMs, deadlineAt - deps.now()),
  );
  const onExternalAbort = (): void => {
    lifecycle.armEncodeOrphanCeiling();
    opController.abort(signal.reason ?? createAbortError());
  };
  if (signal.aborted) {
    onExternalAbort();
  } else {
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const opTimer = setTimeout(() => {
    opTimedOut = true;
    lifecycle.cdpPendingAtTimeout = lifecycle.cdpPendingOnTab;
    lifecycle.armEncodeOrphanCeiling();
    opController.abort(createAbortError("SCREENSHOT_TIMEOUT"));
  }, opTimeoutMs);

  const effectiveOptions = resolveEffectiveScreenshotOptions(deps, params);
  const unsubExplicitBlock = subscribeExplicitlyBlocked(deps, params.tabId, () => {
    lifecycle.setExplicitlyBlocked();
  });

  try {
    await assertTabAccessible(deps, params.tabId, opSignal);
    assertLeaseCurrent(deps, token);

    // Always capture strictly tab-scoped via CDP Page.captureScreenshot.
    // Never fall back to captureVisibleTab(windowId), which could capture an
    // unrelated or protected active tab.
    lifecycle.ownedAttachmentGen = await ensureAttachedForRead(
      deps,
      params.tabId,
      opSignal,
      lease,
      token,
      callerState,
      ownTokenIds,
    );
    if (deps.attachmentCoordinator) {
      userToken = deps.attachmentCoordinator.registerUser(params.tabId, "screenshot");
      ownTokenIds.add(userToken.id);
    }

    // Capture document, navigation, and protected observation baselines AFTER
    // initial attach (and BEFORE verifyScreenshotFramePolicy()) so a tab
    // navigation committing during first attach does not trigger a spurious
    // STALE_ELEMENT_REF, while any drift during preflight or capture is fenced.
    const guards: ScreenshotGuardContext = {
      deps,
      tabId: params.tabId,
      token,
      startDocGen: deps.policy.getDocumentGeneration(params.tabId),
      startNavRev: deps.targetResolver.getTabNavRevision(params.tabId),
      startProtectedObsRev: deps.targetResolver.getProtectedObservationRevision(params.tabId),
      isExplicitlyBlocked: () => lifecycle.isExplicitlyBlocked(),
    };

    const phase = deps.tabScheduler
      ? await deps.tabScheduler.raceWithDialogOpen(
          params.tabId,
          (scopedCdp, phaseSignal) =>
            runScreenshotCdpPhase(
              guards,
              lifecycle,
              params,
              effectiveOptions,
              deadlineAt,
              scopedCdp,
              phaseSignal,
            ),
          opSignal,
        )
      : await runScreenshotCdpPhase(
          guards,
          lifecycle,
          params,
          effectiveOptions,
          deadlineAt,
          undefined,
          opSignal,
        );

    return await encodeAndFinalizeScreenshot(
      guards,
      lifecycle,
      params,
      effectiveOptions,
      phase,
      opSignal,
    );
  } catch (err) {
    return handleScreenshotError(
      deps,
      lifecycle,
      params.tabId,
      ownTokenIds,
      opTimedOut,
      signal.aborted,
      err,
    );
  } finally {
    unsubExplicitBlock?.();
    clearTimeout(opTimer);
    signal.removeEventListener("abort", onExternalAbort);
    userToken?.release();
    lifecycle.handlerDone = true;
    lifecycle.maybeFinalizeResources();
    decrementActiveTabCount(deps, params.tabId, callerState);
  }
}
