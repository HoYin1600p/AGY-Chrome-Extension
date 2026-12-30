import type {
  SessionLeaseInfo,
  TabRuntimeState,
  TabSummary,
} from "../shared/generated/protocol.js";
import { sanitizeOutgoingString, truncateMetadata } from "../shared/metadata.js";
import type { RedactorPort } from "./m4-ports.js";
import {
  type LeaseRecord,
  type MinPolicy,
  PolicyError,
  type UrlPolicyResult,
  makeProtocolError,
} from "./min-policy.js";
import {
  AGY_TAB_GROUP_COLOR,
  AGY_TAB_GROUP_TITLE,
  type TabHandlerDeps,
} from "./tab-handlers-types.js";

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function createAbortError(message = "Operation cancelled."): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function originFromParsedUrl(url: URL): string {
  return url.origin && url.origin !== "null" ? url.origin : url.href;
}

export function requireConnectionId(connectionId: string | null | undefined): string {
  if (!connectionId) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        "Missing connectionId for tab claim.",
        "not_started",
        false,
      ),
    );
  }
  return connectionId;
}

export function requireTabsApi(
  tabsApi: TabHandlerDeps["tabsApi"],
): NonNullable<TabHandlerDeps["tabsApi"]> {
  if (!tabsApi) {
    throw new PolicyError(
      makeProtocolError(
        "INTERNAL_ERROR",
        "chrome.tabs API is unavailable.",
        "not_started",
        false,
      ),
    );
  }
  return tabsApi;
}

export function assertTabNotBlocked(
  deps: Pick<TabHandlerDeps, "isTabBlocked">,
  tabId: number,
  message: string,
): void {
  if (deps.isTabBlocked?.(tabId)) {
    throw new PolicyError(
      makeProtocolError("PAUSED_BY_USER", message, "not_started", false),
    );
  }
}

export function buildSessionLeaseInfo(
  identity: ReturnType<TabHandlerDeps["getIdentity"]>,
  rec: LeaseRecord,
): SessionLeaseInfo {
  return {
    attachmentGeneration: rec.attachmentGeneration ?? null,
    browserSessionId: identity.browserSessionId,
    documentGeneration: rec.documentGeneration,
    leaseGeneration: rec.leaseGeneration,
    profileId: identity.profileId,
    resumeCredential: rec.resumeCredential,
    sessionHandle: rec.session,
    tabId: rec.tabId,
  };
}

export async function detachTabFromTransport(
  deps: Pick<TabHandlerDeps, "targetResolver" | "attachmentCoordinator" | "debuggerTransport">,
  tabId: number,
  reason: string,
  expectedLogicalGeneration: string | undefined,
): Promise<void> {
  deps.targetResolver?.onTabDetached(tabId);
  if (deps.attachmentCoordinator) {
    await deps.attachmentCoordinator.detachTab(tabId, reason, {
      expectedLogicalGeneration,
      origin: "programmatic",
    });
    return;
  }
  const liveAttGen = deps.debuggerTransport.getAttachmentGeneration(tabId);
  if (liveAttGen !== undefined) {
    await deps.debuggerTransport.detach(tabId, liveAttGen);
  } else {
    await deps.debuggerTransport.detach(tabId);
  }
}

/**
 * Serializes operations on a single `tabId` in FIFO order without dropping
 * errors or deadlocking when an earlier operation rejects.
 */
export async function withTabLock<T>(
  locks: Map<number, Promise<void>>,
  tabId: number,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(tabId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  locks.set(tabId, current);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(tabId) === current) {
      locks.delete(tabId);
    }
  }
}

/**
 * Validates BOTH non-empty `tab.url` and non-empty `tab.pendingUrl` so a
 * transition like `tab.url === ""` + `tab.pendingUrl === "chrome://settings"`
 * cannot bypass URL policy via nullish coalescing.
 */
