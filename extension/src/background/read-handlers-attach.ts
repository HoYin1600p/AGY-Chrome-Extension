import type {
  AttachmentGeneration,
  DocumentGeneration,
  Envelope,
} from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import type { AttachmentUserToken } from "./m3-ports.js";
import { type LeaseRecord, type OwnershipToken, PolicyError, makeProtocolError } from "./min-policy.js";
import {
  assertDocumentUnchanged,
  assertLeaseCurrent,
  assertTabAccessible,
  decrementActiveTabCount,
  detachViaCoordinator,
  incrementActiveTabCount,
  isRecoveryEligibleForCaller,
} from "./read-handlers-guards.js";
import {
  type CallerState,
  type ReadHandlerDeps,
  createAbortError,
  raceWithSignal,
} from "./read-handlers-types.js";

const ATTACHED_READINESS_STATES = new Set([
  "physically_attached",
  "dialog_observable",
  "fully_prepared",
]);

function checkAlreadyAttached(
  deps: ReadHandlerDeps,
  tabId: number,
): { wasAlreadyAttached: boolean; pinnedGen: AttachmentGeneration | undefined } {
  const transportGen = deps.debuggerTransport.getAttachmentGeneration(tabId);
  if (!deps.attachmentCoordinator) {
    const attached = deps.debuggerTransport.isAttached(tabId);
    return { wasAlreadyAttached: attached, pinnedGen: attached ? transportGen : undefined };
  }
  const coordReadiness = deps.attachmentCoordinator.getReadiness(tabId);
  const coordGen = deps.attachmentCoordinator.getAttachmentGeneration(tabId);
  const coordPhysId = deps.attachmentCoordinator.getPhysicalAttachId(tabId);
  const hasTransportPhysGetter = typeof deps.debuggerTransport.getPhysicalAttachId === "function";
  const transportPhysId = hasTransportPhysGetter
    ? deps.debuggerTransport.getPhysicalAttachId?.(tabId)
    : undefined;
  const wasAlreadyAttached =
    coordReadiness !== undefined &&
    ATTACHED_READINESS_STATES.has(coordReadiness) &&
    deps.debuggerTransport.isAttached(tabId) &&
    coordGen !== undefined &&
    transportGen !== undefined &&
    coordGen === transportGen &&
    (!hasTransportPhysGetter || (transportPhysId !== undefined && coordPhysId === transportPhysId));
  return {
    wasAlreadyAttached,
    pinnedGen: wasAlreadyAttached ? (coordGen ?? transportGen) : undefined,
  };
}

interface AttachAttemptContext {
  deps: ReadHandlerDeps;
  tabId: number;
  signal: AbortSignal;
  lease: LeaseRecord;
  token: OwnershipToken;
  callerState: CallerState;
  ownTokenIds: ReadonlySet<string>;
}

function shouldDetachAbandonedAttach(ctx: AttachAttemptContext): boolean {
  const { deps, tabId, token, ownTokenIds, callerState } = ctx;
  if (deps.isEffectivelyPaused() || !deps.policy.isLeaseCurrent(token)) {
    return true;
  }
  if (deps.attachmentCoordinator) {
    return (
      deps.attachmentCoordinator.countOtherUsers(tabId, ownTokenIds) === 0 &&
      deps.attachmentCoordinator.isRecoveryEligible(tabId, ownTokenIds)
    );
  }
  return isRecoveryEligibleForCaller(deps, tabId, ownTokenIds, callerState.decremented);
}

