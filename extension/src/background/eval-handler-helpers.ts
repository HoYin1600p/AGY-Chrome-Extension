import type {
  EvalInput,
  UntrustedPageContent,
} from "../shared/generated/protocol.js";
import { formatStrictUntrustedContent } from "./action-delta.js";
import { resolveLiveDocGen } from "./action-dispatch.js";
import type {
  ActionTargetResolverPort,
  OperationContext,
  RecipientAncestorDep,
} from "./m3-ports.js";
import { EVAL_RESULT_MAX_BYTES } from "./m4-constants.js";
import type { M4GatePort, RedactorPort } from "./m4-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import { computeNormalizedParamsHash } from "./policy-engine.js";
import type { EvalHandlerDeps } from "./eval-handler.js";

export const EXPRESSION_PREVIEW_MAX_CHARS = 4096;

export interface CdpEvaluateResponse {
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

type EvalFrameEntry = NonNullable<ReturnType<ActionTargetResolverPort["getFrameEntry"]>>;

export interface EvalFrameSnapshot {
  readonly targetFrameId: string;
  readonly frameEntry: EvalFrameEntry;
  readonly preDocGen: string;
  readonly preChildDocRev: number;
  readonly preSessionIncarnation: number | null;
  readonly preAncestorFrameDeps: ReadonlyArray<RecipientAncestorDep>;
  readonly gateOrigin: string;
}

export interface StableEvalFrame {
  readonly liveDocGen: string;
  readonly liveFrame: EvalFrameEntry;
  readonly sessionIncarnation: number | null;
  readonly docRevision: number;
}

export function serializeEvalResult(res: CdpEvaluateResponse["result"]): string {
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

export function extractExceptionText(details: CdpEvaluateResponse["exceptionDetails"]): string {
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

export function wrapRedactedEval(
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

export function releaseObjectSafe(
  sendCommand: (
    target: chrome.debugger.DebuggerSession,
    method: string,
    params?: Record<string, unknown>,
    expectedAttachmentGeneration?: string,
  ) => Promise<unknown>,
  target: chrome.debugger.DebuggerSession,
  objectId: string | undefined,
  attGen: string | undefined,
): void {
  if (!objectId) return;
  void sendCommand(target, "Runtime.releaseObject", { objectId }, attGen).catch(() => undefined);
}

export function assertEvalLeaseCurrent(
  deps: EvalHandlerDeps,
  tabId: number,
  lease: LeaseRecord,
): void {
  if (
    typeof deps.policy.isLeaseCurrent === "function" &&
    !deps.policy.isLeaseCurrent({
      tabId,
      session: lease.session,
      connectionId: lease.ownerConnectionId,
      leaseGeneration: lease.leaseGeneration,
    })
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
}

export function isDialogForEvalOp(
  dialogPhysId: string | undefined,
  physId: string | undefined,
  tabId: number,
): boolean {
  if (!dialogPhysId || !physId || physId.startsWith("tab:")) return true;
  if (physId === `phys-unknown-${tabId}`) return true;
  return dialogPhysId === physId;
}

export function isDialogRecordBlocking(rec: { state?: string } | undefined): boolean {
  return (
    rec !== undefined &&
    (rec.state === "open" || rec.state === "handling" || rec.state === "uncertain")
  );
}

export function buildEvalDialogError(
  tabId: number,
  physId: string | undefined,
  dialogPhysId: string | undefined,
  dialogGeneration: string,
  outcome: "not_started" | "unknown",
): PolicyError {
  if (!isDialogForEvalOp(dialogPhysId, physId, tabId)) {
    return new PolicyError(
      makeProtocolError("CANCELLED", "Debugger attachment changed.", outcome, false),
    );
  }
  return new PolicyError(
    makeProtocolError(
      "CDP_COMMAND_FAILED",
      "A JavaScript dialog is active on this tab and must be handled first.",
      outcome,
      outcome === "not_started",
      { reason: "dialog_active", dialogGeneration },
    ),
  );
}

export async function resolveEvalFrameSnapshot(
  deps: EvalHandlerDeps,
  ctx: OperationContext,
  params: EvalInput,
  lease: LeaseRecord,
  attachmentGeneration: string,
  fallbackUrl: string,
): Promise<EvalFrameSnapshot> {
  const hasTree =
    typeof deps.targetResolver.hasFrameTree === "function"
      ? deps.targetResolver.hasFrameTree(params.tabId)
      : true;
  const pickFrameId = (): string | undefined =>
    typeof params.frameId === "string" && params.frameId.length > 0
      ? params.frameId
      : deps.targetResolver.getRootFrameId?.(params.tabId);

  let targetFrameId = pickFrameId();
  if (
    (!hasTree ||
      !targetFrameId ||
      !deps.targetResolver.getFrameEntry(params.tabId, targetFrameId)) &&
    typeof deps.targetResolver.refreshFrameTreeForAction === "function"
  ) {
    await deps.targetResolver.refreshFrameTreeForAction(
      params.tabId,
      attachmentGeneration,
      ctx.scopedCdp,
      ctx.signal,
    );
    targetFrameId = pickFrameId();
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
  const preChildDocRev = deps.targetResolver.getChildDocRevision(params.tabId, targetFrameId);
  const preSessionIncarnation = deps.targetResolver.getSessionIncarnation(
    params.tabId,
    frameEntry.sessionId,
  );
  const preAncestorFrameDeps =
    typeof deps.targetResolver.captureAncestorFrameDeps === "function"
      ? deps.targetResolver.captureAncestorFrameDeps(params.tabId, targetFrameId)
      : [];
  const gateOrigin =
    frameEntry.origin && frameEntry.origin !== "opaque" ? frameEntry.origin : fallbackUrl;

  return {
    targetFrameId,
    frameEntry,
    preDocGen,
    preChildDocRev,
    preSessionIncarnation,
    preAncestorFrameDeps,
    gateOrigin,
  };
}

export async function runEvalGate(
  deps: EvalHandlerDeps,
  gate: M4GatePort,
  params: EvalInput,
  lease: LeaseRecord,
  attachmentGeneration: string,
  snapshot: EvalFrameSnapshot,
  flags: { awaitPromise: boolean; returnByValue: boolean },
): Promise<void> {
  const { targetFrameId, frameEntry, preDocGen, preChildDocRev, preSessionIncarnation, preAncestorFrameDeps, gateOrigin } = snapshot;
  const normalizedParamsHash = await computeNormalizedParamsHash("browser_eval", {
    tabId: params.tabId,
    frameId: targetFrameId,
    expression: params.expression,
    awaitPromise: flags.awaitPromise,
    returnByValue: flags.returnByValue,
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
    attachmentGeneration,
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

export function assertEvalFrameStable(
  deps: EvalHandlerDeps,
  ctx: OperationContext,
  tabId: number,
  attachmentGeneration: string,
  snapshot: EvalFrameSnapshot,
): StableEvalFrame {
  const { targetFrameId, frameEntry, preDocGen, preChildDocRev, preSessionIncarnation, preAncestorFrameDeps } = snapshot;
  ctx.assertActive();
  if (ctx.getAttachmentGeneration() !== attachmentGeneration) {
    throw new PolicyError(
      makeProtocolError("STALE_ELEMENT_REF", "Attachment generation changed before evaluation.", "not_started", true),
    );
  }
  ctx.assertDocumentGeneration?.(preDocGen);
  const liveDocGen = resolveLiveDocGen(deps.policy, tabId, preDocGen);
  if (liveDocGen !== preDocGen) {
    throw new PolicyError(
      makeProtocolError("STALE_ELEMENT_REF", "Document generation changed before evaluation.", "not_started", true),
    );
  }
  const liveFrame = deps.targetResolver.getFrameEntry(tabId, targetFrameId);
  if (!liveFrame) {
    throw new PolicyError(
      makeProtocolError("FRAME_NOT_FOUND", `Frame "${targetFrameId}" disappeared before evaluation.`, "not_started", false),
    );
  }
  if (!deps.targetResolver.isFrameAndAncestorsAllowedById(tabId, targetFrameId)) {
    throw new PolicyError(
      makeProtocolError(
        liveFrame.blockedCode ?? "PROTECTED_ORIGIN",
        `Frame "${targetFrameId}" or an ancestor became blocked by origin policy.`,
        "not_started",
        false,
      ),
    );
  }
  const sessionIncarnation = deps.targetResolver.getSessionIncarnation(tabId, liveFrame.sessionId);
  const docRevision = deps.targetResolver.getChildDocRevision(tabId, targetFrameId);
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
    const curAncestorDeps = deps.targetResolver.captureAncestorFrameDeps(tabId, targetFrameId);
    const match =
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
    if (!match) {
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
}
