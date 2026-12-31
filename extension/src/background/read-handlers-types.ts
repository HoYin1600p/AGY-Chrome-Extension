import type {
  AttachmentGeneration,
  DocumentGeneration,
  ReadTextOutput,
  ScreenshotFormat,
  SnapshotOutput,
} from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  AttachmentCoordinatorPort,
  DialogCoordinatorPort,
  TabSchedulerPort,
} from "./m3-ports.js";
import type { RedactorPort } from "./m4-ports.js";
import type { LeaseRecord, MinPolicy, OwnershipToken } from "./min-policy.js";
import { type AnnotationBox, MAX_CONCURRENT_SCREENSHOTS } from "./screenshot-capture.js";
import type { TabsApiLike } from "./tab-handlers.js";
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
  ): Promise<{ snapshot: SnapshotOutput; visibleRefs: ElementRefEntry[]; publish?: () => boolean }>;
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
    env: Extract<import("../shared/generated/protocol.js").Envelope, { kind: "request" }>,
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

export interface CdpFullLayoutMetrics {
  cssVisualViewport?: { pageX?: number; pageY?: number; zoom?: number };
  visualViewport?: { pageX?: number; pageY?: number; scale?: number; zoom?: number };
  cssContentSize?: { width?: number; height?: number };
  contentSize?: { width?: number; height?: number };
}

export type LayoutMetricsMode = "optional" | "clip" | "fullPage" | "clip_and_fullPage";

export interface ScrollAndContentMetrics {
  pageX: number;
  pageY: number;
  contentWidth: number;
  contentHeight: number;
  zoom: number;
}

export interface ResolvedScreenshotOptions {
  format: ScreenshotFormat;
  maxDimension: number | undefined;
  quality: number;
}

export interface CallerState {
  decremented: boolean;
}

export interface ScreenshotGuardContext {
  deps: ReadHandlerDeps;
  tabId: number;
  token: OwnershipToken;
  startDocGen: DocumentGeneration;
  startNavRev: number;
  startProtectedObsRev: number;
  isExplicitlyBlocked: () => boolean;
}

export interface ScreenshotPhaseResult {
  attachmentGeneration: AttachmentGeneration;
  devicePixelRatio: number;
  annotations: AnnotationBox[] | undefined;
  annotationEntries: ElementRefEntry[];
  pageX: number;
  pageY: number;
  rawBase64: string;
}

export interface ScreenshotLifecycle {
  readonly orphanCeilingMs: number;
  cdpPendingOnTab: boolean;
  cdpPendingAtTimeout: boolean;
  ownedAttachmentGen: AttachmentGeneration | undefined;
  captureSettled: boolean;
  encodeSettled: boolean;
  handlerDone: boolean;
  setReleaseSlotFn(fn: (() => void) | null): void;
  markPermitOrphanReleased(): void;
  clearOrphanTimer(): void;
  maybeFinalizeResources(): void;
  armEncodeOrphanCeiling(): void;
  armOrphanCeiling(): void;
  trackCapturePromise(promise: Promise<unknown>): void;
  trackEncodePromise(promise: Promise<unknown>): void;
  isExplicitlyBlocked(): boolean;
  setExplicitlyBlocked(): void;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function createAbortError(message = "Operation cancelled."): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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
