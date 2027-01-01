import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LEASE_GRACE_MS,
  MinPolicy,
  PolicyError,
  type SessionStorageLike,
  checkUrlAllowed,
  makeProtocolError,
} from "../min-policy.js";

const OWN_EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const OTHER_EXT_ID = "ponmlkjihgfedcbaponmlkjihgfedcba";

function createMemoryStorage(): SessionStorageLike & { dump(): Record<string, unknown> } {
  const store = new Map<string, unknown>();
  return {
    async get(keys) {
      const out: Record<string, unknown> = {};
      if (typeof keys === "string") {
        if (store.has(keys)) out[keys] = store.get(keys);
      } else if (Array.isArray(keys)) {
        for (const k of keys) {
          if (store.has(k)) out[k] = store.get(k);
        }
      } else {
        for (const [k, v] of store.entries()) out[k] = v;
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, JSON.parse(JSON.stringify(v)));
      }
    },
    dump() {
      return Object.fromEntries(store.entries());
    },
  };
}

function makeHexSequence() {
  let counter = 1;
  return () => (counter++).toString(16).padStart(64, "0");
}

describe("min-policy URL boundary", () => {
  it("blocks own extension origin with OWN_ORIGIN_BLOCKED", () => {
    const res = checkUrlAllowed(`chrome-extension://${OWN_EXT_ID}/popup.html`, OWN_EXT_ID);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("OWN_ORIGIN_BLOCKED");
      expect(res.error.outcome).toBe("not_started");
      expect(res.error.retryable).toBe(false);
    }

    const upper = checkUrlAllowed(
      `CHROME-EXTENSION://${OWN_EXT_ID.toUpperCase()}/sidepanel.html`,
      OWN_EXT_ID,
    );
    expect(upper.ok).toBe(false);
    if (!upper.ok) expect(upper.error.code).toBe("OWN_ORIGIN_BLOCKED");
  });

  it("blocks restricted schemes, Web Store, and non-blank about: URLs with PROTECTED_ORIGIN", () => {
    const blocked = [
      "chrome://settings",
      "chrome://extensions",
      `chrome-extension://${OTHER_EXT_ID}/index.html`,
      "edge://settings",
      "devtools://devtools/bundled/inspector.html",
      "view-source:https://example.com",
      "javascript:alert(1)",
      "data:text/html,<h1>hi</h1>",
      "blob:https://example.com/1234",
      "file:///etc/passwd",
      "https://chromewebstore.google.com/detail/foo/bar",
      "https://chromewebstore.google.com./detail/foo/bar",
      "https://chrome.google.com/webstore/category/extensions",
      "https://chrome.google.com./webstore/category/extensions",
      "https://chrome.google.com//%77ebstore/category/extensions",
      "https://chrome.google.com/%2577ebstore/category/extensions",
      "https://chrome.google.com/%E0%A4%A",
      "https://microsoftedge.microsoft.com/addons/detail/foo",
      "https://microsoftedge.microsoft.com./addons/detail/foo",
      "https://microsoftedge.microsoft.com//%61ddons/detail/foo",
      "about:settings",
      "about:srcdoc",
    ];
    for (const url of blocked) {
      const res = checkUrlAllowed(url, OWN_EXT_ID);
      expect(res.ok, url).toBe(false);
      if (!res.ok) {
        expect(res.error.code, url).toBe("PROTECTED_ORIGIN");
        expect(res.error.outcome, url).toBe("not_started");
      }
    }
  });

  it("allows about:blank, https:, and http://127.0.0.1", () => {
    expect(checkUrlAllowed("about:blank", OWN_EXT_ID).ok).toBe(true);
    expect(checkUrlAllowed("https://example.com/path?q=1", OWN_EXT_ID).ok).toBe(true);
    expect(checkUrlAllowed("http://127.0.0.1:8080/health", OWN_EXT_ID).ok).toBe(true);
  });

  it("rejects malformed and empty URLs with INVALID_PARAMS", () => {
    for (const url of ["", "   ", "not a url", "http://[invalid"]) {
      const res = checkUrlAllowed(url, OWN_EXT_ID);
      expect(res.ok, JSON.stringify(url)).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("INVALID_PARAMS");
        expect(res.error.outcome).toBe("not_started");
      }
    }
  });
});

