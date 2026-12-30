import type {
  AttachmentGeneration,
  DocumentGeneration,
  ViewportRect,
} from "../shared/generated/protocol.js";
import { type OwnershipToken, PolicyError, makeProtocolError } from "./min-policy.js";
import {
  type CallerState,
  type ReadHandlerDeps,
  type ScreenshotGuardContext,
  isAbortError,
  raceWithSignal,
} from "./read-handlers-types.js";
import { validateTabUrls } from "./tab-handlers.js";

export function assertLeaseCurrent(deps: ReadHandlerDeps, token: OwnershipToken): void {
  if (!deps.policy.isLeaseCurrent(token)) {
    throw new PolicyError(
      makeProtocolError(
        "TAB_LEASE_CONFLICT",
        `Control lease for tab ${token.tabId} is no longer active.`,
        "not_started",
        false,
      ),
    );
  }
}

export function assertDocumentUnchanged(
  deps: ReadHandlerDeps,
  tabId: number,
  startDocGen: DocumentGeneration,
  startNavRev: number,
  expectedAttachmentGen?: AttachmentGeneration,
): void {
  if (deps.policy.getDocumentGeneration(tabId) !== startDocGen) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Tab ${tabId} navigated during operation (documentGeneration changed).`,
        "not_started",
        true,
      ),
    );
  }
  if (deps.targetResolver.getTabNavRevision(tabId) !== startNavRev) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Tab ${tabId} navigated during operation (navigation revision changed).`,
        "not_started",
        true,
      ),
    );
  }
  if (
    expectedAttachmentGen !== undefined &&
    deps.debuggerTransport.getAttachmentGeneration(tabId) !== expectedAttachmentGen
  ) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Tab ${tabId} debugger attachment changed during operation.`,
        "not_started",
        true,
      ),
    );
  }
}

export function assertNoProtectedFrames(
  deps: ReadHandlerDeps,
  tabId: number,
  expectedProtectedObsRev?: number,
  explicitlyBlockedObserved = false,
): void {
  if (explicitlyBlockedObserved || deps.targetResolver.hasExplicitlyBlockedFrames?.(tabId)) {
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        `Tab ${tabId} contains an explicitly blocked frame and cannot be captured.`,
        "not_started",
        false,
      ),
    );
  }
  if (deps.targetResolver.hasProtectedFrames(tabId)) {
    throw new PolicyError(
      makeProtocolError(
        "SCREENSHOT_UNAVAILABLE",
        `Tab ${tabId} contains a protected frame; screenshot refused.`,
        "not_started",
        false,
      ),
    );
  }
  if (
    expectedProtectedObsRev !== undefined &&
    deps.targetResolver.getProtectedObservationRevision(tabId) !== expectedProtectedObsRev
  ) {
    throw new PolicyError(
      makeProtocolError(
        "SCREENSHOT_UNAVAILABLE",
        "Tab observed a protected frame during screenshot capture.",
        "not_started",
        true,
      ),
    );
  }
}

export function assertScreenshotGuards(
  guards: ScreenshotGuardContext,
  signal: AbortSignal,
  attachmentGeneration: AttachmentGeneration,
  checkProtectedFrames = true,
): void {
  guards.deps.assertMutationAllowed(signal);
  assertLeaseCurrent(guards.deps, guards.token);
  if (checkProtectedFrames) {
    assertNoProtectedFrames(
      guards.deps,
      guards.tabId,
      guards.startProtectedObsRev,
      guards.isExplicitlyBlocked(),
    );
  }
  assertDocumentUnchanged(
    guards.deps,
    guards.tabId,
    guards.startDocGen,
    guards.startNavRev,
    attachmentGeneration,
  );
}

export async function assertTabAccessible(
  deps: ReadHandlerDeps,
  tabId: number,
  signal: AbortSignal,
): Promise<chrome.tabs.Tab> {
  if (!deps.tabsApi) {
    throw new PolicyError(
      makeProtocolError("INTERNAL_ERROR", "chrome.tabs API is unavailable.", "not_started", false),
    );
  }
  let tab: chrome.tabs.Tab;
  try {
    tab = await raceWithSignal(deps.tabsApi.get(tabId), signal);
  } catch (err) {
    if (signal.aborted || isAbortError(err)) {
      throw err;
    }
    throw new PolicyError(
      makeProtocolError("TAB_NOT_FOUND", `Tab ${tabId} was not found.`, "not_started", false),
    );
  }
  // Validate BOTH non-empty tab.url and tab.pendingUrl; fail closed if neither exists.
  const urlCheck = validateTabUrls(deps.policy, tab, true);
  if (!urlCheck.ok) {
    throw new PolicyError(urlCheck.error);
  }
  return tab;
}

export function hasActiveDialogOnTab(deps: ReadHandlerDeps, tabId: number): boolean {
  return Boolean(deps.dialogCoordinator?.hasActiveDialog(tabId));
}

export function validateClipRect(clip: ViewportRect): void {
  if (
    !Number.isFinite(clip.x) ||
    !Number.isFinite(clip.y) ||
    !Number.isFinite(clip.width) ||
    !Number.isFinite(clip.height) ||
    clip.width <= 0 ||
    clip.height <= 0
  ) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        "Screenshot clip must have finite x/y and finite positive width/height.",
        "not_started",
        false,
      ),
    );
  }
}

export function detachViaCoordinator(
  deps: ReadHandlerDeps,
  tabId: number,
  reason: string,
  expectedGen?: AttachmentGeneration,
): Promise<unknown> {
  if (deps.attachmentCoordinator) {
    return deps.attachmentCoordinator.detachTab(tabId, reason, {
      expectedLogicalGeneration: expectedGen,
      origin: "programmatic",
    });
  }
  return deps.debuggerTransport.detach(tabId, expectedGen);
}

export function isRecoveryEligibleForCaller(
  deps: ReadHandlerDeps,
  tabId: number,
  ownTokenIds: ReadonlySet<string>,
  callerDecremented: boolean,
): boolean {
  if (deps.attachmentCoordinator) {
    return deps.attachmentCoordinator.isRecoveryEligible(tabId, ownTokenIds);
  }
  const otherActive =
    (deps.activeScreenshotsByTab.get(tabId) ?? 0) - (callerDecremented ? 0 : 1);
  return otherActive <= 0;
}

export function detachAndClearTargetIfCurrent(
  deps: ReadHandlerDeps,
  tabId: number,
  ownedAttachmentGen: AttachmentGeneration,
  reason = "screenshot_timeout",
): void {
  const matchesCurrent =
    deps.debuggerTransport.getAttachmentGeneration(tabId) === ownedAttachmentGen;
  void detachViaCoordinator(deps, tabId, reason, ownedAttachmentGen).catch(() => undefined);
  if (matchesCurrent) {
    deps.targetResolver.onTabDetached(tabId, ownedAttachmentGen);
  }
}

export function incrementActiveTabCount(deps: ReadHandlerDeps, tabId: number): void {
  const activeCount = (deps.activeScreenshotsByTab.get(tabId) ?? 0) + 1;
  deps.activeScreenshotsByTab.set(tabId, activeCount);
}

export function decrementActiveTabCount(
  deps: ReadHandlerDeps,
  tabId: number,
  callerState: CallerState,
): void {
  const remaining = (deps.activeScreenshotsByTab.get(tabId) ?? 1) - 1;
  if (remaining <= 0) {
    deps.activeScreenshotsByTab.delete(tabId);
  } else {
    deps.activeScreenshotsByTab.set(tabId, remaining);
  }
  callerState.decremented = true;
}

export function makeScreenshotUnavailableError(message: string): PolicyError {
  return new PolicyError(
    makeProtocolError("SCREENSHOT_UNAVAILABLE", message, "not_started", true),
  );
}
