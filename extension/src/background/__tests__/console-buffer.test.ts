import { describe, expect, it, vi } from "vitest";
import type { NetworkEntry, UntrustedPageContent } from "../../shared/generated/protocol.js";
import { createCdpSessionTracker } from "../cdp-session-tracker.js";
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
      if (typeof keys === "string") {
        if (data.has(keys)) out[keys] = structuredClone(data.get(keys));
      } else if (Array.isArray(keys)) {
        for (const k of keys) if (data.has(k)) out[k] = structuredClone(data.get(k));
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
  const mask = (s: string) => s.replace(/secret-\w+/g, "[REDACTED]");
  return {
    redactText: vi.fn(mask),
    redactUrl: vi.fn((u: string) => u.replace(/token=[^&]+/g, "token=[REDACTED]")),
    redactHeaders: vi.fn((h) => ({ ...h })),
    redactErrorText: vi.fn(mask),
    redactUntrusted: vi.fn((c: UntrustedPageContent) => ({ ...c, content: mask(c.content) })),
    redactNetworkEntry: vi.fn((e: NetworkEntry) => e),
  };
}

function logEvent(tabId: number, text: string, opts?: { type?: string; ts?: number; ctxId?: number }) {
  return {
    source: { tabId },
    method: "Runtime.consoleAPICalled",
    params: {
      type: opts?.type ?? "log",
      executionContextId: opts?.ctxId ?? 1,
      timestamp: opts?.ts ?? 1_700_000_000_000,
      args: [{ type: "string", value: text }],
      stackTrace: {
        callFrames: [{ url: "https://example.com/app.js?token=abc", lineNumber: 42 }],
      },
    },
  };
}