export function validateTabUrls(
  policy: MinPolicy,
  tab: chrome.tabs.Tab,
  requireAtLeastOne: boolean,
): UrlPolicyResult {
  const candidates: string[] = [];
  if (typeof tab.url === "string" && tab.url.trim() !== "") {
    candidates.push(tab.url);
  }
  if (typeof tab.pendingUrl === "string" && tab.pendingUrl.trim() !== "") {
    candidates.push(tab.pendingUrl);
  }
  if (candidates.length === 0) {
    if (requireAtLeastOne) {
      return {
        ok: false,
        error: makeProtocolError(
          "PROTECTED_ORIGIN",
          "Tab URL is unavailable and cannot be verified against policy.",
          "not_started",
          false,
        ),
      };
    }
    return policy.checkUrlAllowed("about:blank");
  }

  let lastOk: UrlPolicyResult | null = null;
  for (const url of candidates) {
    const check = policy.checkUrlAllowed(url);
    if (!check.ok) {
      return check;
    }
    lastOk = check;
  }
  return lastOk!;
}

export function getDisplayTabUrl(tab: chrome.tabs.Tab, fallback = "about:blank"): string {
  if (typeof tab.url === "string" && tab.url.trim() !== "") {
    return tab.url;
  }
  if (typeof tab.pendingUrl === "string" && tab.pendingUrl.trim() !== "") {
    return tab.pendingUrl;
  }
  return fallback;
}

export function buildTabSummary(
  tab: chrome.tabs.Tab,
  runtimeState: TabRuntimeState,
  lease?: LeaseRecord,
  redactor?: Pick<RedactorPort, "redactUrl" | "redactText">,
): TabSummary {
  const tabId = tab.id ?? 0;
  const displayUrl = sanitizeOutgoingString(getDisplayTabUrl(tab));
  const rawUrl = redactor ? redactor.redactUrl(displayUrl) : displayUrl;
  const displayTitle = sanitizeOutgoingString(tab.title ?? "");
  const rawTitle = redactor ? redactor.redactText(displayTitle) : displayTitle;
  const urlMeta = truncateMetadata(rawUrl);
  const titleMeta = truncateMetadata(rawTitle);
  const rawFavIcon = tab.favIconUrl
    ? sanitizeOutgoingString(tab.favIconUrl)
    : null;
  const redactedFavIcon = rawFavIcon && redactor ? redactor.redactUrl(rawFavIcon) : rawFavIcon;

  return {
    tabId,
    windowId: tab.windowId ?? 0,
    active: Boolean(tab.active),
    controlled: lease !== undefined,
    groupId: typeof tab.groupId === "number" && tab.groupId >= 0 ? tab.groupId : null,
    leaseGeneration: lease?.leaseGeneration ?? null,
    runtimeState,
    title: titleMeta.value,
    titleTruncated: titleMeta.truncated,
    url: urlMeta.value,
    urlTruncated: urlMeta.truncated,
    favIconUrl: redactedFavIcon ? truncateMetadata(redactedFavIcon).value : null,
  };
}

function throwPausedAfter(tabId: number, actionLabel: string): never {
  throw new PolicyError(
    makeProtocolError(
      "PAUSED_BY_USER",
      `Browser control was paused after ${actionLabel}.`,
      "unknown",
      false,
      { tabId },
    ),
  );
}

function throwAbortedAfter(tabId: number, signal: AbortSignal, actionLabel: string): never {
  const message =
    signal.reason instanceof Error
      ? signal.reason.message
      : `Request cancelled after ${actionLabel}.`;
  const isTimeout = message.toLowerCase().includes("deadline");
  throw new PolicyError(
    makeProtocolError(
      isTimeout ? "TIMEOUT" : "CANCELLED",
      message,
      "unknown",
      false,
      { tabId },
    ),
  );
}

