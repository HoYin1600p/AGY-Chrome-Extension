import type {
  Envelope,
  SessionHandle,
  SessionLeaseInfo,
  TabListInput,
  TabListOutput,
  TabOpenInput,
  TabOpenOutput,
  TabSummary,
} from "../shared/generated/protocol.js";
import { UNBOUND_TAB_ID } from "./m4-constants.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import { computeNormalizedParamsHash } from "./policy-engine.js";
import {
  buildSessionLeaseInfo,
  buildTabSummary,
  groupTabIntoAgy,
  isAbortError,
  originFromParsedUrl,
  requireConnectionId,
  requireTabsApi,
  throwIfPostTabCreateBlocked,
  withTabLock,
} from "./tab-handlers-helpers.js";
import type { TabHandlerDeps } from "./tab-handlers-types.js";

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

async function runUnboundTabOpenGate(
  deps: TabHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: TabOpenInput,
  parsedUrl: URL,
  signal: AbortSignal,
): Promise<void> {
  const gate = deps.getM4GateForEnv?.(env);
  if (!gate) return;
  const openOrigin = originFromParsedUrl(parsedUrl);
  const redactedTarget = deps.redactor
    ? deps.redactor.redactUrl(parsedUrl.href)
    : parsedUrl.href;
  const normalizedParamsHash = await computeNormalizedParamsHash("browser_tab_open", params);
  const gateRes = await gate.checkOrConsume({
    context: "unbound_tab_open",
    tabId: UNBOUND_TAB_ID,
    commandName: "browser_tab_open",
    origin: parsedUrl.href,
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

async function createNewTabForOpen(
  deps: TabHandlerDeps,
  tabsApi: NonNullable<TabHandlerDeps["tabsApi"]>,
  params: TabOpenInput,
  url: string,
  signal: AbortSignal,
): Promise<chrome.tabs.Tab> {
  const active = params.active ?? false;
  if (typeof params.windowId === "number") {
    deps.assertMutationAllowed(signal);
    return tabsApi.create({ url, windowId: params.windowId, active });
  }
  if (!deps.windowsApi?.getLastFocused) {
    deps.assertMutationAllowed(signal);
    return tabsApi.create({ url, active });
  }
  try {
    const win = await deps.windowsApi.getLastFocused({ windowTypes: ["normal"] });
    deps.assertMutationAllowed(signal);
    return tabsApi.create({ url, windowId: win.id, active });
  } catch (err) {
    if (err instanceof PolicyError || signal.aborted || isAbortError(err)) {
      throw err;
    }
    deps.assertMutationAllowed(signal);
    const createdWin = await deps.windowsApi.create({ url, focused: active });
    const firstTab = createdWin?.tabs?.[0];
    if (!firstTab) {
      throw new PolicyError(
        makeProtocolError("INTERNAL_ERROR", "Failed to create browser window.", "unknown", false),
      );
    }
    return firstTab;
  }
}

async function claimOpenedTab(
  deps: TabHandlerDeps,
  tabsApi: NonNullable<TabHandlerDeps["tabsApi"]>,
  env: Extract<Envelope, { kind: "request" }>,
  createdTabId: number,
  signal: AbortSignal,
): Promise<{ rec: LeaseRecord; info: SessionLeaseInfo }> {
  return withTabLock(deps.tabClaimLocks, createdTabId, async () => {
    throwIfPostTabCreateBlocked(deps.isEffectivelyPaused, createdTabId, signal);
    try {
      await tabsApi.get(createdTabId);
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

    return { rec, info: buildSessionLeaseInfo(identity, rec) };
  });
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

  if (params.claim !== false) {
    requireConnectionId(env.connectionId);
  }

  // Context 1: unbound browser_tab_open approval gate (strict mode for non-about:blank).
  await runUnboundTabOpenGate(deps, env, params, policyResult.url, signal);

  const tabsApi = requireTabsApi(deps.tabsApi);
  let tab = await createNewTabForOpen(deps, tabsApi, params, policyResult.url.href, signal);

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
    const out = await claimOpenedTab(deps, tabsApi, env, createdTabId, signal);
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
