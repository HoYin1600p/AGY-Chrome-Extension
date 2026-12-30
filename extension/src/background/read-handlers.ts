import { DEFAULT_MCP_OUTPUT_BUDGET_BYTES } from "../shared/framing.js";
import type {
  AttachmentGeneration,
  DocumentGeneration,
  Envelope,
  ReadTextInput,
  ReadTextOutput,
  ScreenshotFormat,
  ScreenshotInput,
  ScreenshotOutput,
  SnapshotInput,
  SnapshotOutput,
  ViewportRect,
} from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  AttachmentCoordinatorPort,
  AttachmentUserToken,
  DialogCoordinatorPort,
  TabSchedulerPort,
} from "./m3-ports.js";
import type { RedactorPort } from "./m4-ports.js";
import {
  type LeaseRecord,
  type MinPolicy,
  type OwnershipToken,
  PolicyError,
  makeProtocolError,
} from "./min-policy.js";
import {
  type AnnotationBox,
  MAX_CONCURRENT_SCREENSHOTS,
  processScreenshotImage,
} from "./screenshot-capture.js";
import { type TabsApiLike, validateTabUrls } from "./tab-handlers.js";
import type {
  ElementRefEntry,
  LayoutMetrics,
  OverlaySuppressor,
  ReadTextOptions,
  SnapshotCaptureOptions,
} from "./target-resolver.js";

