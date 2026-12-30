/**
 * Form-control state inspection, scroll-target/container inspection, full
 * selection ownership checks, and side-effect-free approval target inspection.
 */

import type {
  CoordinatePoint,
  DocumentGeneration,
  RefTarget,
} from "../shared/generated/protocol.js";
import {
  JS_DOCUMENT_SCROLL_EXPRESSION,
  JS_FIND_SCROLLABLE_CONTAINER,
  JS_INSPECT_FORM_CONTROL,
  JS_READ_APPROVAL_LABEL,
  JS_READ_CONTAINER_SCROLL,
  JS_READ_FALLBACK_SCROLL,
  JS_VERIFY_FULL_SELECTION_OWNED,
} from "./action-target-dom-scripts.js";
import type { FrameNodeScope } from "./action-target-frame-cdp.js";
import {
  assertAncestorDepsMatch,
  assertFrameAllowedOrThrow,
  createIsolatedWorldContext,
  registerDeferredObjectRelease,
  releaseObjectQuietly,
  resolveObjectId,
} from "./action-target-frame-cdp.js";
import { hitTestRecursive } from "./action-target-hit-test.js";
import {
  findEnclosingLabelChecked,
  resolveLabelControlChecked,
} from "./action-target-labels.js";
import { resolvePointerTarget } from "./action-target-resolve.js";
import type {
  CdpDescribeNodeResult,
  CdpRuntimeEvalResult,
  CreateActionTargetOptions,
  ObjectCleanupHost,
  ScrollOffsets,
} from "./action-target-types.js";
import {
  attrsArrayToMap,
  extractObjectId,
  makeTarget,
  requireAttachmentGen,
  rethrowIfAborted,
} from "./action-target-types.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  ActionTargetPort,
  ActionTargetResolverPort,
  FormControlInspection,
  InspectFormControlOptions,
  OperationContext,
  ScrollTargetInspection,
  SelectOptionInfo,
  ValidatedRecipient,
  VerifySelectionOptions,
} from "./m3-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import { isSensitiveInputAttrs } from "./sensitive-input.js";
import type { OverlaySuppressor } from "./target-resolver.js";

function pickApprovalLabel(attrs: Record<string, string>): string | undefined {
  const candidate = attrs["aria-label"] || attrs.placeholder || attrs.name || attrs.title || "";
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 128) : undefined;
}

async function readApprovalLabel(
  scope: FrameNodeScope,
  backendNodeId: number,
  nodeName: string,
  attrMap: Record<string, string>,
): Promise<string | undefined> {
  const fromAttrs = pickApprovalLabel(attrMap);
  if (fromAttrs) return fromAttrs;
  if (isSensitiveInputAttrs(nodeName, attrMap)) return undefined;
  const lowerTag = nodeName.toLowerCase();
  if (lowerTag === "input") {
    const t = (attrMap.type ?? "text").toLowerCase();
    if (t === "button" || t === "submit" || t === "reset") {
      const val = (attrMap.value ?? "").trim();
      if (val.length > 0) return val.slice(0, 128);
    }
  } else if (lowerTag !== "textarea" && lowerTag !== "select") {
    try {
      const objId = await resolveObjectId(scope, backendNodeId);
      if (objId) {
        try {
          const evalRes = await scope.cdp.sendCommand<CdpRuntimeEvalResult>(
            makeTarget(scope.tabId, scope.sessionId),
            "Runtime.callFunctionOn",
            {
              objectId: objId,
              functionDeclaration: JS_READ_APPROVAL_LABEL,
              returnByValue: true,
            },
            scope.attachmentGeneration,
            scope.signal,
          );
          const text =
            typeof evalRes?.result?.value === "string" ? evalRes.result.value.trim() : "";
          if (text.length > 0) return text.slice(0, 128);
        } finally {
          await releaseObjectQuietly(scope, objId);
        }
      }
    } catch (err) {
      rethrowIfAborted(err, scope.signal);
      // Fall back to role/tag label when read-only text inspection fails.
    }
  }
  const fallback = (attrMap.role ?? "").trim().toLowerCase() || lowerTag;
  return fallback.length > 0 ? fallback.slice(0, 128) : undefined;
}

function makeCtxScope(
  ctx: OperationContext,
  tabId: number,
  recipient: ValidatedRecipient,
): FrameNodeScope {
  return {
    cdp: ctx.scopedCdp,
    tabId,
    sessionId: recipient.sessionId,
    frameId: recipient.frameId,
    attachmentGeneration: requireAttachmentGen(ctx),
    signal: ctx.signal,
    cleanupHost: ctx,
  };
}

