import type {
  Envelope,
  TabReleaseInput,
  TabReleaseOutput,
} from "../shared/generated/protocol.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import { computeNormalizedParamsHash } from "./policy-engine.js";
import {
  assertTabNotBlocked,
  createAbortError,
  detachTabFromTransport,
  getDisplayTabUrl,
  originFromParsedUrl,
  throwIfPostActionBlocked,
  withTabLock,
} from "./tab-handlers-helpers.js";
import type { TabHandlerDeps } from "./tab-handlers-types.js";

async function resolveCloseTabDisplayUrl(deps: TabHandlerDeps, tabId: number): Promise<string> {
  if (!deps.tabsApi) return "about:blank";
  try {
    const tab = await deps.tabsApi.get(tabId);
    return getDisplayTabUrl(tab, "about:blank");
  } catch {
    return "about:blank";
  }
}

function parseOriginOrBlank(displayUrl: string): string {
  try {
    return originFromParsedUrl(new URL(displayUrl));
  } catch {
    return "about:blank";
  }
}

async function runCloseTabGate(
  deps: TabHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: TabReleaseInput,
  lease: LeaseRecord,
  signal: AbortSignal,
): Promise<void> {
  const gate = deps.getM4GateForEnv?.(env);
  if (!gate) return;
  const displayUrl = await resolveCloseTabDisplayUrl(deps, params.tabId);
  const origin = parseOriginOrBlank(displayUrl);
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
  assertTabNotBlocked(
    deps,
    params.tabId,
    `Tab ${params.tabId} entered human control during closeTab approval.`,
  );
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

async function closeTabAfterRelease(
  deps: TabHandlerDeps,
  tabId: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (!deps.tabsApi || typeof deps.tabsApi.remove !== "function") {
    return false;
  }
  // Re-check abort, pause, and that no new owner claimed the tab before closing.
  // Because lease release/detach already happened, post-release pause/abort is outcome: "unknown".
  throwIfPostActionBlocked(deps.isEffectivelyPaused, tabId, signal, "tab release", true);
  if (deps.policy.getLeaseForTab(tabId)) {
    return false;
  }
  try {
    await deps.tabsApi.remove(tabId);
    return true;
  } catch {
    return false;
  }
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
      assertTabNotBlocked(
        deps,
        params.tabId,
        `Tab ${params.tabId} is waiting for human control; closeTab rejected.`,
      );
    }

    const lease = deps.assertOwnership(params.tabId, env);

    // Context 2: closeTab approval gate inside withTabLock (before releasing lease).
    if (closeTab) {
      await runCloseTabGate(deps, env, params, lease, signal);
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
      const liveAttGen = deps.debuggerTransport.getAttachmentGeneration(params.tabId);
      await detachTabFromTransport(deps, params.tabId, "released", liveAttGen);
    }

    const closed = closeTab ? await closeTabAfterRelease(deps, params.tabId, signal) : false;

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
