import type {
  AttachmentGeneration,
  BrowserSessionId,
  Envelope,
  InstanceId,
  ProfileId,
  SessionHandle,
  SessionLeaseInfo,
  TabClaimInput,
  TabClaimOutput,
  TabListInput,
  TabListOutput,
  TabOpenInput,
  TabOpenOutput,
  TabReleaseInput,
  TabReleaseOutput,
  TabRuntimeState,
  TabSummary,
} from "../shared/generated/protocol.js";
import { sanitizeOutgoingString, truncateMetadata } from "../shared/metadata.js";
import type { CdpPort } from "./debugger-transport.js";
import type { AttachmentCoordinatorPort } from "./m3-ports.js";
import { UNBOUND_TAB_ID } from "./m4-constants.js";
import type { M4GatePort, RedactorPort } from "./m4-ports.js";
import {
  type LeaseRecord,
  type MinPolicy,
  PolicyError,
  type UrlPolicyResult,
  makeProtocolError,
} from "./min-policy.js";
import type {
  TabRemovedEventLike,
  TabUpdatedEventLike,
} from "./navigation-wait.js";
import { computeNormalizedParamsHash } from "./policy-engine.js";

export const AGY_TAB_GROUP_TITLE = "AGY";
export const AGY_TAB_GROUP_COLOR = "cyan" as const;

export interface TabsApiLike {
  get(tabId: number): Promise<chrome.tabs.Tab>;
  query?(queryInfo: chrome.tabs.QueryInfo): Promise<chrome.tabs.Tab[]>;
  create(createProperties: chrome.tabs.CreateProperties): Promise<chrome.tabs.Tab>;
  update(
    tabId: number,
    updateProperties: chrome.tabs.UpdateProperties,
  ): Promise<chrome.tabs.Tab | undefined>;
  remove?(tabIds: number | number[]): Promise<void>;
  reload(tabId: number): Promise<void>;
  goBack(tabId: number): Promise<void>;
  goForward(tabId: number): Promise<void>;
  group?(options: {
    tabIds: number | [number, ...number[]];
    groupId?: number;
    createProperties?: { windowId?: number };
  }): Promise<number>;
  onUpdated?: TabUpdatedEventLike;
  onRemoved?: TabRemovedEventLike;
}

export interface TabGroupsApiLike {
  update(
    groupId: number,
    updateProperties: chrome.tabGroups.UpdateProperties,
  ): Promise<chrome.tabGroups.TabGroup | undefined>;
}

export interface WindowsApiLike {
  create(createData?: chrome.windows.CreateData): Promise<chrome.windows.Window | undefined>;
  getLastFocused?(queryOptions?: chrome.windows.QueryOptions): Promise<chrome.windows.Window>;
}

export interface TabLifecycleTargetHook {
  onTabDetached(tabId: number): void;
  rotateLogicalGeneration?(tabId: number, newGeneration: AttachmentGeneration): void;
}