export function throwIfPostActionBlocked(
  isEffectivelyPaused: () => boolean,
  tabId: number,
  signal: AbortSignal,
  actionLabel: string,
  abortFirst = false,
): void {
  if (abortFirst) {
    if (signal.aborted) throwAbortedAfter(tabId, signal, actionLabel);
    if (isEffectivelyPaused()) throwPausedAfter(tabId, actionLabel);
    return;
  }
  if (isEffectivelyPaused()) throwPausedAfter(tabId, actionLabel);
  if (signal.aborted) throwAbortedAfter(tabId, signal, actionLabel);
}

export function throwIfPostTabCreateBlocked(
  isEffectivelyPaused: () => boolean,
  createdTabId: number,
  signal: AbortSignal,
  actionLabel = "tab creation",
): void {
  throwIfPostActionBlocked(isEffectivelyPaused, createdTabId, signal, actionLabel, false);
}

async function assignTabGroupId(
  tabsApi: NonNullable<TabHandlerDeps["tabsApi"]>,
  agyGroupIdByWindow: Map<number, number>,
  isEffectivelyPaused: () => boolean,
  tab: chrome.tabs.Tab,
  createdTabId: number,
  signal: AbortSignal,
): Promise<number> {
  const windowId = typeof tab.windowId === "number" ? tab.windowId : 0;
  const cachedGroupId = agyGroupIdByWindow.get(windowId);
  const createProperties = tab.windowId !== undefined ? { windowId: tab.windowId } : undefined;
  if (cachedGroupId === undefined) {
    return tabsApi.group!({ tabIds: [createdTabId], createProperties });
  }
  try {
    return await tabsApi.group!({ tabIds: [createdTabId], groupId: cachedGroupId });
  } catch {
    throwIfPostTabCreateBlocked(isEffectivelyPaused, createdTabId, signal);
    // Cached group may have been closed; fall back to creating a new group.
    agyGroupIdByWindow.delete(windowId);
    return tabsApi.group!({ tabIds: [createdTabId], createProperties });
  }
}

export async function groupTabIntoAgy(
  deps: Pick<
    TabHandlerDeps,
    "useTabGroup" | "tabsApi" | "tabGroupsApi" | "agyGroupIdByWindow" | "isEffectivelyPaused"
  >,
  tab: chrome.tabs.Tab,
  createdTabId: number,
  signal: AbortSignal,
): Promise<number | null> {
  if (!deps.useTabGroup || !deps.tabsApi || typeof deps.tabsApi.group !== "function") {
    return null;
  }
  throwIfPostTabCreateBlocked(deps.isEffectivelyPaused, createdTabId, signal);
  const windowId = typeof tab.windowId === "number" ? tab.windowId : 0;

  try {
    const groupId = await assignTabGroupId(
      deps.tabsApi,
      deps.agyGroupIdByWindow,
      deps.isEffectivelyPaused,
      tab,
      createdTabId,
      signal,
    );

    if (groupId >= 0) {
      deps.agyGroupIdByWindow.set(windowId, groupId);
      if (deps.tabGroupsApi) {
        throwIfPostTabCreateBlocked(deps.isEffectivelyPaused, createdTabId, signal);
        await deps.tabGroupsApi.update(groupId, {
          title: AGY_TAB_GROUP_TITLE,
          color: AGY_TAB_GROUP_COLOR,
        });
      }
    }
    return groupId;
  } catch (err) {
    if (signal.aborted || deps.isEffectivelyPaused()) {
      throwIfPostTabCreateBlocked(deps.isEffectivelyPaused, createdTabId, signal);
    }
    if (err instanceof PolicyError) {
      throw err;
    }
    if (isAbortError(err)) {
      const message = err instanceof Error ? err.message : "Operation cancelled.";
      throw new PolicyError(
        makeProtocolError("CANCELLED", message, "unknown", false, { tabId: createdTabId }),
      );
    }
    // Tab grouping is cosmetic and non-fatal.
    return null;
  }
}
