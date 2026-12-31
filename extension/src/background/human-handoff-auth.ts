/**
 * Privileged UI and downgrade-only overlay sender verification for Chrome 154
 * (verified in Spike A/A3), plus incoming `chrome.runtime.onMessage` triage.
 */

import type {
  AuthenticatedMessageResult,
  MessageSenderLike,
  PrivilegedUiContextType,
  RuntimeContextLike,
  RuntimeSenderApiLike,
  VerifyOverlaySenderResult,
  VerifyPrivilegedUiSenderResult,
} from "./human-handoff-types.js";

function getDefaultRuntime(): RuntimeSenderApiLike | undefined {
  const rt = (globalThis as { chrome?: { runtime?: RuntimeSenderApiLike } }).chrome?.runtime;
  return rt;
}

function validateSenderIdentity(
  sender: MessageSenderLike | undefined | null,
  runtime: RuntimeSenderApiLike | undefined,
): { ok: true; sender: MessageSenderLike; runtimeId: string } | { ok: false; reason: string } {
  if (!sender || typeof sender !== "object") {
    return { ok: false, reason: "missing_sender" };
  }
  if (!runtime || typeof runtime.id !== "string" || runtime.id.length === 0) {
    return { ok: false, reason: "missing_runtime_id" };
  }
  if (sender.id !== runtime.id) {
    return { ok: false, reason: "extension_id_mismatch" };
  }
  return { ok: true, sender, runtimeId: runtime.id };
}

function validatePrivilegedSenderEnvelope(
  sender: MessageSenderLike,
  runtimeId: string,
): { ok: true; url: string } | { ok: false; reason: string } {
  if (sender.tab !== undefined) {
    return { ok: false, reason: "sender_has_tab" };
  }
  if (sender.frameId !== undefined && sender.frameId !== 0) {
    return { ok: false, reason: "invalid_frame_id" };
  }
  const expectedOrigin = `chrome-extension://${runtimeId}`;
  if (sender.origin !== undefined && sender.origin !== expectedOrigin) {
    return { ok: false, reason: "origin_mismatch" };
  }
  if (typeof sender.url !== "string") {
    return { ok: false, reason: "missing_sender_url" };
  }
  return { ok: true, url: sender.url };
}

function resolveExpectedUiContextType(
  senderUrl: string,
  runtime: RuntimeSenderApiLike,
): { ok: true; contextType: PrivilegedUiContextType } | { ok: false; reason: string } {
  let popupUrl: string;
  let sidepanelUrl: string;
  try {
    popupUrl = runtime.getURL("popup.html");
    sidepanelUrl = runtime.getURL("sidepanel.html");
  } catch {
    return { ok: false, reason: "get_url_failed" };
  }
  if (senderUrl === popupUrl) {
    return { ok: true, contextType: "POPUP" };
  }
  if (senderUrl === sidepanelUrl) {
    return { ok: true, contextType: "SIDE_PANEL" };
  }
  return { ok: false, reason: "url_mismatch" };
}

async function fetchLiveUiContexts(
  runtime: RuntimeSenderApiLike,
): Promise<{ ok: true; contexts: RuntimeContextLike[] } | { ok: false; reason: string }> {
  if (typeof runtime.getContexts !== "function") {
    return { ok: false, reason: "get_contexts_unavailable" };
  }
  try {
    const result = await runtime.getContexts({ contextTypes: ["POPUP", "SIDE_PANEL"] });
    if (!Array.isArray(result)) {
      return { ok: false, reason: "get_contexts_invalid_response" };
    }
    return { ok: true, contexts: result };
  } catch {
    return { ok: false, reason: "get_contexts_failed" };
  }
}

function hasMatchingLiveContext(
  contexts: RuntimeContextLike[],
  expectedType: PrivilegedUiContextType,
  senderUrl: string,
  documentId: string | null | undefined,
): boolean {
  return contexts.some(
    (ctx) =>
      ctx !== null &&
      typeof ctx === "object" &&
      ctx.contextType === expectedType &&
      ctx.documentUrl === senderUrl &&
      ctx.tabId === -1 &&
      (documentId === undefined || ctx.documentId === documentId),
  );
}

/**
 * Exact Chrome 154 privileged UI sender verification (verified in Spike A/A3):
 * 1. `sender.id === runtime.id`
 * 2. `sender.tab === undefined` (never a content script or tab)
 * 3. `sender.frameId === undefined || sender.frameId === 0`
 * 4. If `sender.origin !== undefined`, require exact `"chrome-extension://" + runtime.id`
 * 5. Exact URL match against `getURL("popup.html")` (`POPUP`) or `getURL("sidepanel.html")` (`SIDE_PANEL`)
 * 6. `runtime.getContexts({ contextTypes: ["POPUP", "SIDE_PANEL"] })` contains a live context with
 *    `ctx.contextType === expectedType && ctx.documentUrl === sender.url && ctx.tabId === -1`
 * 7. If `sender.documentId !== undefined`, require non-empty string AND exact match with `ctx.documentId`
 *    (explicit `null` or malformed values are strictly rejected).
 *
 * Fails closed if `getContexts` is unavailable, throws, or returns invalid data.
 */