export async function inspectFormControl(
  resolver: ActionTargetResolverPort,
  tabId: number,
  recipient: ValidatedRecipient,
  ctx: OperationContext,
  options?: InspectFormControlOptions,
): Promise<FormControlInspection> {
  ctx.assertActive();
  const scope = makeCtxScope(ctx, tabId, recipient);
  assertFrameAllowedOrThrow(resolver, tabId, recipient.frameId);
  const objectId = await resolveObjectId(scope, recipient.backendNodeId);
  if (!objectId) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        "Form control is no longer present in the DOM.",
        "not_started",
        true,
      ),
    );
  }
  try {
    const res = await ctx.scopedCdp.sendCommand<CdpRuntimeEvalResult>(
      makeTarget(tabId, recipient.sessionId),
      "Runtime.callFunctionOn",
      {
        objectId,
        arguments: [
          {
            value: {
              skipEditableValue: options?.skipEditableValue === true,
              skipValue: options?.skipValue === true,
              skipLabelRedirect: options?.skipLabelRedirect === true,
            },
          },
        ],
        functionDeclaration: JS_INSPECT_FORM_CONTROL,
        returnByValue: true,
      },
      scope.attachmentGeneration,
      ctx.signal,
    );
    const val = res?.result?.value as
      | (Omit<FormControlInspection, "options"> & {
          options?: SelectOptionInfo[];
          editableOverflow?: boolean;
          autocomplete?: string;
        })
      | undefined;
    if (res?.exceptionDetails || !val || typeof val.tagName !== "string") {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          "Failed to inspect form control state.",
          "not_started",
          true,
        ),
      );
    }
    if (val.editableOverflow === true) {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          "Editable DOM exceeded inspection traversal limits.",
          "not_started",
          false,
        ),
      );
    }
    const controlAttrs: Record<string, string> = {};
    if (val.inputType) controlAttrs.type = val.inputType;
    if (typeof val.autocomplete === "string" && val.autocomplete.trim() !== "") {
      controlAttrs.autocomplete = val.autocomplete;
    }
    const { autocomplete: _ac, editableOverflow: _ov, ...cleanVal } = val;
    void _ac;
    void _ov;
    return {
      ...cleanVal,
      sensitive: isSensitiveInputAttrs(val.tagName, controlAttrs),
    };
  } finally {
    if (options?.deferRelease) {
      registerDeferredObjectRelease(ctx, tabId, recipient.sessionId, objectId);
    } else {
      await releaseObjectQuietly(scope, objectId);
    }
  }
}

async function readScrollOffsets(
  scope: FrameNodeScope,
  objectId: string,
  functionDeclaration: string,
  errorMessage: string,
): Promise<ScrollOffsets> {
  const res = await scope.cdp.sendCommand<CdpRuntimeEvalResult>(
    makeTarget(scope.tabId, scope.sessionId),
    "Runtime.callFunctionOn",
    { objectId, functionDeclaration, returnByValue: true },
    scope.attachmentGeneration,
    scope.signal,
  );
  const val = res?.result?.value as ScrollOffsets | undefined;
  if (res?.exceptionDetails || !val) {
    throw new PolicyError(
      makeProtocolError("CDP_COMMAND_FAILED", errorMessage, "not_started", true),
    );
  }
  return val;
}

