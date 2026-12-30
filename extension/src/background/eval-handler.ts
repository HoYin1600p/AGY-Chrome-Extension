import type {
  EvalInput,
  EvalOutput,
  UntrustedPageContent,
} from "../shared/generated/protocol.js";
import { formatStrictUntrustedContent } from "./action-delta.js";
import {
  DEADLINE_RESERVE_MS,
  assertTabUrlAllowed,
  mapActionError,
  readTabMetadataSafe,
  resolveLiveDocGen,
} from "./action-dispatch.js";
import type { CdpSessionTracker } from "./cdp-session-tracker.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  ActionTargetResolverPort,
  AttachmentCoordinatorPort,
  DialogCoordinatorPort,
  TabSchedulerPort,
} from "./m3-ports.js";
import { EVAL_RESULT_MAX_BYTES } from "./m4-constants.js";
import type { EvalHandlerPort, M4GatePort, RedactorPort } from "./m4-ports.js";
import { type LeaseRecord, type MinPolicy, PolicyError, makeProtocolError } from "./min-policy.js";
import { computeNormalizedParamsHash } from "./policy-engine.js";
import type { TabsApiLike } from "./tab-handlers.js";

const MAX_EVAL_TIMEOUT_MS = 300_000;
const EXPRESSION_PREVIEW_MAX_CHARS = 4096;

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

interface CdpEvaluateResponse {
  result?: {
    type?: string;
    subtype?: string;
    value?: unknown;
    unserializableValue?: string;
    description?: string;
    objectId?: string;
  };
  exceptionDetails?: {
    text?: string;
    exception?: {
      description?: string;
      value?: unknown;
      objectId?: string;
    };
  };
}

function serializeEvalResult(res: CdpEvaluateResponse["result"]): string {
  if (!res) return "undefined";
  if (typeof res.unserializableValue === "string") return res.unserializableValue;
  if ("value" in res && res.value !== undefined) {
    if (typeof res.value === "string") return res.value;
    try {
      return JSON.stringify(res.value);
    } catch {
      return String(res.value);
    }
  }
  if (typeof res.description === "string") return res.description;
  if (typeof res.subtype === "string") return `[${res.subtype}]`;
  return typeof res.type === "string" ? `[${res.type}]` : "undefined";
}

function extractExceptionText(details: CdpEvaluateResponse["exceptionDetails"]): string {
  if (!details) return "Evaluation threw an exception";
  const base = typeof details.text === "string" && details.text ? details.text : "Uncaught exception";
  const ex = details.exception;
  if (ex && typeof ex.description === "string" && ex.description && !base.includes(ex.description)) {
    return `${base}: ${ex.description}`;
  }
  if (ex && ex.value !== undefined) {
    const valStr = typeof ex.value === "string" ? ex.value : String(ex.value);
    if (!base.includes(valStr)) {
      return `${base}: ${valStr}`;
    }
  }
  return base;
}

