import type { EvalInput, EvalOutput } from "../shared/generated/protocol.js";
import {
  DEADLINE_RESERVE_MS,
  assertTabUrlAllowed,
  mapActionError,
  readTabMetadataSafe,
  resolveLiveDocGen,
} from "./action-dispatch.js";
import type { CdpSessionTracker } from "./cdp-session-tracker.js";
import type { CdpPort } from "./debugger-transport.js";
import {
  type CdpEvaluateResponse,
  assertEvalFrameStable,
  assertEvalLeaseCurrent,
  buildEvalDialogError,
  extractExceptionText,
  isDialogForEvalOp,
  isDialogRecordBlocking,
  releaseObjectSafe,
  resolveEvalFrameSnapshot,
  runEvalGate,
  serializeEvalResult,
  wrapRedactedEval,
} from "./eval-handler-helpers.js";
import type {
  ActionTargetResolverPort,
  AttachmentCoordinatorPort,
  DialogCoordinatorPort,
  OperationContext,
  TabSchedulerPort,
} from "./m3-ports.js";
import type { EvalHandlerPort, M4GatePort, RedactorPort } from "./m4-ports.js";
import { type LeaseRecord, type MinPolicy, PolicyError, makeProtocolError } from "./min-policy.js";
import type { TabsApiLike } from "./tab-handlers.js";

const MAX_EVAL_TIMEOUT_MS = 300_000;

export interface EvalHandlerDeps {
  readonly policy: MinPolicy;
  readonly redactor: RedactorPort;
  readonly sessionTracker: CdpSessionTracker;
  readonly targetResolver: ActionTargetResolverPort;
  readonly attachmentCoordinator: AttachmentCoordinatorPort;
  readonly scheduler: TabSchedulerPort;
  readonly rawCdp?: Pick<CdpPort, "sendCommand" | "getAttachmentGeneration">;
  readonly dialogCoordinator?: Pick<
    DialogCoordinatorPort,
    "getActiveDialog" | "subscribeDialogOpening"
  >;
  readonly tabsApi?: TabsApiLike;
  readonly getAuthorityRevision?: (tabId: number) => number;
  readonly isPaused?: () => boolean;
  readonly now?: () => number;
}

function awaitEvalWithGuards(options: {
  deps: EvalHandlerDeps;
  ctx: OperationContext;
  tabId: number;
  physId: string | undefined;
  awaitPromise: boolean;
  remainingBudgetMs: number;
  cdpPromise: Promise<CdpEvaluateResponse>;
  onAbandon: () => void;
}): Promise<CdpEvaluateResponse> {
  const { deps, ctx, tabId, physId, awaitPromise, remainingBudgetMs, cdpPromise, onAbandon } =
    options;
  let settledCaller = false;

  return new Promise<CdpEvaluateResponse>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubDialog: (() => void) | null = null;
    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (unsubDialog !== null) {
        unsubDialog();
        unsubDialog = null;
      }
      ctx.signal.removeEventListener("abort", onAbort);
    };
    const abandon = (err: unknown): void => {
      if (settledCaller) return;
      settledCaller = true;
      onAbandon();
      cleanup();
      reject(err);
    };
    const rejectForDialog = (
      dialogPhysId: string | undefined,
      dialogGeneration: string,
      info: OperationContext["progress"]["interruptedByDialog"],
    ): void => {
      if (settledCaller) return;
      if (isDialogForEvalOp(dialogPhysId, physId, tabId) && info) {
        ctx.progress.interruptedByDialog = info;
      }
      abandon(buildEvalDialogError(tabId, physId, dialogPhysId, dialogGeneration, "unknown"));
    };
    const onAbort = (): void => {
      abandon(
        new PolicyError(
          makeProtocolError(
            "CANCELLED",
            "Evaluation cancelled while execution was in flight.",
            "unknown",
            false,
          ),
        ),
      );
    };

    if (deps.dialogCoordinator) {
      unsubDialog = deps.dialogCoordinator.subscribeDialogOpening(tabId, (event) => {
        rejectForDialog(event.physicalAttachId, event.dialogGeneration, event.info);
      });
      const postSubDialog = deps.dialogCoordinator.getActiveDialog(tabId);
      if (isDialogRecordBlocking(postSubDialog)) {
        rejectForDialog(
          postSubDialog!.physicalAttachId,
          postSubDialog!.dialogGeneration,
          postSubDialog!.info,
        );
        return;
      }
    }
    if (ctx.signal.aborted) {
      onAbort();
      return;
    }
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      abandon(
        new PolicyError(
          makeProtocolError(
            "TIMEOUT",
            awaitPromise
              ? "Evaluation promise did not settle before deadline."
              : "Evaluation did not complete before deadline.",
            "unknown",
            false,
          ),
        ),
      );
    }, remainingBudgetMs);

    cdpPromise.then(
      (value) => {
        if (settledCaller) return;
        settledCaller = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settledCaller) return;
        settledCaller = true;
        cleanup();
        reject(err);
      },
    );
  });
}