async function performAttachWithAbort(ctx: AttachAttemptContext): Promise<AttachmentGeneration> {
  const { deps, tabId, signal, lease } = ctx;
  const attachPromise = deps.attachmentCoordinator
    ? deps.attachmentCoordinator.attachOnly(tabId, lease, signal).then((res) => res.attachmentGeneration)
    : deps.debuggerTransport.attach(tabId);

  const detachIfAbandoned = (gen: AttachmentGeneration): void => {
    if (shouldDetachAbandonedAttach(ctx)) {
      void detachViaCoordinator(deps, tabId, "abandoned_attach", gen).catch(() => undefined);
    }
  };

  if (signal.aborted) {
    void attachPromise.then(detachIfAbandoned, () => undefined);
    throw signal.reason ?? createAbortError();
  }

  return new Promise<AttachmentGeneration>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      void attachPromise.then(detachIfAbandoned, () => undefined);
      reject(signal.reason ?? createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    attachPromise.then(
      (gen) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(gen);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function finalizePostAttach(
  ctx: AttachAttemptContext,
  attachmentGeneration: AttachmentGeneration,
): Promise<void> {
  const { deps, tabId, signal, token, ownTokenIds, callerState } = ctx;
  if (deps.isEffectivelyPaused()) {
    await detachViaCoordinator(deps, tabId, "paused_after_attach", attachmentGeneration);
    deps.assertNotPaused();
  } else if (!deps.policy.isLeaseCurrent(token)) {
    if (!deps.policy.getLeaseForTab(tabId)) {
      await detachViaCoordinator(deps, tabId, "lease_lost_after_attach", attachmentGeneration);
    }
    assertLeaseCurrent(deps, token);
  } else if (signal.aborted) {
    if (isRecoveryEligibleForCaller(deps, tabId, ownTokenIds, callerState.decremented)) {
      await detachViaCoordinator(deps, tabId, "aborted_after_attach", attachmentGeneration);
    }
    throw signal.reason ?? createAbortError();
  }
  if (!deps.attachmentCoordinator) {
    const persistPromise = deps.policy.updateAttachmentGeneration(tabId, attachmentGeneration);
    void persistPromise.catch(() => undefined);
    await raceWithSignal(persistPromise, signal);
  }
  if (deps.debuggerTransport.getAttachmentGeneration(tabId) !== attachmentGeneration) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        "Attachment generation changed during attach persistence.",
        "not_started",
        true,
      ),
    );
  }
}

export async function ensureAttachedForRead(
  deps: ReadHandlerDeps,
  tabId: number,
  signal: AbortSignal,
  lease: LeaseRecord,
  token: OwnershipToken,
  callerState: CallerState,
  ownTokenIds: ReadonlySet<string>,
): Promise<AttachmentGeneration | undefined> {
  const existing = checkAlreadyAttached(deps, tabId);
  let pinnedGen = existing.pinnedGen;

  if (!existing.wasAlreadyAttached) {
    if (deps.debuggerTransport.isUserDetached?.(tabId)) {
      throw new PolicyError(
        makeProtocolError(
          "DEBUGGER_DETACHED_BY_USER",
          `Debugger for tab ${tabId} was detached by the user and will not be auto-reattached.`,
          "not_started",
          false,
        ),
      );
    }
    deps.assertMutationAllowed(signal);
    assertLeaseCurrent(deps, token);
    const ctx: AttachAttemptContext = {
      deps,
      tabId,
      signal,
      lease,
      token,
      callerState,
      ownTokenIds,
    };
    const attachmentGeneration = await performAttachWithAbort(ctx);
    pinnedGen = attachmentGeneration;
    await finalizePostAttach(ctx, attachmentGeneration);
  }

  deps.assertMutationAllowed(signal);
  assertLeaseCurrent(deps, token);
  return pinnedGen;
}

export async function withReadSession<T>(
  deps: ReadHandlerDeps,
  env: Extract<Envelope, { kind: "request" }>,
  tabId: number,
  signal: AbortSignal,
  run: (
    startDocGen: DocumentGeneration,
    cdp: CdpPort | undefined,
    opSignal: AbortSignal,
  ) => Promise<T>,
): Promise<T> {
  deps.assertNotPaused();
  const lease = deps.assertOwnership(tabId, env);
  const token = deps.policy.makeOwnershipToken(lease);
  const startDocGen = deps.policy.getDocumentGeneration(tabId);
  const startNavRev = deps.targetResolver.getTabNavRevision(tabId);

  const callerState: CallerState = { decremented: false };
  const ownTokenIds = new Set<string>();
  let userToken: AttachmentUserToken | null = null;
  incrementActiveTabCount(deps, tabId);
  try {
    await assertTabAccessible(deps, tabId, signal);
    assertLeaseCurrent(deps, token);
    const attachmentGen = await ensureAttachedForRead(
      deps,
      tabId,
      signal,
      lease,
      token,
      callerState,
      ownTokenIds,
    );
    if (deps.attachmentCoordinator) {
      userToken = deps.attachmentCoordinator.registerUser(tabId, "read");
      ownTokenIds.add(userToken.id);
    }

    const result = deps.tabScheduler
      ? await deps.tabScheduler.raceWithDialogOpen(
          tabId,
          (scopedCdp, opSignal) => run(startDocGen, scopedCdp, opSignal),
          signal,
        )
      : await run(startDocGen, undefined, signal);

    deps.assertMutationAllowed(signal);
    assertLeaseCurrent(deps, token);
    assertDocumentUnchanged(deps, tabId, startDocGen, startNavRev, attachmentGen);
    return result;
  } finally {
    userToken?.release();
    decrementActiveTabCount(deps, tabId, callerState);
  }
}