function wrapRedactedEval(
  redactor: RedactorPort,
  origin: string,
  text: string,
): UntrustedPageContent {
  const redacted = redactor.redactText(text);
  const wrapped = formatStrictUntrustedContent(origin, redacted, {
    maxBytes: EVAL_RESULT_MAX_BYTES,
  });
  return redactor.redactUntrusted(wrapped);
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

  const releaseObjectSafe = (
    sendCommand: (
      target: chrome.debugger.DebuggerSession,
      method: string,
      params?: Record<string, unknown>,
      expectedAttachmentGeneration?: string,
    ) => Promise<unknown>,
    target: chrome.debugger.DebuggerSession,
    objectId: string | undefined,
    attGen: string | undefined,
  ): void => {
    if (!objectId) return;
    void sendCommand(target, "Runtime.releaseObject", { objectId }, attGen).catch(() => undefined);
  };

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
          makeProtocolError(
            "INVALID_PARAMS",
            "expression must be a non-empty string.",
            "not_started",
            false,
          ),
        );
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

      const cachedMeta = await readTabMetadataSafe(deps.tabsApi, params.tabId, {
        url: "",
        title: "",
      });
      assertTabUrlAllowed(deps.policy, cachedMeta.url);

      return deps.scheduler.runNormalLane(
        params.tabId,
        lease,
        deadlineAtMs,
        signal,
        async (ctx) => {
          ctx.progress.witnessKind = "decisive_dispatched_or_settled";
          try {
            if (
              typeof deps.policy.isLeaseCurrent === "function" &&
              !deps.policy.isLeaseCurrent({
                tabId: params.tabId,
                session: lease.session,
                connectionId: lease.ownerConnectionId,
                leaseGeneration: lease.leaseGeneration,
              })
            ) {
              throw new PolicyError(
                makeProtocolError(
                  "TAB_LEASE_CONFLICT",
                  `Control lease for tab ${params.tabId} is no longer active.`,
                  "not_started",
                  false,
                ),
              );
            }

            const prepared = await deps.attachmentCoordinator.ensureFullyPrepared(
              params.tabId,
              lease,
              ctx.scopedCdp,
              ctx.signal,
            );
            ctx.assertActive();

            const hasTree =
              typeof deps.targetResolver.hasFrameTree === "function"
                ? deps.targetResolver.hasFrameTree(params.tabId)
                : true;
            let targetFrameId =
              typeof params.frameId === "string" && params.frameId.length > 0
                ? params.frameId
                : deps.targetResolver.getRootFrameId?.(params.tabId);
            if (
              (!hasTree ||
                !targetFrameId ||
                !deps.targetResolver.getFrameEntry(params.tabId, targetFrameId)) &&
              typeof deps.targetResolver.refreshFrameTreeForAction === "function"
            ) {
              await deps.targetResolver.refreshFrameTreeForAction(
                params.tabId,
                prepared.attachmentGeneration,
                ctx.scopedCdp,
                ctx.signal,
              );
              targetFrameId =
                typeof params.frameId === "string" && params.frameId.length > 0
                  ? params.frameId
                  : deps.targetResolver.getRootFrameId?.(params.tabId);
            }
            if (!targetFrameId) {
              throw new PolicyError(
                makeProtocolError(
                  "FRAME_NOT_FOUND",
                  `Frame could not be resolved for tab ${params.tabId}.`,
                  "not_started",
                  false,
                ),
              );
            }

            const frameEntry = deps.targetResolver.getFrameEntry(params.tabId, targetFrameId);
            if (!frameEntry) {
              throw new PolicyError(
                makeProtocolError(
                  "FRAME_NOT_FOUND",
                  `Frame "${targetFrameId}" not found in tab ${params.tabId}.`,
                  "not_started",
                  false,
                ),
              );
            }
            if (!deps.targetResolver.isFrameAndAncestorsAllowedById(params.tabId, targetFrameId)) {
              throw new PolicyError(
                makeProtocolError(
                  frameEntry.blockedCode ?? "PROTECTED_ORIGIN",
                  `Frame "${targetFrameId}" or an ancestor is blocked by origin policy.`,
                  "not_started",
                  false,
                ),
              );
            }

            const preDocGen = resolveLiveDocGen(deps.policy, params.tabId, lease.documentGeneration);
            const preChildDocRev = deps.targetResolver.getChildDocRevision(
              params.tabId,
              targetFrameId,
            );
            const preSessionIncarnation = deps.targetResolver.getSessionIncarnation(
              params.tabId,
              frameEntry.sessionId,
            );
            const preAncestorFrameDeps =
              typeof deps.targetResolver.captureAncestorFrameDeps === "function"
                ? deps.targetResolver.captureAncestorFrameDeps(params.tabId, targetFrameId)
                : [];
            const gateOrigin =
              frameEntry.origin && frameEntry.origin !== "opaque"
                ? frameEntry.origin
                : cachedMeta.url;
            const returnByValue = params.returnByValue ?? true;
            const awaitPromise = params.awaitPromise ?? false;

            if (gate) {
              const normalizedParamsHash = await computeNormalizedParamsHash("browser_eval", {
                tabId: params.tabId,
                frameId: targetFrameId,
                expression: params.expression,
                awaitPromise,
                returnByValue,
              });
              const previewRaw = deps.redactor.redactText(params.expression);
              const expressionLength = previewRaw.length;
              const expressionPreview =
                expressionLength > EXPRESSION_PREVIEW_MAX_CHARS
                  ? `${previewRaw.slice(0, EXPRESSION_PREVIEW_MAX_CHARS)} [truncated, total ${expressionLength} chars]`
                  : previewRaw;
              const authorityRevision = deps.getAuthorityRevision?.(params.tabId) ?? 0;

              const gateRes = await gate.checkOrConsume({
                context: "normal_lane",
                tabId: params.tabId,
                commandName: "browser_eval",
                origin: gateOrigin,
                targetOrigins: [gateOrigin],
                normalizedParamsHash,
                resolvedTargets: [
                  {
                    frameId: targetFrameId,
                    sessionId: frameEntry.sessionId,
                    sessionIncarnation: preSessionIncarnation,
                    childDocRevision: preChildDocRev,
                    backendNodeId: 0,
                    ancestorFrameDeps: preAncestorFrameDeps,
                    sensitive: false,
                    origin: frameEntry.origin,
                  },
                ],
                leaseGeneration: lease.leaseGeneration,
                attachmentGeneration: prepared.attachmentGeneration,
                topDocumentGeneration: preDocGen,
                targetFrameDocumentGeneration: String(preChildDocRev),
                authorityRevision,
                humanDetails: {
                  commandName: "browser_eval",
                  context: "normal_lane",
                  tabId: params.tabId,
                  origin: gateOrigin,
                  targetOrigins: [gateOrigin],
                  summary: `Evaluate JavaScript in frame ${targetFrameId}`,
                  actionDescription: "Execute JavaScript expression in page main world",
                  expressionPreview,
                  expressionLength,
                },
                redactedSummary: `Evaluate JavaScript in frame ${targetFrameId}`,
              });
              if (!gateRes.ok) {
                throw new PolicyError(gateRes.error);
              }
            }

            const assertEvalFrameStable = () => {
              ctx.assertActive();
              if (ctx.getAttachmentGeneration() !== prepared.attachmentGeneration) {
                throw new PolicyError(
                  makeProtocolError(
                    "STALE_ELEMENT_REF",
                    "Attachment generation changed before evaluation.",
                    "not_started",
                    true,
                  ),
                );
              }
              ctx.assertDocumentGeneration?.(preDocGen);
              const liveDocGen = resolveLiveDocGen(deps.policy, params.tabId, preDocGen);
              if (liveDocGen !== preDocGen) {
                throw new PolicyError(
                  makeProtocolError(
                    "STALE_ELEMENT_REF",
                    "Document generation changed before evaluation.",
                    "not_started",
                    true,
                  ),
                );
              }
              const liveFrame = deps.targetResolver.getFrameEntry(params.tabId, targetFrameId);
              if (!liveFrame) {
                throw new PolicyError(
                  makeProtocolError(
                    "FRAME_NOT_FOUND",
                    `Frame "${targetFrameId}" disappeared before evaluation.`,
                    "not_started",
                    false,
                  ),
                );
              }
              if (!deps.targetResolver.isFrameAndAncestorsAllowedById(params.tabId, targetFrameId)) {
                throw new PolicyError(
                  makeProtocolError(
                    liveFrame.blockedCode ?? "PROTECTED_ORIGIN",
                    `Frame "${targetFrameId}" or an ancestor became blocked by origin policy.`,
                    "not_started",
                    false,
                  ),
                );
              }
              const sessionIncarnation = deps.targetResolver.getSessionIncarnation(
                params.tabId,
                liveFrame.sessionId,
              );
              const docRevision = deps.targetResolver.getChildDocRevision(
                params.tabId,
                targetFrameId,
              );
              if (
                liveFrame.sessionId !== frameEntry.sessionId ||
                sessionIncarnation !== preSessionIncarnation ||
                docRevision !== preChildDocRev
              ) {
                throw new PolicyError(
                  makeProtocolError(
                    "STALE_ELEMENT_REF",
                    `Frame "${targetFrameId}" document or session changed before evaluation.`,
                    "not_started",
                    true,
                  ),
                );
              }
              if (typeof deps.targetResolver.captureAncestorFrameDeps === "function") {
                const curAncestorDeps = deps.targetResolver.captureAncestorFrameDeps(
                  params.tabId,
                  targetFrameId,
                );
                const ancestorDepsMatch =
                  curAncestorDeps.length === preAncestorFrameDeps.length &&
                  curAncestorDeps.every((dep, idx) => {
                    const prev = preAncestorFrameDeps[idx]!;
                    return (
                      dep.frameId === prev.frameId &&
                      dep.sessionId === prev.sessionId &&
                      dep.sessionIncarnation === prev.sessionIncarnation &&
                      dep.childDocRevision === prev.childDocRevision
                    );
                  });
                if (!ancestorDepsMatch) {
                  throw new PolicyError(
                    makeProtocolError(
                      "STALE_ELEMENT_REF",
                      `Ancestor frame dependencies changed before evaluation of frame "${targetFrameId}".`,
                      "not_started",
                      true,
                    ),
                  );
                }
              }
              return { liveDocGen, liveFrame, sessionIncarnation, docRevision };
            };

            // Re-assert attachment, docGen, childDocRevision, sessionIncarnation, frameId, and policy before replay.
            let stable = assertEvalFrameStable();

            const physId =
              ctx.physicalAttachId || deps.attachmentCoordinator.getPhysicalAttachId(params.tabId);

            // Resolve exact frameId default main-world execution context (NEVER top-frame fallback).
            let contextRec = deps.sessionTracker.resolveDefaultContext({
              tabId: params.tabId,
              physicalAttachId: physId,
              sessionId: stable.liveFrame.sessionId,
              sessionIncarnation: stable.sessionIncarnation,
              frameId: targetFrameId,
              docRevision: stable.docRevision,
            });
            if (!contextRec) {
              await deps.sessionTracker.replayRuntime(
                params.tabId,
                stable.liveFrame.sessionId,
                ctx.signal,
              );
              stable = assertEvalFrameStable();
              contextRec = deps.sessionTracker.resolveDefaultContext({
                tabId: params.tabId,
                physicalAttachId: physId,
                sessionId: stable.liveFrame.sessionId,
                sessionIncarnation: stable.sessionIncarnation,
                frameId: targetFrameId,
                docRevision: stable.docRevision,
              });
            }
            if (!contextRec) {
              throw new PolicyError(
                makeProtocolError(
                  "FRAME_NOT_FOUND",
                  `Default main-world execution context not found for frame "${targetFrameId}".`,
                  "not_started",
                  false,
                ),
              );
            }

            // Final pre-dispatch fence right before Runtime.evaluate.
            stable = assertEvalFrameStable();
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

            const isDialogForThisOp = (dialogPhysId: string | undefined): boolean => {
              if (!dialogPhysId || !physId || physId.startsWith("tab:")) return true;
              if (physId === `phys-unknown-${params.tabId}`) return true;
              return dialogPhysId === physId;
            };
            const isDialogRecordBlocking = (
              rec: { state?: string } | undefined,
            ): boolean =>
              rec !== undefined &&
              (rec.state === "open" || rec.state === "handling" || rec.state === "uncertain");
            const makeEvalDialogActiveError = (
              dialogGeneration: string,
              outcome: "not_started" | "unknown",
            ): PolicyError =>
              new PolicyError(
                makeProtocolError(
                  "CDP_COMMAND_FAILED",
                  "A JavaScript dialog is active on this tab and must be handled first.",
                  outcome,
                  outcome === "not_started",
                  { reason: "dialog_active", dialogGeneration },
                ),
              );

            const preDialog = deps.dialogCoordinator?.getActiveDialog(params.tabId);
            if (isDialogRecordBlocking(preDialog)) {
              if (!isDialogForThisOp(preDialog!.physicalAttachId)) {
                throw new PolicyError(
                  makeProtocolError(
                    "CANCELLED",
                    "Debugger attachment changed.",
                    "not_started",
                    false,
                  ),
                );
              }
              throw makeEvalDialogActiveError(preDialog!.dialogGeneration, "not_started");
            }

            let settledCaller = false;
            let callerAbandoned = false;
            // Issue Runtime.evaluate directly on rawCdp when available (tracked via
            // ctx.trackRawOperation so TabScheduler keeps the lane draining until true
            // physical settlement, and still raced against ctx.signal, remainingBudgetMs,
            // and dialogCoordinator below) so late settlement always runs
            // releaseLateObject even after ctx.scopedCdp terminates.
            const cdpPromise = deps.rawCdp
              ? ctx.trackRawOperation(
                  "cdp:Runtime.evaluate",
                  () => {
                    ctx.progress.mutatingDispatched = true;
                    ctx.progress.decisiveDispatched = true;
                    ctx.progress.phase = "dispatched";
                    return deps.rawCdp!.sendCommand<CdpEvaluateResponse>(
                      cdpTarget,
                      "Runtime.evaluate",
                      evalParams,
                      prepared.attachmentGeneration,
                    );
                  },
                  { kind: "cdp" },
                )
              : (() => {
                  ctx.assertActive();
                  ctx.progress.mutatingDispatched = true;
                  ctx.progress.decisiveDispatched = true;
                  ctx.progress.phase = "dispatched";
                  return ctx.scopedCdp.sendCommand<CdpEvaluateResponse>(
                    cdpTarget,
                    "Runtime.evaluate",
                    evalParams,
                    prepared.attachmentGeneration,
                  );
                })();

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

            // Late settlement cleanup: if caller timed out/cancelled/interrupted by dialog
            // while a promise or non-by-value eval was still pending, release any remote objectId.
            void cdpPromise
              .then((lateRes) => {
                if (!callerAbandoned) return;
                releaseLateObject(lateRes?.result?.objectId);
                releaseLateObject(lateRes?.exceptionDetails?.exception?.objectId);
              })
              .catch(() => undefined);

            const evalResult = await new Promise<CdpEvaluateResponse>((resolve, reject) => {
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
              const onAbort = (): void => {
                if (settledCaller) return;
                settledCaller = true;
                callerAbandoned = true;
                cleanup();
                reject(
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
                unsubDialog = deps.dialogCoordinator.subscribeDialogOpening(
                  params.tabId,
                  (event) => {
                    if (settledCaller) return;
                    settledCaller = true;
                    callerAbandoned = true;
                    cleanup();
                    if (!isDialogForThisOp(event.physicalAttachId)) {
                      reject(
                        new PolicyError(
                          makeProtocolError(
                            "CANCELLED",
                            "Debugger attachment changed.",
                            "unknown",
                            false,
                          ),
                        ),
                      );
                      return;
                    }
                    if (event.info) {
                      ctx.progress.interruptedByDialog = event.info;
                    }
                    reject(makeEvalDialogActiveError(event.dialogGeneration, "unknown"));
                  },
                );
                const postSubDialog = deps.dialogCoordinator.getActiveDialog(params.tabId);
                if (isDialogRecordBlocking(postSubDialog)) {
                  settledCaller = true;
                  callerAbandoned = true;
                  cleanup();
                  if (!isDialogForThisOp(postSubDialog!.physicalAttachId)) {
                    reject(
                      new PolicyError(
                        makeProtocolError(
                          "CANCELLED",
                          "Debugger attachment changed.",
                          "unknown",
                          false,
                        ),
                      ),
                    );
                    return;
                  }
                  if (postSubDialog!.info) {
                    ctx.progress.interruptedByDialog = postSubDialog!.info;
                  }
                  reject(makeEvalDialogActiveError(postSubDialog!.dialogGeneration, "unknown"));
                  return;
                }
              }
              if (ctx.signal.aborted) {
                onAbort();
                return;
              }
              ctx.signal.addEventListener("abort", onAbort, { once: true });
              timer = setTimeout(() => {
                if (settledCaller) return;
                settledCaller = true;
                callerAbandoned = true;
                cleanup();
                reject(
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

            try {
              ctx.progress.confirmed = true;
              ctx.progress.phase = "confirmed";

              const postDocGen = resolveLiveDocGen(deps.policy, params.tabId, liveDocGen);
              if (evalResult?.exceptionDetails) {
                const msg = extractExceptionText(evalResult.exceptionDetails);
                const exceptionMessage = wrapRedactedEval(
                  deps.redactor,
                  liveFrame.origin,
                  msg,
                );
                ctx.progress.phase = "completed";
                return {
                  tabId: params.tabId,
                  documentGeneration: postDocGen,
                  result: null,
                  exceptionMessage,
                };
              }

              const serialized = serializeEvalResult(evalResult?.result);
              const wrapped = wrapRedactedEval(deps.redactor, liveFrame.origin, serialized);
              ctx.progress.phase = "completed";
              return {
                tabId: params.tabId,
                documentGeneration: postDocGen,
                result: wrapped,
                exceptionMessage: null,
              };
            } finally {
              if (!returnByValue || evalResult?.result?.objectId || evalResult?.exceptionDetails?.exception?.objectId) {
                if (ctx.isTerminated()) {
                  releaseLateObject(evalResult?.result?.objectId);
                  releaseLateObject(evalResult?.exceptionDetails?.exception?.objectId);
                } else {
                  releaseObjectSafe(
                    ctx.scopedCdp.sendCommand.bind(ctx.scopedCdp),
                    cdpTarget,
                    evalResult?.result?.objectId,
                    prepared.attachmentGeneration,
                  );
                  releaseObjectSafe(
                    ctx.scopedCdp.sendCommand.bind(ctx.scopedCdp),
                    cdpTarget,
                    evalResult?.exceptionDetails?.exception?.objectId,
                    prepared.attachmentGeneration,
                  );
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
        },
      );
    },
  };
}