export async function inspectScrollTarget(
  resolver: ActionTargetResolverPort,
  overlaySuppressor: OverlaySuppressor | undefined,
  tabId: number,
  documentGeneration: DocumentGeneration,
  target: RefTarget | null | undefined,
  ctx: OperationContext,
): Promise<ScrollTargetInspection> {
  ctx.assertActive();
  const attachmentGeneration = requireAttachmentGen(ctx);
  if (!target) {
    const rootFrame = await resolver.refreshFrameTreeForAction(
      tabId,
      attachmentGeneration,
      ctx.scopedCdp,
      ctx.signal,
    );
    assertFrameAllowedOrThrow(resolver, tabId, rootFrame.frameId);
    const viewport = await resolver.getStrictViewport(tabId, ctx.scopedCdp, ctx.signal);
    const center: CoordinatePoint = {
      x: viewport.viewportWidth / 2,
      y: viewport.viewportHeight / 2,
    };
    // Enforce frame origin policy at viewport center even for untargeted wheel scrolls.
    const centerRecipient = await hitTestRecursive({
      resolver,
      overlaySuppressor,
      tabId,
      attachmentGeneration,
      documentGeneration,
      viewportPoint: center,
      startViewport: viewport,
      cdp: ctx.scopedCdp,
      signal: ctx.signal,
      rootFrameId: rootFrame.frameId,
    });
    const contextId = await createIsolatedWorldContext(
      {
        cdp: ctx.scopedCdp,
        tabId,
        sessionId: null,
        frameId: rootFrame.frameId,
        attachmentGeneration,
        signal: ctx.signal,
      },
      "agy-scroll",
    );
    const evalRes = await ctx.scopedCdp.sendCommand<CdpRuntimeEvalResult>(
      makeTarget(tabId, null),
      "Runtime.evaluate",
      { contextId, expression: JS_DOCUMENT_SCROLL_EXPRESSION, returnByValue: true },
      attachmentGeneration,
      ctx.signal,
    );
    const val = evalRes?.result?.value as ScrollOffsets | undefined;
    if (evalRes?.exceptionDetails || !val) {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          "Failed to inspect document scroll state.",
          "not_started",
          true,
        ),
      );
    }
    return { isScrollableElement: false, ...val, point: center, recipient: centerRecipient };
  }

  const recipient = await resolvePointerTarget(
    resolver,
    overlaySuppressor,
    tabId,
    documentGeneration,
    target,
    { allowScroll: false },
    ctx,
  );
  const scope = makeCtxScope(ctx, tabId, recipient);
  const objectId = await resolveObjectId(scope, recipient.backendNodeId);
  if (!objectId) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        "Scroll target element is no longer present in the DOM.",
        "not_started",
        true,
      ),
    );
  }
  try {
    const res = await ctx.scopedCdp.sendCommand<CdpRuntimeEvalResult>(
      makeTarget(tabId, recipient.sessionId),
      "Runtime.callFunctionOn",
      { objectId, functionDeclaration: JS_FIND_SCROLLABLE_CONTAINER, returnByValue: false },
      attachmentGeneration,
      ctx.signal,
    );
    const containerObjectId = extractObjectId(res);
    try {
      if (res?.exceptionDetails) {
        throw new PolicyError(
          makeProtocolError(
            "CDP_COMMAND_FAILED",
            "Failed to inspect scroll target metrics.",
            "not_started",
            true,
          ),
        );
      }
      if (containerObjectId) {
        const [desc, val] = await Promise.all([
          ctx.scopedCdp.sendCommand<CdpDescribeNodeResult>(
            makeTarget(tabId, recipient.sessionId),
            "DOM.describeNode",
            { objectId: containerObjectId, depth: 0 },
            attachmentGeneration,
            ctx.signal,
          ),
          readScrollOffsets(
            scope,
            containerObjectId,
            JS_READ_CONTAINER_SCROLL,
            "Failed to read scrollable container metrics.",
          ),
        ]);
        const containerBackendNodeId =
          typeof desc?.node?.backendNodeId === "number" ? desc.node.backendNodeId : undefined;
        return {
          isScrollableElement: true,
          ...(containerBackendNodeId !== undefined ? { containerBackendNodeId } : {}),
          ...val,
          point: recipient.point ?? { x: 0, y: 0 },
          recipient,
        };
      }
    } finally {
      if (containerObjectId) await releaseObjectQuietly(scope, containerObjectId);
    }
    const val = await readScrollOffsets(
      scope,
      objectId,
      JS_READ_FALLBACK_SCROLL,
      "Failed to inspect scroll target metrics.",
    );
    return {
      isScrollableElement: false,
      ...val,
      point: recipient.point ?? { x: 0, y: 0 },
      recipient,
    };
  } finally {
    await releaseObjectQuietly(scope, objectId);
  }
}

export async function readContainerScroll(
  resolver: ActionTargetResolverPort,
  tabId: number,
  recipient: ValidatedRecipient,
  containerBackendNodeId: number,
  ctx: OperationContext,
): Promise<ScrollOffsets> {
  ctx.assertActive();
  const scope = makeCtxScope(ctx, tabId, recipient);
  assertFrameAllowedOrThrow(resolver, tabId, recipient.frameId);
  const objectId = await resolveObjectId(scope, containerBackendNodeId);
  if (!objectId) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        "Scrollable container is no longer present in the DOM.",
        "not_started",
        true,
      ),
    );
  }
  try {
    return await readScrollOffsets(
      scope,
      objectId,
      JS_READ_CONTAINER_SCROLL,
      "Failed to read scrollable container offsets.",
    );
  } finally {
    await releaseObjectQuietly(scope, objectId);
  }
}