export interface TargetResolverLike {
  captureSnapshot(
    tabId: number,
    documentGeneration: DocumentGeneration,
    options?: SnapshotCaptureOptions,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<{ snapshot: SnapshotOutput; visibleRefs: ElementRefEntry[] }>;
  readText(
    tabId: number,
    documentGeneration: DocumentGeneration,
    options?: ReadTextOptions,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<ReadTextOutput>;
  getVisibleRefs(tabId: number, documentGeneration: DocumentGeneration): ElementRefEntry[];
  refreshRefBoxes?(
    tabId: number,
    documentGeneration: DocumentGeneration,
    refs: ElementRefEntry[],
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<ElementRefEntry[]>;
  filterLiveRefs?(
    tabId: number,
    documentGeneration: DocumentGeneration,
    refs: ReadonlyArray<ElementRefEntry>,
  ): ElementRefEntry[];
  verifyScreenshotFramePolicy(
    tabId: number,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<{ attachmentGeneration: AttachmentGeneration }>;
  hasProtectedFrames(tabId: number): boolean;
  hasExplicitlyBlockedFrames?(tabId: number): boolean;
  hasFrameTree?(tabId: number): boolean;
  getProtectedObservationRevision(tabId: number): number;
  getTabNavRevision(tabId: number): number;
  getLayoutMetrics(tabId: number, signal?: AbortSignal, cdp?: CdpPort): Promise<LayoutMetrics>;
  onTabDetached(tabId: number, expectedAttachmentGeneration?: AttachmentGeneration): void;
  rotateLogicalGeneration?(tabId: number, newGeneration: AttachmentGeneration): void;
  onDocumentNavigated(tabId: number): void;
}

export interface ReadHandlerDeps {
  policy: MinPolicy;
  debuggerTransport: CdpPort;
  tabsApi: TabsApiLike | undefined;
  targetResolver: TargetResolverLike;
  attachmentCoordinator?: AttachmentCoordinatorPort;
  dialogCoordinator?: DialogCoordinatorPort;
  tabScheduler?: TabSchedulerPort;
  isEffectivelyPaused: () => boolean;
  assertNotPaused: () => void;
  assertMutationAllowed: (signal: AbortSignal) => void;
  assertOwnership: (
    tabId: number,
    env: Extract<Envelope, { kind: "request" }>,
  ) => LeaseRecord;
  activeScreenshotsByTab: Map<number, number>;
  inFlightCaptureTabs: Set<number>;
  screenshotGate: ScreenshotConcurrencyGate;
  screenshotTimeoutMs: number;
  screenshotOrphanCeilingMs?: number;
  getScreenshotDefaults?: () => { format?: ScreenshotFormat; maxDimension?: number };
  overlaySuppressor?: OverlaySuppressor;
  redactor?: RedactorPort;
  now: () => number;
}

interface CdpFullLayoutMetrics {
  cssVisualViewport?: { pageX?: number; pageY?: number; zoom?: number };
  visualViewport?: { pageX?: number; pageY?: number; scale?: number; zoom?: number };
  cssContentSize?: { width?: number; height?: number };
  contentSize?: { width?: number; height?: number };
}

type LayoutMetricsMode = "optional" | "clip" | "fullPage" | "clip_and_fullPage";

interface ScrollAndContentMetrics {
  pageX: number;
  pageY: number;
  contentWidth: number;
  contentHeight: number;
  zoom: number;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function createAbortError(message = "Operation cancelled."): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(signal.reason ?? createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(signal.reason ?? createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function assertLeaseCurrent(deps: ReadHandlerDeps, token: OwnershipToken): void {
  if (!deps.policy.isLeaseCurrent(token)) {
    throw new PolicyError(
      makeProtocolError(
        "TAB_LEASE_CONFLICT",
        `Control lease for tab ${token.tabId} is no longer active.`,
        "not_started",
        false,
      ),
    );
  }
}

function assertDocumentUnchanged(
  deps: ReadHandlerDeps,
  tabId: number,
  startDocGen: DocumentGeneration,
  startNavRev: number,
  expectedAttachmentGen?: AttachmentGeneration,
): void {
  if (deps.policy.getDocumentGeneration(tabId) !== startDocGen) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Tab ${tabId} navigated during operation (documentGeneration changed).`,
        "not_started",
        true,
      ),
    );
  }
  if (deps.targetResolver.getTabNavRevision(tabId) !== startNavRev) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Tab ${tabId} navigated during operation (navigation revision changed).`,
        "not_started",
        true,
      ),
    );
  }
  if (
    expectedAttachmentGen !== undefined &&
    deps.debuggerTransport.getAttachmentGeneration(tabId) !== expectedAttachmentGen
  ) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Tab ${tabId} debugger attachment changed during operation.`,
        "not_started",
        true,
      ),
    );
  }
}

function resolveEffectiveScreenshotOptions(
  deps: ReadHandlerDeps,
  params: ScreenshotInput,
): { format: ScreenshotFormat; maxDimension: number | undefined; quality: number } {
  const defaults = deps.getScreenshotDefaults?.();
  const format: ScreenshotFormat = params.format ?? defaults?.format ?? "png";
  const maxDimension =
    typeof params.maxDimension === "number" && Number.isFinite(params.maxDimension) && params.maxDimension > 0
      ? params.maxDimension
      : typeof defaults?.maxDimension === "number" &&
          Number.isFinite(defaults.maxDimension) &&
          defaults.maxDimension > 0
        ? defaults.maxDimension
        : undefined;
  const quality =
    typeof params.quality === "number"
      ? Math.min(100, Math.max(1, Math.round(params.quality)))
      : 80;
  return { format, maxDimension, quality };
}

function assertNoProtectedFrames(
  deps: ReadHandlerDeps,
  tabId: number,
  expectedProtectedObsRev?: number,
  explicitlyBlockedObserved = false,
): void {
  if (explicitlyBlockedObserved || deps.targetResolver.hasExplicitlyBlockedFrames?.(tabId)) {
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        `Tab ${tabId} contains an explicitly blocked frame and cannot be captured.`,
        "not_started",
        false,
      ),
    );
  }
  if (deps.targetResolver.hasProtectedFrames(tabId)) {
    throw new PolicyError(
      makeProtocolError(
        "SCREENSHOT_UNAVAILABLE",
        `Tab ${tabId} contains a protected frame; screenshot refused.`,
        "not_started",
        false,
      ),
    );
  }
  if (
    expectedProtectedObsRev !== undefined &&
    deps.targetResolver.getProtectedObservationRevision(tabId) !==
      expectedProtectedObsRev
  ) {
    throw new PolicyError(
      makeProtocolError(
        "SCREENSHOT_UNAVAILABLE",
        "Tab observed a protected frame during screenshot capture.",
        "not_started",
        true,
      ),
    );
  }
}

/**
 * Bounded FIFO concurrency gate ensuring at most `MAX_CONCURRENT_SCREENSHOTS`
 * CDP screenshot captures execute simultaneously across all tabs.
 */
export class ScreenshotConcurrencyGate {
  private active = 0;
  private readonly waiters: Array<{
    resolve: () => void;
    remove: () => void;
  }> = [];

  constructor(private readonly maxConcurrent: number = MAX_CONCURRENT_SCREENSHOTS) {}

  public getActiveCount(): number {
    return this.active;
  }

  public async acquire(signal: AbortSignal, timeoutMs: number): Promise<() => void> {
    if (signal.aborted) {
      throw signal.reason ?? createAbortError();
    }
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return this.makeRelease();
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const waiter = {
        resolve: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        },
        remove: () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
        },
      };

      const cleanup = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        waiter.remove();
        reject(signal.reason ?? createAbortError());
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        waiter.remove();
        reject(new Error("SCREENSHOT_TIMEOUT"));
      }, Math.max(10, timeoutMs));

      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });

    return this.makeRelease();
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        // Hand the active slot directly to the next waiter so active never dips/spikes.
        next.resolve();
      } else {
        this.active = Math.max(0, this.active - 1);
      }
    };
  }
}

async function assertTabAccessible(
  deps: ReadHandlerDeps,
  tabId: number,
  signal: AbortSignal,
): Promise<chrome.tabs.Tab> {
  if (!deps.tabsApi) {
    throw new PolicyError(
      makeProtocolError("INTERNAL_ERROR", "chrome.tabs API is unavailable.", "not_started", false),
    );
  }
  let tab: chrome.tabs.Tab;
  try {
    tab = await raceWithSignal(deps.tabsApi.get(tabId), signal);
  } catch (err) {
    if (signal.aborted || isAbortError(err)) {
      throw err;
    }
    throw new PolicyError(
      makeProtocolError("TAB_NOT_FOUND", `Tab ${tabId} was not found.`, "not_started", false),
    );
  }
  // Validate BOTH non-empty tab.url and tab.pendingUrl; fail closed if neither exists.
  const urlCheck = validateTabUrls(deps.policy, tab, true);
  if (!urlCheck.ok) {
    throw new PolicyError(urlCheck.error);
  }
  return tab;
}

function hasActiveDialogOnTab(deps: ReadHandlerDeps, tabId: number): boolean {
  if (deps.dialogCoordinator?.hasActiveDialog(tabId)) {
    return true;
  }
  return false;
}

function detachViaCoordinator(
  deps: ReadHandlerDeps,
  tabId: number,
  reason: string,
  expectedGen?: AttachmentGeneration,
): Promise<unknown> {
  if (deps.attachmentCoordinator) {
    return deps.attachmentCoordinator.detachTab(tabId, reason, {
      expectedLogicalGeneration: expectedGen,
      origin: "programmatic",
    });
  }
  return deps.debuggerTransport.detach(tabId, expectedGen);
}

function isRecoveryEligibleForCaller(
  deps: ReadHandlerDeps,
  tabId: number,
  ownTokenIds: ReadonlySet<string>,
  callerDecremented: boolean,
): boolean {
  if (deps.attachmentCoordinator) {
    return deps.attachmentCoordinator.isRecoveryEligible(tabId, ownTokenIds);
  }
  const otherActive =
    (deps.activeScreenshotsByTab.get(tabId) ?? 0) - (callerDecremented ? 0 : 1);
  return otherActive <= 0;
}

async function ensureAttachedForRead(
  deps: ReadHandlerDeps,
  tabId: number,
  signal: AbortSignal,
  lease: LeaseRecord,
  token: OwnershipToken,
  callerState: { decremented: boolean },
  ownTokenIds: ReadonlySet<string>,
): Promise<AttachmentGeneration | undefined> {
  const coordReadiness = deps.attachmentCoordinator?.getReadiness(tabId);
  const coordGen = deps.attachmentCoordinator?.getAttachmentGeneration(tabId);
  const transportGen = deps.debuggerTransport.getAttachmentGeneration(tabId);
  const coordPhysId = deps.attachmentCoordinator?.getPhysicalAttachId(tabId);
  const hasTransportPhysGetter = typeof deps.debuggerTransport.getPhysicalAttachId === "function";
  const transportPhysId = hasTransportPhysGetter
    ? deps.debuggerTransport.getPhysicalAttachId?.(tabId)
    : undefined;
  const wasAlreadyAttached = deps.attachmentCoordinator
    ? (coordReadiness === "physically_attached" ||
        coordReadiness === "dialog_observable" ||
        coordReadiness === "fully_prepared") &&
      deps.debuggerTransport.isAttached(tabId) &&
      coordGen !== undefined &&
      transportGen !== undefined &&
      coordGen === transportGen &&
      (!hasTransportPhysGetter || (transportPhysId !== undefined && coordPhysId === transportPhysId))
    : deps.debuggerTransport.isAttached(tabId);
  let pinnedGen = wasAlreadyAttached
    ? (coordGen ?? transportGen)
    : undefined;

  if (!wasAlreadyAttached) {
    if (deps.debuggerTransport.isUserDetached?.(tabId)) {
      throw new PolicyError(
        makeProtocolError(
          "DEBUGGER_DETACHED_BY_USER",
          `Debugger for tab ${tabId} was detached by the user and will not be auto-reattached.`,
          "not_started",
          false,
        ),
      );
    }
    deps.assertMutationAllowed(signal);
    assertLeaseCurrent(deps, token);
    const attachPromise = deps.attachmentCoordinator
      ? deps.attachmentCoordinator
          .attachOnly(tabId, lease, signal)
          .then((res) => res.attachmentGeneration)
      : deps.debuggerTransport.attach(tabId);
    const detachIfAbandoned = (gen: AttachmentGeneration): void => {
      if (
        deps.isEffectivelyPaused() ||
        !deps.policy.isLeaseCurrent(token) ||
        (deps.attachmentCoordinator
          ? deps.attachmentCoordinator.countOtherUsers(tabId, ownTokenIds) === 0 &&
            deps.attachmentCoordinator.isRecoveryEligible(tabId, ownTokenIds)
          : isRecoveryEligibleForCaller(deps, tabId, ownTokenIds, callerState.decremented))
      ) {
        void detachViaCoordinator(deps, tabId, "abandoned_attach", gen).catch(() => undefined);
      }
    };
    if (signal.aborted) {
      void attachPromise.then(detachIfAbandoned, () => undefined);
      throw signal.reason ?? createAbortError();
    }
    const attachmentGeneration = await new Promise<AttachmentGeneration>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        void attachPromise.then(detachIfAbandoned, () => undefined);
        reject(signal.reason ?? createAbortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      attachPromise.then(
        (gen) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(gen);
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
    pinnedGen = attachmentGeneration;
    if (deps.isEffectivelyPaused()) {
      await detachViaCoordinator(deps, tabId, "paused_after_attach", attachmentGeneration);
      deps.assertNotPaused();
    } else if (!deps.policy.isLeaseCurrent(token)) {
      if (!deps.policy.getLeaseForTab(tabId)) {
        await detachViaCoordinator(
          deps,
          tabId,
          "lease_lost_after_attach",
          attachmentGeneration,
        );
      }
      assertLeaseCurrent(deps, token);
    } else if (signal.aborted) {
      if (isRecoveryEligibleForCaller(deps, tabId, ownTokenIds, callerState.decremented)) {
        await detachViaCoordinator(deps, tabId, "aborted_after_attach", attachmentGeneration);
      }
      throw signal.reason ?? createAbortError();
    }
    if (!deps.attachmentCoordinator) {
      const persistPromise = deps.policy.updateAttachmentGeneration(tabId, attachmentGeneration);
      void persistPromise.catch(() => undefined);
      await raceWithSignal(persistPromise, signal);
    }
    if (deps.debuggerTransport.getAttachmentGeneration(tabId) !== pinnedGen) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Attachment generation changed during attach persistence.",
          "not_started",
          true,
        ),
      );
    }
  }
  deps.assertMutationAllowed(signal);
  assertLeaseCurrent(deps, token);
  return pinnedGen;
}

function validateClipRect(clip: ViewportRect): void {
  if (
    !Number.isFinite(clip.x) ||
    !Number.isFinite(clip.y) ||
    !Number.isFinite(clip.width) ||
    !Number.isFinite(clip.height) ||
    clip.width <= 0 ||
    clip.height <= 0
  ) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        "Screenshot clip must have finite x/y and finite positive width/height.",
        "not_started",
        false,
      ),
    );
  }
}

async function readScrollAndContentMetrics(
  deps: ReadHandlerDeps,
  tabId: number,
  attachmentGeneration: AttachmentGeneration | undefined,
  signal: AbortSignal,
  mode: LayoutMetricsMode,
  cdp?: CdpPort,
): Promise<ScrollAndContentMetrics | null> {
  const needsClip = mode === "clip" || mode === "clip_and_fullPage";
  const needsFullPage = mode === "fullPage" || mode === "clip_and_fullPage";
  const activeCdp = cdp ?? deps.debuggerTransport;
  try {
    const raw = await activeCdp.sendCommand<CdpFullLayoutMetrics>(
      { tabId },
      "Page.getLayoutMetrics",
      undefined,
      attachmentGeneration,
      signal,
    );
    const rawPageX = raw?.cssVisualViewport?.pageX ?? raw?.visualViewport?.pageX;
    const rawPageY = raw?.cssVisualViewport?.pageY ?? raw?.visualViewport?.pageY;
    const rawContentWidth = raw?.cssContentSize?.width ?? raw?.contentSize?.width;
    const rawContentHeight = raw?.cssContentSize?.height ?? raw?.contentSize?.height;
    const rawZoom = raw?.cssVisualViewport?.zoom ?? raw?.visualViewport?.zoom ?? 1;

    const hasFiniteScroll =
      typeof rawPageX === "number" &&
      Number.isFinite(rawPageX) &&
      typeof rawPageY === "number" &&
      Number.isFinite(rawPageY);
    const hasPositiveContent =
      typeof rawContentWidth === "number" &&
      Number.isFinite(rawContentWidth) &&
      rawContentWidth > 0 &&
      typeof rawContentHeight === "number" &&
      Number.isFinite(rawContentHeight) &&
      rawContentHeight > 0;

    if (mode === "optional") {
      if (!hasFiniteScroll) return null;
      return {
        pageX: rawPageX,
        pageY: rawPageY,
        contentWidth: hasPositiveContent ? rawContentWidth : 0,
        contentHeight: hasPositiveContent ? rawContentHeight : 0,
        zoom: Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1,
      };
    }

    if (needsClip && !hasFiniteScroll) {
      throw new PolicyError(
        makeProtocolError(
          "SCREENSHOT_UNAVAILABLE",
          "Unable to read viewport scroll offset for clipped screenshot.",
          "not_started",
          true,
        ),
      );
    }
    if (needsFullPage && !hasPositiveContent) {
      throw new PolicyError(
        makeProtocolError(
          "SCREENSHOT_UNAVAILABLE",
          "Unable to read document content size for fullPage screenshot.",
          "not_started",
          true,
        ),
      );
    }

    return {
      pageX: hasFiniteScroll ? rawPageX : 0,
      pageY: hasFiniteScroll ? rawPageY : 0,
      contentWidth: hasPositiveContent ? rawContentWidth : 0,
      contentHeight: hasPositiveContent ? rawContentHeight : 0,
      zoom: Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1,
    };
  } catch (err) {
    if (signal.aborted || isAbortError(err)) {
      throw err;
    }
    if (err instanceof PolicyError) {
      throw err;
    }
    if (mode === "optional") {
      return null;
    }
    throw new PolicyError(
      makeProtocolError(
        "SCREENSHOT_UNAVAILABLE",
        "Unable to read layout metrics for clipped/fullPage screenshot.",
        "not_started",
        true,
      ),
    );
  }
}

function getLayoutMetricsMode(params: ScreenshotInput): LayoutMetricsMode {
  if (params.clip && params.fullPage) return "clip_and_fullPage";
  if (params.clip) return "clip";
  if (params.fullPage) return "fullPage";
  return "optional";
}

function detachAndClearTargetIfCurrent(
  deps: ReadHandlerDeps,
  tabId: number,
  ownedAttachmentGen: AttachmentGeneration,
  reason = "screenshot_timeout",
): void {
  const matchesCurrent =
    deps.debuggerTransport.getAttachmentGeneration(tabId) === ownedAttachmentGen;
  void detachViaCoordinator(deps, tabId, reason, ownedAttachmentGen).catch(() => undefined);
  if (matchesCurrent) {
    deps.targetResolver.onTabDetached(tabId, ownedAttachmentGen);
  }
}

export async function handleSnapshot(
  deps: ReadHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: SnapshotInput,
  signal: AbortSignal,
): Promise<SnapshotOutput> {
  deps.assertNotPaused();
  const lease = deps.assertOwnership(params.tabId, env);
  const token = deps.policy.makeOwnershipToken(lease);
  const startDocGen = deps.policy.getDocumentGeneration(params.tabId);
  const startNavRev = deps.targetResolver.getTabNavRevision(params.tabId);

  const callerState = { decremented: false };
  const ownTokenIds = new Set<string>();
  let userToken: AttachmentUserToken | null = null;
  const activeCount = (deps.activeScreenshotsByTab.get(params.tabId) ?? 0) + 1;
  deps.activeScreenshotsByTab.set(params.tabId, activeCount);
  try {
    await assertTabAccessible(deps, params.tabId, signal);
    assertLeaseCurrent(deps, token);
    const attachmentGen = await ensureAttachedForRead(
      deps,
      params.tabId,
      signal,
      lease,
      token,
      callerState,
      ownTokenIds,
    );
    if (deps.attachmentCoordinator) {
      userToken = deps.attachmentCoordinator.registerUser(params.tabId, "read");
      ownTokenIds.add(userToken.id);
    }

    const runSnapshot = async (
      cdp: CdpPort | undefined,
      opSignal: AbortSignal,
    ): Promise<SnapshotOutput> => {
      const options = {
        frameId: params.frameId ?? undefined,
        includeHidden: params.includeHidden ?? undefined,
        interactiveOnly: params.interactiveOnly ?? undefined,
        maxDepth: params.maxDepth ?? undefined,
        maxNodes: params.maxNodes ?? undefined,
      };
      const { snapshot } =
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
      return snapshot;
    };

    const snapshot = deps.tabScheduler
      ? await deps.tabScheduler.raceWithDialogOpen(
          params.tabId,
          (scopedCdp, opSignal) => runSnapshot(scopedCdp, opSignal),
          signal,
        )
      : await runSnapshot(undefined, signal);

    deps.assertMutationAllowed(signal);
    assertLeaseCurrent(deps, token);
    assertDocumentUnchanged(deps, params.tabId, startDocGen, startNavRev, attachmentGen);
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
  } finally {
    userToken?.release();
    const remaining = (deps.activeScreenshotsByTab.get(params.tabId) ?? 1) - 1;
    if (remaining <= 0) {
      deps.activeScreenshotsByTab.delete(params.tabId);
    } else {
      deps.activeScreenshotsByTab.set(params.tabId, remaining);
    }
    callerState.decremented = true;
  }
}

export async function handleReadText(
  deps: ReadHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: ReadTextInput,
  signal: AbortSignal,
): Promise<ReadTextOutput> {
  deps.assertNotPaused();
  const lease = deps.assertOwnership(params.tabId, env);
  const token = deps.policy.makeOwnershipToken(lease);
  const startDocGen = deps.policy.getDocumentGeneration(params.tabId);
  const startNavRev = deps.targetResolver.getTabNavRevision(params.tabId);

  const callerState = { decremented: false };
  const ownTokenIds = new Set<string>();
  let userToken: AttachmentUserToken | null = null;
  const activeCount = (deps.activeScreenshotsByTab.get(params.tabId) ?? 0) + 1;
  deps.activeScreenshotsByTab.set(params.tabId, activeCount);
  try {
    await assertTabAccessible(deps, params.tabId, signal);
    assertLeaseCurrent(deps, token);
    const attachmentGen = await ensureAttachedForRead(
      deps,
      params.tabId,
      signal,
      lease,
      token,
      callerState,
      ownTokenIds,
    );
    if (deps.attachmentCoordinator) {
      userToken = deps.attachmentCoordinator.registerUser(params.tabId, "read");
      ownTokenIds.add(userToken.id);
    }

    const runReadText = (
      cdp: CdpPort | undefined,
      opSignal: AbortSignal,
    ): Promise<ReadTextOutput> => {
      const options = {
        frameId: params.frameId ?? undefined,
        maxBytes: params.maxBytes ?? undefined,
        target: params.target ?? undefined,
      };
      return cdp !== undefined
        ? deps.targetResolver.readText(params.tabId, startDocGen, options, opSignal, cdp)
        : deps.targetResolver.readText(params.tabId, startDocGen, options, opSignal);
    };

    const result = deps.tabScheduler
      ? await deps.tabScheduler.raceWithDialogOpen(
          params.tabId,
          (scopedCdp, opSignal) => runReadText(scopedCdp, opSignal),
          signal,
        )
      : await runReadText(undefined, signal);

    deps.assertMutationAllowed(signal);
    assertLeaseCurrent(deps, token);
    assertDocumentUnchanged(deps, params.tabId, startDocGen, startNavRev, attachmentGen);
    if (deps.redactor && result.content) {
      return {
        ...result,
        content: deps.redactor.redactUntrusted(result.content),
      };
    }
    return result;
  } finally {
    userToken?.release();
    const remaining = (deps.activeScreenshotsByTab.get(params.tabId) ?? 1) - 1;
    if (remaining <= 0) {
      deps.activeScreenshotsByTab.delete(params.tabId);
    } else {
      deps.activeScreenshotsByTab.set(params.tabId, remaining);
    }
    callerState.decremented = true;
  }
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
    throw new PolicyError(
      makeProtocolError(
        "SCREENSHOT_UNAVAILABLE",
        `Tab ${params.tabId} already has an in-flight screenshot capture.`,
        "not_started",
        true,
      ),
    );
  }
  deps.inFlightCaptureTabs.add(params.tabId);

  const callerState = { decremented: false };
  const ownTokenIds = new Set<string>();
  let userToken: AttachmentUserToken | null = null;
  const activeCount = (deps.activeScreenshotsByTab.get(params.tabId) ?? 0) + 1;
  deps.activeScreenshotsByTab.set(params.tabId, activeCount);

  let releaseSlotFn: (() => void) | null = null;
  let captureSettled = true;
  let encodeSettled = true;
  let handlerDone = false;
  let permitOrphanReleased = false;
  let orphanTimer: ReturnType<typeof setTimeout> | null = null;
  let encodeOrphanTimer: ReturnType<typeof setTimeout> | null = null;
  let tabCleared = false;
  let cdpPendingOnTab = false;
  let cdpPendingAtTimeout = false;
  let ownedAttachmentGen: AttachmentGeneration | undefined;

  const orphanCeilingMs = Math.max(
    10,
    deps.screenshotOrphanCeilingMs ?? Math.min(2_000, deps.screenshotTimeoutMs),
  );

  const releaseGateSlot = (): void => {
    if (releaseSlotFn) {
      const fn = releaseSlotFn;
      releaseSlotFn = null;
      fn();
    }
  };

  const clearInFlightTab = (): void => {
    if (!tabCleared) {
      tabCleared = true;
      deps.inFlightCaptureTabs.delete(params.tabId);
    }
  };

  const maybeFinalizeResources = (): void => {
    if (captureSettled || permitOrphanReleased) {
      // Decouple global screenshot permit release from modal-tab attachment recovery.
      releaseGateSlot();
    }
    if (captureSettled && orphanTimer !== null) {
      clearTimeout(orphanTimer);
      orphanTimer = null;
    }
    if (encodeSettled && encodeOrphanTimer !== null) {
      clearTimeout(encodeOrphanTimer);
      encodeOrphanTimer = null;
    }
    if ((captureSettled || permitOrphanReleased) && encodeSettled && handlerDone) {
      clearInFlightTab();
    }
  };

  const armEncodeOrphanCeiling = (): void => {
    if (!encodeSettled && encodeOrphanTimer === null) {
      encodeOrphanTimer = setTimeout(() => {
        encodeOrphanTimer = null;
        if (!encodeSettled) {
          encodeSettled = true;
          maybeFinalizeResources();
        }
      }, orphanCeilingMs);
    }
  };

  const opController = new AbortController();
  const opSignal = opController.signal;
  let opTimedOut = false;
  const opTimeoutMs = Math.max(
    10,
    Math.min(deps.screenshotTimeoutMs, deadlineAt - deps.now()),
  );
  const onExternalAbort = (): void => {
    armEncodeOrphanCeiling();
    opController.abort(signal.reason ?? createAbortError());
  };
  if (signal.aborted) {
    onExternalAbort();
  } else {
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const opTimer = setTimeout(() => {
    opTimedOut = true;
    cdpPendingAtTimeout = cdpPendingOnTab;
    armEncodeOrphanCeiling();
    opController.abort(createAbortError("SCREENSHOT_TIMEOUT"));
  }, opTimeoutMs);

  const effectiveOptions = resolveEffectiveScreenshotOptions(deps, params);
  let explicitlyBlockedObserved = false;
  const unsubExplicitBlock =
    typeof deps.debuggerTransport.onEvent === "function" &&
    typeof deps.policy.isExplicitlyBlockedUrl === "function"
      ? deps.debuggerTransport.onEvent((event) => {
          if (event.source.tabId !== params.tabId) return;
          const p = event.params as
            | { frame?: { url?: unknown }; targetInfo?: { url?: unknown } }
            | undefined;
          const candidate =
            event.method === "Page.frameNavigated"
              ? p?.frame?.url
              : event.method === "Target.attachedToTarget" ||
                  event.method === "Target.targetInfoChanged"
                ? p?.targetInfo?.url
                : undefined;
          if (typeof candidate === "string" && deps.policy.isExplicitlyBlockedUrl?.(candidate)) {
            explicitlyBlockedObserved = true;
          }
        })
      : undefined;

  try {
    await assertTabAccessible(deps, params.tabId, opSignal);
    assertLeaseCurrent(deps, token);

    // Always capture strictly tab-scoped via CDP Page.captureScreenshot.
    // Never fall back to captureVisibleTab(windowId), which could capture an
    // unrelated or protected active tab.
    ownedAttachmentGen = await ensureAttachedForRead(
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
    const startDocGen = deps.policy.getDocumentGeneration(params.tabId);
    const startNavRev = deps.targetResolver.getTabNavRevision(params.tabId);
    const startProtectedObsRev =
      deps.targetResolver.getProtectedObservationRevision(params.tabId);

    const runCdpPhase = async (
      cdp: CdpPort | undefined,
      phaseSignal: AbortSignal,
    ): Promise<{
      attachmentGeneration: AttachmentGeneration;
      devicePixelRatio: number;
      annotations: AnnotationBox[] | undefined;
      annotationEntries: ElementRefEntry[];
      pageX: number;
      pageY: number;
      rawBase64: string;
    }> => {
      const activeCdp = cdp ?? deps.debuggerTransport;

      // Mandatory preflight for ALL screenshots (unannotated, annotated, clip, fullPage).
      cdpPendingOnTab = true;
      let attachmentGeneration: AttachmentGeneration;
      try {
        const preflight =
          cdp !== undefined
            ? await deps.targetResolver.verifyScreenshotFramePolicy(
                params.tabId,
                phaseSignal,
                cdp,
              )
            : await deps.targetResolver.verifyScreenshotFramePolicy(params.tabId, phaseSignal);
        if (
          ownedAttachmentGen !== undefined &&
          preflight.attachmentGeneration !== ownedAttachmentGen
        ) {
          throw new PolicyError(
            makeProtocolError(
              "STALE_ELEMENT_REF",
              "Attachment generation changed during screenshot preflight.",
              "not_started",
              true,
            ),
          );
        }
        attachmentGeneration = preflight.attachmentGeneration;
        if (ownedAttachmentGen === undefined) {
          ownedAttachmentGen = attachmentGeneration;
        }
      } finally {
        cdpPendingOnTab = false;
      }

      deps.assertMutationAllowed(phaseSignal);
      assertLeaseCurrent(deps, token);
      assertNoProtectedFrames(deps, params.tabId, startProtectedObsRev, explicitlyBlockedObserved);
      assertDocumentUnchanged(deps, params.tabId, startDocGen, startNavRev, attachmentGeneration);

      // Read real devicePixelRatio BEFORE acquiring the global screenshot slot.
      let devicePixelRatio = 1;
      cdpPendingOnTab = true;
      try {
        const metrics =
          cdp !== undefined
            ? await deps.targetResolver.getLayoutMetrics(params.tabId, phaseSignal, cdp)
            : await deps.targetResolver.getLayoutMetrics(params.tabId, phaseSignal);
        if (
          metrics &&
          typeof metrics.devicePixelRatio === "number" &&
          Number.isFinite(metrics.devicePixelRatio) &&
          metrics.devicePixelRatio > 0
        ) {
          devicePixelRatio = metrics.devicePixelRatio;
        }
      } catch (err) {
        if (phaseSignal.aborted || isAbortError(err)) {
          throw err;
        }
        devicePixelRatio = 1;
      } finally {
        cdpPendingOnTab = false;
      }

      deps.assertMutationAllowed(phaseSignal);
      assertLeaseCurrent(deps, token);
      assertDocumentUnchanged(deps, params.tabId, startDocGen, startNavRev, attachmentGeneration);

      // Prepare annotations and fresh bounding boxes OUTSIDE the screenshot
      // concurrency slot so slow DOM/AX snapshots never starve other captures.
      let annotations: AnnotationBox[] | undefined;
      let annotationEntries: ElementRefEntry[] = [];
      let boxScrollBaseline: ScrollAndContentMetrics | null = null;
      if (params.annotate === true) {
        const measureScrollOptional = async (): Promise<ScrollAndContentMetrics | null> => {
          cdpPendingOnTab = true;
          try {
            return await readScrollAndContentMetrics(
              deps,
              params.tabId,
              attachmentGeneration,
              phaseSignal,
              "optional",
              cdp,
            );
          } finally {
            cdpPendingOnTab = false;
          }
        };

        const boxScrollBefore = await measureScrollOptional();
        let visibleRefs = deps.targetResolver.getVisibleRefs(params.tabId, startDocGen);
        if (visibleRefs.length === 0) {
          // captureSnapshot may wait on a shared per-tab withSnapshotLock; keep
          // cdpPendingOnTab = false so a timeout while queued does not detach a
          // shared debugger owned by another snapshot.
          cdpPendingOnTab = false;
          const captured =
            cdp !== undefined
              ? await deps.targetResolver.captureSnapshot(
                  params.tabId,
                  startDocGen,
                  { interactiveOnly: true, reuseCachedIfPresent: true },
                  phaseSignal,
                  cdp,
                )
              : await deps.targetResolver.captureSnapshot(
                  params.tabId,
                  startDocGen,
                  { interactiveOnly: true, reuseCachedIfPresent: true },
                  phaseSignal,
                );
          visibleRefs = captured.visibleRefs;
        } else if (deps.targetResolver.refreshRefBoxes) {
          cdpPendingOnTab = true;
          try {
            visibleRefs =
              cdp !== undefined
                ? await deps.targetResolver.refreshRefBoxes(
                    params.tabId,
                    startDocGen,
                    visibleRefs,
                    phaseSignal,
                    cdp,
                  )
                : await deps.targetResolver.refreshRefBoxes(
                    params.tabId,
                    startDocGen,
                    visibleRefs,
                    phaseSignal,
                  );
          } finally {
            cdpPendingOnTab = false;
          }
        }
        const boxScrollAfter = await measureScrollOptional();

        if (boxScrollBefore !== null && boxScrollAfter !== null) {
          if (
            boxScrollBefore.pageX === boxScrollAfter.pageX &&
            boxScrollBefore.pageY === boxScrollAfter.pageY
          ) {
            boxScrollBaseline = boxScrollAfter;
          } else if (deps.targetResolver.refreshRefBoxes && visibleRefs.length > 0) {
            // Page scrolled mid-measurement; retry box measurement once with a fresh bracket.
            const before2 = await measureScrollOptional();
            cdpPendingOnTab = true;
            try {
              visibleRefs =
                cdp !== undefined
                  ? await deps.targetResolver.refreshRefBoxes(
                      params.tabId,
                      startDocGen,
                      visibleRefs,
                      phaseSignal,
                      cdp,
                    )
                  : await deps.targetResolver.refreshRefBoxes(
                      params.tabId,
                      startDocGen,
                      visibleRefs,
                      phaseSignal,
                    );
            } finally {
              cdpPendingOnTab = false;
            }
            const after2 = await measureScrollOptional();
            if (
              before2 !== null &&
              after2 !== null &&
              before2.pageX === after2.pageX &&
              before2.pageY === after2.pageY
            ) {
              boxScrollBaseline = after2;
            } else {
              boxScrollBaseline = null;
            }
          } else {
            boxScrollBaseline = null;
          }
        } else {
          boxScrollBaseline = null;
        }

        deps.assertMutationAllowed(phaseSignal);
        assertLeaseCurrent(deps, token);
        assertNoProtectedFrames(deps, params.tabId, startProtectedObsRev, explicitlyBlockedObserved);
        assertDocumentUnchanged(deps, params.tabId, startDocGen, startNavRev, attachmentGeneration);

        annotations = [];
        annotationEntries = [];
        for (const entry of visibleRefs) {
          if (!entry.boundingBox) continue;
          annotationEntries.push(entry);
          annotations.push({
            ref: entry.ref,
            x: entry.boundingBox.x,
            y: entry.boundingBox.y,
            width: entry.boundingBox.width,
            height: entry.boundingBox.height,
          });
        }
      }

      const remainingTimeoutMs = Math.max(
        10,
        Math.min(deps.screenshotTimeoutMs, deadlineAt - deps.now()),
      );

      cdpPendingOnTab = false;
      try {
        releaseSlotFn = await deps.screenshotGate.acquire(phaseSignal, remainingTimeoutMs);
      } catch (err) {
        if (phaseSignal.aborted || isAbortError(err)) {
          throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new PolicyError(
          makeProtocolError(
            "SCREENSHOT_UNAVAILABLE",
            `Screenshot unavailable: ${message}`,
            "not_started",
            true,
          ),
        );
      }

      deps.assertMutationAllowed(phaseSignal);
      assertLeaseCurrent(deps, token);
      assertNoProtectedFrames(deps, params.tabId, startProtectedObsRev, explicitlyBlockedObserved);
      assertDocumentUnchanged(deps, params.tabId, startDocGen, startNavRev, attachmentGeneration);

      // Re-read scroll offset, document contentSize, and pinch-zoom right before
      // Page.captureScreenshot after acquiring the slot.
      const metricsMode = getLayoutMetricsMode(params);
      let postSlotScroll: ScrollAndContentMetrics | null = null;
      if (metricsMode !== "optional" || (params.annotate === true && boxScrollBaseline !== null)) {
        cdpPendingOnTab = true;
        try {
          postSlotScroll = await readScrollAndContentMetrics(
            deps,
            params.tabId,
            attachmentGeneration,
            phaseSignal,
            metricsMode,
            cdp,
          );
        } finally {
          cdpPendingOnTab = false;
        }
        deps.assertMutationAllowed(phaseSignal);
        assertLeaseCurrent(deps, token);
        assertNoProtectedFrames(deps, params.tabId, startProtectedObsRev, explicitlyBlockedObserved);
        assertDocumentUnchanged(deps, params.tabId, startDocGen, startNavRev, attachmentGeneration);
      }

      const pageX = postSlotScroll?.pageX ?? 0;
      const pageY = postSlotScroll?.pageY ?? 0;
      const contentWidth = postSlotScroll?.contentWidth ?? 0;
      const contentHeight = postSlotScroll?.contentHeight ?? 0;
      const zoom = postSlotScroll?.zoom ?? 1;

      // Shift SoM annotation boxes only when BOTH pre-measurement and post-slot
      // scroll offsets are known finite values.
      if (
        annotations &&
        annotations.length > 0 &&
        boxScrollBaseline !== null &&
        postSlotScroll !== null
      ) {
        const dx = boxScrollBaseline.pageX - postSlotScroll.pageX;
        const dy = boxScrollBaseline.pageY - postSlotScroll.pageY;
        if (dx !== 0 || dy !== 0) {
          annotations = annotations.map((box) => ({
            ...box,
            x: box.x + dx,
            y: box.y + dy,
          }));
        }
      }

      const { format: requestedFormat, quality } = effectiveOptions;
      const captureTimeoutMs = Math.max(
        10,
        Math.min(deps.screenshotTimeoutMs, deadlineAt - deps.now()),
      );

      const cdpParams: Record<string, unknown> = { format: requestedFormat };
      if (requestedFormat === "jpeg" || requestedFormat === "webp") {
        cdpParams.quality = quality;
      }
      if (params.fullPage) {
        cdpParams.captureBeyondViewport = true;
      }
      if (params.clip) {
        // ViewportRect is visual-viewport CSS pixels; CDP clip is document CSS pixels scaled by zoom.
        cdpParams.clip = {
          x: (params.clip.x + pageX) * zoom,
          y: (params.clip.y + pageY) * zoom,
          width: params.clip.width * zoom,
          height: params.clip.height * zoom,
          scale: 1,
        };
      } else if (params.fullPage && contentWidth > 0 && contentHeight > 0) {
        cdpParams.clip = {
          x: 0,
          y: 0,
          width: contentWidth * zoom,
          height: contentHeight * zoom,
          scale: 1,
        };
      }

      let rawBase64: string;
      const releaseOverlay = deps.overlaySuppressor
        ? await deps.overlaySuppressor.acquire(params.tabId, { hidePixels: true })
        : undefined;
      try {
        captureSettled = false;
        cdpPendingOnTab = true;
        // Pass undefined signal so cdpPromise tracks Chrome's true underlying
        // settlement while armOrphanCeiling caps permit hold duration.
        const cdpPromise = activeCdp.sendCommand<{ data?: string }>(
          { tabId: params.tabId },
          "Page.captureScreenshot",
          cdpParams,
          attachmentGeneration,
          undefined,
        );
        void cdpPromise.then(
          () => {
            captureSettled = true;
            cdpPendingOnTab = false;
            maybeFinalizeResources();
          },
          () => {
            captureSettled = true;
            cdpPendingOnTab = false;
            maybeFinalizeResources();
          },
        );

        const armOrphanCeiling = (): void => {
          if (!captureSettled && orphanTimer === null) {
            orphanTimer = setTimeout(() => {
              orphanTimer = null;
              if (!captureSettled) {
                captureSettled = true;
                permitOrphanReleased = true;
                cdpPendingOnTab = false;
                // Decouple permit release from modal-tab recovery: only detach when no dialog is active.
                if (
                  !hasActiveDialogOnTab(deps, params.tabId) &&
                  isRecoveryEligibleForCaller(deps, params.tabId, ownTokenIds, handlerDone) &&
                  ownedAttachmentGen !== undefined
                ) {
                  detachAndClearTargetIfCurrent(
                    deps,
                    params.tabId,
                    ownedAttachmentGen,
                    "screenshot_orphan_timeout",
                  );
                }
                maybeFinalizeResources();
              }
            }, orphanCeilingMs);
          }
        };

        rawBase64 = await new Promise<string>((resolve, reject) => {
          let settled = false;
          const onAbort = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            // If dialog opened mid-capture, release global slot promptly without detaching modal tab.
            if (hasActiveDialogOnTab(deps, params.tabId)) {
              permitOrphanReleased = true;
              maybeFinalizeResources();
            } else {
              armOrphanCeiling();
            }
            reject(phaseSignal.reason ?? createAbortError());
          };
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            phaseSignal.removeEventListener("abort", onAbort);
            if (hasActiveDialogOnTab(deps, params.tabId)) {
              permitOrphanReleased = true;
              maybeFinalizeResources();
            } else {
              armOrphanCeiling();
            }
            reject(new Error("SCREENSHOT_TIMEOUT"));
          }, captureTimeoutMs);

          if (phaseSignal.aborted) {
            onAbort();
            return;
          }
          phaseSignal.addEventListener("abort", onAbort, { once: true });

          cdpPromise.then(
            (res) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              phaseSignal.removeEventListener("abort", onAbort);
              if (!res || typeof res.data !== "string" || res.data.length === 0) {
                reject(new Error("Empty screenshot payload from CDP."));
                return;
              }
              resolve(res.data);
            },
            (err: unknown) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              phaseSignal.removeEventListener("abort", onAbort);
              reject(err);
            },
          );
        });
      } catch (err) {
        if (err instanceof PolicyError) {
          throw err;
        }
        if (phaseSignal.aborted || isAbortError(err)) {
          throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new PolicyError(
          makeProtocolError(
            "SCREENSHOT_UNAVAILABLE",
            `Screenshot unavailable: ${message}`,
            "not_started",
            true,
          ),
        );
      } finally {
        releaseOverlay?.();
      }

      return {
        attachmentGeneration,
        devicePixelRatio,
        annotations,
        annotationEntries,
        pageX,
        pageY,
        rawBase64,
      };
    };

    const {
      attachmentGeneration,
      devicePixelRatio,
      annotations: rawAnnotations,
      annotationEntries,
      pageX,
      pageY,
      rawBase64,
    } = deps.tabScheduler
      ? await deps.tabScheduler.raceWithDialogOpen(
          params.tabId,
          (scopedCdp, phaseSignal) => runCdpPhase(scopedCdp, phaseSignal),
          opSignal,
        )
      : await runCdpPhase(undefined, opSignal);

    let annotations = rawAnnotations;
    const {
      format: requestedFormat,
      maxDimension: effectiveMaxDimension,
      quality,
    } = effectiveOptions;

    deps.assertMutationAllowed(opSignal);
    assertLeaseCurrent(deps, token);
    assertNoProtectedFrames(deps, params.tabId, startProtectedObsRev, explicitlyBlockedObserved);
    assertDocumentUnchanged(deps, params.tabId, startDocGen, startNavRev, attachmentGeneration);

    if (
      annotations &&
      annotations.length > 0 &&
      annotationEntries.length > 0 &&
      deps.targetResolver.filterLiveRefs
    ) {
      const liveRefs = new Set(
        deps.targetResolver
          .filterLiveRefs(params.tabId, startDocGen, annotationEntries)
          .map((entry) => entry.ref),
      );
      annotations = annotations.filter((box) => liveRefs.has(box.ref));
    }

    // Coordinate origin for viewport-relative SoM boxes:
    // - clip: shift by (clip.x, clip.y) in visual-viewport pixels
    // - fullPage without clip: image origin is document (0, 0), so shift by (-pageX, -pageY)
    // - plain viewport: (0, 0)
    const clipOrigin = params.clip
      ? { x: params.clip.x, y: params.clip.y }
      : params.fullPage
        ? { x: -pageX, y: -pageY }
        : undefined;

    cdpPendingOnTab = false;
    encodeSettled = false;
    const encodePromise = processScreenshotImage(
      rawBase64,
      requestedFormat,
      requestedFormat,
      effectiveMaxDimension,
      quality,
      annotations && annotations.length > 0
        ? {
            annotations,
            devicePixelRatio,
            clipOrigin,
          }
        : undefined,
    );
    void encodePromise.then(
      () => {
        encodeSettled = true;
        maybeFinalizeResources();
      },
      () => {
        encodeSettled = true;
        maybeFinalizeResources();
      },
    );

    const processed = await raceWithSignal(encodePromise, opSignal);

    deps.assertMutationAllowed(opSignal);
    assertLeaseCurrent(deps, token);
    assertNoProtectedFrames(deps, params.tabId, startProtectedObsRev, explicitlyBlockedObserved);
    assertDocumentUnchanged(deps, params.tabId, startDocGen, startNavRev, attachmentGeneration);

    if (processed.dataBase64.length > DEFAULT_MCP_OUTPUT_BUDGET_BYTES) {
      throw new PolicyError(
        makeProtocolError(
          "PAYLOAD_TOO_LARGE",
          `Screenshot encoded size (${processed.dataBase64.length} bytes) exceeds budget (${DEFAULT_MCP_OUTPUT_BUDGET_BYTES} bytes).`,
          "not_started",
          false,
        ),
      );
    }

    return {
      annotated: params.annotate === true ? processed.annotated : false,
      byteLength: processed.byteLength,
      dataBase64: processed.dataBase64,
      devicePixelRatio,
      documentGeneration: startDocGen,
      format: processed.format,
      height: processed.height,
      mimeType: processed.mimeType,
      tabId: params.tabId,
      width: processed.width,
    };
  } catch (err) {
    const isDialogActive =
      err instanceof PolicyError &&
      typeof err.protocolError.details === "object" &&
      err.protocolError.details !== null &&
      (err.protocolError.details as { reason?: unknown }).reason === "dialog_active";
    if (isDialogActive) {
      if (orphanTimer !== null) {
        clearTimeout(orphanTimer);
        orphanTimer = null;
      }
      permitOrphanReleased = true;
      maybeFinalizeResources();
      throw err;
    }
    if (opTimedOut && !signal.aborted) {
      if (
        cdpPendingAtTimeout &&
        ownedAttachmentGen !== undefined &&
        captureSettled &&
        !hasActiveDialogOnTab(deps, params.tabId) &&
        isRecoveryEligibleForCaller(deps, params.tabId, ownTokenIds, handlerDone)
      ) {
        detachAndClearTargetIfCurrent(
          deps,
          params.tabId,
          ownedAttachmentGen,
          "screenshot_timeout",
        );
      }
      throw new PolicyError(
        makeProtocolError(
          "SCREENSHOT_UNAVAILABLE",
          "Screenshot unavailable: SCREENSHOT_TIMEOUT",
          "not_started",
          true,
        ),
      );
    }
    throw err;
  } finally {
    unsubExplicitBlock?.();
    clearTimeout(opTimer);
    signal.removeEventListener("abort", onExternalAbort);
    userToken?.release();
    handlerDone = true;
    maybeFinalizeResources();
    const remaining = (deps.activeScreenshotsByTab.get(params.tabId) ?? 1) - 1;
    if (remaining <= 0) {
      deps.activeScreenshotsByTab.delete(params.tabId);
    } else {
      deps.activeScreenshotsByTab.set(params.tabId, remaining);
    }
    callerState.decremented = true;
  }
}