describe("ConsoleBuffer", () => {
  it("drops events before ensureInit and persists seq blocks of 100 on its own key while honoring explicit storageKey", async () => {
    const storage = makeStorage();
    storage.data.set(DEFAULT_NETWORK_SEQ_STORAGE_KEY, { network: "201" });
    const redactor = makeRedactor();
    const buf = createConsoleBuffer({ redactor, storage });

    // Pre-init event dropped
    buf.onCdpEvent(logEvent(1, "pre-init"));

    await buf.ensureInit();
    expect(storage.data.get(DEFAULT_CONSOLE_SEQ_STORAGE_KEY)).toEqual({
      console: "101",
    });
    expect(storage.data.get(DEFAULT_NETWORK_SEQ_STORAGE_KEY)).toEqual({
      network: "201",
    });

    buf.onCdpEvent(logEvent(1, "hello secret-123"));
    const out = await buf.read({ tabId: 1 }, LEASE, {});
    expect(out.entries).toHaveLength(1);
    expect(out.entries[0]?.seq).toBe("1");
    expect(out.entries[0]?.text.content).toBe("hello [REDACTED]");
    expect(out.entries[0]?.url).toBe("https://example.com/app.js?token=[REDACTED]");
    expect(out.entries[0]?.lineNumber).toBe(42);
    expect(out.truncated).toBe(false);

    // Explicit storageKey override is still honored and preserves sibling fields
    const customStorage = makeStorage();
    customStorage.data.set(TELEMETRY_SEQ_STORAGE_KEY, { network: "301" });
    const customBuf = createConsoleBuffer({
      redactor,
      storage: customStorage,
      storageKey: TELEMETRY_SEQ_STORAGE_KEY,
    });
    await customBuf.ensureInit();
    expect(customStorage.data.get(TELEMETRY_SEQ_STORAGE_KEY)).toEqual({
      network: "301",
      console: "101",
    });
  });

  it("preserves both console and network seq cursors >= 101 across concurrent ensureInit and SW restart", async () => {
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
    const c1 = createConsoleBuffer({ redactor, storage });
    const n1 = createNetworkBuffer({ redactor, storage });
    await Promise.all([c1.ensureInit(), n1.ensureInit()]);

    expect(data.get(DEFAULT_CONSOLE_SEQ_STORAGE_KEY)).toEqual({ console: "101" });
    expect(data.get(DEFAULT_NETWORK_SEQ_STORAGE_KEY)).toEqual({ network: "101" });

    // Simulate SW restart with fresh instances against the same session storage
    const c2 = createConsoleBuffer({ redactor, storage });
    const n2 = createNetworkBuffer({ redactor, storage });
    await Promise.all([c2.ensureInit(), n2.ensureInit()]);

    c2.onCdpEvent(logEvent(1, "after-restart"));
    const out = await c2.read({ tabId: 1 }, LEASE, {});
    expect(out.entries).toHaveLength(1);
    expect(BigInt(out.entries[0]!.seq)).toBeGreaterThanOrEqual(101n);
    expect(data.get(DEFAULT_CONSOLE_SEQ_STORAGE_KEY)).toEqual({ console: "201" });
    expect(data.get(DEFAULT_NETWORK_SEQ_STORAGE_KEY)).toEqual({ network: "201" });
  });

  it("paginates with zero-skip nextSeq aligned to exclusive sinceSeq", async () => {
    const storage = makeStorage();
    const buf = createConsoleBuffer({ redactor: makeRedactor(), storage });
    await buf.ensureInit();

    for (let i = 1; i <= 10; i++) {
      buf.onCdpEvent(logEvent(1, `e-${i}`, { ts: 1_700_000_000_000 + i }));
    }

    const page1 = await buf.read({ tabId: 1, limit: 5 }, LEASE, {});
    expect(page1.entries.map((e) => e.seq)).toEqual(["1", "2", "3", "4", "5"]);
    expect(page1.nextSeq).toBe("5");
    expect(page1.truncated).toBe(true);

    const page2 = await buf.read({ tabId: 1, sinceSeq: page1.nextSeq, limit: 5 }, LEASE, {});
    expect(page2.entries.map((e) => e.seq)).toEqual(["6", "7", "8", "9", "10"]);
    expect(page2.nextSeq).toBe("10");
    expect(page2.truncated).toBe(false);

    // One new entry arrives after page2 -> polling with page2.nextSeq MUST return it
    buf.onCdpEvent(logEvent(1, "e-11", { ts: 1_700_000_000_011 }));
    const page3 = await buf.read({ tabId: 1, sinceSeq: page2.nextSeq }, LEASE, {});
    expect(page3.entries.map((e) => e.seq)).toEqual(["11"]);
    expect(page3.nextSeq).toBe("11");
  });

  it("pre-caps giant console text to 2x MAX_CONSOLE_TEXT_BYTES before calling redactText", async () => {
    const storage = makeStorage();
    const redactor = makeRedactor();
    const buf = createConsoleBuffer({ redactor, storage });
    await buf.ensureInit();

    const giant = "x".repeat(200 * 1024);
    buf.onCdpEvent(logEvent(1, giant));

    const redactTextMock = vi.mocked(redactor.redactText);
    expect(redactTextMock).toHaveBeenCalled();
    for (const call of redactTextMock.mock.calls) {
      expect(utf8ByteLength(call[0])).toBeLessThanOrEqual(32 * 1024);
    }
  });

  it("enforces 500-entry ring buffer, level/limit/sinceSeq/clear filters", async () => {
    const storage = makeStorage();
    const buf = createConsoleBuffer({ redactor: makeRedactor(), storage });
    await buf.ensureInit();

    for (let i = 0; i < 520; i++) {
      buf.onCdpEvent(
        logEvent(1, `msg-${i}`, {
          type: i % 2 === 0 ? "info" : "error",
          ts: 1_700_000_000_000 + i,
        }),
      );
    }
    await new Promise((r) => setTimeout(r, 20));

    const all = await buf.read({ tabId: 1 }, LEASE, {});
    expect(all.entries).toHaveLength(500);
    expect(all.truncated).toBe(true);
    expect(all.entries[0]?.text.content).toBe("msg-20");

    const errors = await buf.read({ tabId: 1, level: "error", limit: 5 }, LEASE, {});
    expect(errors.entries).toHaveLength(5);
    expect(errors.entries.every((e) => e.level === "error")).toBe(true);
    expect(errors.truncated).toBe(true);

    const after = await buf.read(
      { tabId: 1, sinceSeq: errors.entries[4]!.seq, level: "error", limit: 3 },
      LEASE,
      {},
    );
    expect(after.entries).toHaveLength(3);
    expect(BigInt(after.entries[0]!.seq)).toBeGreaterThan(BigInt(errors.entries[4]!.seq));

    const drained = await buf.read({ tabId: 1, limit: 2, clear: true }, LEASE, {});
    expect(drained.entries).toHaveLength(2);
    const empty = await buf.read({ tabId: 1 }, LEASE, {});
    expect(empty.entries).toHaveLength(0);
  });

  it("filters blocked frames, suspends during waiting_for_human, and clears on lease change & tab close", async () => {
    const storage = makeStorage();
    const sessionTracker = createCdpSessionTracker();
    sessionTracker.onTabPrepared(1, "phys-1");
    sessionTracker.onCdpEvent({
      source: { tabId: 1 },
      method: "Runtime.executionContextCreated",
      params: {
        context: {
          id: 1,
          uniqueId: "u-ok",
          origin: "https://example.com",
          auxData: { isDefault: true, frameId: "frame-ok" },
        },
      },
    });
    sessionTracker.onCdpEvent({
      source: { tabId: 1 },
      method: "Runtime.executionContextCreated",
      params: {
        context: {
          id: 2,
          uniqueId: "u-blocked",
          origin: "https://blocked.example",
          auxData: { isDefault: true, frameId: "frame-blocked" },
        },
      },
    });

    const buf = createConsoleBuffer({
      redactor: makeRedactor(),
      storage,
      sessionTracker,
      isFrameAndAncestorsAllowedById: (_t, f) => f === "frame-ok",
    });
    await buf.ensureInit();

    buf.onCdpEvent(logEvent(1, "allowed", { ctxId: 1, ts: 1_700_000_000_100 }));
    // Duplicate replay ignored
    buf.onCdpEvent(logEvent(1, "allowed", { ctxId: 1, ts: 1_700_000_000_100 }));
    // Blocked frame dropped
    buf.onCdpEvent(logEvent(1, "blocked", { ctxId: 2, ts: 1_700_000_000_200 }));
    // Unresolvable context dropped (fail closed)
    buf.onCdpEvent(logEvent(1, "unknown-ctx", { ctxId: 99, ts: 1_700_000_000_300 }));

    // Human control suppresses capture
    buf.setHumanControlActive(1, true);
    buf.onCdpEvent(logEvent(1, "during-human", { ctxId: 1, ts: 1_700_000_000_400 }));
    buf.setHumanControlActive(1, false);

    const out = await buf.read({ tabId: 1 }, LEASE, {});
    expect(out.entries.map((e) => e.text.content)).toEqual(["allowed"]);

    // Lease change clears buffer
    buf.onLeaseChanged(1);
    expect((await buf.read({ tabId: 1 }, LEASE, {})).entries).toHaveLength(0);

    // Tab close clears buffer
    buf.onCdpEvent(logEvent(1, "post-lease", { ctxId: 1, ts: 1_700_000_000_900 }));
    buf.onTabClosed(1);
    expect((await buf.read({ tabId: 1 }, LEASE, {})).entries).toHaveLength(0);
  });

  it("re-checks captureRevision during async seq block reservation so stale events do not commit", async () => {
    let releaseSet!: () => void;
    let resolveEnteredSecondSet!: () => void;
    const enteredSecondSet = new Promise<void>((r) => {
      resolveEnteredSecondSet = r;
    });
    const data = new Map<string, unknown>();
    let setCalls = 0;
    const storage: StorageSessionLike = {
      async get() {
        return { [TELEMETRY_SEQ_STORAGE_KEY]: structuredClone(data.get(TELEMETRY_SEQ_STORAGE_KEY) ?? {}) };
      },
      async set(items) {
        setCalls += 1;
        if (setCalls === 2) {
          resolveEnteredSecondSet();
          await new Promise<void>((r) => {
            releaseSet = r;
          });
        }
        for (const [k, v] of Object.entries(items)) {
          data.set(k, structuredClone(v));
        }
      },
    };

    const buf = createConsoleBuffer({
      redactor: makeRedactor(),
      storage,
      seqBlockSize: 1,
    });
    await buf.ensureInit();
    // Consume the 1 pre-allocated seq slot
    buf.onCdpEvent(logEvent(1, "first", { ts: 1_700_000_000_001 }));
    // Trigger async block reservation
    buf.onCdpEvent(logEvent(1, "stale-during-reserve", { ts: 1_700_000_000_002 }));

    // Wait until storage.set for the second block is actually in flight
    await enteredSecondSet;
    // Invalidate capture while seq block reservation is in flight
    buf.invalidateCapture(1);
    releaseSet();
    await new Promise((r) => setTimeout(r, 15));

    const out = await buf.read({ tabId: 1 }, LEASE, {});
    expect(out.entries.map((e) => e.text.content)).toEqual(["first"]);
  });

  it("stops redacting after limit + 1 matching entries while preserving truncated, nextSeq, evicted, and clear", async () => {
    const storage = makeStorage();
    const redactor = makeRedactor();
    const buf = createConsoleBuffer({ redactor, storage, maxEntriesPerTab: 20 });
    await buf.ensureInit();

    for (let i = 1; i <= 25; i++) {
      buf.onCdpEvent(
        logEvent(1, `entry-${i}`, {
          type: i % 2 === 0 ? "error" : "info",
          ts: 1_700_000_000_000 + i,
        }),
      );
    }
    vi.mocked(redactor.redactUntrusted).mockClear();

    const page = await buf.read({ tabId: 1, limit: 3 }, LEASE, {});
    expect(page.entries).toHaveLength(3);
    expect(page.truncated).toBe(true);
    expect(page.nextSeq).toBe(page.entries[2]!.seq);
    expect(vi.mocked(redactor.redactUntrusted)).toHaveBeenCalledTimes(4);

    // Filtered read stops at limit + 1 matching error entries
    vi.mocked(redactor.redactUntrusted).mockClear();
    const errPage = await buf.read({ tabId: 1, level: "error", limit: 2 }, LEASE, {});
    expect(errPage.entries).toHaveLength(2);
    expect(errPage.entries.every((e) => e.level === "error")).toBe(true);
    expect(errPage.truncated).toBe(true);
    expect(errPage.nextSeq).toBe(errPage.entries[1]!.seq);
    expect(vi.mocked(redactor.redactUntrusted)).toHaveBeenCalledTimes(3);

    // Eviction gap detection still sets truncated=true even when matching <= limit
    vi.mocked(redactor.redactUntrusted).mockClear();
    const evictedPage = await buf.read({ tabId: 1, sinceSeq: "1", limit: 100 }, LEASE, {});
    expect(evictedPage.entries).toHaveLength(20);
    expect(evictedPage.truncated).toBe(true);
    expect(evictedPage.nextSeq).toBe("25");
    expect(vi.mocked(redactor.redactUntrusted)).toHaveBeenCalledTimes(20);

    // clear: true still empties the buffer after an early-stopped read
    vi.mocked(redactor.redactUntrusted).mockClear();
    const cleared = await buf.read({ tabId: 1, limit: 2, clear: true }, LEASE, {});
    expect(cleared.entries).toHaveLength(2);
    expect(cleared.truncated).toBe(true);
    expect(vi.mocked(redactor.redactUntrusted)).toHaveBeenCalledTimes(3);
    expect((await buf.read({ tabId: 1 }, LEASE, {})).entries).toHaveLength(0);
  });
});
