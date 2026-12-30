import type { Envelope, ScreenshotFormat } from "../shared/generated/protocol.js";
import {
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  type M1HandlersOptions,
  type M1SharedDeps,
  assertLeaseOwnership,
  assertRequestMutationAllowed,
  assertRequestNotPaused,
  buildTabRuntimeState,
  defaultRandomHex,
  getM4GateForEnvelope,
} from "./m1-handlers-shared.js";
import type { ScreenshotConcurrencyGate } from "./read-handlers.js";
import type { TabGroupsApiLike, WindowsApiLike } from "./tab-handlers.js";
import type { OverlaySuppressor } from "./target-resolver.js";

export interface M1TabHandlerExtras {
  readonly tabGroupsApi: TabGroupsApiLike | undefined;
  readonly windowsApi: WindowsApiLike | undefined;
  readonly useTabGroup: boolean;
  readonly agyGroupIdByWindow: Map<number, number>;
  readonly randomHex: (byteLength?: number) => string;
  readonly abortSessionRequests: (
    csId: string,
    sess: string,
    reason: string,
    options?: { tabId?: number; excludeRequestId?: string },
  ) => number;
  readonly onTabClaimed?: (tabId: number, url?: string) => void;
}

export interface M1ReadHandlerExtras {
  readonly activeScreenshotsByTab: Map<number, number>;
  readonly inFlightCaptureTabs: Set<number>;
  readonly screenshotGate: ScreenshotConcurrencyGate;
  readonly screenshotTimeoutMs: number;
  readonly screenshotOrphanCeilingMs: number;
  readonly getScreenshotDefaults?: () => {
    format?: ScreenshotFormat;
    maxDimension?: number;
  };
  readonly overlaySuppressor?: OverlaySuppressor;
}

export function resolveM1HandlerDefaults(options: M1HandlersOptions) {
  const screenshotTimeoutMs = options.screenshotTimeoutMs ?? DEFAULT_SCREENSHOT_TIMEOUT_MS;
  return {
    tabsApi: options.tabsApi ?? globalThis.chrome?.tabs,
    tabGroupsApi: options.tabGroupsApi ?? globalThis.chrome?.tabGroups,
    windowsApi: options.windowsApi ?? globalThis.chrome?.windows,
    webNavigationApi: options.webNavigationApi ?? globalThis.chrome?.webNavigation,
    getHostGeneration: options.getHostGeneration ?? (() => null),
    isConnected: options.isConnected ?? (() => false),
    externalIsPaused: options.isPaused ?? (() => false),
    getAutonomyMode: options.getAutonomyMode ?? (() => "confirm_sensitive" as const),
    getActiveDialogs: options.getActiveDialogs ?? (() => []),
    getPendingApprovals: options.getPendingApprovals ?? (() => []),
    useTabGroup: options.useTabGroup ?? true,
    screenshotTimeoutMs,
    screenshotOrphanCeilingMs:
      options.screenshotOrphanCeilingMs ?? Math.min(2_000, screenshotTimeoutMs),
    navigationTimeoutMs: options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
    now: options.now ?? (() => Date.now()),
    randomHex: options.randomHex ?? defaultRandomHex,
  };
}

export function buildTabHandlerDepsFromShared(
  shared: M1SharedDeps,
  extras: M1TabHandlerExtras,
) {
  return {
    policy: shared.policy,
    debuggerTransport: shared.debuggerTransport,
    attachmentCoordinator: shared.attachmentCoordinator,
    tabsApi: shared.tabsApi,
    tabGroupsApi: extras.tabGroupsApi,
    windowsApi: extras.windowsApi,
    targetResolver: shared.targetResolver,
    getIdentity: shared.getIdentity,
    isEffectivelyPaused: shared.isEffectivelyPaused,
    assertMutationAllowed: (signal: AbortSignal) => assertRequestMutationAllowed(shared, signal),
    assertOwnership: (tabId: number, env: Extract<Envelope, { kind: "request" }>) =>
      assertLeaseOwnership(shared, tabId, env),
    buildRuntimeState: (tabId: number, executing?: boolean) =>
      buildTabRuntimeState(shared, tabId, executing),
    useTabGroup: extras.useTabGroup,
    agyGroupIdByWindow: extras.agyGroupIdByWindow,
    tabClaimLocks: shared.tabClaimLocks,
    now: shared.now,
    randomHex: extras.randomHex,
    onSessionDisplaced: shared.onSessionDisplaced,
    abortSessionRequests: extras.abortSessionRequests,
    getM4GateForEnv: (env: Extract<Envelope, { kind: "request" }>) =>
      getM4GateForEnvelope(shared, env),
    getTabAuthorityRevision: (tabId: number) =>
      shared.humanHandoff?.getTabAuthorityRevision(tabId) ?? 0,
    isTabBlocked: (tabId: number) => shared.humanHandoff?.isAdmissionBlocked(tabId) === true,
    redactor: shared.redactor,
    onTabClaimed: extras.onTabClaimed,
    onTabReleased: shared.onTabReleased,
    onLeaseChanged: shared.onLeaseChanged,
  };
}

export function buildReadHandlerDepsFromShared(
  shared: M1SharedDeps,
  extras: M1ReadHandlerExtras,
) {
  return {
    policy: shared.policy,
    debuggerTransport: shared.debuggerTransport,
    tabsApi: shared.tabsApi,
    targetResolver: shared.targetResolver,
    attachmentCoordinator: shared.attachmentCoordinator,
    dialogCoordinator: shared.dialogCoordinator,
    tabScheduler: shared.tabScheduler,
    isEffectivelyPaused: shared.isEffectivelyPaused,
    assertNotPaused: () => assertRequestNotPaused(shared),
    assertMutationAllowed: (signal: AbortSignal) => assertRequestMutationAllowed(shared, signal),
    assertOwnership: (tabId: number, env: Extract<Envelope, { kind: "request" }>) =>
      assertLeaseOwnership(shared, tabId, env),
    activeScreenshotsByTab: extras.activeScreenshotsByTab,
    inFlightCaptureTabs: extras.inFlightCaptureTabs,
    screenshotGate: extras.screenshotGate,
    screenshotTimeoutMs: extras.screenshotTimeoutMs,
    screenshotOrphanCeilingMs: extras.screenshotOrphanCeilingMs,
    getScreenshotDefaults: extras.getScreenshotDefaults,
    overlaySuppressor: extras.overlaySuppressor,
    redactor: shared.redactor,
    now: shared.now,
  };
}