export interface TabHandlerDeps {
  policy: MinPolicy;
  debuggerTransport: CdpPort;
  attachmentCoordinator?: AttachmentCoordinatorPort;
  tabsApi: TabsApiLike | undefined;
  tabGroupsApi: TabGroupsApiLike | undefined;
  windowsApi: WindowsApiLike | undefined;
  targetResolver?: TabLifecycleTargetHook;
  getIdentity: () => {
    profileId: ProfileId;
    browserSessionId: BrowserSessionId;
    instanceId: InstanceId;
    profileLabel?: string | null;
    extensionVersion?: string;
  };
  isEffectivelyPaused: () => boolean;
  assertMutationAllowed: (signal: AbortSignal) => void;
  assertOwnership: (
    tabId: number,
    env: Extract<Envelope, { kind: "request" }>,
  ) => LeaseRecord;
  buildRuntimeState: (tabId: number, executing?: boolean) => TabRuntimeState;
  useTabGroup: boolean;
  agyGroupIdByWindow: Map<number, number>;
  tabClaimLocks: Map<number, Promise<void>>;
  now: () => number;
  randomHex: (byteLength?: number) => string;
  onSessionDisplaced?: (displaced: LeaseRecord, reason: string) => void;
  abortSessionRequests?: (
    clientSessionId: string,
    session: SessionHandle,
    reason: string,
    options?: { tabId?: number; excludeRequestId?: string },
  ) => void;
  getM4GateForEnv?: (env: Extract<Envelope, { kind: "request" }>) => M4GatePort | undefined;
  getTabAuthorityRevision?: (tabId: number) => number;
  isTabBlocked?: (tabId: number) => boolean;
  redactor?: RedactorPort;
  onTabClaimed?: (tabId: number, url?: string) => void;
  onTabReleased?: (tabId: number, closed: boolean) => void;
  onLeaseChanged?: (
    tabId: number,
    lease: LeaseRecord | null,
    reason: string,
    prevLeaseGeneration?: string,
  ) => void;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function createAbortError(message = "Operation cancelled."): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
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

function originFromParsedUrl(url: URL): string {
  return url.origin && url.origin !== "null" ? url.origin : url.href;
}

export function throwIfPostTabCreateBlocked(
  isEffectivelyPaused: () => boolean,
  createdTabId: number,
  signal: AbortSignal,
  actionLabel = "tab creation",
): void {
  if (isEffectivelyPaused()) {
    throw new PolicyError(
      makeProtocolError(
        "PAUSED_BY_USER",
        `Browser control was paused after ${actionLabel}.`,
        "unknown",
        false,
        { tabId: createdTabId },
      ),
    );
  }
  if (signal.aborted) {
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
        { tabId: createdTabId },
      ),
    );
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
  const cachedGroupId = deps.agyGroupIdByWindow.get(windowId);

