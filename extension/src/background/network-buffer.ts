import type { NetworkEntry, NetworkInput, NetworkOutput } from "../shared/generated/protocol.js";
import type { CdpSessionTracker } from "./cdp-session-tracker.js";
import type { CdpPort, StorageSessionLike } from "./debugger-transport.js";
import type { PhysicalAttachmentId, RequesterContext } from "./m3-ports.js";
import { NETWORK_BODY_MAX_BYTES } from "./m4-constants.js";
import type {
  CaptureRevision,
  NetworkBufferPort,
  RedactorPort,
  TelemetryCdpEvent,
} from "./m4-ports.js";
import type { LeaseRecord } from "./min-policy.js";
import {
  type InternalNetworkRecord,
  type NetworkRuntimeContext,
  type TabNetworkState,
  processNetworkCdpEvent,
} from "./network-buffer-helpers.js";
import { TelemetryBufferCore, buildReadPage, parseReadParams } from "./telemetry-buffer-core.js";

export const DEFAULT_NETWORK_RING_CAPACITY = 500;
export const DEFAULT_NETWORK_TAB_BODY_BUDGET_BYTES = 512 * 1024;
export const DEFAULT_NETWORK_SEQ_STORAGE_KEY = "agy_m4_network_seq_v1";

export interface NetworkBufferDeps {
  readonly redactor: RedactorPort;
  readonly cdp?: Pick<CdpPort, "sendCommand" | "getAttachmentGeneration">;
  readonly storage?: StorageSessionLike;
  readonly storageKey?: string;
  readonly seqBlockSize?: number;
  readonly maxEntriesPerTab?: number;
  readonly maxBodyBytesPerEntry?: number;
  readonly maxTotalBodyBytesPerTab?: number;
  readonly sessionTracker?: CdpSessionTracker;
  readonly isFrameAndAncestorsAllowedById?: (tabId: number, frameId: string) => boolean;
  readonly getRootFrameId?: (tabId: number) => string | undefined;
  readonly isPaused?: () => boolean;
  readonly initialBodiesEnabled?: boolean;
  readonly now?: () => number;
}

/**
 * Per-tab network telemetry ring buffer (`500` entries/tab by default) with
 * persisted `seq` blocks of `100` in `chrome.storage.session`, `captureRevision`
 * fencing at ingestion / async `getResponseBody` completion / read,
 * text/JSON MIME-only body capture capped at `64 KiB`/entry and `512 KiB`/tab,
 * dual capture/disclosure gating, and unified redaction.
 */
export class NetworkBuffer implements NetworkBufferPort {
  private readonly core: TelemetryBufferCore<InternalNetworkRecord, TabNetworkState>;
  private readonly ctx: NetworkRuntimeContext;
  private bodiesEnabled: boolean;

  constructor(deps: NetworkBufferDeps) {
    const maxBodyBytesPerEntry = Math.max(1, deps.maxBodyBytesPerEntry ?? NETWORK_BODY_MAX_BYTES);
    const maxTotalBodyBytesPerTab = Math.max(
      maxBodyBytesPerEntry,
      deps.maxTotalBodyBytesPerTab ?? DEFAULT_NETWORK_TAB_BODY_BUDGET_BYTES,
    );
    this.bodiesEnabled = deps.initialBodiesEnabled === true;
    this.core = new TelemetryBufferCore<InternalNetworkRecord, TabNetworkState>({
      storage: deps.storage,
      storageKey: deps.storageKey ?? DEFAULT_NETWORK_SEQ_STORAGE_KEY,
      storageField: "network",
      seqBlockSize: deps.seqBlockSize,
      maxEntriesPerTab: deps.maxEntriesPerTab ?? DEFAULT_NETWORK_RING_CAPACITY,
      sessionTracker: deps.sessionTracker,
      isFrameAndAncestorsAllowedById: deps.isFrameAndAncestorsAllowedById,
      getRootFrameId: deps.getRootFrameId,
      isPaused: deps.isPaused,
      now: deps.now ?? Date.now,
      createTabState: (localCaptureRevision) => ({
        entries: [],
        pending: new Map(),
        evicted: false,
        totalBodyBytes: 0,
        physicalAttachId: null,
        humanControlActive: false,
        localCaptureRevision,
      }),
      onResetTab: (tab) => {
        tab.pending.clear();
        tab.totalBodyBytes = 0;
      },
      onDetachTab: (tab) => {
        tab.pending.clear();
      },
      onEvictEntry: (tab, evicted) => {
        if (evicted.bodyBytes > 0) {
          tab.totalBodyBytes = Math.max(0, tab.totalBodyBytes - evicted.bodyBytes);
          evicted.rawBody = null;
          evicted.bodyBytes = 0;
        }
      },
      onHumanControlEnabled: (tab) => {
        tab.pending.clear();
      },
    });
    this.ctx = {
      core: this.core,
      redactor: deps.redactor,
      cdp: deps.cdp,
      maxBodyBytesPerEntry,
      maxTotalBodyBytesPerTab,
      isBodiesEnabled: () => this.bodiesEnabled,
    };
  }