function dispatchEvaluateCdp(
  deps: EvalHandlerDeps,
  ctx: OperationContext,
  cdpTarget: chrome.debugger.DebuggerSession,
  evalParams: Record<string, unknown>,
  attachmentGeneration: string,
): Promise<CdpEvaluateResponse> {
  // Issue Runtime.evaluate directly on rawCdp when available (tracked via
  // ctx.trackRawOperation so TabScheduler keeps the lane draining until true
  // physical settlement) so late settlement always runs releaseLateObject even
  // after ctx.scopedCdp terminates.
  if (deps.rawCdp) {
    return ctx.trackRawOperation(
      "cdp:Runtime.evaluate",
      () => {
        ctx.progress.mutatingDispatched = true;
        ctx.progress.decisiveDispatched = true;
        ctx.progress.phase = "dispatched";
        return deps.rawCdp!.sendCommand<CdpEvaluateResponse>(
          cdpTarget,
          "Runtime.evaluate",
          evalParams,
          attachmentGeneration,
        );
      },
      { kind: "cdp" },
    );
  }
  ctx.assertActive();
  ctx.progress.mutatingDispatched = true;
  ctx.progress.decisiveDispatched = true;
  ctx.progress.phase = "dispatched";
  return ctx.scopedCdp.sendCommand<CdpEvaluateResponse>(
    cdpTarget,
    "Runtime.evaluate",
    evalParams,
    attachmentGeneration,
  );
}

/**
 * Creates `EvalHandlerPort` with exact `frameId` main-world execution context
 * matching (no top-frame fallback), `isFrameAndAncestorsAllowedById` fencing,
 * explicit CDP `timeout` (NO `Runtime.terminateExecution`), pending-promise
 * timeout returning `outcome: "unknown"`, `Runtime.releaseObject` cleanup
 * (including late settlement), and unified `RedactorPort` wrapping.
 */