export async function verifyPrivilegedUiSender(
  sender: MessageSenderLike | undefined | null,
  runtime: RuntimeSenderApiLike | undefined = getDefaultRuntime(),
): Promise<VerifyPrivilegedUiSenderResult> {
  const identity = validateSenderIdentity(sender, runtime);
  if (!identity.ok) return identity;

  const envelope = validatePrivilegedSenderEnvelope(identity.sender, identity.runtimeId);
  if (!envelope.ok) return envelope;

  const typeCheck = resolveExpectedUiContextType(envelope.url, runtime!);
  if (!typeCheck.ok) return typeCheck;

  const docId = identity.sender.documentId;
  if (docId !== undefined && (typeof docId !== "string" || docId.length === 0)) {
    return { ok: false, reason: "malformed_document_id" };
  }

  const contextsResult = await fetchLiveUiContexts(runtime!);
  if (!contextsResult.ok) return contextsResult;

  if (!hasMatchingLiveContext(contextsResult.contexts, typeCheck.contextType, envelope.url, docId)) {
    return {
      ok: false,
      reason: docId !== undefined ? "document_id_or_context_mismatch" : "no_live_context",
    };
  }

  return docId !== undefined
    ? { ok: true, contextType: typeCheck.contextType, url: envelope.url, documentId: docId }
    : { ok: true, contextType: typeCheck.contextType, url: envelope.url };
}

/**
 * Verifies a downgrade-only overlay sender (`overlay.pause` / `overlay.stop`).
 * Requires same extension ID and a valid numeric `sender.tab.id`.
 */
export function verifyOverlaySender(
  sender: MessageSenderLike | undefined | null,
  runtime: RuntimeSenderApiLike | undefined = getDefaultRuntime(),
): VerifyOverlaySenderResult {
  const identity = validateSenderIdentity(sender, runtime);
  if (!identity.ok) return identity;

  const tabId = identity.sender.tab?.id;
  if (typeof tabId !== "number" || !Number.isInteger(tabId) || tabId < 0) {
    return { ok: false, reason: "missing_tab_id" };
  }
  return { ok: true, tabId };
}

export const PRIVILEGED_UI_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  "ui.get_state",
  "ui.pause",
  "ui.resume",
  "ui.emergency_stop",
  "ui.approve",
  "ui.reject",
  "ui.handoff_resolve",
  "ui.settings_update",
  "ui.release_tab",
  "ui.detach_tab",
]);

export const DOWNGRADE_OVERLAY_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  "overlay.pause",
  "overlay.stop",
]);

/**
 * Classifies and verifies an incoming `chrome.runtime.onMessage` payload.
 * Privileged `ui.*` messages from content scripts are strictly rejected and logged.
 * Overlay senders are strictly limited to downgrade-only `overlay.pause` / `overlay.stop`.
 */
export async function authenticateIncomingMessage(
  message: unknown,
  sender: MessageSenderLike | undefined | null,
  runtime: RuntimeSenderApiLike | undefined = getDefaultRuntime(),
  log: (msg: string) => void = (msg) => console.warn(msg),
): Promise<AuthenticatedMessageResult> {
  if (!message || typeof message !== "object" || typeof (message as { type?: unknown }).type !== "string") {
    return { kind: "rejected", reason: "invalid_message" };
  }
  const msgType = (message as { type: string }).type;

  if (PRIVILEGED_UI_MESSAGE_TYPES.has(msgType)) {
    const check = await verifyPrivilegedUiSender(sender, runtime);
    if (!check.ok) {
      log(`[agy-handoff] rejected privileged message "${msgType}" from unauthorized sender (${check.reason})`);
      return { kind: "rejected", reason: check.reason };
    }
    return { kind: "privileged_ui", contextType: check.contextType };
  }

  if (DOWNGRADE_OVERLAY_MESSAGE_TYPES.has(msgType)) {
    const check = verifyOverlaySender(sender, runtime);
    if (!check.ok) {
      log(`[agy-handoff] rejected overlay message "${msgType}" (${check.reason})`);
      return { kind: "rejected", reason: check.reason };
    }
    return {
      kind: "overlay_downgrade",
      tabId: check.tabId,
      type: msgType as "overlay.pause" | "overlay.stop",
    };
  }

  // Explicitly reject unknown/spoofed overlay messages attempting privilege escalation.
  if (msgType.startsWith("ui.") || msgType.startsWith("overlay.")) {
    log(`[agy-handoff] rejected disallowed message type "${msgType}"`);
    return { kind: "rejected", reason: "disallowed_message_type" };
  }

  return { kind: "rejected", reason: "unknown_message_type" };
}
