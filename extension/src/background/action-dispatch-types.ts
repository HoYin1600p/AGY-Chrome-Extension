import {
  DEFAULT_COMMAND_DEADLINE_MS,
  MAX_NATIVE_TO_EXT_BYTES,
} from "../shared/generated/limits.js";
import type {
  ActionDelta,
  DialogInfo,
  DocumentGeneration,
  MouseButton,
} from "../shared/generated/protocol.js";
import type { ActionDeltaRedactor } from "./action-delta.js";
import type { CdpKeyEventParams } from "./key-definitions.js";
import type { PostActionSnapshotSettleConfig } from "./post-action-snapshot-settle.js";
import type {
  ActionProgress,
  ActionTargetPort,
  ActionTargetResolverPort,
  AttachmentCoordinatorPort,
  CleanupDispatchContext,
  CompletionWitnessKind,
  DialogCoordinatorPort,
  LifecycleTrackerPort,
  OperationCleanupFn,
  OperationContext,
  RequestEnvelope,
  RequesterContext,
  TabSchedulerPort,
} from "./m3-ports.js";
import type { M4GatePort } from "./m4-ports.js";
import { type MinPolicy, PolicyError, makeProtocolError } from "./min-policy.js";
import type { TabsApiLike } from "./tab-handlers.js";
import type { OverlaySuppressor } from "./target-resolver.js";

export const MIN_CLICK_COUNT = 1;
export const MAX_CLICK_COUNT = 3;
export const MIN_DELAY_MS = 0;
export const MAX_DELAY_MS = 2000;
export const MAX_TYPING_TEXT_BYTES = MAX_NATIVE_TO_EXT_BYTES;
export const MAX_KEY_BYTES = 128;
export const MIN_FORM_FIELDS = 1;
export const MAX_FORM_FIELDS = 64;
export const MIN_POINTER_STEPS = 1;
export const MAX_POINTER_STEPS = 50;
export const MIN_WAIT_TIMEOUT_MS = 1;
export const MAX_WAIT_TIMEOUT_MS = 300_000;
export const DEFAULT_WAIT_TIMEOUT_MS = DEFAULT_COMMAND_DEADLINE_MS;
export const DEADLINE_RESERVE_MS = 1500;

export const CANONICAL_U64_PATTERN = /^(?:0|[1-9][0-9]{0,19})$/;
export const U64_MAX = 18446744073709551615n;
export const ELEMENT_REF_PATTERN = /^@e[1-9][0-9]*$/;
export const SAFE_TOKEN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const UTF8_ENCODER = new TextEncoder();

export interface ActionDispatchDeps {
  readonly policy: MinPolicy;
  readonly tabsApi?: TabsApiLike;
  readonly targetResolver: ActionTargetResolverPort;
  readonly actionTarget: ActionTargetPort;
  readonly attachmentCoordinator: AttachmentCoordinatorPort;
  readonly dialogCoordinator: DialogCoordinatorPort;
  readonly lifecycleTracker?: LifecycleTrackerPort;
  readonly scheduler: TabSchedulerPort;
  readonly isPaused?: () => boolean;
  readonly isHandoffBlocked?: (tabId: number) => boolean;
  readonly isMac?: boolean;
  readonly now?: () => number;
  readonly m4Gate?: M4GatePort;
  readonly getM4GateForEnv?: (env: RequestEnvelope) => M4GatePort | undefined;
  readonly getTabAuthorityRevision?: (tabId: number) => number;
  readonly redactor?: ActionDeltaRedactor;
  readonly overlaySuppressor?: OverlaySuppressor;
  readonly snapshotSettleConfig?: PostActionSnapshotSettleConfig;
}

export interface ActionLaneHelpers {
  readonly heldInputs: HeldInputTracker;
  readonly requester: RequesterContext;
  readonly cachedMeta: CachedTabMeta;
  readonly attachmentGeneration?: string;
  readonly m4Gate?: M4GatePort;
  readonly authorityRevision?: number;
}

export interface DialogWitnessResult<T> {
  readonly value?: T;
  readonly dialog: DialogInfo | null;
  readonly dialogOpened: boolean;
}

export interface ActionRunResult<T> {
  readonly value: T;
  readonly delta: ActionDelta;
}

export interface CachedTabMeta {
  url: string;
  title: string;
}

export function invalidParams(message: string): PolicyError {
  return new PolicyError(makeProtocolError("INVALID_PARAMS", message, "not_started", false));
}

export function byteLength(str: string): number {
  return UTF8_ENCODER.encode(str).byteLength;
}

export function createInitialProgress(
  witnessKind: CompletionWitnessKind = "decisive_dispatched_or_settled",
): ActionProgress {
  return {
    phase: "preparing",
    mutatingDispatched: false,
    decisiveDispatched: false,
    confirmed: false,
    witnessKind,
    stepsCompleted: 0,
  };
}

export function resolveLiveDocGen(
  policy: MinPolicy,
  tabId: number,
  fallback: DocumentGeneration,
): DocumentGeneration {
  if (typeof policy.getDocumentGeneration === "function") {
    return policy.getDocumentGeneration(tabId);
  }
  return fallback;
}

export function buildRequesterContext(env: RequestEnvelope): RequesterContext {
  return {
    clientSessionId: env.clientSessionId,
    connectionId: env.connectionId ?? undefined,
    session: env.session ?? undefined,
  };
}

export async function readTabMetadataSafe(
  tabsApi: TabsApiLike | undefined,
  tabId: number,
  fallback: CachedTabMeta,
  track?: OperationContext["trackRawOperation"],
): Promise<CachedTabMeta> {
  if (!tabsApi) {
    return fallback;
  }
  try {
    const tab = track
      ? await track("tabs.get", () => tabsApi.get(tabId), { kind: "other" })
      : await tabsApi.get(tabId);
    if (tab) {
      return {
        url: tab.url ?? fallback.url,
        title: tab.title ?? fallback.title,
      };
    }
  } catch {
    // Fall back to cached metadata if tab read fails.
  }
  return fallback;
}

