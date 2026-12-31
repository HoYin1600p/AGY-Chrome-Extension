import { describe, expect, it, vi } from "vitest";
import type { NetworkEntry, UntrustedPageContent } from "../../shared/generated/protocol.js";
import {
  DEFAULT_CONSOLE_SEQ_STORAGE_KEY,
  createConsoleBuffer,
} from "../console-buffer.js";
import type { StorageSessionLike } from "../debugger-transport.js";
import { TELEMETRY_SEQ_STORAGE_KEY } from "../m4-constants.js";
import type { RedactorPort } from "../m4-ports.js";
import type { LeaseRecord } from "../min-policy.js";
import {
  DEFAULT_NETWORK_SEQ_STORAGE_KEY,
  createNetworkBuffer,
} from "../network-buffer.js";
import { utf8ByteLength } from "../provenance.js";

const LEASE: LeaseRecord = {
  session: "s1",
  ownerConnectionId: "c1",
  clientSessionId: "cs1",
  tabId: 1,
  leaseGeneration: "1",
  documentGeneration: "1",
  resumeCredential: "a".repeat(64),
};

function makeStorage(): StorageSessionLike & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(keys) {
      const out: Record<string, unknown> = {};
      if (typeof keys === "string" && data.has(keys)) {
        out[keys] = structuredClone(data.get(keys));
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        data.set(k, structuredClone(v));
      }
    },
  };
}

function makeRedactor(): RedactorPort {
  const mask = (s: string) => s.replace(/sk-[a-zA-Z0-9]+/g, "[REDACTED]");
  const maskUrl = (u: string) => u.replace(/apiKey=[^&]+/g, "apiKey=[REDACTED]");
  return {
    redactText: vi.fn(mask),
    redactUrl: vi.fn(maskUrl),
    redactHeaders: vi.fn((h) => ({ ...h })),
    redactErrorText: vi.fn(mask),
    redactUntrusted: vi.fn((c: UntrustedPageContent) => ({ ...c, content: mask(c.content) })),
    redactNetworkEntry: vi.fn((e: NetworkEntry) => ({
      ...e,
      url: maskUrl(e.url),
      errorText: e.errorText ? { ...e.errorText, content: mask(e.errorText.content) } : null,
      responseBody: e.responseBody ? { ...e.responseBody, content: mask(e.responseBody.content) } : null,
    })),
  };
}

function emitRequestCycle(
  buf: ReturnType<typeof createNetworkBuffer>,
  tabId: number,
  requestId: string,
  opts?: {
    url?: string;
    status?: number;
    mimeType?: string;
    frameId?: string;
    failText?: string;
  },
) {
  buf.onCdpEvent({
    source: { tabId },
    method: "Network.requestWillBeSent",
    params: {
      requestId,
      frameId: opts?.frameId ?? "root",
      type: "XHR",
      wallTime: 1_700_000_000,
      request: {
        method: "GET",
        url: opts?.url ?? "https://example.com/api?apiKey=secret",
      },
    },
  });
  if (opts?.failText) {
    buf.onCdpEvent({
      source: { tabId },
      method: "Network.loadingFailed",
      params: { requestId, errorText: opts.failText },
    });
    return;
  }
  buf.onCdpEvent({
    source: { tabId },
    method: "Network.responseReceived",
    params: {
      requestId,
      response: {
        status: opts?.status ?? 200,
        mimeType: opts?.mimeType ?? "application/json",
      },
    },
  });
  buf.onCdpEvent({
    source: { tabId },
    method: "Network.loadingFinished",
    params: { requestId },
  });
}

