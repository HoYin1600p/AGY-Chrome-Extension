import type {
  Envelope,
  SessionHandle,
  TabClaimInput,
  TabClaimOutput,
} from "../shared/generated/protocol.js";
import type { ReservedLogicalGeneration } from "./m3-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import { computeNormalizedParamsHash } from "./policy-engine.js";
import {
  assertTabNotBlocked,
  buildSessionLeaseInfo,
  buildTabSummary,
  detachTabFromTransport,
  getDisplayTabUrl,
  originFromParsedUrl,
  requireConnectionId,
  requireTabsApi,
  throwIfPostTabCreateBlocked,
  validateTabUrls,
  withTabLock,
} from "./tab-handlers-helpers.js";
import type { TabHandlerDeps } from "./tab-handlers-types.js";

async function runTakeoverGate(
  deps: TabHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: TabClaimInput,
  tab: chrome.tabs.Tab,
  parsedUrl: URL,
  existing: LeaseRecord,
  signal: AbortSignal,
): Promise<void> {
  const gate = deps.getM4GateForEnv?.(env);
  if (!gate) return;
  const tabOrigin = originFromParsedUrl(parsedUrl);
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
  assertTabNotBlocked(
    deps,
    params.tabId,
    `Tab ${params.tabId} entered human control during takeover approval.`,
  );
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

function abortReservationIfPresent(
  deps: TabHandlerDeps,
  reservation: ReservedLogicalGeneration | undefined,
): void {
  if (reservation && deps.attachmentCoordinator) {
    deps.attachmentCoordinator.abortReservedGeneration(reservation);
  }
}

function rotateLegacyAttachmentGeneration(deps: TabHandlerDeps, tabId: number): void {
  const liveAttGen = deps.debuggerTransport.getAttachmentGeneration(tabId);
  if (liveAttGen === undefined) return;
  let nextNum: string;
  try {
    nextNum = (BigInt(liveAttGen) + 1n).toString(10);
  } catch {
    nextNum = liveAttGen;
  }
  if (nextNum !== liveAttGen) {
    deps.targetResolver?.rotateLogicalGeneration?.(tabId, nextNum);
  }
}

async function rollbackPostTakeover(
  deps: TabHandlerDeps,
  tabId: number,
  leaseRecord: LeaseRecord,
  displacedLeaseGeneration: string,
): Promise<void> {
  try {
    await deps.policy.releaseTabLease(
      tabId,
      leaseRecord.session,
      "post_takeover_blocked",
      leaseRecord.leaseGeneration,
    );
    const remainingLease = deps.policy.getLeaseForTab(tabId) ?? null;
    if (!remainingLease) {
      await detachTabFromTransport(
        deps,
        tabId,
        "post_takeover_blocked",
        leaseRecord.attachmentGeneration,
      );
    }
  } finally {
    const remainingLease = deps.policy.getLeaseForTab(tabId) ?? null;
    deps.onLeaseChanged?.(
      tabId,
      remainingLease,
      "post_takeover_blocked",
      displacedLeaseGeneration,
    );
    if (!remainingLease) {
      deps.onTabReleased?.(tabId, false);
    }
  }
}

function validateExistingLeaseForTakeover(
  deps: TabHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: TabClaimInput,
  existing: LeaseRecord,
): boolean {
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
  if (!isExpired && params.takeover === true) {
    assertTabNotBlocked(
      deps,
      params.tabId,
      `Tab ${params.tabId} is waiting for human control; takeover rejected.`,
    );
  }
  return isExpired;
}

interface TakeOverLeaseOptions {
  readonly deps: TabHandlerDeps;
  readonly env: Extract<Envelope, { kind: "request" }>;
  readonly params: TabClaimInput;
  readonly tab: chrome.tabs.Tab;
  readonly parsedUrl: URL;
  readonly existing: LeaseRecord;
  readonly sessionHandle: SessionHandle;
  readonly connectionId: string;
  readonly signal: AbortSignal;
}

async function takeOverExistingLease(
  options: TakeOverLeaseOptions,
): Promise<{ leaseRecord: LeaseRecord; displacedLeaseGeneration: string }> {
  const { deps, env, params, tab, parsedUrl, existing, sessionHandle, connectionId, signal } =
    options;
  const isExpired = validateExistingLeaseForTakeover(deps, env, params, existing);

  deps.assertMutationAllowed(signal);

  // Context 2: lease takeover approval gate inside withTabLock.
  if (!isExpired && params.takeover === true) {
    await runTakeoverGate(deps, env, params, tab, parsedUrl, existing, signal);
  }

  // Two-step logical rotation preserving physical attachment, active dialog, and drain.
  const reservation = deps.attachmentCoordinator
    ? await deps.attachmentCoordinator.reserveLogicalGeneration(params.tabId)
    : undefined;

  let swapped;
  try {
    assertTabNotBlocked(
      deps,
      params.tabId,
      `Tab ${params.tabId} entered human control during takeover reservation.`,
    );
    deps.assertMutationAllowed(signal);
    const preSwapLease = deps.policy.getLeaseForTab(params.tabId);
    if (!preSwapLease || preSwapLease.leaseGeneration !== existing.leaseGeneration) {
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
    swapped = await deps.policy.swapLeaseForTakeover({
      session: sessionHandle,
      ownerConnectionId: connectionId,
      clientSessionId: env.clientSessionId,
      tabId: params.tabId,
      expectedLeaseGeneration: existing.leaseGeneration,
      attachmentGeneration: reservation?.nextGeneration,
    });
  } catch (err) {
    abortReservationIfPresent(deps, reservation);
    throw err;
  }

  let leaseRecord = swapped.lease;
  const displacedLeaseGeneration = swapped.displaced?.leaseGeneration ?? existing.leaseGeneration;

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
      rotateLegacyAttachmentGeneration(deps, params.tabId);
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

    throwIfPostTabCreateBlocked(deps.isEffectivelyPaused, params.tabId, signal, "tab takeover");
  } catch (err) {
    await rollbackPostTakeover(deps, params.tabId, leaseRecord, displacedLeaseGeneration);
    throw err;
  }

  return { leaseRecord, displacedLeaseGeneration };
}

async function claimUnownedTab(
  deps: TabHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  tabId: number,
  sessionHandle: SessionHandle,
  connectionId: string,
  signal: AbortSignal,
): Promise<LeaseRecord> {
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
  const leaseRecord = await deps.policy.createLease({
    session: sessionHandle,
    ownerConnectionId: connectionId,
    clientSessionId: env.clientSessionId,
    tabId,
    attachmentGeneration: deps.debuggerTransport.getAttachmentGeneration(tabId),
  });

  try {
    throwIfPostTabCreateBlocked(deps.isEffectivelyPaused, tabId, signal, "tab claim");
  } catch (err) {
    await deps.policy.releaseTabLease(tabId, leaseRecord.session, "post_claim_blocked");
    throw err;
  }
  return leaseRecord;
}

export async function handleTabClaim(
  deps: TabHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: TabClaimInput,
  signal: AbortSignal,
): Promise<TabClaimOutput> {
  return withTabLock(deps.tabClaimLocks, params.tabId, async () => {
    deps.assertMutationAllowed(signal);
    const connectionId = requireConnectionId(env.connectionId);
    const tabsApi = requireTabsApi(deps.tabsApi);

    let tab: chrome.tabs.Tab;
    try {
      tab = await tabsApi.get(params.tabId);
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
      const takenOver = await takeOverExistingLease({
        deps,
        env,
        params,
        tab,
        parsedUrl: urlCheck.url,
        existing,
        sessionHandle,
        connectionId,
        signal,
      });
      leaseRecord = takenOver.leaseRecord;
      displacedLeaseGeneration = takenOver.displacedLeaseGeneration;
    } else {
      leaseRecord = await claimUnownedTab(
        deps,
        env,
        params.tabId,
        sessionHandle,
        connectionId,
        signal,
      );
    }

    deps.onLeaseChanged?.(
      params.tabId,
      leaseRecord,
      existing ? "takeover" : "claimed",
      displacedLeaseGeneration,
    );
    deps.onTabClaimed?.(params.tabId, getDisplayTabUrl(tab));

    return {
      tab: buildTabSummary(tab, deps.buildRuntimeState(params.tabId), leaseRecord, deps.redactor),
      lease: buildSessionLeaseInfo(identity, leaseRecord),
    };
  });
}