/**
 * Tracks held mouse buttons, modifiers, non-modifier keys, and active drag
 * interception keyed by `physicalAttachId` via `TabScheduler.registerResource`.
 *
 * Cleanup hooks always resolve the live logical generation via
 * `CleanupDispatchContext.getCurrentAttachmentGeneration()` and defer without
 * dispatching CDP while a dialog is active on the tab.
 */
export class HeldInputTracker {
  private readonly scheduler: TabSchedulerPort;
  private readonly dialogCoordinator: DialogCoordinatorPort;

  constructor(scheduler: TabSchedulerPort, dialogCoordinator: DialogCoordinatorPort) {
    this.scheduler = scheduler;
    this.dialogCoordinator = dialogCoordinator;
  }

  private wrapDeferredCleanup(key: string, inner: OperationCleanupFn): OperationCleanupFn {
    const wrapped: OperationCleanupFn = async (cleanupCtx: CleanupDispatchContext) => {
      if (this.dialogCoordinator.hasActiveDialog(cleanupCtx.tabId)) {
        // Defer cleanup until dialog clears; re-register so scheduler retries later.
        this.scheduler.registerResource(
          cleanupCtx.tabId,
          cleanupCtx.physicalAttachId,
          key,
          wrapped,
        );
        return;
      }
      const liveGen = cleanupCtx.getCurrentAttachmentGeneration();
      if (!liveGen) {
        return;
      }
      await inner(cleanupCtx);
    };
    return wrapped;
  }

  public trackMouseButtonDown(
    ctx: OperationContext,
    button: MouseButton,
    x: number,
    y: number,
    modifiers: number,
  ): () => void {
    const key = `input:mouse:${button}`;
    const cleanup = this.wrapDeferredCleanup(key, async (cleanupCtx) => {
      const liveGen = cleanupCtx.getCurrentAttachmentGeneration();
      if (!liveGen) return;
      await cleanupCtx.cdp.sendCommand(
        { tabId: cleanupCtx.tabId },
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          x,
          y,
          button,
          buttons: 0,
          clickCount: 1,
          modifiers,
        },
        liveGen,
      );
    });
    this.scheduler.registerResource(ctx.tabId, ctx.physicalAttachId, key, cleanup);
    return () => {
      ctx.unregisterCleanup(key);
    };
  }

  public trackKeyDown(
    ctx: OperationContext,
    payload: CdpKeyEventParams,
    isModifier: boolean,
  ): () => void {
    const id = payload.code || payload.key;
    const key = isModifier ? `input:mod:${id}` : `input:key:${id}`;
    const releasePayload: Record<string, unknown> = {
      type: "keyUp",
      key: payload.key,
      code: payload.code,
      windowsVirtualKeyCode: payload.windowsVirtualKeyCode,
      nativeVirtualKeyCode: payload.nativeVirtualKeyCode,
      modifiers: 0,
    };
    if (payload.location !== undefined) {
      releasePayload.location = payload.location;
    }
    const cleanup = this.wrapDeferredCleanup(key, async (cleanupCtx) => {
      const liveGen = cleanupCtx.getCurrentAttachmentGeneration();
      if (!liveGen) return;
      await cleanupCtx.cdp.sendCommand(
        { tabId: cleanupCtx.tabId },
        "Input.dispatchKeyEvent",
        releasePayload,
        liveGen,
      );
    });
    this.scheduler.registerResource(ctx.tabId, ctx.physicalAttachId, key, cleanup);
    return () => {
      ctx.unregisterCleanup(key);
    };
  }

  public trackDragIntercept(
    ctx: OperationContext,
    getDragState: () => { x: number; y: number; data: Record<string, unknown> | null },
  ): () => void {
    const key = "input:drag_intercept";
    const cleanup = this.wrapDeferredCleanup(key, async (cleanupCtx) => {
      const liveGen = cleanupCtx.getCurrentAttachmentGeneration();
      if (!liveGen) return;
      const state = getDragState();
      if (state.data) {
        try {
          await cleanupCtx.cdp.sendCommand(
            { tabId: cleanupCtx.tabId },
            "Input.dispatchDragEvent",
            {
              type: "dragCancel",
              x: state.x,
              y: state.y,
              data: state.data,
            },
            liveGen,
          );
        } catch {
          // Best-effort drag cancellation.
        }
      }
      try {
        await cleanupCtx.cdp.sendCommand(
          { tabId: cleanupCtx.tabId },
          "Input.cancelDragging",
          {},
          liveGen,
        );
      } catch {
        // Best-effort cancelDragging.
      }
      try {
        await cleanupCtx.cdp.sendCommand(
          { tabId: cleanupCtx.tabId },
          "Input.setInterceptDrags",
          { enabled: false },
          liveGen,
        );
      } catch {
        // Best-effort intercept reset.
      }
    });
    this.scheduler.registerResource(ctx.tabId, ctx.physicalAttachId, key, cleanup);
    return () => {
      ctx.unregisterCleanup(key);
    };
  }
}

export function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  if (signal.aborted) {
    const reason = signal.reason;
    return Promise.reject(
      reason instanceof Error ? reason : new DOMException("Aborted", "AbortError"),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      const reason = signal.reason;
      reject(reason instanceof Error ? reason : new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function buttonToButtonsMask(button: MouseButton): number {
  switch (button) {
    case "left":
      return 1;
    case "right":
      return 2;
    case "middle":
      return 4;
  }
}
