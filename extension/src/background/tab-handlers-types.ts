import type {
  AttachmentGeneration,
  BrowserSessionId,
  Envelope,
  InstanceId,
  ProfileId,
  SessionHandle,
  TabRuntimeState,
} from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import type { AttachmentCoordinatorPort } from "./m3-ports.js";
import type { M4GatePort, RedactorPort } from "./m4-ports.js";
import type { LeaseRecord, MinPolicy } from "./min-policy.js";
import type {
  TabRemovedEventLike,
  TabUpdatedEventLike,
} from "./navigation-wait.js";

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