export function createEvalHandler(deps: EvalHandlerDeps): EvalHandlerPort {
  const wallNow = deps.now ?? Date.now;

  return {
    async evaluate(
      _env,
      params: EvalInput,
      lease: LeaseRecord,
      deadlineAtMs: number,
      signal: AbortSignal,
      gate?: M4GatePort,
    ): Promise<EvalOutput> {
      if (typeof params.expression !== "string" || params.expression.trim() === "") {
        throw new PolicyError(
          makeProtocolError("INVALID_PARAMS", "expression must be a non-empty string.", "not_started", false),
        );
      }
      if (deps.isPaused?.()) {
        throw new PolicyError(
          makeProtocolError("PAUSED_BY_USER", "Browser automation is paused by the user.", "not_started", false),
        );
      }

      const cachedMeta = await readTabMetadataSafe(deps.tabsApi, params.tabId, { url: "", title: "" });
      assertTabUrlAllowed(deps.policy, cachedMeta.url);

      return deps.scheduler.runNormalLane(params.tabId, lease, deadlineAtMs, signal, async (ctx) => {
        ctx.progress.witnessKind = "decisive_dispatched_or_settled";
        try {
          assertEvalLeaseCurrent(deps, params.tabId, lease);

          const prepared = await deps.attachmentCoordinator.ensureFullyPrepared(
            params.tabId,
            lease,
            ctx.scopedCdp,
            ctx.signal,
          );
          ctx.assertActive();

          const snapshot = await resolveEvalFrameSnapshot(
            deps,
            ctx,
            params,
            lease,
            prepared.attachmentGeneration,
            cachedMeta.url,
          );
          const returnByValue = params.returnByValue ?? true;
          const awaitPromise = params.awaitPromise ?? false;

          if (gate) {
            await runEvalGate(deps, gate, params, lease, prepared.attachmentGeneration, snapshot, {
              awaitPromise,
              returnByValue,
            });
          }

          let stable = assertEvalFrameStable(deps, ctx, params.tabId, prepared.attachmentGeneration, snapshot);
          const physId =
            ctx.physicalAttachId || deps.attachmentCoordinator.getPhysicalAttachId(params.tabId);

          const resolveMainContext = () =>
            deps.sessionTracker.resolveDefaultContext({
              tabId: params.tabId,
              physicalAttachId: physId,
              sessionId: stable.liveFrame.sessionId,
              sessionIncarnation: stable.sessionIncarnation,
              frameId: snapshot.targetFrameId,
              docRevision: stable.docRevision,
            });

          let contextRec = resolveMainContext();
          if (!contextRec) {
            await deps.sessionTracker.replayRuntime(params.tabId, stable.liveFrame.sessionId, ctx.signal);
            stable = assertEvalFrameStable(deps, ctx, params.tabId, prepared.attachmentGeneration, snapshot);
            contextRec = resolveMainContext();
          }
          if (!contextRec) {
            throw new PolicyError(
              makeProtocolError(
                "FRAME_NOT_FOUND",
                `Default main-world execution context not found for frame "${snapshot.targetFrameId}".`,
                "not_started",
                false,
              ),
            );
          }

          stable = assertEvalFrameStable(deps, ctx, params.tabId, prepared.attachmentGeneration, snapshot);
          const { liveDocGen, liveFrame } = stable;

          const remainingBudgetMs = Math.min(
            MAX_EVAL_TIMEOUT_MS,
            Math.max(1, Math.floor(ctx.deadlineAtMs - wallNow() - DEADLINE_RESERVE_MS)),
          );
          const cdpTarget: chrome.debugger.DebuggerSession = liveFrame.sessionId
            ? { tabId: params.tabId, sessionId: liveFrame.sessionId }
            : { tabId: params.tabId };
          const evalParams: Record<string, unknown> = {
            expression: params.expression,
            ...(contextRec.uniqueContextId !== null && contextRec.uniqueContextId !== undefined
              ? { uniqueContextId: contextRec.uniqueContextId }
              : { contextId: contextRec.contextId }),
            returnByValue,
            awaitPromise,
            timeout: remainingBudgetMs,
          };

          const preDialog = deps.dialogCoordinator?.getActiveDialog(params.tabId);
          if (isDialogRecordBlocking(preDialog)) {
            throw buildEvalDialogError(
              params.tabId,
              physId,
              preDialog!.physicalAttachId,
              preDialog!.dialogGeneration,
              "not_started",
            );
          }

          let callerAbandoned = false;
          const cdpPromise = dispatchEvaluateCdp(
            deps,
            ctx,
            cdpTarget,
            evalParams,
            prepared.attachmentGeneration,
          );

          const releaseLateObject = (objectId: string | undefined): void => {
            if (!objectId) return;
            if (deps.rawCdp) {
              if (deps.rawCdp.getAttachmentGeneration(params.tabId) !== prepared.attachmentGeneration) {
                return;
              }
              releaseObjectSafe(
                deps.rawCdp.sendCommand.bind(deps.rawCdp),
                cdpTarget,
                objectId,
                prepared.attachmentGeneration,
              );
              return;
            }
            if (ctx.isTerminated()) return;
            releaseObjectSafe(
              ctx.scopedCdp.sendCommand.bind(ctx.scopedCdp),
              cdpTarget,
              objectId,
              prepared.attachmentGeneration,
            );
          };

          void cdpPromise
            .then((lateRes) => {
              if (!callerAbandoned) return;
              releaseLateObject(lateRes?.result?.objectId);
              releaseLateObject(lateRes?.exceptionDetails?.exception?.objectId);
            })
            .catch(() => undefined);

          const evalResult = await awaitEvalWithGuards({
            deps,
            ctx,
            tabId: params.tabId,
            physId,
            awaitPromise,
            remainingBudgetMs,
            cdpPromise,
            onAbandon: () => {
              callerAbandoned = true;
            },
          });

          try {
            ctx.progress.confirmed = true;
            ctx.progress.phase = "confirmed";
            const postDocGen = resolveLiveDocGen(deps.policy, params.tabId, liveDocGen);
            if (evalResult?.exceptionDetails) {
              const msg = extractExceptionText(evalResult.exceptionDetails);
              const exceptionMessage = wrapRedactedEval(deps.redactor, liveFrame.origin, msg);
              ctx.progress.phase = "completed";
              return {
                tabId: params.tabId,
                documentGeneration: postDocGen,
                result: null,
                exceptionMessage,
              };
            }
            const wrapped = wrapRedactedEval(
              deps.redactor,
              liveFrame.origin,
              serializeEvalResult(evalResult?.result),
            );
            ctx.progress.phase = "completed";
            return {
              tabId: params.tabId,
              documentGeneration: postDocGen,
              result: wrapped,
              exceptionMessage: null,
            };
          } finally {
            const resObjId = evalResult?.result?.objectId;
            const exObjId = evalResult?.exceptionDetails?.exception?.objectId;
            if (!returnByValue || resObjId || exObjId) {
              if (ctx.isTerminated()) {
                releaseLateObject(resObjId);
                releaseLateObject(exObjId);
              } else {
                const scopedSend = ctx.scopedCdp.sendCommand.bind(ctx.scopedCdp);
                releaseObjectSafe(scopedSend, cdpTarget, resObjId, prepared.attachmentGeneration);
                releaseObjectSafe(scopedSend, cdpTarget, exObjId, prepared.attachmentGeneration);
              }
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/execution was terminated/i.test(msg)) {
            throw mapActionError(
              new PolicyError(
                makeProtocolError(
                  "TIMEOUT",
                  "Evaluation exceeded CDP timeout and was terminated.",
                  "unknown",
                  false,
                ),
              ),
              ctx.progress,
            );
          }
          throw mapActionError(err, ctx.progress);
        }
      });
    },
  };
}