export async function verifyFullSelectionOwned(
  resolver: ActionTargetResolverPort,
  tabId: number,
  recipient: ValidatedRecipient,
  ctx: OperationContext,
  options?: VerifySelectionOptions,
): Promise<boolean> {
  ctx.assertActive();
  const scope = makeCtxScope(ctx, tabId, recipient);
  assertFrameAllowedOrThrow(resolver, tabId, recipient.frameId);
  const objectId = await resolveObjectId(scope, recipient.backendNodeId);
  if (!objectId) return false;
  try {
    const res = await ctx.scopedCdp.sendCommand<CdpRuntimeEvalResult>(
      makeTarget(tabId, recipient.sessionId),
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration: JS_VERIFY_FULL_SELECTION_OWNED,
        arguments: [
          { value: options?.expectedExplicitAriaLabel ?? null },
          { value: options?.allowedSensitive === false },
        ],
        returnByValue: true,
      },
      scope.attachmentGeneration,
      ctx.signal,
    );
    if (!res?.exceptionDetails && res?.result?.value === "became_sensitive") {
      throw new PolicyError(
        makeProtocolError(
          "ACTION_DENIED_BY_POLICY",
          "Target became an unapproved sensitive control before clearing selection.",
          "unknown",
          false,
        ),
      );
    }
    if (!res?.exceptionDetails && res?.result?.value === "label_changed") {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Target explicit aria-label changed before clearing selection.",
          "unknown",
          false,
        ),
      );
    }
    return !res?.exceptionDetails && res?.result?.value === true;
  } finally {
    registerDeferredObjectRelease(ctx, tabId, recipient.sessionId, objectId);
  }
}

export interface InspectApprovalDeps {
  readonly resolver: ActionTargetResolverPort;
  readonly targetOptions: CreateActionTargetOptions;
  readonly tabId: number;
  readonly target: RefTarget;
  readonly frameHint?: string | null;
  readonly cdp?: CdpPort;
  readonly signal?: AbortSignal;
  readonly cleanupHost?: ObjectCleanupHost;
}

/**
 * Side-effect-free target inspection for M4 pre-approval binding.
 *
 * ZERO scroll, ZERO geometry/viewport check (for `@eN` refs), ZERO focus,
 * and ZERO click. For `<label>` elements, resolves and binds the actual
 * associated form control read-only.
 */
