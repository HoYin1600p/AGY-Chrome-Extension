import type {
  AttachmentGeneration,
  DocumentGeneration,
} from "../shared/generated/protocol.js";
import type { CdpEventPayload, CdpPort } from "./debugger-transport.js";
import { FILE_SCHEME_ACCESS_REQUIRED_MESSAGE } from "./m4-constants.js";
import type {
  ActionTargetPort,
  ActionTargetResolverPort,
  OperationContext,
  TabSchedulerPort,
} from "./m3-ports.js";
import type { ResolvedTargetBinding, UploadDispatchRequest } from "./m4-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import type { OverlaySuppressor } from "./target-resolver.js";
import { isFileSchemeNotAllowedError } from "./upload-handler-helpers.js";

const DEFAULT_CHOOSER_WAIT_MS = 5_000;
const MIN_CHOOSER_WAIT_MS = 500;
const DISABLE_INTERCEPT_TIMEOUT_MS = 500;

interface FileChooserOpenedParams {
  frameId?: unknown;
  mode?: unknown;
  backendNodeId?: unknown;
}

export interface FileChooserDispatchParams {
  readonly ctx: OperationContext;
  readonly request: UploadDispatchRequest;
  readonly binding: ResolvedTargetBinding;
  readonly cdpTarget: chrome.debugger.DebuggerSession;
  readonly attachmentGeneration: AttachmentGeneration;
  readonly liveDocGen: DocumentGeneration;
  readonly stagedPaths: ReadonlyArray<string>;
  readonly actionTarget: ActionTargetPort;
  readonly targetResolver: ActionTargetResolverPort;
  readonly scheduler: TabSchedulerPort;
  readonly rawCdp?: CdpPort;
  readonly overlaySuppressor?: OverlaySuppressor;
  readonly now: () => number;
}

interface ChooserEventWaiter {
  readonly promise: Promise<FileChooserOpenedParams>;
  dispose: () => void;
}

function createChooserEventWaiter(
  subscribe: (listener: (event: CdpEventPayload) => void) => () => void,
  tabId: number,
  sessionId: string | null,
  waitMs: number,
  signal: AbortSignal,
): ChooserEventWaiter {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unsub: (() => void) | null = null;
  let onAbort: (() => void) | null = null;

  const cleanup = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (unsub) {
      unsub();
      unsub = null;
    }
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
      onAbort = null;
    }
  };

  const promise = new Promise<FileChooserOpenedParams>((resolve, reject) => {
    onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("File chooser wait aborted."),
      );
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    unsub = subscribe((event) => {
      if (settled) return;
      if (event.method !== "Page.fileChooserOpened") return;
      if (event.source.tabId !== tabId) return;
      if ((event.source.sessionId ?? null) !== sessionId) return;
      settled = true;
      cleanup();
      resolve((event.params ?? {}) as FileChooserOpenedParams);
    });

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new PolicyError(
          makeProtocolError(
            "INVALID_PARAMS",
            "Clicking upload target did not open a file chooser dialog.",
            "unknown",
            false,
          ),
        ),
      );
    }, waitMs);
  });

  // Prevent unhandled rejection if teardown occurs before promise is awaited.
  promise.catch(() => undefined);

  return { promise, dispose: cleanup };
}

function bindingMatchesRecipient(
  binding: ResolvedTargetBinding,
  recipient: {
    frameId: string;
    sessionId: string | null;
    sessionIncarnation: number | null;
    origin: string;
    childDocRevision: number;
  },
): boolean {
  return (
    recipient.frameId === binding.frameId &&
    recipient.sessionId === binding.sessionId &&
    recipient.sessionIncarnation === binding.sessionIncarnation &&
    recipient.origin === binding.origin &&
    recipient.childDocRevision === binding.childDocRevision
  );
}

function makeCleanupDisableSignal(): AbortSignal {
  return typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(DISABLE_INTERCEPT_TIMEOUT_MS)
    : new AbortController().signal;
}

function validateChooserEvent(
  event: FileChooserOpenedParams,
  tabId: number,
  fileCount: number,
  targetResolver: ActionTargetResolverPort,
): number {
  if (
    typeof event.frameId === "string" &&
    event.frameId !== "" &&
    !targetResolver.isFrameAndAncestorsAllowedById(tabId, event.frameId)
  ) {
    throw new PolicyError(
      makeProtocolError(
        "PROTECTED_ORIGIN",
        "File chooser opened in a blocked frame.",
        "unknown",
        false,
      ),
    );
  }
  if (typeof event.backendNodeId !== "number" || !Number.isFinite(event.backendNodeId)) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        "Target opened a file chooser without an attachable file input element.",
        "unknown",
        false,
      ),
    );
  }
  if (fileCount > 1 && event.mode !== "selectMultiple") {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        "File chooser does not accept multiple files.",
        "unknown",
        false,
      ),
    );
  }
  return event.backendNodeId;
}

