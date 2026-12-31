import type { OperationContext, ValidatedRecipient } from "./m3-ports.js";

function extractDescribeNodeText(
  node: { nodeType?: number; nodeValue?: string; children?: ReadonlyArray<{ nodeType?: number; nodeValue?: string }> } | undefined,
): string {
  if (!node?.children || node.children.length === 0) return "";
  const parts: string[] = [];
  for (const child of node.children) {
    if (child.nodeType === 3 && typeof child.nodeValue === "string") {
      const t = child.nodeValue.trim();
      if (t.length > 0) parts.push(t);
    }
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function makeLabelReleaseTimeoutSignal(): AbortSignal {
  return typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(500)
    : new AbortController().signal;
}

function registerDeferredLabelObjectRelease(
  ctx: OperationContext,
  sessionId: string | null,
  objectId: string,
): void {
  const target: chrome.debugger.DebuggerSession = sessionId
    ? { tabId: ctx.tabId, sessionId }
    : { tabId: ctx.tabId };
  ctx.registerCleanup(
    `release:${ctx.tabId}:${sessionId ?? "root"}:${objectId}`,
    async (c) => {
      const gen = c.getCurrentAttachmentGeneration();
      if (!gen) return;
      await c.cdp
        .sendCommand(
          target,
          "Runtime.releaseObject",
          { objectId },
          gen,
          makeLabelReleaseTimeoutSignal(),
        )
        .catch(() => undefined);
    },
  );
}

async function releaseLabelObjectQuietly(
  ctx: OperationContext,
  target: chrome.debugger.DebuggerSession,
  sessionId: string | null,
  objectId: string,
): Promise<void> {
  if (ctx.signal.aborted) {
    registerDeferredLabelObjectRelease(ctx, sessionId, objectId);
    return;
  }
  try {
    await ctx.scopedCdp.sendCommand(
      target,
      "Runtime.releaseObject",
      { objectId },
      ctx.getAttachmentGeneration(),
      ctx.signal,
    );
  } catch {
    if (ctx.signal.aborted) {
      registerDeferredLabelObjectRelease(ctx, sessionId, objectId);
    }
  }
}

/**
 * Reads a human-readable, side-effect-free approval label for a resolved
 * recipient without ever reading sensitive input values or text content.
 */
export async function readRecipientApprovalLabel(
  ctx: OperationContext,
  recipient: ValidatedRecipient,
): Promise<string | undefined> {
  const targetNodeId =
    recipient.associatedControlBackendNodeId ??
    recipient.actionableOwnerBackendNodeId ??
    recipient.backendNodeId;
  const target: chrome.debugger.DebuggerSession = recipient.sessionId
    ? { tabId: ctx.tabId, sessionId: recipient.sessionId }
    : { tabId: ctx.tabId };
  const redirected = targetNodeId !== recipient.backendNodeId;
  let nodeName = redirected ? "" : (recipient.tagName ?? "").toLowerCase();
  const attrMap: Record<string, string> = {};
  let childText = "";
  let hasCompleteTextOnlyChildren = false;

  if (targetNodeId > 0) {
    try {
      const desc = await ctx.scopedCdp.sendCommand<{
        node?: {
          nodeName?: string;
          attributes?: string[];
          childNodeCount?: number;
          shadowRoots?: unknown[];
          children?: Array<{ nodeType?: number; nodeValue?: string }>;
        };
      }>(
        target,
        "DOM.describeNode",
        { backendNodeId: targetNodeId, depth: recipient.sensitive ? 0 : 1 },
        ctx.getAttachmentGeneration(),
        ctx.signal,
      );
      if (typeof desc?.node?.nodeName === "string" && desc.node.nodeName !== "") {
        nodeName = desc.node.nodeName.toLowerCase();
      }
      const attrs = desc?.node?.attributes;
      if (Array.isArray(attrs)) {
        for (let i = 0; i + 1 < attrs.length; i += 2) {
          const k = attrs[i];
          const v = attrs[i + 1];
          if (typeof k === "string" && typeof v === "string") {
            attrMap[k.toLowerCase()] = v;
          }
        }
      }
      if (!recipient.sensitive) {
        childText = extractDescribeNodeText(desc?.node);
        const children = desc?.node?.children;
        const childCount = desc?.node?.childNodeCount;
        const hasShadowRoots =
          Array.isArray(desc?.node?.shadowRoots) && desc.node.shadowRoots.length > 0;
        // Only shortcut to DOM.describeNode text when the node has no shadow root
        // and exactly one text child matching childNodeCount (rejecting comment-split
        // fragments such as $1<!-- -->000 or partial/omitted child arrays).
        hasCompleteTextOnlyChildren =
          !hasShadowRoots &&
          Array.isArray(children) &&
          children.length === 1 &&
          children[0]?.nodeType === 3 &&
          Number.isInteger(childCount) &&
          childCount === children.length;
      }
    } catch (err) {
      if (ctx.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw err;
      }
      // Fall back to recipient tag/role metadata when describeNode is unavailable.
    }
  }

  const fromAttrs = (
    attrMap["aria-label"] ||
    attrMap.placeholder ||
    attrMap.name ||
    attrMap.title ||
    ""
  ).trim();
  if (fromAttrs.length > 0) return fromAttrs.slice(0, 128);

  const inputType = (attrMap.type ?? (redirected ? "" : recipient.inputType) ?? "").toLowerCase();
  const isSensitiveNode =
    recipient.sensitive === true ||
    inputType === "password" ||
    inputType === "hidden";
  if (!isSensitiveNode) {
    if (nodeName === "input") {
      if (inputType === "button" || inputType === "submit" || inputType === "reset") {
        const val = (attrMap.value ?? "").trim();
        if (val.length > 0) return val.slice(0, 128);
      }
    } else if (nodeName !== "textarea" && nodeName !== "select") {
      if (childText.length > 0 && hasCompleteTextOnlyChildren) {
        return childText.slice(0, 128);
      }
      if (targetNodeId > 0 && recipient.frameId) {
        try {
          const worldRes = await ctx.scopedCdp.sendCommand<{ executionContextId?: number }>(
            target,
            "Page.createIsolatedWorld",
            { frameId: recipient.frameId, worldName: "agy-action-inspect" },
            ctx.getAttachmentGeneration(),
            ctx.signal,
          );
          if (typeof worldRes?.executionContextId === "number") {
            const resolved = await ctx.scopedCdp.sendCommand<{ object?: { objectId?: string } }>(
              target,
              "DOM.resolveNode",
              { backendNodeId: targetNodeId, executionContextId: worldRes.executionContextId },
              ctx.getAttachmentGeneration(),
              ctx.signal,
            );
            const objId =
              typeof resolved?.object?.objectId === "string" && resolved.object.objectId !== ""
                ? resolved.object.objectId
                : null;
            if (objId) {
              try {
                const evalRes = await ctx.scopedCdp.sendCommand<{ result?: { value?: unknown } }>(
                  target,
                  "Runtime.callFunctionOn",
                  {
                    objectId: objId,
                    functionDeclaration: `function() {
                      const el = this;
                      if (!el) return "";
                      const tag = (el.tagName || "").toLowerCase();
                      if (tag === "input" || tag === "textarea" || tag === "select") return "";
                      const raw = (typeof el.innerText === "string" && el.innerText.trim())
                        ? el.innerText
                        : (el.textContent || "");
                      return raw.replace(/\\s+/g, " ").trim().slice(0, 128);
                    }`,
                    returnByValue: true,
                  },
                  ctx.getAttachmentGeneration(),
                  ctx.signal,
                );
                const text =
                  typeof evalRes?.result?.value === "string" ? evalRes.result.value.trim() : "";
                if (text.length > 0) {
                  return text.slice(0, 128);
                }
              } finally {
                await releaseLabelObjectQuietly(ctx, target, recipient.sessionId, objId);
              }
            }
          }
        } catch (err) {
          if (ctx.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
            throw err;
          }
          // Fall back to direct child text or role/tag label when nested text inspection is unavailable.
        }
      }
      if (childText.length > 0) {
        return childText.slice(0, 128);
      }
    }
  }

  const role = (attrMap.role ?? "").trim().toLowerCase();
  const fallback = role || nodeName;
  return fallback.length > 0 ? fallback.slice(0, 128) : undefined;
}