export async function inspectTargetForApproval(
  deps: InspectApprovalDeps,
): ReturnType<NonNullable<ActionTargetPort["inspectTargetForApproval"]>> {
  const { resolver, targetOptions, tabId, target, frameHint, cleanupHost } = deps;
  const port = deps.cdp ?? targetOptions.cdp;
  if (!port) {
    throw new PolicyError(
      makeProtocolError(
        "INTERNAL_ERROR",
        "CDP port is required for inspectTargetForApproval.",
        "not_started",
        false,
      ),
    );
  }
  const effectiveSignal = deps.signal ?? new AbortController().signal;
  if (effectiveSignal.aborted) {
    throw new PolicyError(
      makeProtocolError("CANCELLED", "Operation aborted.", "not_started", false),
    );
  }
  const attachmentGeneration =
    port.getAttachmentGeneration(tabId) ??
    (await resolver.ensureTabPrepared(tabId, effectiveSignal, { cdp: port }));

  if (target.type === "coords") {
    const rootFrame = await resolver.refreshFrameTreeForAction(
      tabId,
      attachmentGeneration,
      port,
      effectiveSignal,
    );
    assertFrameAllowedOrThrow(resolver, tabId, rootFrame.frameId);
    const viewport = await resolver.getStrictViewport(tabId, port, effectiveSignal);
    const recipient = await hitTestRecursive({
      resolver,
      overlaySuppressor: targetOptions.overlaySuppressor,
      tabId,
      attachmentGeneration,
      documentGeneration: target.expectedDocumentGeneration,
      viewportPoint: { x: target.x, y: target.y },
      startViewport: viewport,
      cdp: port,
      signal: effectiveSignal,
      rootFrameId: rootFrame.frameId,
    });
    if (frameHint && recipient.frameId !== frameHint) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Coordinate target frame "${recipient.frameId}" does not match frame hint "${frameHint}".`,
          "not_started",
          false,
        ),
      );
    }
    const scope: FrameNodeScope = {
      cdp: port,
      tabId,
      sessionId: recipient.sessionId,
      frameId: recipient.frameId,
      attachmentGeneration,
      signal: effectiveSignal,
      cleanupHost,
    };
    let boundBackendNodeId = recipient.backendNodeId;
    let nodeName = recipient.tagName ?? "";
    let attrMap: Record<string, string> = {};
    let sensitive = recipient.sensitive === true;
    let associatedControlAbsent = false;
    const enclosingLabelId = await findEnclosingLabelChecked(
      scope,
      recipient.backendNodeId,
      recipient.tagName,
    );
    if (enclosingLabelId !== undefined) {
      const ctrl = await resolveLabelControlChecked(scope, enclosingLabelId);
      if (ctrl.status === "found") {
        boundBackendNodeId = ctrl.controlBackendNodeId;
        nodeName = ctrl.nodeName || nodeName;
        attrMap = ctrl.attrMap;
        sensitive = sensitive || isSensitiveInputAttrs(nodeName, attrMap);
      } else {
        associatedControlAbsent = true;
      }
    } else {
      try {
        const desc = await port.sendCommand<CdpDescribeNodeResult>(
          makeTarget(tabId, recipient.sessionId),
          "DOM.describeNode",
          { backendNodeId: recipient.backendNodeId, depth: 0 },
          attachmentGeneration,
          effectiveSignal,
        );
        if (typeof desc?.node?.nodeName === "string" && desc.node.nodeName !== "") {
          nodeName = desc.node.nodeName;
        }
        attrMap = attrsArrayToMap(desc?.node?.attributes);
        sensitive = sensitive || isSensitiveInputAttrs(nodeName, attrMap);
      } catch (err) {
        rethrowIfAborted(err, effectiveSignal);
      }
    }
    const label = await readApprovalLabel(scope, boundBackendNodeId, nodeName, attrMap);
    return {
      frameId: recipient.frameId,
      sessionId: recipient.sessionId,
      sessionIncarnation: recipient.sessionIncarnation,
      childDocRevision: recipient.childDocRevision,
      backendNodeId: boundBackendNodeId,
      ancestorFrameDeps: recipient.ancestorFrameDeps,
      sensitive,
      ...(label !== undefined ? { label } : {}),
      ...(associatedControlAbsent ? { associatedControlAbsent: true } : {}),
      origin: recipient.origin,
    };
  }

  // @eN ref path: strictly side-effect-free (NO scroll, NO getBoxModel, NO viewport check, NO focus, NO click).
  const docGen =
    target.expectedDocumentGeneration ??
    targetOptions.getDocumentGeneration?.(tabId) ??
    "0";
  const pinned = resolver.pinRefIdentity(
    tabId,
    docGen,
    target.ref,
    target.expectedAttachmentGeneration,
  );
  const effectiveFrameHint = frameHint || target.frameId || undefined;
  if (effectiveFrameHint && effectiveFrameHint !== pinned.frameId) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Element ref "${target.ref}" does not belong to frame "${effectiveFrameHint}".`,
        "not_started",
        false,
      ),
    );
  }
  assertFrameAllowedOrThrow(resolver, tabId, pinned.frameId);
  assertAncestorDepsMatch(resolver, tabId, pinned.ancestorFrameDeps);

  const scope: FrameNodeScope = {
    cdp: port,
    tabId,
    sessionId: pinned.sessionId,
    frameId: pinned.frameId,
    attachmentGeneration,
    signal: effectiveSignal,
    cleanupHost,
  };
  let boundBackendNodeId = pinned.backendNodeId;
  const desc = await port.sendCommand<CdpDescribeNodeResult>(
    makeTarget(tabId, pinned.sessionId),
    "DOM.describeNode",
    { backendNodeId: pinned.backendNodeId, depth: 0 },
    attachmentGeneration,
    effectiveSignal,
  );
  let nodeName = typeof desc?.node?.nodeName === "string" ? desc.node.nodeName : "";
  let attrMap = attrsArrayToMap(desc?.node?.attributes);
  let associatedControlAbsent = false;

  // If the ref points at a <label>, follow it read-only to its associated control
  // so approval binds the real input (and detects password/sensitive controls!).
  if (nodeName.toUpperCase() === "LABEL") {
    const ctrl = await resolveLabelControlChecked(scope, pinned.backendNodeId);
    if (ctrl.status === "found") {
      boundBackendNodeId = ctrl.controlBackendNodeId;
      nodeName = ctrl.nodeName || nodeName;
      attrMap = ctrl.attrMap;
    } else {
      associatedControlAbsent = true;
    }
  }

  const label = await readApprovalLabel(scope, boundBackendNodeId, nodeName, attrMap);
  return {
    frameId: pinned.frameId,
    sessionId: pinned.sessionId,
    sessionIncarnation: pinned.sessionIncarnation,
    childDocRevision: pinned.childDocRevision,
    backendNodeId: boundBackendNodeId,
    ancestorFrameDeps: pinned.ancestorFrameDeps,
    sensitive: isSensitiveInputAttrs(nodeName, attrMap),
    ...(label !== undefined ? { label } : {}),
    ...(associatedControlAbsent ? { associatedControlAbsent: true } : {}),
    origin: pinned.origin,
  };
}