  public ensureInit(): Promise<void> {
    return this.core.ensureInit();
  }

  public onTabPrepared(tabId: number, physicalAttachId: PhysicalAttachmentId): void {
    this.core.onTabPrepared(tabId, physicalAttachId);
  }

  public onTabDetached(tabId: number): void {
    this.core.onTabDetached(tabId);
  }

  public onTabClosed(tabId: number): void {
    this.core.onTabClosed(tabId);
  }

  public onLeaseChanged(tabId: number): void {
    this.core.clearTab(tabId);
  }

  public invalidateCapture(tabId?: number): CaptureRevision {
    return this.core.invalidateCapture(tabId);
  }

  public setBodiesEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.bodiesEnabled === next) return;
    this.bodiesEnabled = next;
    // Toggle invalidates captureRevision on all tabs so in-flight getResponseBody
    // callbacks cannot repopulate after toggle.
    this.invalidateCapture(undefined);
    if (!next) {
      for (const tab of this.core.tabs.values()) {
        for (const rec of tab.entries) {
          rec.rawBody = null;
          rec.bodyBytes = 0;
          rec.entry.responseBody = null;
        }
        tab.totalBodyBytes = 0;
      }
    }
  }

  public setHumanControlActive(tabId: number, active: boolean): void {
    this.core.setHumanControlActive(tabId, active);
  }

  public onCdpEvent(event: TelemetryCdpEvent): void {
    processNetworkCdpEvent(this.ctx, event);
  }

  public read(
    params: NetworkInput,
    _lease: LeaseRecord,
    _requester: RequesterContext,
  ): Promise<NetworkOutput> {
    return readNetworkBuffer(this.ctx, params, (tabId) => this.clear(tabId));
  }

  public clear(tabId: number): Promise<void> {
    this.core.clearTab(tabId);
    return Promise.resolve();
  }
}

function matchesStatusFilter(
  status: number | null | undefined,
  statusMin: number | null | undefined,
  statusMax: number | null | undefined,
): boolean {
  if (statusMin != null && (status == null || status < statusMin)) return false;
  if (statusMax != null && (status == null || status > statusMax)) return false;
  return true;
}

async function readNetworkBuffer(
  ctx: NetworkRuntimeContext,
  params: NetworkInput,
  clearTab: (tabId: number) => Promise<void>,
): Promise<NetworkOutput> {
  await ctx.core.ensureInit();
  const tabId = params.tabId;
  const readRev = ctx.core.getCaptureRevision(tabId);
  const tab = ctx.core.getOrCreateTab(tabId);
  const { sinceSeqBig, limit } = parseReadParams(
    params.sinceSeq,
    params.limit,
    ctx.core.maxEntriesPerTab,
  );
  const bodiesEnabled = ctx.isBodiesEnabled();
  const discloseBodies = bodiesEnabled && params.includeBodies === true;
  const snapshot = tab.entries.slice();
  const allocatedHighWater = ctx.core.allocatedHighWater();

  if (ctx.core.getCaptureRevision(tabId) !== readRev) {
    return { tabId, bodiesEnabled, entries: [], nextSeq: allocatedHighWater, truncated: true };
  }

  const filtered: NetworkEntry[] = [];
  for (const rec of snapshot) {
    const e = rec.entry;
    if (sinceSeqBig !== null && BigInt(e.seq) <= sinceSeqBig) continue;
    if (!matchesStatusFilter(e.status, params.statusMin, params.statusMax)) continue;
    const candidate = ctx.redactor.redactNetworkEntry({
      ...e,
      responseBody: discloseBodies ? e.responseBody ?? null : null,
    });
    if (!discloseBodies) candidate.responseBody = null;
    if (params.urlPattern && !candidate.url.includes(params.urlPattern)) continue;
    filtered.push(candidate);
    if (filtered.length > limit) break;
  }

  const page = buildReadPage(
    filtered,
    limit,
    allocatedHighWater,
    tab.evicted,
    sinceSeqBig,
    snapshot[0]?.entry.seq,
  );
  if (params.clear === true) await clearTab(tabId);
  return { tabId, bodiesEnabled, ...page };
}

export function createNetworkBuffer(deps: NetworkBufferDeps): NetworkBuffer {
  return new NetworkBuffer(deps);
}