  try {
    let groupId: number;
    if (cachedGroupId !== undefined) {
      try {
        groupId = await deps.tabsApi.group({
          tabIds: [createdTabId],
          groupId: cachedGroupId,
        });
      } catch {
        throwIfPostTabCreateBlocked(deps.isEffectivelyPaused, createdTabId, signal);
        // Cached group may have been closed; fall back to creating a new group.
        deps.agyGroupIdByWindow.delete(windowId);
        groupId = await deps.tabsApi.group({
          tabIds: [createdTabId],
          createProperties: tab.windowId !== undefined ? { windowId: tab.windowId } : undefined,
        });
      }
    } else {
      groupId = await deps.tabsApi.group({
        tabIds: [createdTabId],
        createProperties: tab.windowId !== undefined ? { windowId: tab.windowId } : undefined,
      });
    }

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

export async function handleTabList(
  deps: TabHandlerDeps,
  params: TabListInput,
): Promise<TabListOutput> {
  if (!deps.tabsApi || typeof deps.tabsApi.query !== "function") {
    throw new PolicyError(
      makeProtocolError(
        "INTERNAL_ERROR",
        "chrome.tabs.query API is unavailable.",
        "not_started",
        false,
      ),
    );
  }

  const includeAll = params.includeAll === true;
  const allTabs = await deps.tabsApi.query({});
  const leases = deps.policy.listLeases();
  const leasesByTab = new Map<number, LeaseRecord>();
  for (const lease of leases) {
    leasesByTab.set(lease.tabId, lease);
  }

  const summaries: TabSummary[] = [];
  for (const tab of allTabs) {
    if (typeof tab.id !== "number") continue;
    const lease = leasesByTab.get(tab.id);
    if (!includeAll && !lease) continue;
    summaries.push(buildTabSummary(tab, deps.buildRuntimeState(tab.id), lease, deps.redactor));
  }

  return { tabs: summaries };
}

export async function handleTabOpen(
  deps: TabHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: TabOpenInput,
  signal: AbortSignal,
): Promise<TabOpenOutput> {
  deps.assertMutationAllowed(signal);

  // Enforce URL policy strictly BEFORE creating any tab or window.
  const policyResult = deps.policy.checkUrlAllowed(params.url);
  if (!policyResult.ok) {
    throw new PolicyError(policyResult.error);
  }

  if (params.claim !== false && !env.connectionId) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        "Missing connectionId for tab claim.",
        "not_started",
        false,
      ),
    );
  }

  // Context 1: unbound browser_tab_open approval gate (strict mode for non-about:blank).
  const gate = deps.getM4GateForEnv?.(env);
  if (gate) {
    const openOrigin = originFromParsedUrl(policyResult.url);
    const redactedTarget = deps.redactor
      ? deps.redactor.redactUrl(policyResult.url.href)
      : policyResult.url.href;
    const normalizedParamsHash = await computeNormalizedParamsHash("browser_tab_open", params);
    const gateRes = await gate.checkOrConsume({
      context: "unbound_tab_open",
      tabId: UNBOUND_TAB_ID,
      commandName: "browser_tab_open",
      origin: policyResult.url.href,
      targetOrigins: [openOrigin],
      normalizedParamsHash,
      resolvedTargets: [],
      leaseGeneration: null,
      attachmentGeneration: null,
      topDocumentGeneration: null,
      targetFrameDocumentGeneration: null,
      authorityRevision: 0,
      humanDetails: {
        commandName: "browser_tab_open",
        context: "unbound_tab_open",
        tabId: UNBOUND_TAB_ID,
        origin: openOrigin,
        targetOrigins: [openOrigin],
        summary: `Open tab to ${redactedTarget}`,
        actionDescription: `Open a new browser tab at ${redactedTarget}`,
      },
      redactedSummary: `Open tab to ${redactedTarget}`,
    });
    if (!gateRes.ok) {
      throw new PolicyError(gateRes.error);
    }
    deps.assertMutationAllowed(signal);
  }

  if (!deps.tabsApi) {
    throw new PolicyError(
      makeProtocolError("INTERNAL_ERROR", "chrome.tabs API is unavailable.", "not_started", false),
    );
  }

  const active = params.active ?? false;
  let tab: chrome.tabs.Tab;
  if (typeof params.windowId === "number") {
    deps.assertMutationAllowed(signal);
    tab = await deps.tabsApi.create({
      url: policyResult.url.href,
      windowId: params.windowId,
      active,
    });
  } else if (deps.windowsApi?.getLastFocused) {
    try {
      const win = await deps.windowsApi.getLastFocused({ windowTypes: ["normal"] });
      deps.assertMutationAllowed(signal);
      tab = await deps.tabsApi.create({
        url: policyResult.url.href,
        windowId: win.id,
        active,
      });
    } catch (err) {
      if (err instanceof PolicyError || signal.aborted || isAbortError(err)) {
        throw err;
      }
      deps.assertMutationAllowed(signal);
      const createdWin = await deps.windowsApi.create({
        url: policyResult.url.href,
        focused: active,
      });
      const firstTab = createdWin?.tabs?.[0];
      if (!firstTab) {
        throw new PolicyError(
          makeProtocolError("INTERNAL_ERROR", "Failed to create browser window.", "unknown", false),
        );
      }
      tab = firstTab;
    }
  } else {
    deps.assertMutationAllowed(signal);
    tab = await deps.tabsApi.create({
      url: policyResult.url.href,
      active,
    });
  }

  if (typeof tab.id !== "number") {
    throw new PolicyError(
      makeProtocolError("INTERNAL_ERROR", "Created tab has no valid tabId.", "unknown", false),
    );
  }
  const createdTabId = tab.id;

  throwIfPostTabCreateBlocked(deps.isEffectivelyPaused, createdTabId, signal);
  const groupId = await groupTabIntoAgy(deps, tab, createdTabId, signal);
  if (groupId !== null) {
    tab = { ...tab, groupId };
  }

  // Re-check abort & pause before creating a lease so a cancelled/stopped/disconnected
  // call cannot strand a lease on a dead connection (outcome is unknown since tab exists).
  throwIfPostTabCreateBlocked(deps.isEffectivelyPaused, createdTabId, signal);

  let leaseInfo: SessionLeaseInfo | null = null;
  let leaseRecord: LeaseRecord | undefined;

  if (params.claim !== false) {
    const out = await withTabLock(deps.tabClaimLocks, createdTabId, async () => {
      throwIfPostTabCreateBlocked(deps.isEffectivelyPaused, createdTabId, signal);
      try {
        await deps.tabsApi!.get(createdTabId);
      } catch {
        throw new PolicyError(
          makeProtocolError(
            "TAB_NOT_FOUND",
            `Created tab ${createdTabId} was closed before lease creation.`,
            "unknown",
            false,
            { tabId: createdTabId },
          ),
        );
      }
      throwIfPostTabCreateBlocked(deps.isEffectivelyPaused, createdTabId, signal);

      const connectionId = env.connectionId!;
      const identity = deps.getIdentity();
      const sessionHandle: SessionHandle = env.session ?? `sess_${deps.randomHex(16)}`;
      const rec = await deps.policy.createLease({
        session: sessionHandle,
        ownerConnectionId: connectionId,
        clientSessionId: env.clientSessionId,
        tabId: createdTabId,
        attachmentGeneration: deps.debuggerTransport.getAttachmentGeneration(createdTabId),
      });

      // Re-check pause/abort/deadline after persisting the lease; roll back if
      // the request tripped while storage.session was writing.
      try {
        throwIfPostTabCreateBlocked(deps.isEffectivelyPaused, createdTabId, signal);
      } catch (err) {
        await deps.policy.releaseTabLease(
          createdTabId,
          rec.session,
          "post_create_blocked",
          rec.leaseGeneration,
        );
        throw err;
      }

      const info: SessionLeaseInfo = {
        attachmentGeneration: rec.attachmentGeneration ?? null,
        browserSessionId: identity.browserSessionId,
        documentGeneration: rec.documentGeneration,
        leaseGeneration: rec.leaseGeneration,
        profileId: identity.profileId,
        resumeCredential: rec.resumeCredential,
        sessionHandle: rec.session,
        tabId: rec.tabId,
      };
      return { rec, info };
    });
    leaseRecord = out.rec;
    leaseInfo = out.info;
    deps.onLeaseChanged?.(createdTabId, leaseRecord, "opened");
    deps.onTabClaimed?.(createdTabId, policyResult.url.href);
  }

  return {
    tab: buildTabSummary(tab, deps.buildRuntimeState(createdTabId), leaseRecord, deps.redactor),
    lease: leaseInfo,
  };
}