describe("MinPolicy lease store", () => {
  it("verifies lease ownership and rejects mismatched session/connectionId", async () => {
    const storage = createMemoryStorage();
    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      randomHex: makeHexSequence(),
    });

    const lease = await policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    expect(lease.resumeCredential).toMatch(/^[0-9a-f]{64}$/);
    expect(lease.leaseGeneration).toBe("1");

    expect(policy.verifyLeaseOwner(10, "sess_1", "conn_1").ok).toBe(true);

    const wrongConn = policy.verifyLeaseOwner(10, "sess_1", "conn_2");
    expect(wrongConn.ok).toBe(false);
    if (!wrongConn.ok) expect(wrongConn.error.code).toBe("TAB_LEASE_CONFLICT");

    const wrongSession = policy.verifyLeaseOwner(10, "sess_2", "conn_1");
    expect(wrongSession.ok).toBe(false);
    if (!wrongSession.ok) expect(wrongSession.error.code).toBe("TAB_LEASE_CONFLICT");

    const missing = policy.verifyLeaseOwner(99, "sess_1", "conn_1");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("TAB_NOT_CONTROLLED");

    await expect(
      policy.createLease({
        session: "sess_2",
        ownerConnectionId: "conn_2",
        clientSessionId: "cs_2",
        tabId: 10,
      }),
    ).rejects.toBeInstanceOf(PolicyError);
  });

  it("persists and reloads leases across SW restarts", async () => {
    const storage = createMemoryStorage();
    const p1 = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      randomHex: makeHexSequence(),
    });
    const created = await p1.createLease({
      session: "sess_persist",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 42,
      attachmentGeneration: "7",
    });

    const p2 = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      randomHex: makeHexSequence(),
    });
    await p2.load();
    const loaded = p2.getLeaseForTab(42);
    expect(loaded).toEqual(created);

    const next = await p2.createLease({
      session: "sess_next",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 43,
    });
    expect(next.leaseGeneration).toBe("2");
  });

  it("rotates resumeCredential, refuses duplicate/mismatched/expired claims, and fences stale disconnect", async () => {
    let nowMs = 1_000_000;
    const storage = createMemoryStorage();
    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      now: () => nowMs,
      graceMs: DEFAULT_LEASE_GRACE_MS,
      randomHex: makeHexSequence(),
    });

    const initial = await policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 5,
    });

    // Freeze on conn_1 disconnect.
    expect(await policy.freezeForDisconnect("cs_1", "conn_1", "eof")).toBe(1);

    // Mismatched credential refused.
    const badCred = await policy.resumeClaims("cs_1", "conn_2", [
      { session: "sess_1", resumeCredential: "f".repeat(64) },
    ]);
    expect(badCred).toEqual([]);

    // Resume on conn_2 with duplicate claim entry: only first resumes & rotates.
    const resumed = await policy.resumeClaims("cs_1", "conn_2", [
      { session: "sess_1", resumeCredential: initial.resumeCredential },
      { session: "sess_1", resumeCredential: initial.resumeCredential },
    ]);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.session).toBe("sess_1");
    expect(resumed[0]!.resumeCredential).not.toBe(initial.resumeCredential);
    expect(resumed[0]!.resumeCredential).toMatch(/^[0-9a-f]{64}$/);

    // Old credential cannot be replayed.
    const replay = await policy.resumeClaims("cs_1", "conn_3", [
      { session: "sess_1", resumeCredential: initial.resumeCredential },
    ]);
    expect(replay).toEqual([]);

    // CRITICAL: delayed disconnect from stale conn_1 MUST NOT freeze lease owned by conn_2!
    const staleFrozen = await policy.freezeForDisconnect("cs_1", "conn_1", "late_eof");
    expect(staleFrozen).toBe(0);
    const activeLease = policy.getLeaseForTab(5);
    expect(activeLease?.ownerConnectionId).toBe("conn_2");
    expect(activeLease?.frozenAtMs).toBeUndefined();
    expect(activeLease?.graceExpiresAtMs).toBeUndefined();
    expect(policy.verifyLeaseOwner(5, "sess_1", "conn_2").ok).toBe(true);

    // Now freeze on conn_2 and expire grace window.
    expect(await policy.freezeForDisconnect("cs_1", "conn_2", "drop")).toBe(1);
    // Frozen lease MUST NOT be allowed to execute commands while awaiting resume.
    const frozenVerify = policy.verifyLeaseOwner(5, "sess_1", "conn_2");
    expect(frozenVerify.ok).toBe(false);
    if (!frozenVerify.ok) {
      expect(frozenVerify.error.code).toBe("TAB_LEASE_CONFLICT");
      expect(frozenVerify.error.outcome).toBe("not_started");
    }

    nowMs += DEFAULT_LEASE_GRACE_MS + 1;
    const expired = await policy.resumeClaims("cs_1", "conn_3", [
      { session: "sess_1", resumeCredential: resumed[0]!.resumeCredential },
    ]);
    expect(expired).toEqual([]);
    expect(policy.verifyLeaseOwner(5, "sess_1", "conn_2").ok).toBe(false);
    // Expired leases must be filtered out of listLeases().
    expect(policy.listLeases()).toEqual([]);
  });

  it("freezes all unfrozen leases on host restart and persists pause latch", async () => {
    const storage = createMemoryStorage();
    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      randomHex: makeHexSequence(),
    });

    await policy.createLease({
      session: "sess_a",
      ownerConnectionId: "conn_a",
      clientSessionId: "cs_a",
      tabId: 11,
    });
    await policy.createLease({
      session: "sess_b",
      ownerConnectionId: "conn_b",
      clientSessionId: "cs_b",
      tabId: 12,
    });

    expect(await policy.freezeAllForHostRestart()).toBe(2);
    expect(policy.verifyLeaseOwner(11, "sess_a", "conn_a").ok).toBe(false);
    expect(policy.verifyLeaseOwner(12, "sess_b", "conn_b").ok).toBe(false);
    // Repeated freeze does not mutate already-frozen leases.
    expect(await policy.freezeAllForHostRestart()).toBe(0);

    await policy.setPaused(true, "emergency_stop_command");
    expect(policy.isPaused()).toBe(true);

    const reloaded = new MinPolicy({ storage, ownExtensionId: OWN_EXT_ID });
    await reloaded.load();
    expect(reloaded.isPaused()).toBe(true);
    expect(reloaded.getPauseReason()).toBe("emergency_stop_command");
  });

  it("retires disconnected connections so late createLease fails and sweeps expired frozen leases", async () => {
    let nowMs = 5_000;
    const storage = createMemoryStorage();
    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      now: () => nowMs,
      graceMs: 1_000,
      randomHex: makeHexSequence(),
    });

    // Disconnect arrives before any lease exists (e.g. during pending tabs.create).
    await policy.freezeForDisconnect("cs_dead", "conn_dead", "eof");
    expect(policy.isConnectionRetired("cs_dead", "conn_dead")).toBe(true);
    await expect(
      policy.createLease({
        session: "sess_dead",
        ownerConnectionId: "conn_dead",
        clientSessionId: "cs_dead",
        tabId: 88,
      }),
    ).rejects.toMatchObject({
      protocolError: { code: "IPC_DISCONNECTED", outcome: "not_started" },
    });

    // Grace expiry sweep removes expired frozen leases.
    await policy.createLease({
      session: "sess_exp",
      ownerConnectionId: "conn_live",
      clientSessionId: "cs_live",
      tabId: 89,
    });
    await policy.freezeForDisconnect("cs_live", "conn_live", "eof");
    expect(policy.getEarliestGraceExpiryMs()).toBe(6_000);
    nowMs = 6_001;
    const expired = await policy.expireFrozenLeases();
    expect(expired.map((l) => l.tabId)).toEqual([89]);
    expect(policy.getEarliestGraceExpiryMs()).toBeNull();

    // Resuming onto a retired destination connection must be refused before rotating.
    const r = await policy.createLease({
      session: "sess_ret",
      ownerConnectionId: "conn_old",
      clientSessionId: "cs_ret",
      tabId: 90,
    });
    await policy.freezeForDisconnect("cs_ret", "conn_old", "drop");
    policy.retireConnection("cs_ret", "conn_dead_dest");
    expect(
      await policy.resumeClaims("cs_ret", "conn_dead_dest", [
        { session: "sess_ret", resumeCredential: r.resumeCredential },
      ]),
    ).toEqual([]);
    // Original credential must remain unrotated and usable on a fresh connection.
    const okResume = await policy.resumeClaims("cs_ret", "conn_fresh", [
      { session: "sess_ret", resumeCredential: r.resumeCredential },
    ]);
    expect(okResume).toHaveLength(1);
  });

  it("rolls back createLease, swapLeaseForTakeover, and bumpDocumentGeneration on failed persist(), and enforces OwnershipToken fencing", async () => {
    let failNextSet = false;
    const base = createMemoryStorage();
    const storage: SessionStorageLike = {
      get: (k) => base.get(k),
      set: async (items) => {
        if (failNextSet) {
          failNextSet = false;
          throw new Error("storage quota exceeded");
        }
        return base.set(items);
      },
    };
    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      randomHex: makeHexSequence(),
    });

    // 1. createLease rolls back on persist failure.
    failNextSet = true;
    await expect(
      policy.createLease({
        session: "sess_fail",
        ownerConnectionId: "conn_1",
        clientSessionId: "cs_1",
        tabId: 50,
      }),
    ).rejects.toThrow("storage quota exceeded");
    expect(policy.getLeaseForTab(50)).toBeUndefined();

    // 2. Valid lease created cleanly.
    const leaseA = await policy.createLease({
      session: "sess_a",
      ownerConnectionId: "conn_a",
      clientSessionId: "cs_a",
      tabId: 51,
    });
    const tokenA = policy.makeOwnershipToken(leaseA);
    expect(policy.isLeaseCurrent(tokenA)).toBe(true);

    // 3. swapLeaseForTakeover rolls back on persist failure, keeping leaseA intact.
    failNextSet = true;
    await expect(
      policy.swapLeaseForTakeover({
        session: "sess_b",
        ownerConnectionId: "conn_b",
        clientSessionId: "cs_b",
        tabId: 51,
        expectedLeaseGeneration: leaseA.leaseGeneration,
      }),
    ).rejects.toThrow("storage quota exceeded");
    expect(policy.isLeaseCurrent(tokenA)).toBe(true);
    expect(policy.getLeaseForTab(51)?.session).toBe("sess_a");

    // 4. bumpDocumentGeneration keeps monotonic in-memory bump on persist failure (no rollback).
    failNextSet = true;
    await expect(policy.bumpDocumentGeneration(51, leaseA.leaseGeneration)).rejects.toThrow(
      "storage quota exceeded",
    );
    expect(policy.getDocumentGeneration(51)).toBe("2");

    // 5. Valid swap invalidates tokenA and fences stale bumpDocumentGeneration.
    const swapped = await policy.swapLeaseForTakeover({
      session: "sess_b",
      ownerConnectionId: "conn_b",
      clientSessionId: "cs_b",
      tabId: 51,
      expectedLeaseGeneration: leaseA.leaseGeneration,
    });
    expect(swapped.displaced?.session).toBe("sess_a");
    expect(policy.isLeaseCurrent(tokenA)).toBe(false);
    expect(policy.isLeaseCurrent(policy.makeOwnershipToken(swapped.lease))).toBe(true);

    // Stale leaseGeneration bump MUST be a no-op (minDocGenByTab stays at "2", never regresses to "1").
    expect(await policy.bumpDocumentGeneration(51, leaseA.leaseGeneration)).toBe("2");
    expect(policy.getDocumentGeneration(51)).toBe("2");
    // Current owner's bump advances from "2" to "3".
    expect(await policy.bumpDocumentGeneration(51, swapped.lease.leaseGeneration)).toBe("3");
    expect(policy.getDocumentGeneration(51)).toBe("3");
  });

  it("Round 2: isProtectedOriginUrl, serialized lease tx isolation, expectedLeaseGeneration release, and dirty retry on bump", async () => {
    const base = createMemoryStorage();
    let failFirstSet = false;
    let releaseFirstSet!: () => void;
    let blockFirstSet = false;
    const snapshots: Array<unknown> = [];

    const storage: SessionStorageLike = {
      get: (k) => base.get(k),
      set: async (items) => {
        snapshots.push(JSON.parse(JSON.stringify(items)));
        if (blockFirstSet) {
          blockFirstSet = false;
          await new Promise<void>((resolve) => {
            releaseFirstSet = resolve;
          });
        }
        if (failFirstSet) {
          failFirstSet = false;
          throw new Error("transient persist error");
        }
        return base.set(items);
      },
    };

    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      randomHex: makeHexSequence(),
    });

    // 1. isProtectedOriginUrl contract.
    expect(policy.isProtectedOriginUrl(`chrome-extension://${OWN_EXT_ID}/popup.html`)).toBe(true);
    expect(policy.isProtectedOriginUrl(`chrome-extension://${OTHER_EXT_ID}/index.html`)).toBe(true);
    expect(policy.isProtectedOriginUrl("chrome://settings")).toBe(true);
    expect(policy.isProtectedOriginUrl("chrome-untrusted://media-app")).toBe(true);
    expect(policy.isProtectedOriginUrl("devtools://devtools/bundled/inspector.html")).toBe(true);
    expect(policy.isProtectedOriginUrl("edge://settings")).toBe(true);
    expect(policy.isProtectedOriginUrl("brave://settings")).toBe(true);
    expect(policy.isProtectedOriginUrl("view-source:https://example.com")).toBe(true);
    expect(policy.isProtectedOriginUrl("chrome-search://local-ntp")).toBe(true);
    expect(policy.isProtectedOriginUrl("file:///etc/passwd")).toBe(true);
    expect(policy.isProtectedOriginUrl("https://chromewebstore.google.com/detail/a/b")).toBe(true);
    expect(policy.isProtectedOriginUrl("https://microsoftedge.microsoft.com/addons/detail/a")).toBe(true);

    expect(policy.isProtectedOriginUrl("http://127.0.0.1:8080/a")).toBe(false);
    expect(policy.isProtectedOriginUrl("https://example.com/")).toBe(false);
    expect(policy.isProtectedOriginUrl("about:srcdoc")).toBe(false);
    expect(policy.isProtectedOriginUrl("about:blank")).toBe(false);
    expect(policy.isProtectedOriginUrl("data:text/html,hi")).toBe(false);
    expect(policy.isProtectedOriginUrl("blob:https://example.com/1")).toBe(false);
    expect(policy.isProtectedOriginUrl("javascript:void(0)")).toBe(false);
    expect(policy.isProtectedOriginUrl("")).toBe(false);

    // 2. withLeaseTx prevents Tab B from snapshotting Tab A's uncommitted failed takeover.
    const a1 = await policy.createLease({
      session: "sess_a1",
      ownerConnectionId: "conn_a1",
      clientSessionId: "cs_a1",
      tabId: 101,
    });
    snapshots.length = 0;
    blockFirstSet = true;
    failFirstSet = true;
    const failedTakeover = policy.swapLeaseForTakeover({
      session: "sess_a2",
      ownerConnectionId: "conn_a2",
      clientSessionId: "cs_a2",
      tabId: 101,
      expectedLeaseGeneration: a1.leaseGeneration,
    });
    const tabB = policy.createLease({
      session: "sess_b",
      ownerConnectionId: "conn_b",
      clientSessionId: "cs_b",
      tabId: 102,
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    releaseFirstSet();
    await expect(failedTakeover).rejects.toThrow("transient persist error");
    await tabB;

    // Tab B's persisted snapshot MUST contain sess_a1 (NOT failed sess_a2).
    const lastDump = base.dump ? base.dump() : await base.get(null);
    const persisted = lastDump["agy_m1_leases_v1"] as { leases: Array<{ tabId: number; session: string }> };
    expect(persisted.leases.find((l) => l.tabId === 101)?.session).toBe("sess_a1");
    expect(persisted.leases.find((l) => l.tabId === 102)?.session).toBe("sess_b");

    // 3. expectedLeaseGeneration fences releaseTabLease.
    expect(
      await policy.releaseTabLease(101, "sess_a1", "stale", "999"),
    ).toBeUndefined();
    expect(policy.getLeaseForTab(101)?.session).toBe("sess_a1");
    expect(
      await policy.releaseTabLease(101, "sess_a1", "exact", a1.leaseGeneration),
    ).toBeDefined();
    expect(policy.getLeaseForTab(101)).toBeUndefined();

    // 4. bumpDocumentGeneration marks dirty and retries on the next tx.
    const l102 = policy.getLeaseForTab(102)!;
    failFirstSet = true;
    await expect(policy.bumpDocumentGeneration(102, l102.leaseGeneration)).rejects.toThrow(
      "transient persist error",
    );
    expect(policy.getDocumentGeneration(102)).toBe("2");
    // Next tx flushes the dirty documentGeneration to storage.
    await policy.updateAttachmentGeneration(102, "7");
    const flushed = await base.get("agy_m1_leases_v1");
    const flushedLeases = (flushed["agy_m1_leases_v1"] as { leases: Array<{ tabId: number; documentGeneration: string }> }).leases;
    expect(flushedLeases.find((l) => l.tabId === 102)?.documentGeneration).toBe("2");
  });

  it("Round 3: failed resumeClaims restores frozen lease & credential, and bumpDocumentGeneration advances synchronously during blocked tx", async () => {
    const base = createMemoryStorage();
    let failNextSet = false;
    let blockNextSet = false;
    let releaseBlockedSet!: () => void;

    const storage: SessionStorageLike = {
      get: (k) => base.get(k),
      set: async (items) => {
        if (blockNextSet) {
          blockNextSet = false;
          await new Promise<void>((resolve) => {
            releaseBlockedSet = resolve;
          });
        }
        if (failNextSet) {
          failNextSet = false;
          throw new Error("persist failed");
        }
        return base.set(items);
      },
    };

    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      randomHex: makeHexSequence(),
    });

    // 1. Failed resumeClaims persistence restores prior frozen lease & credential.
    const l1 = await policy.createLease({
      session: "sess_resume_rb",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 201,
    });
    await policy.freezeForDisconnect("cs_1", "conn_1", "eof");
    const frozenBefore = policy.getLeaseForTab(201)!;
    expect(frozenBefore.frozenAtMs).toBeDefined();

    failNextSet = true;
    await expect(
      policy.resumeClaims("cs_1", "conn_2", [
        { session: "sess_resume_rb", resumeCredential: l1.resumeCredential },
      ]),
    ).rejects.toThrow("persist failed");

    const afterFailedResume = policy.getLeaseForTab(201)!;
    expect(afterFailedResume.ownerConnectionId).toBe("conn_1");
    expect(afterFailedResume.resumeCredential).toBe(l1.resumeCredential);
    expect(afterFailedResume.frozenAtMs).toBe(frozenBefore.frozenAtMs);
    expect(afterFailedResume.graceExpiresAtMs).toBe(frozenBefore.graceExpiresAtMs);

    // 2. bumpDocumentGeneration bumps synchronously even while another tab's tx is blocked.
    await policy.createLease({
      session: "sess_other",
      ownerConnectionId: "conn_o",
      clientSessionId: "cs_o",
      tabId: 202,
    });
    blockNextSet = true;
    const blockedTx = policy.updateAttachmentGeneration(202, "9");
    await new Promise<void>((r) => setTimeout(r, 0));
    const bumpPromise = policy.bumpDocumentGeneration(201);
    // Synchronously visible BEFORE blockedTx releases!
    expect(policy.getDocumentGeneration(201)).toBe("2");
    releaseBlockedSet();
    await Promise.all([blockedTx, bumpPromise]);
    expect(policy.getDocumentGeneration(201)).toBe("2");
  });

  it("Round 4: minDocGenByTab prevents documentGeneration regression on failed resumeClaims, swapLeaseForTakeover, and releaseTabLease rollbacks", async () => {
    const base = createMemoryStorage();
    let blockNextSet = false;
    let failBlockedSet = false;
    let releaseBlockedSet!: () => void;

    const storage: SessionStorageLike = {
      get: (k) => base.get(k),
      set: async (items) => {
        if (blockNextSet) {
          blockNextSet = false;
          await new Promise<void>((resolve) => {
            releaseBlockedSet = resolve;
          });
          if (failBlockedSet) {
            failBlockedSet = false;
            throw new Error("rollback trigger");
          }
        }
        return base.set(items);
      },
    };

    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      randomHex: makeHexSequence(),
    });

    // 1. Failed resumeClaims rollback while tab navigates -> stays at "2".
    const l1 = await policy.createLease({
      session: "sess_r4_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 301,
    });
    await policy.freezeForDisconnect("cs_1", "conn_1", "eof");
    blockNextSet = true;
    failBlockedSet = true;
    const failedResume = policy.resumeClaims("cs_1", "conn_2", [
      { session: "sess_r4_1", resumeCredential: l1.resumeCredential },
    ]);
    await new Promise<void>((r) => setTimeout(r, 0));
    const bump1 = policy.bumpDocumentGeneration(301);
    expect(policy.getDocumentGeneration(301)).toBe("2");
    releaseBlockedSet();
    await expect(failedResume).rejects.toThrow("rollback trigger");
    await bump1;
    expect(policy.getDocumentGeneration(301)).toBe("2");
    expect(policy.getLeaseForTab(301)?.documentGeneration).toBe("2");

    // 2. Failed swapLeaseForTakeover rollback while tab navigates -> stays at "2".
    const l2 = await policy.createLease({
      session: "sess_r4_2",
      ownerConnectionId: "conn_2",
      clientSessionId: "cs_2",
      tabId: 302,
    });
    blockNextSet = true;
    failBlockedSet = true;
    const failedSwap = policy.swapLeaseForTakeover({
      session: "sess_r4_2b",
      ownerConnectionId: "conn_2b",
      clientSessionId: "cs_2b",
      tabId: 302,
      expectedLeaseGeneration: l2.leaseGeneration,
    });
    await new Promise<void>((r) => setTimeout(r, 0));
    const bump2 = policy.bumpDocumentGeneration(302);
    expect(policy.getDocumentGeneration(302)).toBe("2");
    releaseBlockedSet();
    await expect(failedSwap).rejects.toThrow("rollback trigger");
    await bump2;
    expect(policy.getDocumentGeneration(302)).toBe("2");
    expect(policy.getLeaseForTab(302)?.documentGeneration).toBe("2");

    // 3. Failed releaseTabLease rollback while tab navigates (record temporarily absent!) -> stays at "2".
    const l3 = await policy.createLease({
      session: "sess_r4_3",
      ownerConnectionId: "conn_3",
      clientSessionId: "cs_3",
      tabId: 303,
    });
    blockNextSet = true;
    failBlockedSet = true;
    const failedRelease = policy.releaseTabLease(303, "sess_r4_3", "rel", l3.leaseGeneration);
    await new Promise<void>((r) => setTimeout(r, 0));
    // Lease record is temporarily deleted in memory; bump MUST still advance minDocGenByTab!
    const bump3 = policy.bumpDocumentGeneration(303);
    expect(policy.getDocumentGeneration(303)).toBe("2");
    releaseBlockedSet();
    await expect(failedRelease).rejects.toThrow("rollback trigger");
    await bump3;
    expect(policy.getDocumentGeneration(303)).toBe("2");
    expect(policy.getLeaseForTab(303)?.documentGeneration).toBe("2");
  });

  it("Round 5: hydrated docGen seeded before rollback, unleased nav does 0 storage writes, clearTabNavFloor resets floor, and about:blank requires literal bare string", async () => {
    const base = createMemoryStorage();
    let setCalls = 0;
    let blockNextSet = false;
    let failBlockedSet = false;
    let releaseBlockedSet!: () => void;

    const storage: SessionStorageLike = {
      get: (k) => base.get(k),
      set: async (items) => {
        setCalls += 1;
        if (blockNextSet) {
          blockNextSet = false;
          await new Promise<void>((resolve) => {
            releaseBlockedSet = resolve;
          });
          if (failBlockedSet) {
            failBlockedSet = false;
            throw new Error("rollback trigger");
          }
        }
        return base.set(items);
      },
    };

    // 1. about:blank literal bare check matches target-resolver.ts.
    expect(checkUrlAllowed("about:blank", OWN_EXT_ID).ok).toBe(true);
    expect(checkUrlAllowed("ABOUT:BLANK", OWN_EXT_ID).ok).toBe(true);
    expect(checkUrlAllowed("about:blank#", OWN_EXT_ID).ok).toBe(false);
    expect(checkUrlAllowed("about:blank?", OWN_EXT_ID).ok).toBe(false);
    expect(checkUrlAllowed("about:blank#frag", OWN_EXT_ID).ok).toBe(false);

    // 2. Seed persisted lease at documentGeneration "7" and hydrate.
    await base.set({
      agy_m1_leases_v1: {
        nextLeaseGeneration: "10",
        leases: [
          {
            session: "sess_h7",
            ownerConnectionId: "conn_h7",
            clientSessionId: "cs_h7",
            tabId: 401,
            leaseGeneration: "9",
            documentGeneration: "7",
            resumeCredential: "a".repeat(64),
          },
        ],
      },
    });
    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      randomHex: makeHexSequence(),
    });
    await policy.load();
    expect(policy.getDocumentGeneration(401)).toBe("7");

    // Failed releaseTabLease with intervening nav -> "8" (never "7").
    blockNextSet = true;
    failBlockedSet = true;
    const relP = policy.releaseTabLease(401, "sess_h7", "rel", "9");
    await new Promise<void>((r) => setTimeout(r, 0));
    const bumpRel = policy.bumpDocumentGeneration(401);
    expect(policy.getDocumentGeneration(401)).toBe("8");
    releaseBlockedSet();
    await expect(relP).rejects.toThrow("rollback trigger");
    await bumpRel;
    expect(policy.getDocumentGeneration(401)).toBe("8");
    expect(policy.getLeaseForTab(401)?.documentGeneration).toBe("8");

    // Failed swapLeaseForTakeover with intervening nav -> "9" (never "8").
    // Block & fail specifically the write containing sess_h7b (skipping any leading dirty flush).
    let matchSessionToFail: string | null = "sess_h7b";
    let releaseSwapBlocked!: () => void;
    const origSet = storage.set;
    storage.set = async (items) => {
      const state = items["agy_m1_leases_v1"] as { leases?: Array<{ session: string }> } | undefined;
      if (
        matchSessionToFail !== null &&
        state?.leases?.some((l) => l.session === matchSessionToFail)
      ) {
        matchSessionToFail = null;
        await new Promise<void>((resolve) => {
          releaseSwapBlocked = resolve;
        });
        throw new Error("rollback trigger");
      }
      return origSet(items);
    };
    const swapP = policy.swapLeaseForTakeover({
      session: "sess_h7b",
      ownerConnectionId: "conn_h7b",
      clientSessionId: "cs_h7b",
      tabId: 401,
      expectedLeaseGeneration: "9",
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    const bumpSwap = policy.bumpDocumentGeneration(401);
    expect(policy.getDocumentGeneration(401)).toBe("9");
    releaseSwapBlocked();
    await expect(swapP).rejects.toThrow("rollback trigger");
    await bumpSwap;
    expect(policy.getDocumentGeneration(401)).toBe("9");
    expect(policy.getLeaseForTab(401)?.documentGeneration).toBe("9");

    // 3. Unleased tab navigations perform 0 storage writes.
    setCalls = 0;
    expect(await policy.bumpDocumentGeneration(999)).toBe("2");
    expect(await policy.bumpDocumentGeneration(999)).toBe("3");
    expect(setCalls).toBe(0);
    expect(policy.getDocumentGeneration(999)).toBe("3");

    // 4. clearTabNavFloor removes closed-tab floor.
    policy.clearTabNavFloor(999);
    expect(policy.getDocumentGeneration(999)).toBe("1");
  });

  it("Round 6: compensating persist makes clamped documentGeneration durable immediately after transient rollback failure", async () => {
    const base = createMemoryStorage();
    let blockNextSet = false;
    let failBlockedSetOnce = false;
    let releaseBlockedSet!: () => void;

    const storage: SessionStorageLike = {
      get: (k) => base.get(k),
      set: async (items) => {
        if (blockNextSet) {
          blockNextSet = false;
          await new Promise<void>((resolve) => {
            releaseBlockedSet = resolve;
          });
          if (failBlockedSetOnce) {
            failBlockedSetOnce = false;
            throw new Error("transient release failure");
          }
        }
        return base.set(items);
      },
    };

    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      randomHex: makeHexSequence(),
    });
    const lease = await policy.createLease({
      session: "sess_r6",
      ownerConnectionId: "conn_r6",
      clientSessionId: "cs_r6",
      tabId: 501,
      documentGeneration: "7",
    });

    // Fail releaseTabLease once while tab navigates from "7" -> "8".
    blockNextSet = true;
    failBlockedSetOnce = true;
    const relP = policy.releaseTabLease(501, lease.session, "rel", lease.leaseGeneration);
    await new Promise<void>((r) => setTimeout(r, 0));
    // Intervening navigation advances minDocGenByTab to 8 while lease is deleted in memory.
    const bumpP = policy.bumpDocumentGeneration(501);
    expect(policy.getDocumentGeneration(501)).toBe("8");
    releaseBlockedSet();
    await expect(relP).rejects.toThrow("transient release failure");
    await bumpP;

    // In-memory restored lease has "8".
    expect(policy.getLeaseForTab(501)?.documentGeneration).toBe("8");

    // Fresh MinPolicy instance loading from storage MUST immediately see "8" (never "7").
    const reloaded = new MinPolicy({ storage, ownExtensionId: OWN_EXT_ID });
    await reloaded.load();
    expect(reloaded.getLeaseForTab(501)?.documentGeneration).toBe("8");
    expect(reloaded.getDocumentGeneration(501)).toBe("8");
  });

  it("updateAttachmentGenerationIfMatches updates conditionally without racing takeovers", async () => {
    const storage = createMemoryStorage();
    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      randomHex: makeHexSequence(),
    });

    // Missing tab returns false.
    expect(await policy.updateAttachmentGenerationIfMatches(600, undefined, "1")).toBe(false);

    await policy.createLease({
      session: "sess_cas",
      ownerConnectionId: "conn_cas",
      clientSessionId: "cs_cas",
      tabId: 600,
    });

    // Matching undefined -> "1" succeeds and persists.
    expect(await policy.updateAttachmentGenerationIfMatches(600, undefined, "1")).toBe(true);
    expect(policy.getLeaseForTab(600)?.attachmentGeneration).toBe("1");

    // Mismatched expectedGen returns false and leaves generation intact.
    expect(await policy.updateAttachmentGenerationIfMatches(600, "99", "2")).toBe(false);
    expect(policy.getLeaseForTab(600)?.attachmentGeneration).toBe("1");

    // Matching "1" -> "2" succeeds, then "2" -> undefined clears it.
    expect(await policy.updateAttachmentGenerationIfMatches(600, "1", "2")).toBe(true);
    expect(policy.getLeaseForTab(600)?.attachmentGeneration).toBe("2");
    expect(await policy.updateAttachmentGenerationIfMatches(600, "2", undefined)).toBe(true);
    expect(policy.getLeaseForTab(600)?.attachmentGeneration).toBeUndefined();

    const reloaded = new MinPolicy({ storage, ownExtensionId: OWN_EXT_ID });
    await reloaded.load();
    expect(reloaded.getLeaseForTab(600)?.attachmentGeneration).toBeUndefined();

    // Persist failure rolls back in-memory attachmentGeneration (both set and clear).
    expect(await policy.updateAttachmentGenerationIfMatches(600, undefined, "10")).toBe(true);
    const origSet = storage.set.bind(storage);
    storage.set = async () => {
      throw new Error("quota exceeded");
    };
    await expect(policy.updateAttachmentGenerationIfMatches(600, "10", "11")).rejects.toThrow(
      "quota exceeded",
    );
    expect(policy.getLeaseForTab(600)?.attachmentGeneration).toBe("10");

    await expect(policy.updateAttachmentGenerationIfMatches(600, "10", undefined)).rejects.toThrow(
      "quota exceeded",
    );
    expect(policy.getLeaseForTab(600)?.attachmentGeneration).toBe("10");

    storage.set = origSet;
    expect(await policy.updateAttachmentGenerationIfMatches(600, "10", undefined)).toBe(true);
    expect(policy.getLeaseForTab(600)?.attachmentGeneration).toBeUndefined();
  });

  it("M4: runs Layer 1 hard-blocks before domainRuleChecker, exempts about:blank, and supports isExplicitlyBlockedUrl", () => {
    const domainRuleChecker = vi.fn((parsed: URL) =>
      parsed.hostname === "blocked.example"
        ? makeProtocolError("ACTION_DENIED_BY_POLICY", "Blocked by rule.", "not_started", false)
        : null,
    );
    const explicitBlockChecker = vi.fn((parsed: URL) =>
      parsed.hostname === "explicit-block.example"
        ? makeProtocolError("ACTION_DENIED_BY_POLICY", "Explicit block.", "not_started", false)
        : null,
    );

    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    policy.setDomainRuleChecker(domainRuleChecker);
    policy.setExplicitBlockChecker(explicitBlockChecker);

    // Layer 1 always wins and never calls domainRuleChecker.
    expect(policy.checkUrlAllowed(`chrome-extension://${OWN_EXT_ID}/popup.html`)).toMatchObject({
      ok: false,
      error: { code: "OWN_ORIGIN_BLOCKED", outcome: "not_started" },
    });
    expect(policy.checkUrlAllowed("chrome://settings")).toMatchObject({
      ok: false,
      error: { code: "PROTECTED_ORIGIN", outcome: "not_started" },
    });
    expect(domainRuleChecker).not.toHaveBeenCalled();

    // about:blank is exempt from Layer 2.
    expect(policy.checkUrlAllowed("about:blank")).toMatchObject({ ok: true });
    expect(domainRuleChecker).not.toHaveBeenCalled();

    // Layer 2 returns ACTION_DENIED_BY_POLICY (not_started).
    expect(policy.checkUrlAllowed("https://blocked.example/path")).toMatchObject({
      ok: false,
      error: { code: "ACTION_DENIED_BY_POLICY", outcome: "not_started" },
    });
    expect(policy.checkUrlAllowed("https://allowed.example/path")).toMatchObject({ ok: true });

    // Explicit block check helper for screenshot policy.
    expect(policy.isExplicitlyBlockedUrl("https://explicit-block.example/embed")).toBe(true);
    expect(policy.isExplicitlyBlockedUrl("https://unlisted.example/embed")).toBe(false);
    expect(policy.isExplicitlyBlockedUrl("about:blank")).toBe(false);
    expect(policy.isExplicitlyBlockedUrl("not-a-url")).toBe(false);
  });

  it("M4-R5: setPaused(false) keeps isPaused() true on persist failure and when superseded by concurrent setPaused(true)", async () => {
    const base = createMemoryStorage();
    let failNextSet = false;
    let holdNextResumeSet = false;
    let releaseResumeSet!: () => void;
    let resumeStartedResolve!: () => void;
    const resumeStarted = new Promise<void>((resolve) => {
      resumeStartedResolve = resolve;
    });

    const storage: SessionStorageLike = {
      get: (k) => base.get(k),
      set: async (items) => {
        if (failNextSet) {
          failNextSet = false;
          throw new Error("storage write failed");
        }
        const pausePayload = items["agy_m1_paused_v1"] as { paused?: boolean } | undefined;
        if (holdNextResumeSet && pausePayload?.paused === false) {
          holdNextResumeSet = false;
          resumeStartedResolve();
          await new Promise<void>((resolve) => {
            releaseResumeSet = resolve;
          });
        }
        return base.set(items);
      },
    };

    const policy = new MinPolicy({ storage, ownExtensionId: OWN_EXT_ID });
    await policy.setPaused(true, "initial_pause");
    expect(policy.isPaused()).toBe(true);

    // Failed setPaused(false) must keep in-memory pause latched.
    failNextSet = true;
    await expect(policy.setPaused(false)).rejects.toThrow("storage write failed");
    expect(policy.isPaused()).toBe(true);
    expect(policy.getPauseReason()).toBe("initial_pause");

    // Concurrent setPaused(true) while setPaused(false) is in flight wins and persists.
    holdNextResumeSet = true;
    const resumePromise = policy.setPaused(false);
    await resumeStarted;

    const pausePromise = policy.setPaused(true, "concurrent_pause");
    expect(policy.isPaused()).toBe(true);
    expect(policy.getPauseReason()).toBe("concurrent_pause");

    releaseResumeSet();
    await Promise.all([resumePromise, pausePromise]);

    expect(policy.isPaused()).toBe(true);
    expect(policy.getPauseReason()).toBe("concurrent_pause");

    const reloaded = new MinPolicy({ storage, ownExtensionId: OWN_EXT_ID });
    await reloaded.load();
    expect(reloaded.isPaused()).toBe(true);
    expect(reloaded.getPauseReason()).toBe("concurrent_pause");

    // Uncontested setPaused(false) clears memory only after persistence succeeds.
    await policy.setPaused(false);
    expect(policy.isPaused()).toBe(false);
    expect(policy.getPauseReason()).toBeNull();
  });

  it("supports lost-HelloAck recovery via previousResumeCredential while frozen and purges it on first verified request", async () => {
    const storage = createMemoryStorage();
    const randomHex = makeHexSequence();
    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      graceMs: DEFAULT_LEASE_GRACE_MS,
      randomHex,
    });

    const initial = await policy.createLease({
      session: "sess_lost_ack",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 77,
    });
    const credA = initial.resumeCredential;

    // Disconnect conn_1 and resume on conn_2 (rotating credA -> credB), simulating lost HelloAck.
    expect(await policy.freezeForDisconnect("cs_1", "conn_1", "eof")).toBe(1);
    const firstResume = await policy.resumeClaims("cs_1", "conn_2", [
      { session: "sess_lost_ack", resumeCredential: credA },
    ]);
    expect(firstResume).toHaveLength(1);
    const credB = firstResume[0]!.resumeCredential;
    expect(credB).not.toBe(credA);

    // While conn_2 is active (not frozen), replaying credA MUST be rejected.
    const activeReplay = await policy.resumeClaims("cs_1", "conn_3", [
      { session: "sess_lost_ack", resumeCredential: credA },
    ]);
    expect(activeReplay).toEqual([]);

    // conn_2 disconnects BEFORE executing any verified request -> lease is frozen with previousResumeCredential = credA.
    expect(await policy.freezeForDisconnect("cs_1", "conn_2", "lost_ack_eof")).toBe(1);

    // Persist/reload preserves valid previousResumeCredential internally.
    const reloaded = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      graceMs: DEFAULT_LEASE_GRACE_MS,
      randomHex,
    });
    await reloaded.load();
    expect(reloaded.getLeaseForTab(77)?.previousResumeCredential).toBe(credA);

    // Recovery using credA succeeds while frozen and rotates to credC.
    const recovery = await reloaded.resumeClaims("cs_1", "conn_3", [
      { session: "sess_lost_ack", resumeCredential: credA },
    ]);
    expect(recovery).toHaveLength(1);
    const credC = recovery[0]!.resumeCredential;
    expect(credC).not.toBe(credA);
    expect(credC).not.toBe(credB);

    // First verified request on conn_3 synchronously deletes previousResumeCredential and persists.
    const verified = reloaded.verifyLeaseOwner(77, "sess_lost_ack", "conn_3");
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.lease.previousResumeCredential).toBeUndefined();
    }
    await reloaded.waitForPendingLeaseMutations();
    expect(reloaded.getLeaseForTab(77)?.previousResumeCredential).toBeUndefined();

    // After a later disconnect, credA can NEVER be replayed again.
    expect(await reloaded.freezeForDisconnect("cs_1", "conn_3", "later_eof")).toBe(1);
    const postVerifyReplay = await reloaded.resumeClaims("cs_1", "conn_4", [
      { session: "sess_lost_ack", resumeCredential: credA },
    ]);
    expect(postVerifyReplay).toEqual([]);

    // Current credential credC still resumes cleanly.
    const validResume = await reloaded.resumeClaims("cs_1", "conn_4", [
      { session: "sess_lost_ack", resumeCredential: credC },
    ]);
    expect(validResume).toHaveLength(1);
  });

  it("drops malformed persisted previousResumeCredential records on load", async () => {
    const storage = createMemoryStorage();
    await storage.set({
      agy_m1_leases_v1: {
        nextLeaseGeneration: "2",
        leases: [
          {
            session: "sess_bad_prev",
            ownerConnectionId: "conn_1",
            clientSessionId: "cs_1",
            tabId: 88,
            leaseGeneration: "1",
            documentGeneration: "1",
            resumeCredential: "a".repeat(64),
            previousResumeCredential: "not-hex",
          },
        ],
      },
    });
    const policy = new MinPolicy({ storage, ownExtensionId: OWN_EXT_ID });
    await policy.load();
    expect(policy.getLeaseForTab(88)).toBeUndefined();
  });

  it("classifies TAB_LEASE_CONFLICT with distinct messages, retryability, and details", async () => {
    const storage = createMemoryStorage();
    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      graceMs: DEFAULT_LEASE_GRACE_MS,
      randomHex: makeHexSequence(),
    });
    const lease = await policy.createLease({
      session: "sess_owner",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 12,
    });

    // Active + mismatched session.
    const activeMismatchSess = policy.verifyLeaseOwner(12, "sess_other", "conn_1");
    expect(activeMismatchSess.ok).toBe(false);
    if (!activeMismatchSess.ok) {
      expect(activeMismatchSess.error.code).toBe("TAB_LEASE_CONFLICT");
      expect(activeMismatchSess.error.retryable).toBe(false);
      expect(activeMismatchSess.error.message).toContain(`generation ${lease.leaseGeneration}`);
      expect(activeMismatchSess.error.details).toEqual({
        leaseGeneration: lease.leaseGeneration,
        reason: "session_mismatch",
      });
    }

    // Active + matching session + mismatched connectionId.
    const activeMismatchConn = policy.verifyLeaseOwner(12, "sess_owner", "conn_other");
    expect(activeMismatchConn.ok).toBe(false);
    if (!activeMismatchConn.ok) {
      expect(activeMismatchConn.error.code).toBe("TAB_LEASE_CONFLICT");
      expect(activeMismatchConn.error.retryable).toBe(false);
      expect(activeMismatchConn.error.message).toContain("takeover: true");
      expect(activeMismatchConn.error.details).toEqual({
        leaseGeneration: lease.leaseGeneration,
        reason: "connection_mismatch",
      });
    }

    // Freeze lease.
    await policy.freezeForDisconnect("cs_1", "conn_1", "drop");

    // Frozen + matching session + same connection -> retryable: true.
    const frozenMatch = policy.verifyLeaseOwner(12, "sess_owner", "conn_1");
    expect(frozenMatch.ok).toBe(false);
    if (!frozenMatch.ok) {
      expect(frozenMatch.error.code).toBe("TAB_LEASE_CONFLICT");
      expect(frozenMatch.error.retryable).toBe(true);
      expect(frozenMatch.error.message).toContain(`generation ${lease.leaseGeneration}`);
      expect(frozenMatch.error.details).toEqual({
        leaseGeneration: lease.leaseGeneration,
        reason: "lease_frozen_awaiting_resume",
      });
    }

    // Frozen + matching session + different connection -> retryable: false, hints takeover: true.
    const frozenDiffConn = policy.verifyLeaseOwner(12, "sess_owner", "conn_2");
    expect(frozenDiffConn.ok).toBe(false);
    if (!frozenDiffConn.ok) {
      expect(frozenDiffConn.error.code).toBe("TAB_LEASE_CONFLICT");
      expect(frozenDiffConn.error.retryable).toBe(false);
      expect(frozenDiffConn.error.message).toContain(`generation ${lease.leaseGeneration}`);
      expect(frozenDiffConn.error.message).toContain("takeover: true");
      expect(frozenDiffConn.error.details).toEqual({
        leaseGeneration: lease.leaseGeneration,
        reason: "lease_frozen_different_connection",
      });
    }

    // Frozen + mismatched session -> retryable: false.
    const frozenMismatch = policy.verifyLeaseOwner(12, "sess_other", "conn_2");
    expect(frozenMismatch.ok).toBe(false);
    if (!frozenMismatch.ok) {
      expect(frozenMismatch.error.code).toBe("TAB_LEASE_CONFLICT");
      expect(frozenMismatch.error.retryable).toBe(false);
      expect(frozenMismatch.error.details).toEqual({
        leaseGeneration: lease.leaseGeneration,
        reason: "session_mismatch",
      });
    }
  });

  it("ensurePreviousCredentialPurged fails closed on delayed/rejected storage.set() and persists purge durably across reload", async () => {
    const base = createMemoryStorage();
    let holdNextSet = false;
    let rejectHeldSet = false;
    let releaseHeldSet!: () => void;
    let heldSetStartedResolve!: () => void;
    let heldSetStarted = new Promise<void>((resolve) => {
      heldSetStartedResolve = resolve;
    });

    const storage: SessionStorageLike = {
      get: (k) => base.get(k),
      set: async (items) => {
        if (holdNextSet) {
          holdNextSet = false;
          heldSetStartedResolve();
          await new Promise<void>((resolve, reject) => {
            releaseHeldSet = () => {
              if (rejectHeldSet) {
                reject(new Error("purge write failed"));
              } else {
                resolve();
              }
            };
          });
        }
        return base.set(items);
      },
    };

    const randomHex = makeHexSequence();
    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      graceMs: DEFAULT_LEASE_GRACE_MS,
      randomHex,
    });
    const initial = await policy.createLease({
      session: "sess_purge",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 79,
    });
    const credA = initial.resumeCredential;
    await policy.freezeForDisconnect("cs_1", "conn_1", "eof");
    const resumed = await policy.resumeClaims("cs_1", "conn_2", [
      { session: "sess_purge", resumeCredential: credA },
    ]);
    const credB = resumed[0]!.resumeCredential;

    // 1. Mismatched connection/session and frozen state are no-ops.
    await policy.ensurePreviousCredentialPurged(79, "sess_other", "conn_2");
    await policy.ensurePreviousCredentialPurged(79, "sess_purge", "conn_1");
    expect(policy.getLeaseForTab(79)?.previousResumeCredential).toBe(credA);

    // 2. Delayed + rejected storage.set() fails closed and keeps memory + storage consistent.
    holdNextSet = true;
    rejectHeldSet = true;
    let purgeSettled = false;
    const failedPurge = policy
      .ensurePreviousCredentialPurged(79, "sess_purge", "conn_2")
      .finally(() => {
        purgeSettled = true;
      });
    await heldSetStarted;
    expect(purgeSettled).toBe(false);
    releaseHeldSet();
    await expect(failedPurge).rejects.toThrow("purge write failed");
    expect(policy.getLeaseForTab(79)?.previousResumeCredential).toBe(credA);

    const afterFailReload = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      graceMs: DEFAULT_LEASE_GRACE_MS,
      randomHex,
    });
    await afterFailReload.load();
    expect(afterFailReload.getLeaseForTab(79)?.previousResumeCredential).toBe(credA);

    // 3. Delayed + succeeding storage.set() durably removes previousResumeCredential across reload.
    heldSetStarted = new Promise<void>((resolve) => {
      heldSetStartedResolve = resolve;
    });
    holdNextSet = true;
    rejectHeldSet = false;
    let okPurgeSettled = false;
    const okPurge = policy
      .ensurePreviousCredentialPurged(79, "sess_purge", "conn_2")
      .finally(() => {
        okPurgeSettled = true;
      });
    await heldSetStarted;
    expect(okPurgeSettled).toBe(false);
    releaseHeldSet();
    await okPurge;

    const reloaded = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      graceMs: DEFAULT_LEASE_GRACE_MS,
      randomHex,
    });
    await reloaded.load();
    expect(reloaded.getLeaseForTab(79)?.previousResumeCredential).toBeUndefined();

    // After a subsequent disconnect, credA cannot be replayed while credB still resumes.
    expect(await reloaded.freezeForDisconnect("cs_1", "conn_2", "later_eof")).toBe(1);
    expect(
      await reloaded.resumeClaims("cs_1", "conn_3", [
        { session: "sess_purge", resumeCredential: credA },
      ]),
    ).toEqual([]);
    expect(
      await reloaded.resumeClaims("cs_1", "conn_3", [
        { session: "sess_purge", resumeCredential: credB },
      ]),
    ).toHaveLength(1);
  });

  it("waitForPendingLeaseMutations awaits a single snapshot and rejects cleanly on AbortSignal", async () => {
    const base = createMemoryStorage();
    const resolvers: Array<() => void> = [];
    const storage: SessionStorageLike = {
      get: (k) => base.get(k),
      set: async (items) => {
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        return base.set(items);
      },
    };
    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      randomHex: makeHexSequence(),
    });

    // No active mutations resolves immediately.
    await policy.waitForPendingLeaseMutations();

    // Start mutation #1 (held on storage.set).
    const tx1 = policy.createLease({
      session: "sess_w1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 1,
    });
    // Aborting wait rejects cleanly with AbortError.
    const ac = new AbortController();
    const abortedWait = policy.waitForPendingLeaseMutations(ac.signal);
    ac.abort(new Error("cancelled"));
    await expect(abortedWait).rejects.toThrow("cancelled");

    // Snapshot wait resolves after tx1 completes even if tx2 is appended while waiting.
    const snapshotWait = policy.waitForPendingLeaseMutations();
    let tx2Done = false;
    const tx2 = policy
      .createLease({
        session: "sess_w2",
        ownerConnectionId: "conn_1",
        clientSessionId: "cs_1",
        tabId: 2,
      })
      .then((res) => {
        tx2Done = true;
        return res;
      });

    // Resolve tx1 only (tx2 stays blocked on resolvers[1]).
    resolvers.shift()!();
    await tx1;
    await snapshotWait;
    expect(tx2Done).toBe(false);

    // Finish tx2 so no pending promise leaks.
    resolvers.shift()!();
    await tx2;
  });
});