async function dispatchTrustedClick(
  ctx: OperationContext,
  tabId: number,
  point: { x: number; y: number },
  attachmentGeneration: AttachmentGeneration,
): Promise<void> {
  const rootTarget: chrome.debugger.DebuggerSession = { tabId };
  const base = { x: point.x, y: point.y, modifiers: 0 };
  await ctx.scopedCdp.sendCommand(
    rootTarget,
    "Input.dispatchMouseEvent",
    { ...base, type: "mouseMoved", button: "none", buttons: 0 },
    attachmentGeneration,
    ctx.signal,
  );
  await ctx.scopedCdp.sendCommand(
    rootTarget,
    "Input.dispatchMouseEvent",
    { ...base, type: "mousePressed", button: "left", buttons: 1, clickCount: 1 },
    attachmentGeneration,
    ctx.signal,
  );
  await ctx.scopedCdp.sendCommand(
    rootTarget,
    "Input.dispatchMouseEvent",
    { ...base, type: "mouseReleased", button: "left", buttons: 0, clickCount: 1 },
    attachmentGeneration,
    ctx.signal,
  );
}

/**
 * Intercepts a native file chooser via CDP `Page.setInterceptFileChooserDialog`,
 * clicks the approved upload button/dropzone, validates `Page.fileChooserOpened`,
 * and sets files directly on the reported `backendNodeId`.
 */
export async function dispatchFileChooserUpload(
  params: FileChooserDispatchParams,
): Promise<number> {
  const { ctx, request, binding, cdpTarget, attachmentGeneration, liveDocGen, stagedPaths } = params;
  const subscribe = params.rawCdp?.onEvent
    ? params.rawCdp.onEvent.bind(params.rawCdp)
    : params.ctx.scopedCdp.onEvent?.bind(params.ctx.scopedCdp);
  if (!subscribe) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        "File chooser interception is unavailable without CDP event subscription.",
        "not_started",
        false,
      ),
    );
  }

  const cleanupKey = `file-chooser-intercept:${request.tabId}:${binding.sessionId ?? "root"}`;
  const waitMs = Math.min(
    DEFAULT_CHOOSER_WAIT_MS,
    Math.max(MIN_CHOOSER_WAIT_MS, ctx.deadlineAtMs - params.now()),
  );
  const waiter = createChooserEventWaiter(
    subscribe,
    request.tabId,
    binding.sessionId,
    waitMs,
    ctx.signal,
  );

  ctx.registerCleanup(cleanupKey, async (c) => {
    const gen = c.getCurrentAttachmentGeneration();
    if (!gen) return;
    await c.cdp
      .sendCommand(
        cdpTarget,
        "Page.setInterceptFileChooserDialog",
        { enabled: false },
        gen,
        makeCleanupDisableSignal(),
      )
      .catch(() => undefined);
  });

  let releaseOverlay: (() => void) | undefined;
  let interceptEnabled = false;
  try {
    await ctx.scopedCdp.sendCommand(
      cdpTarget,
      "Page.setInterceptFileChooserDialog",
      { enabled: true },
      attachmentGeneration,
      ctx.signal,
    );
    interceptEnabled = true;

    const initialRecipient = await params.actionTarget.resolvePointerTarget(
      request.tabId,
      liveDocGen,
      request.target,
      { force: false, allowScroll: true, allowLabelHit: true },
      ctx,
    );
    if (!bindingMatchesRecipient(binding, initialRecipient)) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Upload target changed before file chooser click.",
          "not_started",
          true,
        ),
      );
    }

    if (params.overlaySuppressor) {
      releaseOverlay = await params.overlaySuppressor.acquire(request.tabId, {
        hidePixels: false,
      });
    }
    await params.scheduler.ensureFocusEmulation(request.tabId, ctx);
    ctx.assertActive();

    const recipient = await params.actionTarget.revalidatePointerTarget(
      request.tabId,
      initialRecipient,
      { force: false, allowScroll: true, allowLabelHit: true },
      ctx,
    );
    if (!bindingMatchesRecipient(binding, recipient) || !recipient.point) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Upload target lost its valid hit point before file chooser click.",
          "not_started",
          true,
        ),
      );
    }

    ctx.progress.mutatingDispatched = true;
    ctx.progress.phase = "dispatched";

    await dispatchTrustedClick(ctx, request.tabId, recipient.point, attachmentGeneration);

    const chooserEvent = await waiter.promise;
    const chooserBackendNodeId = validateChooserEvent(
      chooserEvent,
      request.tabId,
      stagedPaths.length,
      params.targetResolver,
    );

    ctx.progress.decisiveDispatched = true;
    try {
      await ctx.scopedCdp.sendCommand(
        cdpTarget,
        "DOM.setFileInputFiles",
        { files: stagedPaths, backendNodeId: chooserBackendNodeId },
        attachmentGeneration,
        ctx.signal,
      );
    } catch (err) {
      if (isFileSchemeNotAllowedError(err)) {
        throw new PolicyError(
          makeProtocolError(
            "FILE_SCHEME_ACCESS_REQUIRED",
            FILE_SCHEME_ACCESS_REQUIRED_MESSAGE,
            "unknown",
            false,
          ),
        );
      }
      throw err;
    }

    ctx.progress.confirmed = true;
    ctx.progress.phase = "confirmed";
    return chooserBackendNodeId;
  } finally {
    waiter.dispose();
    releaseOverlay?.();
    ctx.unregisterCleanup(cleanupKey);
    if (interceptEnabled) {
      const disableCdp = params.rawCdp ?? ctx.scopedCdp;
      const liveGen = ctx.getAttachmentGeneration() ?? attachmentGeneration;
      await disableCdp
        .sendCommand(
          cdpTarget,
          "Page.setInterceptFileChooserDialog",
          { enabled: false },
          liveGen,
          makeCleanupDisableSignal(),
        )
        .catch(() => undefined);
    }
  }
}