describe("NetworkBuffer", () => {
  it("persists seq blocks of 100 on its own key and gates body capture & disclosure independently", async () => {
    const storage = makeStorage();
    storage.data.set(DEFAULT_CONSOLE_SEQ_STORAGE_KEY, { console: "101" });
    const sendCommand = vi.fn(async () => ({ body: '{"token":"sk-abc123"}', base64Encoded: false }));
    const cdp = { sendCommand: sendCommand as never, getAttachmentGeneration: () => "1" };

    const buf = createNetworkBuffer({
      redactor: makeRedactor(),
      cdp,
      storage,
      initialBodiesEnabled: false,
    });
    await buf.ensureInit();
    expect(storage.data.get(DEFAULT_NETWORK_SEQ_STORAGE_KEY)).toEqual({
      network: "101",
    });
    expect(storage.data.get(DEFAULT_CONSOLE_SEQ_STORAGE_KEY)).toEqual({
      console: "101",
    });

    // Explicit storageKey override is still honored and preserves sibling fields
    const customStorage = makeStorage();
    customStorage.data.set(TELEMETRY_SEQ_STORAGE_KEY, { console: "401" });
    const customBuf = createNetworkBuffer({
      redactor: makeRedactor(),
      storage: customStorage,
      storageKey: TELEMETRY_SEQ_STORAGE_KEY,
    });
    await customBuf.ensureInit();
    expect(customStorage.data.get(TELEMETRY_SEQ_STORAGE_KEY)).toEqual({
      console: "401",
      network: "101",
    });

    // bodiesEnabled=false -> getResponseBody MUST NOT be called
    emitRequestCycle(buf, 1, "r1");
    await new Promise((r) => setTimeout(r, 10));
    expect(sendCommand).not.toHaveBeenCalled();

    // Enable body capture -> text/JSON captured, binary skipped
    buf.setBodiesEnabled(true);
    emitRequestCycle(buf, 1, "r2", { mimeType: "application/json" });
    emitRequestCycle(buf, 1, "r3", { mimeType: "image/png" });
    await new Promise((r) => setTimeout(r, 10));
    expect(sendCommand).toHaveBeenCalledTimes(1);
    expect(sendCommand).toHaveBeenCalledWith(
      { tabId: 1 },
      "Network.getResponseBody",
      { requestId: "r2" },
      "1",
    );

    // includeBodies=false -> responseBody NOT disclosed
    const noBody = await buf.read({ tabId: 1, includeBodies: false }, LEASE, {});
    expect(noBody.bodiesEnabled).toBe(true);
    expect(noBody.entries.find((e) => e.requestId === "r2")?.responseBody).toBeNull();

    // includeBodies=true -> redacted responseBody disclosed
    const withBody = await buf.read({ tabId: 1, includeBodies: true }, LEASE, {});
    const r2 = withBody.entries.find((e) => e.requestId === "r2");
    expect(r2?.url).toBe("https://example.com/api?apiKey=[REDACTED]");
    expect(r2?.responseBody?.content).toBe('{"token":"[REDACTED]"}');

    // Disabling bodies clears stored bodies immediately
    buf.setBodiesEnabled(false);
    const afterDisable = await buf.read({ tabId: 1, includeBodies: true }, LEASE, {});
    expect(afterDisable.bodiesEnabled).toBe(false);
    expect(afterDisable.entries.find((e) => e.requestId === "r2")?.responseBody).toBeNull();
  });

  it("fences stale async Network.getResponseBody callback when captureRevision changes mid-flight", async () => {
    let resolveBody!: (v: { body: string; base64Encoded: boolean }) => void;
    const sendCommand = vi.fn(
      () =>
        new Promise<{ body: string; base64Encoded: boolean }>((r) => {
          resolveBody = r;
        }),
    );
    const buf = createNetworkBuffer({
      redactor: makeRedactor(),
      cdp: { sendCommand: sendCommand as never, getAttachmentGeneration: () => "1" },
      storage: makeStorage(),
      initialBodiesEnabled: true,
    });
    await buf.ensureInit();

    emitRequestCycle(buf, 1, "r-stale", { mimeType: "text/plain" });
    expect(sendCommand).toHaveBeenCalledTimes(1);

    // Toggle off -> on (bumps captureRevision!) before CDP responds
    buf.setBodiesEnabled(false);
    buf.setBodiesEnabled(true);

    resolveBody({ body: "stale-secret-body", base64Encoded: false });
    await new Promise((r) => setTimeout(r, 15));

    const out = await buf.read({ tabId: 1, includeBodies: true }, LEASE, {});
    expect(out.entries.find((e) => e.requestId === "r-stale")?.responseBody).toBeNull();
  });

  it("caps response bodies at 64 KiB per entry and 512 KiB per tab", async () => {
    const bigBody = "a".repeat(80 * 1024);
    const sendCommand = vi.fn(async () => ({ body: bigBody, base64Encoded: false }));
    const buf = createNetworkBuffer({
      redactor: makeRedactor(),
      cdp: { sendCommand: sendCommand as never, getAttachmentGeneration: () => "1" },
      storage: makeStorage(),
      initialBodiesEnabled: true,
    });
    await buf.ensureInit();

    // 10 entries x 64 KiB capped = 640 KiB attempted -> max 8 entries stored (512 KiB/tab)
    for (let i = 0; i < 10; i++) {
      emitRequestCycle(buf, 1, `big-${i}`, { mimeType: "text/plain" });
    }
    await new Promise((r) => setTimeout(r, 20));

    const out = await buf.read({ tabId: 1, includeBodies: true }, LEASE, {});
    const withBodies = out.entries.filter((e) => e.responseBody !== null && e.responseBody !== undefined);
    expect(withBodies).toHaveLength(8);
    expect(withBodies[0]?.responseBody?.content.length).toBe(64 * 1024);
  });

  it("redacts errorText, matches urlPattern against redacted URL, and enforces frame policy & filters", async () => {
    const buf = createNetworkBuffer({
      redactor: makeRedactor(),
      storage: makeStorage(),
      isFrameAndAncestorsAllowedById: (_t, f) => f === "root",
    });
    await buf.ensureInit();

    emitRequestCycle(buf, 1, "r-fail", { failText: "ERR key sk-999" });
    emitRequestCycle(buf, 1, "r-ok", { status: 201, url: "https://example.com/v2/items?apiKey=topsecret" });
    emitRequestCycle(buf, 1, "r-blocked", { frameId: "blocked-frame" });

    // urlPattern must NOT oracle redacted query param "topsecret"
    const oracle = await buf.read({ tabId: 1, urlPattern: "topsecret" }, LEASE, {});
    expect(oracle.entries).toHaveLength(0);

    const matched = await buf.read({ tabId: 1, urlPattern: "/v2/items", statusMin: 200, statusMax: 299 }, LEASE, {});
    expect(matched.entries).toHaveLength(1);
    expect(matched.entries[0]?.requestId).toBe("r-ok");

    const all = await buf.read({ tabId: 1 }, LEASE, {});
    expect(all.entries.map((e) => e.requestId)).toEqual(["r-fail", "r-ok"]);
    expect(all.entries[0]?.errorText?.content).toBe("ERR key [REDACTED]");
  });

  it("preserves both network and console seq cursors >= 101 across concurrent ensureInit and SW restart", async () => {
    const data = new Map<string, unknown>();
    const storage: StorageSessionLike = {
      async get(keys) {
        await Promise.resolve();
        const out: Record<string, unknown> = {};
        if (typeof keys === "string" && data.has(keys)) {
          out[keys] = structuredClone(data.get(keys));
        }
        return out;
      },
      async set(items) {
        await Promise.resolve();
        for (const [k, v] of Object.entries(items)) {
          data.set(k, structuredClone(v));
        }
      },
    };

    const redactor = makeRedactor();
    const n1 = createNetworkBuffer({ redactor, storage });
    const c1 = createConsoleBuffer({ redactor, storage });
    await Promise.all([n1.ensureInit(), c1.ensureInit()]);

    const n2 = createNetworkBuffer({ redactor, storage });
    const c2 = createConsoleBuffer({ redactor, storage });
    await Promise.all([n2.ensureInit(), c2.ensureInit()]);

    emitRequestCycle(n2, 1, "r-after");
    const out = await n2.read({ tabId: 1 }, LEASE, {});
    expect(out.entries).toHaveLength(1);
    expect(BigInt(out.entries[0]!.seq)).toBeGreaterThanOrEqual(101n);
    expect(data.get(DEFAULT_NETWORK_SEQ_STORAGE_KEY)).toEqual({ network: "201" });
    expect(data.get(DEFAULT_CONSOLE_SEQ_STORAGE_KEY)).toEqual({ console: "201" });
  });

  it("paginates with zero-skip nextSeq aligned to exclusive sinceSeq", async () => {
    const buf = createNetworkBuffer({ redactor: makeRedactor(), storage: makeStorage() });
    await buf.ensureInit();

    for (let i = 1; i <= 10; i++) {
      emitRequestCycle(buf, 1, `req-${i}`);
    }

    const page1 = await buf.read({ tabId: 1, limit: 5 }, LEASE, {});
    expect(page1.entries.map((e) => e.seq)).toEqual(["1", "2", "3", "4", "5"]);
    expect(page1.nextSeq).toBe("5");
    expect(page1.truncated).toBe(true);

    const page2 = await buf.read({ tabId: 1, sinceSeq: page1.nextSeq, limit: 5 }, LEASE, {});
    expect(page2.entries.map((e) => e.seq)).toEqual(["6", "7", "8", "9", "10"]);
    expect(page2.nextSeq).toBe("10");
    expect(page2.truncated).toBe(false);

    emitRequestCycle(buf, 1, "req-11");
    const page3 = await buf.read({ tabId: 1, sinceSeq: page2.nextSeq }, LEASE, {});
    expect(page3.entries.map((e) => e.seq)).toEqual(["11"]);
    expect(page3.nextSeq).toBe("11");
  });

  it("skips getResponseBody when encodedDataLength exceeds cap and pre-caps giant bodies before redactText", async () => {
    const giantBody = "z".repeat(200 * 1024);
    const sendCommand = vi.fn(async () => ({ body: giantBody, base64Encoded: false }));
    const redactor = makeRedactor();
    const buf = createNetworkBuffer({
      redactor,
      cdp: { sendCommand: sendCommand as never, getAttachmentGeneration: () => "1" },
      storage: makeStorage(),
      initialBodiesEnabled: true,
    });
    await buf.ensureInit();

    // Oversized encodedDataLength (> 64 KiB * 4 = 256 KiB) skips getResponseBody completely
    buf.onCdpEvent({
      source: { tabId: 1 },
      method: "Network.requestWillBeSent",
      params: {
        requestId: "r-huge-wire",
        frameId: "root",
        type: "XHR",
        wallTime: 1_700_000_000,
        request: { method: "GET", url: "https://example.com/huge" },
      },
    });
    buf.onCdpEvent({
      source: { tabId: 1 },
      method: "Network.responseReceived",
      params: { requestId: "r-huge-wire", response: { status: 200, mimeType: "text/plain" } },
    });
    buf.onCdpEvent({
      source: { tabId: 1 },
      method: "Network.loadingFinished",
      params: { requestId: "r-huge-wire", encodedDataLength: 64 * 1024 * 4 + 1 },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(sendCommand).not.toHaveBeenCalled();

    // Small/unspecified encodedDataLength with giant uncompressed body is pre-capped to 2x cap before redactText
    emitRequestCycle(buf, 1, "r-huge-body", { mimeType: "text/plain" });
    await new Promise((r) => setTimeout(r, 15));
    expect(sendCommand).toHaveBeenCalledTimes(1);
    const redactTextMock = vi.mocked(redactor.redactText);
    expect(redactTextMock).toHaveBeenCalled();
    for (const call of redactTextMock.mock.calls) {
      expect(utf8ByteLength(call[0])).toBeLessThanOrEqual(128 * 1024);
    }
  });

  it("stops redacting after limit + 1 matching entries while preserving truncated, nextSeq, urlPattern, evicted, and clear", async () => {
    const redactor = makeRedactor();
    const buf = createNetworkBuffer({ redactor, storage: makeStorage(), maxEntriesPerTab: 20 });
    await buf.ensureInit();

    for (let i = 1; i <= 25; i++) {
      emitRequestCycle(buf, 1, `req-${i}`, {
        url:
          i % 2 === 0
            ? `https://example.com/match/${i}?apiKey=secret`
            : `https://example.com/other/${i}?apiKey=secret`,
        status: i % 2 === 0 ? 200 : 404,
      });
    }
    vi.mocked(redactor.redactNetworkEntry).mockClear();

    const page = await buf.read({ tabId: 1, limit: 3 }, LEASE, {});
    expect(page.entries).toHaveLength(3);
    expect(page.truncated).toBe(true);
    expect(page.nextSeq).toBe(page.entries[2]!.seq);
    expect(vi.mocked(redactor.redactNetworkEntry)).toHaveBeenCalledTimes(4);

    // urlPattern + status filter stops at limit + 1 matches (not scanning all 20 ring entries)
    vi.mocked(redactor.redactNetworkEntry).mockClear();
    const filteredPage = await buf.read(
      { tabId: 1, urlPattern: "/match/", statusMin: 200, statusMax: 299, limit: 2 },
      LEASE,
      {},
    );
    expect(filteredPage.entries).toHaveLength(2);
    expect(filteredPage.entries.every((e) => e.url.includes("/match/"))).toBe(true);
    expect(filteredPage.truncated).toBe(true);
    expect(filteredPage.nextSeq).toBe(filteredPage.entries[1]!.seq);
    expect(vi.mocked(redactor.redactNetworkEntry)).toHaveBeenCalledTimes(3);

    // Eviction gap detection still sets truncated=true even when matching <= limit
    vi.mocked(redactor.redactNetworkEntry).mockClear();
    const evictedPage = await buf.read({ tabId: 1, sinceSeq: "1", limit: 100 }, LEASE, {});
    expect(evictedPage.entries).toHaveLength(20);
    expect(evictedPage.truncated).toBe(true);
    expect(evictedPage.nextSeq).toBe("25");
    expect(vi.mocked(redactor.redactNetworkEntry)).toHaveBeenCalledTimes(20);

    // clear: true still empties the buffer after an early-stopped read
    vi.mocked(redactor.redactNetworkEntry).mockClear();
    const cleared = await buf.read({ tabId: 1, limit: 2, clear: true }, LEASE, {});
    expect(cleared.entries).toHaveLength(2);
    expect(cleared.truncated).toBe(true);
    expect(vi.mocked(redactor.redactNetworkEntry)).toHaveBeenCalledTimes(3);
    expect((await buf.read({ tabId: 1 }, LEASE, {})).entries).toHaveLength(0);
  });
});