export async function handleTabClaim(
  deps: TabHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: TabClaimInput,
  signal: AbortSignal,
): Promise<TabClaimOutput> {
  return withTabLock(deps.tabClaimLocks, params.tabId, async () => {
    deps.assertMutationAllowed(signal);

    const connectionId = env.connectionId;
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

    if (!deps.tabsApi) {
      throw new PolicyError(
        makeProtocolError(
          "INTERNAL_ERROR",
          "chrome.tabs API is unavailable.",
          "not_started",
          false,
        ),
      );
    }

    let tab: chrome.tabs.Tab;
    try {
      tab = await deps.tabsApi.get(params.tabId);
    } catch {
      throw new PolicyError(
        makeProtocolError(
          "TAB_NOT_FOUND",
          `Tab ${params.tabId} was not found.`,
          "not_started",
          false,
        ),
      );
    }

    deps.assertMutationAllowed(signal);

    // Validate BOTH tab.url and tab.pendingUrl fail-closed before claiming.
    const urlCheck = validateTabUrls(deps.policy, tab, true);
    if (!urlCheck.ok) {
      throw new PolicyError(urlCheck.error);
    }

    const existing = deps.policy.getLeaseForTab(params.tabId);
    const identity = deps.getIdentity();
    const sessionHandle: SessionHandle = env.session ?? `sess_${deps.randomHex(16)}`;
    let leaseRecord: LeaseRecord;
    let displacedLeaseGeneration: string | undefined;

    if (existing) {
      const isExpired =
        existing.graceExpiresAtMs !== undefined && deps.now() > existing.graceExpiresAtMs;
      if (isExpired && env.approvalContinuation) {
        throw new PolicyError(
          makeProtocolError(
            "APPROVAL_INVALIDATED",
            "Approval continuation is no longer valid for an expired lease.",
            "not_started",
            false,
          ),
        );
      }
      if (!isExpired && params.takeover !== true) {
        throw new PolicyError(
          makeProtocolError(
            "TAB_LEASE_CONFLICT",
            `Tab ${params.tabId} is already controlled by another session.`,
            "not_started",
            false,
          ),
        );
      }

      if (!isExpired && params.takeover === true && deps.isTabBlocked?.(params.tabId)) {
        throw new PolicyError(
          makeProtocolError(
            "PAUSED_BY_USER",
            `Tab ${params.tabId} is waiting for human control; takeover rejected.`,
            "not_started",
            false,
          ),
        );
      }

      deps.assertMutationAllowed(signal);

      // Context 2: lease takeover approval gate inside withTabLock.
      const gate = !isExpired && params.takeover === true ? deps.getM4GateForEnv?.(env) : undefined;
      if (gate) {
        const tabOrigin = originFromParsedUrl(urlCheck.url);
        const tabUrl = deps.redactor
          ? deps.redactor.redactUrl(getDisplayTabUrl(tab))
          : getDisplayTabUrl(tab);
        const normalizedParamsHash = await computeNormalizedParamsHash("browser_tab_claim", params);
        const gateRes = await gate.checkOrConsume({
          context: "lease_takeover_or_close",
          tabId: params.tabId,
          commandName: "browser_tab_claim",
          origin: getDisplayTabUrl(tab),
          targetOrigins: [tabOrigin],
          normalizedParamsHash,
          resolvedTargets: [],
          leaseGeneration: existing.leaseGeneration,
          attachmentGeneration: deps.debuggerTransport.getAttachmentGeneration(params.tabId) ?? null,
          topDocumentGeneration: deps.policy.getDocumentGeneration(params.tabId),
          targetFrameDocumentGeneration: deps.policy.getDocumentGeneration(params.tabId),
          authorityRevision: deps.getTabAuthorityRevision?.(params.tabId) ?? 0,
          takeover: true,
          humanDetails: {
            commandName: "browser_tab_claim",
            context: "lease_takeover_or_close",
            tabId: params.tabId,
            origin: tabOrigin,
            targetOrigins: [tabOrigin],
            summary: `Take over control of tab ${params.tabId} (${tabUrl})`,
            actionDescription: `Displace existing session lease and claim tab ${params.tabId}`,
          },
          redactedSummary: `Take over control of tab ${params.tabId} (${tabUrl})`,
        });
        if (!gateRes.ok) {
          throw new PolicyError(gateRes.error);
        }
        deps.assertMutationAllowed(signal);
        if (deps.isTabBlocked?.(params.tabId)) {
          throw new PolicyError(
            makeProtocolError(
              "PAUSED_BY_USER",
              `Tab ${params.tabId} entered human control during takeover approval.`,
              "not_started",
              false,
            ),
          );
        }
        const rechecked = deps.policy.getLeaseForTab(params.tabId);
        if (!rechecked || rechecked.leaseGeneration !== existing.leaseGeneration) {
          throw new PolicyError(
            makeProtocolError(
              "TAB_LEASE_CONFLICT",
              `Control lease for tab ${params.tabId} changed during approval.`,
              "not_started",
              true,
            ),
          );
        }
      }

      // Two-step logical rotation preserving physical attachment, active dialog, and drain.
      const reservation = deps.attachmentCoordinator
        ? await deps.attachmentCoordinator.reserveLogicalGeneration(params.tabId)
        : undefined;

      // Recheck handoff barrier, pause/abort, and lease generation immediately before swap.
      if (deps.isTabBlocked?.(params.tabId)) {
        if (reservation && deps.attachmentCoordinator) {
          deps.attachmentCoordinator.abortReservedGeneration(reservation);
        }
        throw new PolicyError(
          makeProtocolError(
            "PAUSED_BY_USER",
            `Tab ${params.tabId} entered human control during takeover reservation.`,
            "not_started",
            false,
          ),
        );
      }
      try {
        deps.assertMutationAllowed(signal);
      } catch (err) {
        if (reservation && deps.attachmentCoordinator) {
          deps.attachmentCoordinator.abortReservedGeneration(reservation);
        }
        throw err;
      }
      const preSwapLease = deps.policy.getLeaseForTab(params.tabId);
      if (!preSwapLease || preSwapLease.leaseGeneration !== existing.leaseGeneration) {
        if (reservation && deps.attachmentCoordinator) {
          deps.attachmentCoordinator.abortReservedGeneration(reservation);
        }
        throw new PolicyError(
          makeProtocolError(
            "TAB_LEASE_CONFLICT",
            `Control lease for tab ${params.tabId} changed during takeover reservation.`,
            "not_started",
            true,
          ),
        );
      }

      // Atomically swap lease in memory and persist; rolls back if persist() rejects.
      let swapped;
      try {
        swapped = await deps.policy.swapLeaseForTakeover({
          session: sessionHandle,
          ownerConnectionId: connectionId,
          clientSessionId: env.clientSessionId,
          tabId: params.tabId,
          expectedLeaseGeneration: existing.leaseGeneration,
          attachmentGeneration: reservation?.nextGeneration,
        });
      } catch (err) {
        if (reservation && deps.attachmentCoordinator) {
          deps.attachmentCoordinator.abortReservedGeneration(reservation);
        }
        throw err;
      }
      leaseRecord = swapped.lease;
      displacedLeaseGeneration = swapped.displaced?.leaseGeneration ?? existing.leaseGeneration;

      let swapFinalized = false;
      try {
        if (reservation && deps.attachmentCoordinator) {
          const committed = deps.attachmentCoordinator.commitLogicalGeneration(reservation);
          if (!committed) {
            // Physical detach raced during swap; clear uncommitted attachmentGeneration on new lease.
            await deps.policy.updateAttachmentGenerationIfMatches(
              params.tabId,
              reservation.nextGeneration,
              undefined,
            );
            leaseRecord = { ...leaseRecord, attachmentGeneration: undefined };
          }
        } else if (!deps.attachmentCoordinator) {
          // Legacy fallback when no AttachmentCoordinator is wired.
          const liveAttGen = deps.debuggerTransport.getAttachmentGeneration(params.tabId);
          if (liveAttGen !== undefined) {
            const nextNum = (() => {
              try {
                return (BigInt(liveAttGen) + 1n).toString(10);
              } catch {
                return liveAttGen;
              }
            })();
            if (nextNum !== liveAttGen) {
              deps.targetResolver?.rotateLogicalGeneration?.(params.tabId, nextNum);
            }
          }
        }

        // Immediately abort any in-flight requests owned by the displaced session.
        if (swapped.displaced) {
          deps.abortSessionRequests?.(
            swapped.displaced.clientSessionId,
            swapped.displaced.session,
            isExpired ? "grace_expired" : "takeover",
          );
        }

        if (swapped.displaced && !swapped.displacedExpired) {
          deps.onSessionDisplaced?.(swapped.displaced, "takeover");
        }

        throwIfPostTabCreateBlocked(
          deps.isEffectivelyPaused,
          params.tabId,
          signal,
          "tab takeover",
        );
        swapFinalized = true;
      } catch (err) {
        if (!swapFinalized) {
          try {
            await deps.policy.releaseTabLease(
              params.tabId,
              leaseRecord.session,
              "post_takeover_blocked",
              leaseRecord.leaseGeneration,
            );
            const remainingLease = deps.policy.getLeaseForTab(params.tabId) ?? null;
            if (!remainingLease) {
              deps.targetResolver?.onTabDetached(params.tabId);
              if (deps.attachmentCoordinator) {
                await deps.attachmentCoordinator.detachTab(params.tabId, "post_takeover_blocked", {
                  expectedLogicalGeneration: leaseRecord.attachmentGeneration,
                  origin: "programmatic",
                });
              } else {
                const liveAttGen = deps.debuggerTransport.getAttachmentGeneration(params.tabId);
                if (liveAttGen !== undefined) {
                  await deps.debuggerTransport.detach(params.tabId, liveAttGen);
                } else {
                  await deps.debuggerTransport.detach(params.tabId);
                }
              }
            }
          } finally {
            const remainingLease = deps.policy.getLeaseForTab(params.tabId) ?? null;
            deps.onLeaseChanged?.(
              params.tabId,
              remainingLease,
              "post_takeover_blocked",
              displacedLeaseGeneration,
            );
            if (!remainingLease) {
              deps.onTabReleased?.(params.tabId, false);
            }
          }
        }
        throw err;
      }
    } else {
      if (env.approvalContinuation) {
        throw new PolicyError(
          makeProtocolError(
            "APPROVAL_INVALIDATED",
            "Approval continuation is no longer valid because no lease exists for this tab.",
            "not_started",
            false,
          ),
        );
      }
      deps.assertMutationAllowed(signal);
      leaseRecord = await deps.policy.createLease({
        session: sessionHandle,
        ownerConnectionId: connectionId,
        clientSessionId: env.clientSessionId,
        tabId: params.tabId,
        attachmentGeneration: deps.debuggerTransport.getAttachmentGeneration(params.tabId),
      });

      try {
        throwIfPostTabCreateBlocked(
          deps.isEffectivelyPaused,
          params.tabId,
          signal,
          "tab claim",
        );
      } catch (err) {
        await deps.policy.releaseTabLease(params.tabId, leaseRecord.session, "post_claim_blocked");
        throw err;
      }
    }

    const leaseInfo: SessionLeaseInfo = {
      attachmentGeneration: leaseRecord.attachmentGeneration ?? null,
      browserSessionId: identity.browserSessionId,
      documentGeneration: leaseRecord.documentGeneration,
      leaseGeneration: leaseRecord.leaseGeneration,
      profileId: identity.profileId,
      resumeCredential: leaseRecord.resumeCredential,
      sessionHandle: leaseRecord.session,
      tabId: leaseRecord.tabId,
    };

    deps.onLeaseChanged?.(
      params.tabId,
      leaseRecord,
      existing ? "takeover" : "claimed",
      displacedLeaseGeneration,
    );
    deps.onTabClaimed?.(params.tabId, getDisplayTabUrl(tab));

    return {
      tab: buildTabSummary(tab, deps.buildRuntimeState(params.tabId), leaseRecord, deps.redactor),
      lease: leaseInfo,
    };
  });
}

export async function handleTabRelease(
  deps: TabHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: TabReleaseInput,
  signal: AbortSignal,
): Promise<TabReleaseOutput> {
  return withTabLock(deps.tabClaimLocks, params.tabId, async () => {
    if (signal.aborted) {
      throw signal.reason ?? createAbortError();
    }
    const closeTab = params.closeTab === true;
    if (closeTab) {
      deps.assertMutationAllowed(signal);
      if (deps.isTabBlocked?.(params.tabId)) {
        throw new PolicyError(
          makeProtocolError(
            "PAUSED_BY_USER",
            `Tab ${params.tabId} is waiting for human control; closeTab rejected.`,
            "not_started",
            false,
          ),
        );
      }
    }

    const lease = deps.assertOwnership(params.tabId, env);

    // Context 2: closeTab approval gate inside withTabLock (before releasing lease).
    if (closeTab) {
      const gate = deps.getM4GateForEnv?.(env);
      if (gate) {
        let displayUrl = "about:blank";
        if (deps.tabsApi) {
          try {
            const tab = await deps.tabsApi.get(params.tabId);
            displayUrl = getDisplayTabUrl(tab, "about:blank");
          } catch {
            // Fall back to about:blank when tab metadata is unavailable.
          }
        }
        let origin: string;
        try {
          const parsed = new URL(displayUrl);
          origin = originFromParsedUrl(parsed);
        } catch {
          origin = "about:blank";
        }
        const redactedUrl = deps.redactor ? deps.redactor.redactUrl(displayUrl) : displayUrl;
        const normalizedParamsHash = await computeNormalizedParamsHash("browser_tab_release", params);
        const gateRes = await gate.checkOrConsume({
          context: "lease_takeover_or_close",
          tabId: params.tabId,
          commandName: "browser_tab_release",
          origin: displayUrl,
          targetOrigins: [origin],
          normalizedParamsHash,
          resolvedTargets: [],
          leaseGeneration: lease.leaseGeneration,
          attachmentGeneration: deps.debuggerTransport.getAttachmentGeneration(params.tabId) ?? null,
          topDocumentGeneration: deps.policy.getDocumentGeneration(params.tabId),
          targetFrameDocumentGeneration: deps.policy.getDocumentGeneration(params.tabId),
          authorityRevision: deps.getTabAuthorityRevision?.(params.tabId) ?? 0,
          closeTab: true,
          humanDetails: {
            commandName: "browser_tab_release",
            context: "lease_takeover_or_close",
            tabId: params.tabId,
            origin,
            targetOrigins: [origin],
            summary: `Close tab ${params.tabId} (${redactedUrl})`,
            actionDescription: `Release lease and close tab ${params.tabId}`,
          },
          redactedSummary: `Close tab ${params.tabId} (${redactedUrl})`,
        });
        if (!gateRes.ok) {
          throw new PolicyError(gateRes.error);
        }
        if (signal.aborted) {
          throw signal.reason ?? createAbortError();
        }
        deps.assertMutationAllowed(signal);
        if (deps.isTabBlocked?.(params.tabId)) {
          throw new PolicyError(
            makeProtocolError(
              "PAUSED_BY_USER",
              `Tab ${params.tabId} entered human control during closeTab approval.`,
              "not_started",
              false,
            ),
          );
        }
        if (!deps.policy.isLeaseCurrent(deps.policy.makeOwnershipToken(lease))) {
          throw new PolicyError(
            makeProtocolError(
              "TAB_LEASE_CONFLICT",
              `Control lease for tab ${params.tabId} changed during approval.`,
              "not_started",
              true,
            ),
          );
        }
      }
    }

    const released = await deps.policy.releaseTabLease(
      params.tabId,
      lease.session,
      "released",
      lease.leaseGeneration,
    );

    // Abort any other in-flight requests owned by this session on this tab before detaching.
    deps.abortSessionRequests?.(lease.clientSessionId, lease.session, "released", {
      tabId: params.tabId,
      excludeRequestId: env.id,
    });

    // Only clear/detach if no replacement owner has already claimed this tab.
    if (!deps.policy.getLeaseForTab(params.tabId)) {
      deps.targetResolver?.onTabDetached(params.tabId);
      const liveAttGen = deps.debuggerTransport.getAttachmentGeneration(params.tabId);
      if (deps.attachmentCoordinator) {
        await deps.attachmentCoordinator.detachTab(params.tabId, "released", {
          expectedLogicalGeneration: liveAttGen,
          origin: "programmatic",
        });
      } else if (liveAttGen !== undefined) {
        await deps.debuggerTransport.detach(params.tabId, liveAttGen);
      } else {
        await deps.debuggerTransport.detach(params.tabId);
      }
    }

    let closed = false;
    if (closeTab && deps.tabsApi && typeof deps.tabsApi.remove === "function") {
      // Re-check abort, pause, and that no new owner claimed the tab before closing.
      // Because lease release/detach already happened, post-release pause/abort is outcome: "unknown".
      if (signal.aborted) {
        const message =
          signal.reason instanceof Error
            ? signal.reason.message
            : "Request cancelled after tab release.";
        const isTimeout = message.toLowerCase().includes("deadline");
        throw new PolicyError(
          makeProtocolError(
            isTimeout ? "TIMEOUT" : "CANCELLED",
            message,
            "unknown",
            false,
            { tabId: params.tabId },
          ),
        );
      }
      if (deps.isEffectivelyPaused()) {
        throw new PolicyError(
          makeProtocolError(
            "PAUSED_BY_USER",
            "Browser control was paused after tab release.",
            "unknown",
            false,
            { tabId: params.tabId },
          ),
        );
      }
      const currentLease = deps.policy.getLeaseForTab(params.tabId);
      if (!currentLease) {
        try {
          await deps.tabsApi.remove(params.tabId);
          closed = true;
        } catch {
          closed = false;
        }
      }
    }

    deps.onLeaseChanged?.(
      params.tabId,
      null,
      closed ? "tab_closed" : "released",
      released?.leaseGeneration ?? lease.leaseGeneration,
    );
    deps.onTabReleased?.(params.tabId, closed);

    return {
      tabId: params.tabId,
      released: released !== undefined,
      closed,
    };
  });
}
