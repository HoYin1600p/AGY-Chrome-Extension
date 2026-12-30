import { describe, expect, it, vi } from "vitest";
import type { ApprovalStatus } from "../../shared/generated/protocol.js";
import {
  APPROVAL_EXPIRY_ALARM_NAME,
  APPROVALS_STORAGE_KEY,
  DEFAULT_APPROVAL_TTL_MS,
  MAX_PENDING_APPROVALS,
  UNBOUND_TAB_ID,
} from "../m4-constants.js";
import type { ApprovalBindingTuple, ResolvedTargetBinding } from "../m4-ports.js";
import type { SessionStorageLike } from "../min-policy.js";
import {
  APPROVAL_DEFAULT_TTL_MS,
  ApprovalStore,
  SENSITIVE_VALUE_MASK,
  evaluateApprovalWaitTransition,
} from "../approval-store.js";

function createMemoryStorage(): {
  storage: SessionStorageLike;
  data: Map<string, unknown>;
  failNextSet: (err?: Error) => void;
} {
  const data = new Map<string, unknown>();
  let nextErr: Error | null = null;
  const storage: SessionStorageLike = {
    async get(keys) {
      const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : [];
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (data.has(k)) out[k] = structuredClone(data.get(k));
      }
      return out;
    },
    async set(items) {
      if (nextErr) {
        const err = nextErr;
        nextErr = null;
        throw err;
      }
      for (const [k, v] of Object.entries(items)) {
        data.set(k, structuredClone(v));
      }
    },
  };
  return {
    storage,
    data,
    failNextSet: (err = new Error("session write failed")) => {
      nextErr = err;
    },
  };
}

function makeTarget(overrides: Partial<ResolvedTargetBinding> = {}): ResolvedTargetBinding {
  return {
    frameId: "frame-child",
    sessionId: "sess-cdp-1",
    sessionIncarnation: 2,
    childDocRevision: 7,
    backendNodeId: 42,
    ancestorFrameDeps: [
      {
        frameId: "frame-parent",
        sessionId: "sess-parent",
        sessionIncarnation: 1,
        childDocRevision: 3,
      },
    ],
    sensitive: true,
    label: "Password",
    origin: "https://example.com",
    ...overrides,
  };
}

function makeBinding(overrides: Partial<ApprovalBindingTuple> = {}): ApprovalBindingTuple {
  return {
    profileId: "prof_1",
    browserSessionId: "bsess_1",
    clientSessionId: "client_a",
    tabId: 10,
    leaseGeneration: "1",
    attachmentGeneration: "2",
    topDocumentGeneration: "3",
    targetFrameDocumentGeneration: "4",
    authorityRevision: 5,
    origins: ["https://example.com"],
    commandName: "browser_type",
    normalizedParamsHash: "a".repeat(64),
    resolvedTargets: [makeTarget()],
    policyRev: 1,
    ...overrides,
  };
}

function makeHumanDetails(overrides: Record<string, unknown> = {}) {
  return {
    commandName: "browser_type" as const,
    context: "normal_lane" as const,
    tabId: 10,
    origin: "https://example.com/login?token=secret",
    targetOrigins: ["https://example.com"],
    summary: "Type into password field with Bearer abcdef1234",
    actionDescription: "Enter password",
    sensitiveField: true,
    maskedFields: { password: "plaintext-password" },
    ...overrides,
  };
}

describe("ApprovalStore", () => {
  it("uses unified 300_000ms default TTL, persists under APPROVALS_STORAGE_KEY, masks sensitive details, and redacts wire summary", async () => {
    const nowMs = 1_000_000;
    const { storage, data } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => nowMs });

    const created = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding(),
      humanDetails: makeHumanDetails(),
      redactedSummary: "Type Bearer topsecret1234",
    });

    expect(DEFAULT_APPROVAL_TTL_MS).toBe(300_000);
    expect(APPROVAL_DEFAULT_TTL_MS).toBe(DEFAULT_APPROVAL_TTL_MS);
    expect(created.expiresAtMs).toBe(nowMs + 300_000);
    expect(data.has(APPROVALS_STORAGE_KEY)).toBe(true);
    expect(created.summary.summary).not.toContain("topsecret1234");
    expect(created.summary.origin).not.toContain("secret");

    const uiDetails = store.getHumanDetails(created.approvalId);
    expect(uiDetails?.maskedFields?.password).toBe(SENSITIVE_VALUE_MASK);
    expect(uiDetails?.origin).not.toContain("secret");

    // Rehydrates cleanly across SW restart.
    const reloaded = new ApprovalStore({ storage, now: () => nowMs });
    await reloaded.ensureInit();
    expect(reloaded.getSummaryForClient(created.approvalId, "client_a")?.status).toBe("pending");
    expect(reloaded.getSummaryForClient(created.approvalId, "client_b")).toBeNull();
  });

  it("serializes concurrent consume attempts so strictly one succeeds", async () => {
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => 1_000 });
    const binding = makeBinding();

    const created = await store.createGrant({
      context: "normal_lane",
      binding,
      humanDetails: makeHumanDetails(),
      redactedSummary: "Type password",
    });
    await store.approve(created.approvalId);

    const [r1, r2] = await Promise.all([
      store.consume({
        continuation: { approvalId: created.approvalId, operationId: created.operationId },
        binding,
      }),
      store.consume({
        continuation: { approvalId: created.approvalId, operationId: created.operationId },
        binding,
      }),
    ]);

    const successes = [r1, r2].filter((r) => r.ok);
    const failures = [r1, r2].filter((r) => !r.ok);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    if (failures[0] && !failures[0].ok) {
      expect(failures[0].error.code).toBe("APPROVAL_INVALIDATED");
      expect(failures[0].error.outcome).toBe("not_started");
    }
  });

  it("throws without consuming when storage.set fails during consume", async () => {
    const { storage, failNextSet } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => 1_000 });
    const binding = makeBinding();

    const created = await store.createGrant({
      context: "normal_lane",
      binding,
      humanDetails: makeHumanDetails(),
      redactedSummary: "Type password",
    });
    await store.approve(created.approvalId);

    failNextSet(new Error("session quota error"));
    await expect(
      store.consume({
        continuation: { approvalId: created.approvalId, operationId: created.operationId },
        binding,
      }),
    ).rejects.toThrow("session quota error");

    // Grant MUST still be `approved` in memory and consumable once storage recovers.
    expect(store.getSummaryForClient(created.approvalId, "client_a")?.status).toBe("approved");
    const retry = await store.consume({
      continuation: { approvalId: created.approvalId, operationId: created.operationId },
      binding,
    });
    expect(retry.ok).toBe(true);
    expect(store.getSummaryForClient(created.approvalId, "client_a")?.status).toBe("consumed");
  });

  it("invalidates on any mismatch across the 14-field tuple including ancestorFrameDeps", async () => {
    const baseBinding = makeBinding();
    const mutations: Array<{ name: string; binding: ApprovalBindingTuple }> = [
      { name: "leaseGeneration", binding: makeBinding({ leaseGeneration: "99" }) },
      { name: "attachmentGeneration", binding: makeBinding({ attachmentGeneration: "99" }) },
      { name: "topDocumentGeneration", binding: makeBinding({ topDocumentGeneration: "99" }) },
      {
        name: "targetFrameDocumentGeneration",
        binding: makeBinding({ targetFrameDocumentGeneration: "99" }),
      },
      { name: "authorityRevision", binding: makeBinding({ authorityRevision: 6 }) },
      { name: "origins", binding: makeBinding({ origins: ["https://other.example"] }) },
      { name: "commandName", binding: makeBinding({ commandName: "browser_click" }) },
      { name: "normalizedParamsHash", binding: makeBinding({ normalizedParamsHash: "b".repeat(64) }) },
      { name: "policyRev", binding: makeBinding({ policyRev: 2 }) },
      {
        name: "target backendNodeId",
        binding: makeBinding({ resolvedTargets: [makeTarget({ backendNodeId: 999 })] }),
      },
      {
        name: "multi-target ancestorFrameDeps childDocRevision",
        binding: makeBinding({
          resolvedTargets: [
            makeTarget({
              ancestorFrameDeps: [
                {
                  frameId: "frame-parent",
                  sessionId: "sess-parent",
                  sessionIncarnation: 1,
                  childDocRevision: 99,
                },
              ],
            }),
          ],
        }),
      },
      {
        name: "extra target",
        binding: makeBinding({
          resolvedTargets: [makeTarget(), makeTarget({ backendNodeId: 43 })],
        }),
      },
    ];

    for (const m of mutations) {
      const { storage } = createMemoryStorage();
      const store = new ApprovalStore({ storage, now: () => 1_000 });
      const created = await store.createGrant({
        context: "normal_lane",
        binding: baseBinding,
        humanDetails: makeHumanDetails(),
        redactedSummary: `test ${m.name}`,
      });
      await store.approve(created.approvalId);

      const res = await store.consume({
        continuation: { approvalId: created.approvalId, operationId: created.operationId },
        binding: m.binding,
      });
      expect(res.ok, m.name).toBe(false);
      if (!res.ok) {
        expect(res.error.code, m.name).toBe("APPROVAL_INVALIDATED");
      }
      expect(store.getSummaryForClient(created.approvalId, "client_a")?.status, m.name).toBe(
        "invalidated",
      );
    }
  });

  it("supports UNBOUND_TAB_ID=0 and prevents cross-client probing from mutating grants", async () => {
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => 1_000 });
    const binding = makeBinding({
      tabId: UNBOUND_TAB_ID,
      leaseGeneration: null,
      attachmentGeneration: null,
      topDocumentGeneration: null,
      targetFrameDocumentGeneration: null,
      commandName: "browser_tab_open",
      resolvedTargets: [],
    });

    const created = await store.createGrant({
      context: "unbound_tab_open",
      binding,
      humanDetails: makeHumanDetails({ commandName: "browser_tab_open", tabId: UNBOUND_TAB_ID }),
      redactedSummary: "Open tab",
    });
    expect(store.listPendingSummariesForRequester("client_a")).toHaveLength(1);
    expect(store.listPendingSummariesForRequester("client_b")).toHaveLength(0);

    await store.approve(created.approvalId);

    // Cross-client consume fails without invalidating client_a's grant.
    const probe = await store.consume({
      continuation: { approvalId: created.approvalId, operationId: created.operationId },
      binding: { ...binding, clientSessionId: "client_b" },
    });
    expect(probe.ok).toBe(false);
    expect(store.getSummaryForClient(created.approvalId, "client_a")?.status).toBe("approved");

    // Legitimate owner succeeds.
    const ok = await store.consume({
      continuation: { approvalId: created.approvalId, operationId: created.operationId },
      binding,
    });
    expect(ok.ok).toBe(true);
  });

  it("runs all invalidation hooks and expiry alarm sweep", async () => {
    let nowMs = 1_000;
    const alarmsApi = {
      create: vi.fn(),
      clear: vi.fn(),
    };
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, alarmsApi, now: () => nowMs });

    const g1 = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 1, authorityRevision: 1, leaseGeneration: "10", policyRev: 1 }),
      humanDetails: makeHumanDetails({ tabId: 1 }),
      redactedSummary: "g1",
    });
    const g2 = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 1, authorityRevision: 3, leaseGeneration: "10", policyRev: 2 }),
      humanDetails: makeHumanDetails({ tabId: 1 }),
      redactedSummary: "g2",
    });
    const g3 = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 2, authorityRevision: 1, leaseGeneration: "20", policyRev: 2 }),
      humanDetails: makeHumanDetails({ tabId: 2 }),
      redactedSummary: "g3",
    });

    // minAuthorityRevision preserves g2 (rev 3) while invalidating g1 (rev 1).
    expect(await store.invalidateForTab(1, 2, "handoff")).toBe(1);
    expect(store.getSummaryForClient(g1.approvalId, "client_a")?.status).toBe("invalidated");
    expect(store.getSummaryForClient(g2.approvalId, "client_a")?.status).toBe("pending");

    // Lease invalidation targets only matching tab/lease.
    expect(await store.invalidateForLease(1, "10", "takeover")).toBe(1);
    expect(store.getSummaryForClient(g2.approvalId, "client_a")?.status).toBe("invalidated");
    expect(store.getSummaryForClient(g3.approvalId, "client_a")?.status).toBe("pending");

    // policyRev invalidation targets grants with policyRev < newRev.
    expect(await store.invalidateForPolicyRev(3, "policy_bump")).toBe(1);
    expect(store.getSummaryForClient(g3.approvalId, "client_a")?.status).toBe("invalidated");

    // Expiry alarm sweeps expired grants.
    const g4 = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 3 }),
      humanDetails: makeHumanDetails({ tabId: 3 }),
      redactedSummary: "g4",
      ttlMs: 5_000,
    });
    expect(alarmsApi.create).toHaveBeenCalled();
    nowMs += 6_000;
    await store.onExpiryAlarm();
    expect(store.getSummaryForClient(g4.approvalId, "client_a")?.status).toBe("expired");
    expect(alarmsApi.clear).toHaveBeenCalled();
  });

  it("matches the exact M4 approval observer transition table", async () => {
    const cases: Array<[ApprovalStatus, ApprovalStatus | null, boolean | "wait"]> = [
      // Omitted targetStatus
      ["pending", null, "wait"],
      ["approved", null, true],
      ["consumed", null, true],
      ["rejected", null, false],
      ["expired", null, false],
      ["invalidated", null, false],
      // Explicit approved
      ["pending", "approved", "wait"],
      ["approved", "approved", true],
      ["consumed", "approved", false],
      ["rejected", "approved", false],
      ["expired", "approved", false],
      ["invalidated", "approved", false],
      // Explicit consumed
      ["pending", "consumed", "wait"],
      ["approved", "consumed", "wait"],
      ["consumed", "consumed", true],
      ["rejected", "consumed", false],
      ["expired", "consumed", false],
      ["invalidated", "consumed", false],
      // Explicit expired
      ["pending", "expired", "wait"],
      ["approved", "expired", "wait"],
      ["expired", "expired", true],
      ["rejected", "expired", false],
      ["consumed", "expired", false],
      ["invalidated", "expired", false],
      // Explicit invalidated
      ["pending", "invalidated", "wait"],
      ["approved", "invalidated", "wait"],
      ["invalidated", "invalidated", true],
      ["rejected", "invalidated", false],
      ["consumed", "invalidated", false],
      ["expired", "invalidated", false],
      // Explicit rejected
      ["pending", "rejected", "wait"],
      ["approved", "rejected", false],
      ["rejected", "rejected", true],
      ["consumed", "rejected", false],
      ["expired", "rejected", false],
      ["invalidated", "rejected", false],
    ];

    for (const [current, target, expected] of cases) {
      const result = evaluateApprovalWaitTransition(current, target);
      if (expected === "wait") {
        expect(result, `${current} -> ${String(target)}`).toBeNull();
      } else {
        expect(result, `${current} -> ${String(target)}`).toEqual({
          satisfied: expected,
          status: current,
        });
      }
    }

    // End-to-end waitForStatus: waiting for `consumed` stays waiting across `approved` until `consumed`.
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => Date.now() });
    const binding = makeBinding();
    const created = await store.createGrant({
      context: "normal_lane",
      binding,
      humanDetails: makeHumanDetails(),
      redactedSummary: "wait consumed",
    });

    const controller = new AbortController();
    const consumedWait = store.waitForStatus({
      approvalId: created.approvalId,
      clientSessionId: "client_a",
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      tabId: 10,
      targetStatus: "consumed",
      signal: controller.signal,
      deadlineAtMs: Date.now() + 5_000,
    });

    // Wrong requester / tabId gets zero disclosure.
    const wrongTab = await store.waitForStatus({
      approvalId: created.approvalId,
      clientSessionId: "client_a",
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      tabId: 99,
      targetStatus: null,
      signal: controller.signal,
      deadlineAtMs: Date.now() + 5_000,
    });
    expect(wrongTab).toEqual({ satisfied: false, status: "not_found" });

    // Approving must NOT resolve the `consumed` wait prematurely.
    let resolved = false;
    void consumedWait.then(() => {
      resolved = true;
    });
    await store.approve(created.approvalId);
    await Promise.resolve();
    expect(resolved).toBe(false);

    // Consuming DOES resolve it with satisfied: true.
    await store.consume({
      continuation: { approvalId: created.approvalId, operationId: created.operationId },
      binding,
    });
    const outcome = await consumedWait;
    expect(outcome.satisfied).toBe(true);
    expect(outcome.status).toBe("consumed");
  });

  it("enforces MAX_PENDING_APPROVALS active cap after pruning expired grants", async () => {
    let nowMs = 1_000;
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => nowMs });

    for (let i = 0; i < MAX_PENDING_APPROVALS; i++) {
      await store.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: i + 1 }),
        humanDetails: makeHumanDetails({ tabId: i + 1 }),
        redactedSummary: `grant ${i}`,
        ttlMs: i === 0 ? 5_000 : 60_000,
      });
    }

    await expect(
      store.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 9_999 }),
        humanDetails: makeHumanDetails({ tabId: 9_999 }),
        redactedSummary: "overflow grant",
      }),
    ).rejects.toMatchObject({
      name: "PolicyError",
      protocolError: expect.objectContaining({ code: "ACTION_DENIED_BY_POLICY" }),
    });

    // Advancing past the first grant's TTL frees a slot after in-tx pruning.
    nowMs += 6_000;
    const replacement = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 10_000 }),
      humanDetails: makeHumanDetails({ tabId: 10_000 }),
      redactedSummary: "replacement grant",
    });
    expect(store.getSummaryForClient(replacement.approvalId, "client_a")?.status).toBe("pending");
  });

  it("wakes waitForStatus early at expiresAtMs when expiresAtMs < deadlineAtMs and prunes grant", async () => {
    vi.useFakeTimers();
    try {
      const { storage } = createMemoryStorage();
      const store = new ApprovalStore({ storage, now: () => Date.now() });
      const created = await store.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 77 }),
        humanDetails: makeHumanDetails({ tabId: 77 }),
        redactedSummary: "short ttl",
        ttlMs: 500,
      });

      const waitPromise = store.waitForStatus({
        approvalId: created.approvalId,
        clientSessionId: "client_a",
        profileId: "prof_1",
        browserSessionId: "bsess_1",
        tabId: 77,
        targetStatus: "approved",
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 30_000,
      });

      await vi.advanceTimersByTimeAsync(500);
      const outcome = await waitPromise;
      expect(outcome.satisfied).toBe(false);
      expect(outcome.status).toBe("expired");
      expect(store.getSummaryForClient(created.approvalId, "client_a")?.status).toBe("expired");
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves exemptFromTopFrameNavigation grants across top-frame navigation and reload", async () => {
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => 1_000 });

    const normal = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 42, commandName: "browser_click" }),
      humanDetails: makeHumanDetails({ tabId: 42, commandName: "browser_click" }),
      redactedSummary: "normal click",
    });
    const exempt = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 42, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 42, commandName: "browser_request_human" }),
      redactedSummary: "handoff login",
      exemptFromTopFrameNavigation: true,
    });

    // Reload from storage to verify flag persistence.
    const reloaded = new ApprovalStore({ storage, now: () => 1_000 });
    await reloaded.ensureInit();

    expect(await reloaded.invalidateForTab(42, undefined, "top_frame_navigation")).toBe(1);
    expect(reloaded.getStatus(normal.approvalId)).toBe("invalidated");
    expect(reloaded.getStatus(exempt.approvalId)).toBe("pending");

    expect(await reloaded.invalidateForTopFrameNavigation(42, "custom_nav")).toBe(0);
    expect(reloaded.getStatus(exempt.approvalId)).toBe("pending");

    // Non-navigation invalidation (e.g. detach / pause) still invalidates exempt grants.
    expect(await reloaded.invalidateForDetach(42, "debugger_detached")).toBe(1);
    expect(reloaded.getStatus(exempt.approvalId)).toBe("invalidated");
  });

  it("reschedules waitForStatus instead of returning pending on a 1 ms early wake", async () => {
    vi.useFakeTimers();
    try {
      const { storage } = createMemoryStorage();
      let nowMs = 1_000;
      let wakeCount = 0;
      const store = new ApprovalStore({
        storage,
        now: () => nowMs,
      });
      const created = await store.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 88 }),
        humanDetails: makeHumanDetails({ tabId: 88 }),
        redactedSummary: "early wake",
        ttlMs: 500,
      });

      const origSetTimeout = globalThis.setTimeout;
      const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((cb: () => void, ms?: number) => {
        wakeCount += 1;
        if (wakeCount === 1) {
          // Simulate waking 1 ms before expiresAtMs (1499 < 1500).
          return origSetTimeout(() => {
            nowMs = 1_499;
            cb();
          }, ms);
        }
        return origSetTimeout(() => {
          nowMs = 1_500;
          cb();
        }, ms);
      }) as typeof setTimeout);

      try {
        const waitPromise = store.waitForStatus({
          approvalId: created.approvalId,
          clientSessionId: "client_a",
          profileId: "prof_1",
          browserSessionId: "bsess_1",
          tabId: 88,
          targetStatus: "approved",
          signal: new AbortController().signal,
          deadlineAtMs: 30_000,
        });

        await vi.advanceTimersByTimeAsync(500);
        // Should still be pending until the rescheduled 1 ms timer fires.
        expect(wakeCount).toBe(2);
        await vi.advanceTimersByTimeAsync(1);

        const outcome = await waitPromise;
        expect(outcome.satisfied).toBe(false);
        expect(outcome.status).toBe("expired");
        expect(store.getStatus(created.approvalId)).toBe("expired");
      } finally {
        spy.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("M4-R5: invalidateGrant invalidates pending and approved grants and ignores terminal ones", async () => {
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => 1_000 });

    const pending = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 1 }),
      humanDetails: makeHumanDetails({ tabId: 1 }),
      redactedSummary: "pending grant",
    });
    const approved = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 2 }),
      humanDetails: makeHumanDetails({ tabId: 2 }),
      redactedSummary: "approved grant",
    });
    const rejected = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 3 }),
      humanDetails: makeHumanDetails({ tabId: 3 }),
      redactedSummary: "rejected grant",
    });
    await store.approve(approved.approvalId);
    await store.reject(rejected.approvalId, "user_declined");

    expect(await store.invalidateGrant(pending.approvalId, "handoff_cancelled")).toBe(true);
    expect(store.getStatus(pending.approvalId)).toBe("invalidated");

    expect(await store.invalidateGrant(approved.approvalId, "handoff_already_resolved")).toBe(true);
    expect(store.getStatus(approved.approvalId)).toBe("invalidated");

    expect(await store.invalidateGrant(rejected.approvalId, "already_terminal")).toBe(false);
    expect(store.getStatus(rejected.approvalId)).toBe("rejected");

    expect(await store.invalidateGrant("appr_missing", "nope")).toBe(false);
  });

  it("M4-R6: invalidateOrphanedCommandGrants invalidates only pending orphans (published & unpublished) and preserves approved grants", async () => {
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => 1_000 });

    const linkedHandoff = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 1, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 1, commandName: "browser_request_human" }),
      redactedSummary: "linked handoff",
    });
    const orphanPending = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 2, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 2, commandName: "browser_request_human" }),
      redactedSummary: "orphan pending",
    });
    const orphanUnpublished = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 5, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 5, commandName: "browser_request_human" }),
      redactedSummary: "orphan unpublished",
      unpublished: true,
    });
    const orphanApproved = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 3, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 3, commandName: "browser_request_human" }),
      redactedSummary: "orphan approved",
    });
    const nonHandoff = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 4, commandName: "browser_click" }),
      humanDetails: makeHumanDetails({ tabId: 4, commandName: "browser_click" }),
      redactedSummary: "unrelated click",
    });
    await store.approve(orphanApproved.approvalId);

    const invalidated = await store.invalidateOrphanedCommandGrants(
      "browser_request_human",
      new Set([linkedHandoff.approvalId]),
      "orphaned_handoff_grant",
    );
    expect(invalidated).toBe(2);
    expect(store.getStatus(linkedHandoff.approvalId)).toBe("pending");
    expect(store.getStatus(orphanPending.approvalId)).toBe("invalidated");
    expect(store.getStatus(orphanUnpublished.approvalId)).toBe("invalidated");
    expect(store.getStatus(orphanApproved.approvalId)).toBe("approved");
    expect(store.getStatus(nonHandoff.approvalId)).toBe("pending");
  });

  it("M4-R6: unpublished grants stay hidden from lists, observers, approve, and reject until publishGrant commits", async () => {
    const { storage, data } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => 1_000 });
    const observed: Array<{ approvalId: string; status: string }> = [];
    store.subscribe((summary) => {
      observed.push({ approvalId: summary.approvalId, status: summary.status });
    });

    const created = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 21, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 21, commandName: "browser_request_human" }),
      redactedSummary: "unpublished handoff",
      unpublished: true,
    });

    expect(observed).toEqual([]);
    expect(store.listPendingForUi()).toEqual([]);
    expect(store.listPendingForClient("client_a")).toEqual([]);
    expect(await store.approve(created.approvalId)).toBeNull();
    expect(await store.reject(created.approvalId, "early")).toBeNull();
    expect(store.getStatus(created.approvalId)).toBe("pending");

    // Persisted unpublished flag survives SW restart hydration and remains hidden.
    const reloaded = new ApprovalStore({ storage, now: () => 1_000 });
    await reloaded.ensureInit();
    const reloadedObserved: Array<{ approvalId: string; status: string }> = [];
    reloaded.subscribe((summary) => {
      reloadedObserved.push({ approvalId: summary.approvalId, status: summary.status });
    });
    expect(reloaded.listPendingForUi()).toEqual([]);
    expect(reloaded.listPendingForClient("client_a")).toEqual([]);
    expect(await reloaded.approve(created.approvalId)).toBeNull();
    expect(await reloaded.reject(created.approvalId, "early")).toBeNull();

    // publishGrant clears unpublished, persists, exposes grant, and notifies observers.
    expect(await reloaded.publishGrant(created.approvalId)).toBe("published");
    expect(reloadedObserved).toEqual([{ approvalId: created.approvalId, status: "pending" }]);
    expect(reloaded.listPendingForUi().map((a) => a.approvalId)).toEqual([created.approvalId]);
    expect(reloaded.listPendingForClient("client_a").map((a) => a.approvalId)).toEqual([
      created.approvalId,
    ]);
    const persisted = data.get(APPROVALS_STORAGE_KEY) as {
      grants: Array<{ approvalId: string; unpublished?: boolean }>;
    };
    expect(persisted.grants.find((g) => g.approvalId === created.approvalId)?.unpublished).toBeUndefined();

    // Already-published pending grant is idempotent without firing duplicate observers.
    expect(await reloaded.publishGrant(created.approvalId)).toBe("published");
    expect(reloadedObserved).toHaveLength(1);

    // invalidateGrant still works on unpublished grants.
    const hidden = await reloaded.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 22, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 22, commandName: "browser_request_human" }),
      redactedSummary: "unpublished to invalidate",
      unpublished: true,
    });
    expect(await reloaded.invalidateGrant(hidden.approvalId, "handoff_attach_persist_failed")).toBe(true);
    expect(reloaded.getStatus(hidden.approvalId)).toBe("invalidated");
    expect(await reloaded.publishGrant(hidden.approvalId)).toBe("unavailable");
    expect(await reloaded.publishGrant("appr_missing")).toBe("unavailable");
  });

  it("M4-R7: invalidating or expiring an unpublished grant emits zero observer notifications", async () => {
    let nowMs = 1_000;
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => nowMs });
    const observed: Array<{ approvalId: string; status: string }> = [];
    store.subscribe((summary) => {
      observed.push({ approvalId: summary.approvalId, status: summary.status });
    });

    const toInvalidate = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 31, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 31, commandName: "browser_request_human" }),
      redactedSummary: "unpublished invalidate",
      unpublished: true,
    });
    const toExpire = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 32, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 32, commandName: "browser_request_human" }),
      redactedSummary: "unpublished expire",
      ttlMs: 5_000,
      unpublished: true,
    });

    expect(await store.invalidateGrant(toInvalidate.approvalId, "retired")).toBe(true);
    expect(store.getStatus(toInvalidate.approvalId)).toBe("invalidated");

    nowMs += 6_000;
    expect(await store.pruneExpired(nowMs)).toBe(1);
    expect(store.getStatus(toExpire.approvalId)).toBe("expired");
    expect(observed).toEqual([]);
  });

  it("M4-R7: publishGrant on an already-expired unpublished grant transitions to expired, returns 'expired', and emits zero observer notifications", async () => {
    let nowMs = 1_000;
    const alarmsApi = {
      create: vi.fn(),
      clear: vi.fn(),
    };
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, alarmsApi, now: () => nowMs });
    const observed: Array<{ approvalId: string; status: string }> = [];
    store.subscribe((summary) => {
      observed.push({ approvalId: summary.approvalId, status: summary.status });
    });

    const expiredUnpublished = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 33, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 33, commandName: "browser_request_human" }),
      redactedSummary: "unpublished short ttl",
      ttlMs: 2_000,
      unpublished: true,
    });
    expect(store.listPendingIdsForCommand("browser_request_human")).toEqual([
      expiredUnpublished.approvalId,
    ]);

    nowMs += 5_000;
    expect(await store.publishGrant(expiredUnpublished.approvalId)).toBe("expired");
    expect(await store.publishGrant(expiredUnpublished.approvalId)).toBe("expired");
    expect(store.getStatus(expiredUnpublished.approvalId)).toBe("expired");
    expect(observed).toEqual([]);
    expect(alarmsApi.clear).toHaveBeenCalled();
  });

  it("M4-R7: listPendingIdsForCommand includes published and unpublished grants, and invalidateOrphanedCommandGrants respects candidateIds", async () => {
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => 1_000 });

    const candidateOrphan = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 41, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 41, commandName: "browser_request_human" }),
      redactedSummary: "candidate orphan",
      unpublished: true,
    });
    const candidateLinked = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 42, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 42, commandName: "browser_request_human" }),
      redactedSummary: "candidate linked",
    });
    const liveOutsideCandidates = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 43, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 43, commandName: "browser_request_human" }),
      redactedSummary: "live unpublished grant",
      unpublished: true,
    });
    const otherCmd = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 44, commandName: "browser_click" }),
      humanDetails: makeHumanDetails({ tabId: 44, commandName: "browser_click" }),
      redactedSummary: "click grant",
    });

    const pendingHandoffIds = new Set(store.listPendingIdsForCommand("browser_request_human"));
    expect(pendingHandoffIds).toEqual(
      new Set([
        candidateOrphan.approvalId,
        candidateLinked.approvalId,
        liveOutsideCandidates.approvalId,
      ]),
    );
    expect(pendingHandoffIds.has(otherCmd.approvalId)).toBe(false);

    const invalidated = await store.invalidateOrphanedCommandGrants(
      "browser_request_human",
      new Set([candidateLinked.approvalId]),
      "orphaned_handoff_grant",
      new Set([candidateOrphan.approvalId, candidateLinked.approvalId]),
    );
    expect(invalidated).toBe(1);
    expect(store.getStatus(candidateOrphan.approvalId)).toBe("invalidated");
    expect(store.getStatus(candidateLinked.approvalId)).toBe("pending");
    expect(store.getStatus(liveOutsideCandidates.approvalId)).toBe("pending");
    expect(store.getStatus(otherCmd.approvalId)).toBe("pending");
  });

  it("M4-R8: publishGrant post-persist expiry recheck emits 0 public notifications and satisfies active waitForStatus('expired')", async () => {
    let nowMs = 1_000;
    const alarmsApi = {
      create: vi.fn(),
      clear: vi.fn(),
    };
    const { storage, data } = createMemoryStorage();
    const origSet = storage.set.bind(storage);
    let advanceDuringPublishPersist = false;
    storage.set = async (items) => {
      await origSet(items);
      if (advanceDuringPublishPersist && APPROVALS_STORAGE_KEY in items) {
        const payload = items[APPROVALS_STORAGE_KEY] as {
          grants: Array<{ approvalId: string; unpublished?: boolean; status: string }>;
        };
        const target = payload.grants[0];
        if (target && target.status === "pending" && target.unpublished === undefined) {
          advanceDuringPublishPersist = false;
          // Simulate clock crossing expiresAtMs during the async persistSnapshot write.
          nowMs = 4_000;
        }
      }
    };

    const store = new ApprovalStore({ storage, alarmsApi, now: () => nowMs });
    const publicObserved: Array<{ approvalId: string; status: string }> = [];
    store.subscribe((summary) => {
      publicObserved.push({ approvalId: summary.approvalId, status: summary.status });
    });

    const created = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 51, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 51, commandName: "browser_request_human" }),
      redactedSummary: "expires during publish persist",
      ttlMs: 2_000,
      unpublished: true,
    });

    const waitExpired = store.waitForStatus({
      approvalId: created.approvalId,
      clientSessionId: "client_a",
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      tabId: 51,
      targetStatus: "expired",
      signal: new AbortController().signal,
      deadlineAtMs: nowMs + 30_000,
    });

    advanceDuringPublishPersist = true;
    expect(await store.publishGrant(created.approvalId)).toBe("expired");
    expect(store.getStatus(created.approvalId)).toBe("expired");
    expect(publicObserved).toEqual([]);

    const outcome = await waitExpired;
    expect(outcome.satisfied).toBe(true);
    expect(outcome.status).toBe("expired");

    const persisted = data.get(APPROVALS_STORAGE_KEY) as {
      grants: Array<{ approvalId: string; status: string; unpublished?: boolean; statusReason?: string }>;
    };
    const rec = persisted.grants.find((g) => g.approvalId === created.approvalId);
    expect(rec?.status).toBe("expired");
    expect(rec?.statusReason).toBe("expired");
    expect(rec?.unpublished).toBe(true);
    expect(alarmsApi.clear).toHaveBeenCalled();
  });

  it("M4-R8: active waitForStatus('invalidated') on an unpublished grant resolves immediately on invalidateGrant while subscribe() sees 0 notifications", async () => {
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => 1_000 });
    const publicObserved: Array<{ approvalId: string; status: string }> = [];
    store.subscribe((summary) => {
      publicObserved.push({ approvalId: summary.approvalId, status: summary.status });
    });

    const created = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 52, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 52, commandName: "browser_request_human" }),
      redactedSummary: "unpublished invalidated while waited",
      unpublished: true,
    });

    const waitInvalidated = store.waitForStatus({
      approvalId: created.approvalId,
      clientSessionId: "client_a",
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      tabId: 52,
      targetStatus: "invalidated",
      signal: new AbortController().signal,
      deadlineAtMs: 60_000,
    });

    expect(await store.invalidateGrant(created.approvalId, "handoff_attach_persist_failed")).toBe(
      true,
    );
    const outcome = await waitInvalidated;
    expect(outcome.satisfied).toBe(true);
    expect(outcome.status).toBe("invalidated");
    expect(publicObserved).toEqual([]);
  });

  it("M4-R9: targetsEqual and consume distinguish associatedControlAbsent true vs false/undefined", async () => {
    const cases: Array<{
      name: string;
      stored?: boolean;
      candidate?: boolean;
      shouldMatch: boolean;
    }> = [
      { name: "true vs undefined", stored: true, candidate: undefined, shouldMatch: false },
      { name: "true vs false", stored: true, candidate: false, shouldMatch: false },
      { name: "undefined vs true", stored: undefined, candidate: true, shouldMatch: false },
      { name: "false vs true", stored: false, candidate: true, shouldMatch: false },
      { name: "true vs true", stored: true, candidate: true, shouldMatch: true },
      { name: "false vs undefined", stored: false, candidate: undefined, shouldMatch: true },
      { name: "undefined vs false", stored: undefined, candidate: false, shouldMatch: true },
    ];

    for (const tc of cases) {
      const { storage } = createMemoryStorage();
      const store = new ApprovalStore({ storage, now: () => 1_000 });
      const storedBinding = makeBinding({
        resolvedTargets: [makeTarget({ associatedControlAbsent: tc.stored })],
      });
      const candidateBinding = makeBinding({
        resolvedTargets: [makeTarget({ associatedControlAbsent: tc.candidate })],
      });

      const created = await store.createGrant({
        context: "normal_lane",
        binding: storedBinding,
        humanDetails: makeHumanDetails(),
        redactedSummary: `associatedControlAbsent ${tc.name}`,
      });
      await store.approve(created.approvalId);

      const res = await store.consume({
        continuation: { approvalId: created.approvalId, operationId: created.operationId },
        binding: candidateBinding,
      });

      expect(res.ok, tc.name).toBe(tc.shouldMatch);
      if (tc.shouldMatch) {
        expect(store.getStatus(created.approvalId), tc.name).toBe("consumed");
      } else {
        if (!res.ok) {
          expect(res.error.code, tc.name).toBe("APPROVAL_INVALIDATED");
        }
        expect(store.getStatus(created.approvalId), tc.name).toBe("invalidated");
      }
    }
  });

  it("M4-R9: publishGrant Write #2 failure commits expired+unpublished fail-closed, logs warning, notifies internalWaiters only, reschedules alarm, and returns 'expired'", async () => {
    let nowMs = 1_000;
    const alarmsApi = {
      create: vi.fn(),
      clear: vi.fn(),
    };
    const { storage } = createMemoryStorage();
    const origSet = storage.set.bind(storage);
    let writeCountAfterCreate = 0;
    let intercept = false;
    storage.set = async (items) => {
      if (intercept && APPROVALS_STORAGE_KEY in items) {
        writeCountAfterCreate += 1;
        if (writeCountAfterCreate === 1) {
          // Write #1 succeeds while clock crosses expiresAtMs.
          await origSet(items);
          nowMs = 5_000;
          return;
        }
        // Write #2 fails with a sensitive-looking message that must not leak.
        throw new Error("quota exceeded token=super_secret_value");
      }
      await origSet(items);
    };

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const store = new ApprovalStore({ storage, alarmsApi, now: () => nowMs });
      const publicObserved: Array<{ approvalId: string; status: string }> = [];
      store.subscribe((summary) => {
        publicObserved.push({ approvalId: summary.approvalId, status: summary.status });
      });

      const created = await store.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 53, commandName: "browser_request_human" }),
        humanDetails: makeHumanDetails({ tabId: 53, commandName: "browser_request_human" }),
        redactedSummary: "write #2 failure",
        ttlMs: 2_000,
        unpublished: true,
      });

      const waitExpired = store.waitForStatus({
        approvalId: created.approvalId,
        clientSessionId: "client_a",
        profileId: "prof_1",
        browserSessionId: "bsess_1",
        tabId: 53,
        targetStatus: "expired",
        signal: new AbortController().signal,
        deadlineAtMs: nowMs + 30_000,
      });

      intercept = true;
      expect(await store.publishGrant(created.approvalId)).toBe("expired");
      expect(writeCountAfterCreate).toBe(2);
      expect(store.getStatus(created.approvalId)).toBe("expired");
      expect(store.listPendingForUi()).toEqual([]);
      expect(store.listPendingForClient("client_a")).toEqual([]);
      expect(publicObserved).toEqual([]);

      const outcome = await waitExpired;
      expect(outcome.satisfied).toBe(true);
      expect(outcome.status).toBe("expired");

      expect(alarmsApi.clear).toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.join(" ")).not.toContain("super_secret_value");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R10: restart hydration after publishGrant Write #2 failure recovers expired grant without exposing a pending UI approval", async () => {
    let nowMs = 1_000;
    const alarmsApi = {
      create: vi.fn(),
      clear: vi.fn(),
    };
    const { storage } = createMemoryStorage();
    const origSet = storage.set.bind(storage);
    let writeCountAfterCreate = 0;
    let intercept = false;
    storage.set = async (items) => {
      if (intercept && APPROVALS_STORAGE_KEY in items) {
        writeCountAfterCreate += 1;
        if (writeCountAfterCreate === 1) {
          await origSet(items);
          nowMs = 5_000;
          return;
        }
        throw new Error("simulated write #2 failure");
      }
      await origSet(items);
    };

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const store = new ApprovalStore({ storage, alarmsApi, now: () => nowMs });
      const created = await store.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 54, commandName: "browser_request_human" }),
        humanDetails: makeHumanDetails({ tabId: 54, commandName: "browser_request_human" }),
        redactedSummary: "write #2 restart recovery",
        ttlMs: 2_000,
        unpublished: true,
      });

      intercept = true;
      expect(await store.publishGrant(created.approvalId)).toBe("expired");
      expect(writeCountAfterCreate).toBe(2);

      // Hydrate a fresh ApprovalStore from the same storage after simulated SW restart.
      intercept = false;
      const reloaded = new ApprovalStore({ storage, alarmsApi, now: () => nowMs });
      const reloadedObserved: Array<{ approvalId: string; status: string }> = [];
      reloaded.subscribe((summary) => {
        reloadedObserved.push({ approvalId: summary.approvalId, status: summary.status });
      });

      await reloaded.ensureInit();
      expect(reloaded.listPendingForUi()).toEqual([]);
      expect(reloaded.listPendingForClient("client_a")).toEqual([]);
      expect(await reloaded.publishGrant(created.approvalId)).toBe("expired");
      expect(reloaded.getStatus(created.approvalId)).toBe("expired");
      expect(await reloaded.approve(created.approvalId)).toBeNull();
      expect(reloaded.listPendingForUi()).toEqual([]);
      expect(reloadedObserved.filter((e) => e.status === "pending")).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R11: publishGrant retires pre-Write-#1 when shouldPublish returns false with zero pending writes or public events", async () => {
    const alarmsApi = {
      create: vi.fn(),
      clear: vi.fn(),
    };
    const { storage, data } = createMemoryStorage();
    const origSet = storage.set.bind(storage);
    const writes: Array<Array<{ approvalId: string; status: string; unpublished?: boolean; statusReason?: string }>> = [];
    let recordWrites = false;
    storage.set = async (items) => {
      if (recordWrites && APPROVALS_STORAGE_KEY in items) {
        const payload = items[APPROVALS_STORAGE_KEY] as {
          grants: Array<{ approvalId: string; status: string; unpublished?: boolean; statusReason?: string }>;
        };
        writes.push(payload.grants.map((g) => ({ ...g })));
      }
      await origSet(items);
    };

    const store = new ApprovalStore({ storage, alarmsApi, now: () => 1_000 });
    const publicObserved: Array<{ approvalId: string; status: string }> = [];
    store.subscribe((summary) => {
      publicObserved.push({ approvalId: summary.approvalId, status: summary.status });
    });

    const created = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 55, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 55, commandName: "browser_request_human" }),
      redactedSummary: "pre-write supersession",
      unpublished: true,
    });

    const waitInvalidated = store.waitForStatus({
      approvalId: created.approvalId,
      clientSessionId: "client_a",
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      tabId: 55,
      targetStatus: "invalidated",
      signal: new AbortController().signal,
      deadlineAtMs: 60_000,
    });

    const onPersistFailed = vi.fn();
    recordWrites = true;
    expect(await store.publishGrant(created.approvalId, () => false, onPersistFailed)).toBe(
      "unavailable",
    );
    expect(onPersistFailed).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);
    expect(writes[0]![0]).toMatchObject({
      approvalId: created.approvalId,
      status: "invalidated",
      statusReason: "superseded",
      unpublished: true,
    });
    expect(publicObserved).toEqual([]);
    expect(store.getStatus(created.approvalId)).toBe("invalidated");
    expect(store.listPendingForUi()).toEqual([]);
    expect(await store.approve(created.approvalId)).toBeNull();

    const waitOutcome = await waitInvalidated;
    expect(waitOutcome.satisfied).toBe(true);
    expect(waitOutcome.status).toBe("invalidated");

    const persisted = data.get(APPROVALS_STORAGE_KEY) as {
      grants: Array<{ approvalId: string; status: string; unpublished?: boolean; statusReason?: string }>;
    };
    expect(persisted.grants.find((g) => g.approvalId === created.approvalId)).toMatchObject({
      status: "invalidated",
      statusReason: "superseded",
      unpublished: true,
    });
  });

  it("M4-R11: publishGrant retires mid-Write-#1 when shouldPublish flips false with zero pending public observer events", async () => {
    const alarmsApi = {
      create: vi.fn(),
      clear: vi.fn(),
    };
    const { storage, data } = createMemoryStorage();
    const origSet = storage.set.bind(storage);
    let allowPublish = true;
    let intercept = false;
    storage.set = async (items) => {
      await origSet(items);
      if (intercept && APPROVALS_STORAGE_KEY in items) {
        const payload = items[APPROVALS_STORAGE_KEY] as {
          grants: Array<{ approvalId: string; status: string; unpublished?: boolean }>;
        };
        const target = payload.grants[0];
        if (target && target.status === "pending" && target.unpublished === undefined) {
          intercept = false;
          allowPublish = false;
        }
      }
    };

    const store = new ApprovalStore({ storage, alarmsApi, now: () => 1_000 });
    const publicObserved: Array<{ approvalId: string; status: string }> = [];
    store.subscribe((summary) => {
      publicObserved.push({ approvalId: summary.approvalId, status: summary.status });
    });

    const created = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 56, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 56, commandName: "browser_request_human" }),
      redactedSummary: "mid-write supersession",
      unpublished: true,
    });

    const waitInvalidated = store.waitForStatus({
      approvalId: created.approvalId,
      clientSessionId: "client_a",
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      tabId: 56,
      targetStatus: "invalidated",
      signal: new AbortController().signal,
      deadlineAtMs: 60_000,
    });

    const onPersistFailed = vi.fn();
    intercept = true;
    expect(
      await store.publishGrant(created.approvalId, () => allowPublish, onPersistFailed),
    ).toBe("unavailable");
    expect(onPersistFailed).not.toHaveBeenCalled();
    expect(publicObserved).toEqual([]);
    expect(store.getStatus(created.approvalId)).toBe("invalidated");
    expect(store.listPendingForUi()).toEqual([]);
    expect(await store.approve(created.approvalId)).toBeNull();

    const waitOutcome = await waitInvalidated;
    expect(waitOutcome.satisfied).toBe(true);
    expect(waitOutcome.status).toBe("invalidated");

    const persisted = data.get(APPROVALS_STORAGE_KEY) as {
      grants: Array<{ approvalId: string; status: string; unpublished?: boolean; statusReason?: string }>;
    };
    expect(persisted.grants.find((g) => g.approvalId === created.approvalId)).toMatchObject({
      status: "invalidated",
      statusReason: "superseded",
      unpublished: true,
    });
  });

  it("M4-R11: publishGrant commits invalidated+unpublished in memory when supersession persist fails and flushes on invalidateGrant retry", async () => {
    const alarmsApi = {
      create: vi.fn(),
      clear: vi.fn(),
    };
    const { storage, data } = createMemoryStorage();
    const origSet = storage.set.bind(storage);
    let allowPublish = true;
    let intercept = false;
    let writeCount = 0;
    storage.set = async (items) => {
      if (intercept && APPROVALS_STORAGE_KEY in items) {
        writeCount += 1;
        if (writeCount === 1) {
          await origSet(items);
          allowPublish = false;
          return;
        }
        throw new Error("simulated supersession write failure");
      }
      await origSet(items);
    };

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const store = new ApprovalStore({ storage, alarmsApi, now: () => 1_000 });
      const publicObserved: Array<{ approvalId: string; status: string }> = [];
      store.subscribe((summary) => {
        publicObserved.push({ approvalId: summary.approvalId, status: summary.status });
      });

      const created = await store.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 57, commandName: "browser_request_human" }),
        humanDetails: makeHumanDetails({ tabId: 57, commandName: "browser_request_human" }),
        redactedSummary: "failed supersession persist",
        unpublished: true,
      });

      const onPersistFailed = vi.fn();
      intercept = true;
      expect(
        await store.publishGrant(created.approvalId, () => allowPublish, onPersistFailed),
      ).toBe("unavailable");
      expect(writeCount).toBe(2);
      expect(onPersistFailed).toHaveBeenCalledTimes(1);
      expect(publicObserved).toEqual([]);
      expect(store.getStatus(created.approvalId)).toBe("invalidated");
      expect(store.listPendingForUi()).toEqual([]);
      expect(await store.approve(created.approvalId)).toBeNull();

      // Storage still holds the pre-invalidation pending snapshot until retry succeeds.
      const stale = data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string }>;
      };
      expect(stale.grants.find((g) => g.approvalId === created.approvalId)?.status).toBe(
        "pending",
      );

      // Next retry flushes durable invalidation cleanly.
      intercept = false;
      expect(await store.invalidateGrant(created.approvalId, "superseded")).toBe(true);
      const flushed = data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string; unpublished?: boolean; statusReason?: string }>;
      };
      expect(flushed.grants.find((g) => g.approvalId === created.approvalId)).toMatchObject({
        status: "invalidated",
        statusReason: "superseded",
        unpublished: true,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R12: fresh hydrated ApprovalStore keeps Phase 1 publishPending grant hidden and invokes publishGrant guard on restart", async () => {
    const alarmsApi = {
      create: vi.fn(),
      clear: vi.fn(),
    };
    const { storage, data } = createMemoryStorage();
    const origSet = storage.set.bind(storage);
    let allowPublish = true;
    let intercept = false;
    let writeCount = 0;
    storage.set = async (items) => {
      if (intercept && APPROVALS_STORAGE_KEY in items) {
        writeCount += 1;
        if (writeCount === 1) {
          await origSet(items);
          allowPublish = false;
          return;
        }
        throw new Error("simulated phase-1 supersession persist failure");
      }
      await origSet(items);
    };

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const store1 = new ApprovalStore({ storage, alarmsApi, now: () => 1_000 });
      const created = await store1.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 58, commandName: "browser_request_human" }),
        humanDetails: makeHumanDetails({ tabId: 58, commandName: "browser_request_human" }),
        redactedSummary: "phase-1 restart durability",
        unpublished: true,
        createdAuthorityEpoch: 3,
      });

      const onPersistFailed = vi.fn();
      intercept = true;
      expect(
        await store1.publishGrant(created.approvalId, () => allowPublish, onPersistFailed),
      ).toBe("unavailable");
      expect(writeCount).toBe(2);
      expect(onPersistFailed).toHaveBeenCalledTimes(1);

      const persistedAfterFail = data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{
          approvalId: string;
          status: string;
          unpublished?: boolean;
          publishPending?: boolean;
          createdAuthorityEpoch?: number;
        }>;
      };
      expect(
        persistedAfterFail.grants.find((g) => g.approvalId === created.approvalId),
      ).toMatchObject({
        status: "pending",
        unpublished: true,
        publishPending: true,
        createdAuthorityEpoch: 3,
      });

      // Restart with storage recovered and verify fresh store never exposes the grant.
      intercept = false;
      const store2 = new ApprovalStore({ storage, alarmsApi, now: () => 1_100 });
      await store2.ensureInit();

      expect(store2.listPendingForUi()).toEqual([]);
      expect(store2.listPendingForClient("client_a")).toEqual([]);
      expect(await store2.approve(created.approvalId)).toBeNull();
      expect(await store2.reject(created.approvalId, "nope")).toBeNull();

      const guard = vi.fn(() => false);
      expect(await store2.publishGrant(created.approvalId, guard)).toBe("unavailable");
      expect(guard).toHaveBeenCalledTimes(1);
      expect(store2.getStatus(created.approvalId)).toBe("invalidated");
      expect(store2.listPendingForUi()).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R12: Phase 2 supersession + invalidateSupersededByAuthorityEpoch retires stale pending grants and publishGrant checks guard before returning published", async () => {
    const alarmsApi = {
      create: vi.fn(),
      clear: vi.fn(),
    };
    const { storage, data } = createMemoryStorage();
    const origSet = storage.set.bind(storage);
    let allowPublish = true;
    let intercept = false;
    let writeCount = 0;
    storage.set = async (items) => {
      if (intercept && APPROVALS_STORAGE_KEY in items) {
        writeCount += 1;
        if (writeCount <= 2) {
          await origSet(items);
          if (writeCount === 2) {
            allowPublish = false;
          }
          return;
        }
        throw new Error("simulated phase-2 supersession persist failure");
      }
      await origSet(items);
    };

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const store1 = new ApprovalStore({ storage, alarmsApi, now: () => 2_000 });
      const oldGrant = await store1.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 59, commandName: "browser_request_human" }),
        humanDetails: makeHumanDetails({ tabId: 59, commandName: "browser_request_human" }),
        redactedSummary: "phase-2 superseded",
        unpublished: true,
        createdAuthorityEpoch: 1,
      });

      const currentGrant = await store1.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 60, commandName: "browser_click" }),
        humanDetails: makeHumanDetails({ tabId: 60, commandName: "browser_click" }),
        redactedSummary: "current epoch grant",
        createdAuthorityEpoch: 3,
      });

      const onPersistFailed = vi.fn();
      intercept = true;
      expect(
        await store1.publishGrant(oldGrant.approvalId, () => allowPublish, onPersistFailed),
      ).toBe("unavailable");
      expect(writeCount).toBe(3);
      expect(onPersistFailed).toHaveBeenCalledTimes(1);

      // On disk after failed Phase 2 compensating invalidation, oldGrant has cleared flags
      // but retains createdAuthorityEpoch: 1.
      const stale = data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{
          approvalId: string;
          status: string;
          unpublished?: boolean;
          publishPending?: boolean;
          createdAuthorityEpoch?: number;
        }>;
      };
      const staleOld = stale.grants.find((g) => g.approvalId === oldGrant.approvalId);
      expect(staleOld?.status).toBe("pending");
      expect(staleOld?.unpublished).toBeUndefined();
      expect(staleOld?.publishPending).toBeUndefined();
      expect(staleOld?.createdAuthorityEpoch).toBe(1);

      // Restart with restored authority epoch 3: oldGrant (< 3) is invalidated, currentGrant (>= 3) survives.
      intercept = false;
      const store2 = new ApprovalStore({ storage, alarmsApi, now: () => 2_100 });
      await store2.ensureInit();
      expect(
        await store2.invalidateSupersededByAuthorityEpoch(3, "superseded_authority_epoch"),
      ).toBe(1);
      expect(store2.getStatus(oldGrant.approvalId)).toBe("invalidated");
      expect(await store2.approve(oldGrant.approvalId)).toBeNull();
      expect(store2.getStatus(currentGrant.approvalId)).toBe("pending");

      // publishGrant with a rejecting guard on an already-published pending grant must invoke
      // the guard and retire it instead of returning "published".
      const guard = vi.fn(() => false);
      expect(await store2.publishGrant(currentGrant.approvalId, guard)).toBe("unavailable");
      expect(guard).toHaveBeenCalledTimes(1);
      expect(store2.getStatus(currentGrant.approvalId)).toBe("invalidated");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R13: getters and waitForStatus hide unpublished/publishPending grants, targetsEqual rejects label changes, and epoch supersession invalidates approved grants", async () => {
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => 5_000 });

    // 1. Unpublished grant is hidden from getSummaryForClient, getHumanDetails, and waitForStatus(targetStatus: "pending").
    const unpublished = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({
        tabId: 70,
        commandName: "browser_request_human",
      }),
      humanDetails: makeHumanDetails({ tabId: 70, commandName: "browser_request_human" }),
      redactedSummary: "hidden pending grant",
      unpublished: true,
      createdAuthorityEpoch: 2,
    });

    expect(store.isGrantPublished(unpublished.approvalId)).toBe(false);
    expect(store.getCreatedAuthorityEpoch(unpublished.approvalId)).toBe(2);
    expect(store.getSummaryForClient(unpublished.approvalId, "client_a")).toBeNull();
    expect(store.getHumanDetails(unpublished.approvalId)).toBeNull();

    let waitPendingSettled = false;
    const waitPending = store
      .waitForStatus({
        approvalId: unpublished.approvalId,
        clientSessionId: "client_a",
        profileId: "prof_1",
        browserSessionId: "bsess_1",
        tabId: 70,
        targetStatus: "pending",
        signal: new AbortController().signal,
        deadlineAtMs: 10_000,
      })
      .then((res) => {
        waitPendingSettled = true;
        return res;
      });

    await new Promise((r) => setTimeout(r, 10));
    expect(waitPendingSettled).toBe(false);

    // Wait for publication to satisfy waitForStatus(targetStatus: "pending") and expose getters.
    expect(await store.publishGrant(unpublished.approvalId)).toBe("published");
    const publishedOutcome = await waitPending;
    expect(publishedOutcome.satisfied).toBe(true);
    expect(publishedOutcome.status).toBe("pending");
    expect(store.isGrantPublished(unpublished.approvalId)).toBe(true);
    expect(store.getSummaryForClient(unpublished.approvalId, "client_a")?.status).toBe("pending");
    expect(store.getHumanDetails(unpublished.approvalId)?.approvalId).toBe(unpublished.approvalId);

    // 2. publishPending grant (interrupted between Write #1 and Write #2) is also hidden across restart.
    const origSet = storage.set.bind(storage);
    let intercepted = false;
    storage.set = async (items) => {
      if (intercepted && APPROVALS_STORAGE_KEY in items) {
        const payload = items[APPROVALS_STORAGE_KEY] as {
          grants: Array<{ approvalId: string; publishPending?: boolean }>;
        };
        if (payload.grants.some((g) => g.publishPending === true)) {
          await origSet(items);
          throw new Error("simulated crash before write 2");
        }
      }
      await origSet(items);
    };
    const pp = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 71, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 71, commandName: "browser_request_human" }),
      redactedSummary: "publishPending grant",
      unpublished: true,
      createdAuthorityEpoch: 2,
    });
    intercepted = true;
    await expect(store.publishGrant(pp.approvalId)).rejects.toThrow("simulated crash before write 2");
    intercepted = false;

    const reloaded = new ApprovalStore({ storage, now: () => 5_000 });
    await reloaded.ensureInit();
    expect(reloaded.isGrantPublished(pp.approvalId)).toBe(false);
    expect(reloaded.getSummaryForClient(pp.approvalId, "client_a")).toBeNull();
    expect(reloaded.getHumanDetails(pp.approvalId)).toBeNull();

    // Terminal invalidation resolves a pending wait on a hidden grant with satisfied: false.
    const waitHiddenTerminal = reloaded.waitForStatus({
      approvalId: pp.approvalId,
      clientSessionId: "client_a",
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      tabId: 71,
      targetStatus: "pending",
      signal: new AbortController().signal,
      deadlineAtMs: 10_000,
    });
    await new Promise((r) => setTimeout(r, 10));
    await reloaded.invalidateGrant(pp.approvalId, "superseded");
    const terminalOutcome = await waitHiddenTerminal;
    expect(terminalOutcome.satisfied).toBe(false);
    expect(terminalOutcome.status).toBe("invalidated");

    // 3. targetsEqual rejects label change "Save draft" -> "Publish now".
    const labelBinding = makeBinding({
      tabId: 72,
      resolvedTargets: [makeTarget({ label: "Save draft" })],
    });
    const labelGrant = await reloaded.createGrant({
      context: "normal_lane",
      binding: labelBinding,
      humanDetails: makeHumanDetails({ tabId: 72 }),
      redactedSummary: "Save draft button",
      createdAuthorityEpoch: 2,
    });
    await reloaded.approve(labelGrant.approvalId);
    const labelMismatch = await reloaded.consume({
      continuation: { approvalId: labelGrant.approvalId, operationId: labelGrant.operationId },
      binding: {
        ...labelBinding,
        resolvedTargets: [makeTarget({ label: "Publish now" })],
      },
    });
    expect(labelMismatch.ok).toBe(false);
    if (!labelMismatch.ok) {
      expect(labelMismatch.error.code).toBe("APPROVAL_INVALIDATED");
    }

    // 4. invalidateSupersededByAuthorityEpoch invalidates approved grants from older epochs.
    const olderApproved = await reloaded.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 73 }),
      humanDetails: makeHumanDetails({ tabId: 73 }),
      redactedSummary: "older approved",
      createdAuthorityEpoch: 1,
    });
    const currentApproved = await reloaded.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 74 }),
      humanDetails: makeHumanDetails({ tabId: 74 }),
      redactedSummary: "current approved",
      createdAuthorityEpoch: 3,
    });
    await reloaded.approve(olderApproved.approvalId);
    await reloaded.approve(currentApproved.approvalId);
    expect(
      await reloaded.invalidateSupersededByAuthorityEpoch(3, "superseded_authority_epoch"),
    ).toBe(2);
    expect(reloaded.getStatus(unpublished.approvalId)).toBe("invalidated");
    expect(reloaded.getStatus(olderApproved.approvalId)).toBe("invalidated");
    expect(reloaded.getStatus(currentApproved.approvalId)).toBe("approved");
  });

  it("M4-R14: failed invalidation write commits invalidated in memory, rethrows, rejects approve/consume fail-closed, and flushes on next successful persist", async () => {
    const { storage, data, failNextSet } = createMemoryStorage();
    let liveEpoch = 1;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const store = new ApprovalStore({
        storage,
        now: () => 10_000,
        getCurrentAuthorityEpoch: () => liveEpoch,
      });
      const pendingBinding = makeBinding({ tabId: 80 });
      const approvedBinding = makeBinding({ tabId: 81 });
      const pending = await store.createGrant({
        context: "normal_lane",
        binding: pendingBinding,
        humanDetails: makeHumanDetails({ tabId: 80 }),
        redactedSummary: "pending grant",
        createdAuthorityEpoch: 1,
      });
      const approved = await store.createGrant({
        context: "normal_lane",
        binding: approvedBinding,
        humanDetails: makeHumanDetails({ tabId: 81 }),
        redactedSummary: "approved grant",
        createdAuthorityEpoch: 1,
      });
      await store.approve(approved.approvalId);

      // Fail storage write during invalidateAll: MUST rethrow AND invalidate in memory.
      failNextSet(new Error("simulated invalidateAll write failure"));
      await expect(store.invalidateAll("paused")).rejects.toThrow(
        "simulated invalidateAll write failure",
      );
      expect(store.getStatus(pending.approvalId)).toBe("invalidated");
      expect(store.getStatus(approved.approvalId)).toBe("invalidated");
      expect(await store.approve(pending.approvalId)).toBeNull();
      const consumeAfterFail = await store.consume({
        continuation: { approvalId: approved.approvalId, operationId: approved.operationId },
        binding: approvedBinding,
      });
      expect(consumeAfterFail.ok).toBe(false);
      if (!consumeAfterFail.ok) {
        expect(consumeAfterFail.error.code).toBe("APPROVAL_INVALIDATED");
      }

      // Disk still holds the stale pre-invalidation snapshot until a subsequent write succeeds.
      const stale = data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string }>;
      };
      expect(stale.grants.find((g) => g.approvalId === pending.approvalId)?.status).toBe("pending");
      expect(stale.grants.find((g) => g.approvalId === approved.approvalId)?.status).toBe("approved");

      // Next successful persistSnapshot (createGrant) flushes the in-memory invalidations to disk.
      const fresh = await store.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 82 }),
        humanDetails: makeHumanDetails({ tabId: 82 }),
        redactedSummary: "fresh grant",
        createdAuthorityEpoch: 2,
      });
      const flushed = data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string }>;
      };
      expect(flushed.grants.find((g) => g.approvalId === pending.approvalId)?.status).toBe(
        "invalidated",
      );
      expect(flushed.grants.find((g) => g.approvalId === approved.approvalId)?.status).toBe(
        "invalidated",
      );
      expect(flushed.grants.find((g) => g.approvalId === fresh.approvalId)?.status).toBe("pending");

      // Also verify invalidateSupersededByAuthorityEpoch commits invalidated in memory on write failure.
      liveEpoch = 2;
      const gOldEpoch = await store.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 83 }),
        humanDetails: makeHumanDetails({ tabId: 83 }),
        redactedSummary: "old epoch grant",
        createdAuthorityEpoch: 2,
      });
      failNextSet(new Error("simulated epoch invalidation failure"));
      await expect(
        store.invalidateSupersededByAuthorityEpoch(3, "superseded_authority_epoch"),
      ).rejects.toThrow("simulated epoch invalidation failure");
      expect(store.getStatus(gOldEpoch.approvalId)).toBe("invalidated");
      expect(await store.approve(gOldEpoch.approvalId)).toBeNull();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R14: live authority epoch check rejects superseded grants immediately in approve() and consume() even when persist throws", async () => {
    const { storage, failNextSet } = createMemoryStorage();
    let liveEpoch = 1;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const store = new ApprovalStore({
        storage,
        now: () => 20_000,
        getCurrentAuthorityEpoch: () => liveEpoch,
      });
      const bindingA = makeBinding({ tabId: 84 });
      const bindingB = makeBinding({ tabId: 85 });
      const pending = await store.createGrant({
        context: "normal_lane",
        binding: bindingA,
        humanDetails: makeHumanDetails({ tabId: 84 }),
        redactedSummary: "pending superseded",
        createdAuthorityEpoch: 1,
      });
      const approved = await store.createGrant({
        context: "normal_lane",
        binding: bindingB,
        humanDetails: makeHumanDetails({ tabId: 85 }),
        redactedSummary: "approved superseded",
        createdAuthorityEpoch: 1,
      });
      await store.approve(approved.approvalId);

      // Advance live epoch WITHOUT running invalidateSupersededByAuthorityEpoch.
      liveEpoch = 2;

      // Fail persist during approve() and consume() to verify fail-closed in-memory invalidation.
      failNextSet(new Error("simulated approve epoch persist failure"));
      expect(await store.approve(pending.approvalId)).toBeNull();
      expect(store.getStatus(pending.approvalId)).toBe("invalidated");

      failNextSet(new Error("simulated consume epoch persist failure"));
      const consumeRes = await store.consume({
        continuation: { approvalId: approved.approvalId, operationId: approved.operationId },
        binding: { ...bindingB, policyRev: 999 }, // Even with binding mismatch, epoch check runs first.
      });
      expect(consumeRes.ok).toBe(false);
      if (!consumeRes.ok) {
        expect(consumeRes.error.code).toBe("APPROVAL_INVALIDATED");
      }
      expect(store.getStatus(approved.approvalId)).toBe("invalidated");

      // Retrying invalidateGrant flushes the unpersisted invalidation cleanly.
      expect(await store.invalidateGrant(approved.approvalId, "flush")).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R14: waitForStatus omits summary on timeout and abort for hidden unpublished/publishPending grants", async () => {
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => 30_000 });

    const unpublished = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 90, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 90, commandName: "browser_request_human" }),
      redactedSummary: "secret unpublished summary",
      unpublished: true,
    });

    // Abort on hidden unpublished pending grant omits summary.
    const ac = new AbortController();
    const abortWait = store.waitForStatus({
      approvalId: unpublished.approvalId,
      clientSessionId: "client_a",
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      tabId: 90,
      targetStatus: "pending",
      signal: ac.signal,
      deadlineAtMs: 60_000,
    });
    ac.abort();
    const abortOutcome = await abortWait;
    expect(abortOutcome.satisfied).toBe(false);
    expect(abortOutcome.status).toBe("pending");
    expect(abortOutcome.summary).toBeUndefined();

    // Timeout on hidden publishPending pending grant omits summary.
    const origSet = storage.set.bind(storage);
    let failWrite2 = false;
    storage.set = async (items) => {
      if (failWrite2 && APPROVALS_STORAGE_KEY in items) {
        const payload = items[APPROVALS_STORAGE_KEY] as {
          grants: Array<{ publishPending?: boolean }>;
        };
        if (payload.grants.some((g) => g.publishPending === true)) {
          await origSet(items);
          throw new Error("simulated crash before write 2");
        }
      }
      await origSet(items);
    };
    const pp = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 91, commandName: "browser_request_human" }),
      humanDetails: makeHumanDetails({ tabId: 91, commandName: "browser_request_human" }),
      redactedSummary: "secret publishPending summary",
      unpublished: true,
    });
    failWrite2 = true;
    await expect(store.publishGrant(pp.approvalId)).rejects.toThrow("simulated crash before write 2");
    failWrite2 = false;

    const reloaded = new ApprovalStore({ storage, now: () => 30_000 });
    await reloaded.ensureInit();
    const timeoutOutcome = await reloaded.waitForStatus({
      approvalId: pp.approvalId,
      clientSessionId: "client_a",
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      tabId: 91,
      targetStatus: "pending",
      signal: new AbortController().signal,
      deadlineAtMs: 30_000,
    });
    expect(timeoutOutcome.satisfied).toBe(false);
    expect(timeoutOutcome.status).toBe("pending");
    expect(timeoutOutcome.summary).toBeUndefined();

    // Terminal invalidation on hidden grant still returns terminal status with summary.
    const termWait = reloaded.waitForStatus({
      approvalId: pp.approvalId,
      clientSessionId: "client_a",
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      tabId: 91,
      targetStatus: "pending",
      signal: new AbortController().signal,
      deadlineAtMs: 60_000,
    });
    await reloaded.invalidateGrant(pp.approvalId, "superseded");
    const termOutcome = await termWait;
    expect(termOutcome.satisfied).toBe(false);
    expect(termOutcome.status).toBe("invalidated");
    expect(termOutcome.summary?.status).toBe("invalidated");
  });

  it("M4-R15: ensureInit recovers after transient storage.get failure and hydrates grants", async () => {
    const { storage } = createMemoryStorage();
    const writer = new ApprovalStore({ storage, now: () => 50_000 });
    const created = await writer.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 92 }),
      humanDetails: makeHumanDetails({ tabId: 92 }),
      redactedSummary: "Persisted grant",
    });

    const origGet = storage.get.bind(storage);
    let failOnce = true;
    storage.get = async (keys) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient storage.get failure");
      }
      return origGet(keys);
    };

    const reader = new ApprovalStore({ storage, now: () => 50_000 });
    await expect(reader.ensureInit()).rejects.toThrow("transient storage.get failure");

    // Second ensureInit MUST retry instead of re-throwing cached rejection.
    await reader.ensureInit();
    expect(reader.getSummaryForClient(created.approvalId, "client_a")?.status).toBe("pending");
  });

  it("M4-R15: concurrent invalidateGrant returns true when flushing an unpersisted invalidation queued ahead of it", async () => {
    const { storage } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => 60_000 });
    const created = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 93 }),
      humanDetails: makeHumanDetails({ tabId: 93 }),
      redactedSummary: "Concurrent invalidate target",
    });

    const origSet = storage.set.bind(storage);
    let blockFirstSet = true;
    let firstSetStartedResolve!: () => void;
    const firstSetStarted = new Promise<void>((resolve) => {
      firstSetStartedResolve = resolve;
    });
    let releaseFirstSetReject!: (err: Error) => void;
    const firstSetGate = new Promise<void>((_resolve, reject) => {
      releaseFirstSetReject = reject;
    });
    storage.set = async (items) => {
      if (blockFirstSet) {
        blockFirstSet = false;
        firstSetStartedResolve();
        await firstSetGate;
      }
      await origSet(items);
    };

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const tx1 = store.invalidateGrant(created.approvalId, "first_fail");
      await firstSetStarted;

      // tx2 starts BEFORE tx1 fails and adds created.approvalId to unpersistedInvalidationIds.
      const tx2 = store.invalidateGrant(created.approvalId, "second_flush");

      releaseFirstSetReject(new Error("simulated persist failure"));
      await expect(tx1).rejects.toThrow("simulated persist failure");

      // tx2 sampled hadUnpersisted INSIDE withTx, flushed the unpersisted invalidation, and MUST return true.
      expect(await tx2).toBe(true);

      // Subsequent invalidateGrant sees nothing left to flush and returns false.
      expect(await store.invalidateGrant(created.approvalId, "third_noop")).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R16: waitForStatus cleans up internalWaiters and abort listener when ensureInit rejects", async () => {
    const { storage } = createMemoryStorage();
    const writer = new ApprovalStore({ storage, now: () => 70_000 });
    const created = await writer.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 94 }),
      humanDetails: makeHumanDetails({ tabId: 94 }),
      redactedSummary: "ensureInit failure cleanup target",
    });

    const origGet = storage.get.bind(storage);
    let failOnce = true;
    storage.get = async (keys) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("storage.get rejected during waitForStatus");
      }
      return origGet(keys);
    };

    const reader = new ApprovalStore({ storage, now: () => 70_000 });
    const waiters = (reader as unknown as { internalWaiters: Set<(rec: unknown) => void> })
      .internalWaiters;
    const ac = new AbortController();
    const addSpy = vi.spyOn(ac.signal, "addEventListener");
    const removeSpy = vi.spyOn(ac.signal, "removeEventListener");

    await expect(
      reader.waitForStatus({
        approvalId: created.approvalId,
        clientSessionId: "client_a",
        profileId: "prof_1",
        browserSessionId: "bsess_1",
        tabId: 94,
        targetStatus: "approved",
        signal: ac.signal,
        deadlineAtMs: 100_000,
      }),
    ).rejects.toThrow("storage.get rejected during waitForStatus");

    expect(waiters.size).toBe(0);
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(addSpy.mock.calls[0]?.[0]).toBe("abort");
    expect(removeSpy.mock.calls[0]?.[0]).toBe("abort");
    expect(removeSpy.mock.calls[0]?.[1]).toBe(addSpy.mock.calls[0]?.[1]);

    // Subsequent approval transition and abort do not encounter or invoke stale observers.
    await reader.ensureInit();
    await reader.approve(created.approvalId);
    expect(reader.getStatus(created.approvalId)).toBe("approved");
    expect(waiters.size).toBe(0);
    ac.abort();
    expect(waiters.size).toBe(0);
  });

  it("M4-R16: waitForStatus cleans up internalWaiters and abort listener when immediate pruneExpired rejects", async () => {
    let nowMs = 80_000;
    const { storage, failNextSet } = createMemoryStorage();
    const store = new ApprovalStore({ storage, now: () => nowMs });
    const created = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 95 }),
      humanDetails: makeHumanDetails({ tabId: 95 }),
      redactedSummary: "pruneExpired failure cleanup target",
      ttlMs: 500,
    });

    const waiters = (store as unknown as { internalWaiters: Set<(rec: unknown) => void> })
      .internalWaiters;
    const ac = new AbortController();
    const addSpy = vi.spyOn(ac.signal, "addEventListener");
    const removeSpy = vi.spyOn(ac.signal, "removeEventListener");

    // Advance past expiresAtMs so waitForStatus runs immediate pruneExpired().
    nowMs = 81_000;
    failNextSet(new Error("storage.set rejected during pruneExpired"));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(
        store.waitForStatus({
          approvalId: created.approvalId,
          clientSessionId: "client_a",
          profileId: "prof_1",
          browserSessionId: "bsess_1",
          tabId: 95,
          targetStatus: "approved",
          signal: ac.signal,
          deadlineAtMs: 120_000,
        }),
      ).rejects.toThrow("storage.set rejected during pruneExpired");
    } finally {
      warnSpy.mockRestore();
    }

    expect(waiters.size).toBe(0);
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(addSpy.mock.calls[0]?.[0]).toBe("abort");
    expect(removeSpy.mock.calls[0]?.[0]).toBe("abort");
    expect(removeSpy.mock.calls[0]?.[1]).toBe(addSpy.mock.calls[0]?.[1]);

    // Subsequent transition and abort do not invoke stale observers.
    const fresh = await store.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 96 }),
      humanDetails: makeHumanDetails({ tabId: 96 }),
      redactedSummary: "post-failure grant",
    });
    await store.approve(fresh.approvalId);
    expect(store.getStatus(fresh.approvalId)).toBe("approved");
    expect(waiters.size).toBe(0);
    ac.abort();
    expect(waiters.size).toBe(0);
  });

  it("M4-R17: timer-driven expiry storage.set failure rejects cleanly for published and unpublished grants with zero unhandled rejections or leaks", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      // (a) Published pending grant awaiting expiry.
      {
        let nowMs = 100_000;
        const { storage } = createMemoryStorage();
        const store = new ApprovalStore({ storage, now: () => nowMs });
        const created = await store.createGrant({
          context: "normal_lane",
          binding: makeBinding({ tabId: 97 }),
          humanDetails: makeHumanDetails({ tabId: 97 }),
          redactedSummary: "published timer expiry target",
          ttlMs: 30,
        });

        const waiters = (store as unknown as { internalWaiters: Set<(rec: unknown) => void> })
          .internalWaiters;
        const ac = new AbortController();
        const addSpy = vi.spyOn(ac.signal, "addEventListener");
        const removeSpy = vi.spyOn(ac.signal, "removeEventListener");

        const origSet = storage.set.bind(storage);
        let armed = false;
        storage.set = async (items) => {
          if (armed) {
            armed = false;
            throw new Error("published expiry write failed");
          }
          await origSet(items);
        };

        const wait = store.waitForStatus({
          approvalId: created.approvalId,
          clientSessionId: "client_a",
          profileId: "prof_1",
          browserSessionId: "bsess_1",
          tabId: 97,
          targetStatus: "expired",
          signal: ac.signal,
          deadlineAtMs: nowMs + 5_000,
        });

        // Wait until timer fires: advance logical clock right after wait starts.
        await Promise.resolve();
        await Promise.resolve();
        nowMs = 100_050;
        armed = true;

        await expect(wait).rejects.toThrow("published expiry write failed");
        expect(waiters.size).toBe(0);
        expect(addSpy).toHaveBeenCalledTimes(1);
        expect(removeSpy).toHaveBeenCalledTimes(1);
        expect(removeSpy.mock.calls[0]?.[1]).toBe(addSpy.mock.calls[0]?.[1]);
        // Confirm grant wasn't falsely expired or satisfied after failed write.
        expect(store.getStatus(created.approvalId)).toBe("pending");
      }

      // (b) Unpublished pending grant awaiting `pending`.
      {
        let nowMs = 200_000;
        const { storage } = createMemoryStorage();
        const store = new ApprovalStore({ storage, now: () => nowMs });
        const created = await store.createGrant({
          context: "normal_lane",
          binding: makeBinding({ tabId: 98, commandName: "browser_request_human" }),
          humanDetails: makeHumanDetails({ tabId: 98, commandName: "browser_request_human" }),
          redactedSummary: "unpublished timer expiry target",
          unpublished: true,
          ttlMs: 30,
        });

        const waiters = (store as unknown as { internalWaiters: Set<(rec: unknown) => void> })
          .internalWaiters;
        const ac = new AbortController();
        const addSpy = vi.spyOn(ac.signal, "addEventListener");
        const removeSpy = vi.spyOn(ac.signal, "removeEventListener");

        const origSet = storage.set.bind(storage);
        let armed = false;
        storage.set = async (items) => {
          if (armed) {
            armed = false;
            throw new Error("unpublished expiry write failed");
          }
          await origSet(items);
        };

        const wait = store.waitForStatus({
          approvalId: created.approvalId,
          clientSessionId: "client_a",
          profileId: "prof_1",
          browserSessionId: "bsess_1",
          tabId: 98,
          targetStatus: "pending",
          signal: ac.signal,
          deadlineAtMs: nowMs + 5_000,
        });

        await Promise.resolve();
        await Promise.resolve();
        nowMs = 200_050;
        armed = true;

        await expect(wait).rejects.toThrow("unpublished expiry write failed");
        expect(waiters.size).toBe(0);
        expect(addSpy).toHaveBeenCalledTimes(1);
        expect(removeSpy).toHaveBeenCalledTimes(1);
        expect(removeSpy.mock.calls[0]?.[1]).toBe(addSpy.mock.calls[0]?.[1]);
        expect(store.getStatus(created.approvalId)).toBe("pending");
      }

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("M4-R17: mid-flight abort during delayed ensureInit or delayed immediate pruneExpired settles immediately and cleans up once", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      // Case 1: Abort during delayed ensureInit(), which later rejects.
      {
        const { storage } = createMemoryStorage();
        const writer = new ApprovalStore({ storage, now: () => 300_000 });
        const created = await writer.createGrant({
          context: "normal_lane",
          binding: makeBinding({ tabId: 99 }),
          humanDetails: makeHumanDetails({ tabId: 99 }),
          redactedSummary: "delayed init abort target",
        });

        let rejectGet!: (err: Error) => void;
        let getStartedResolve!: () => void;
        const getStarted = new Promise<void>((resolve) => {
          getStartedResolve = resolve;
        });
        const origGet = storage.get.bind(storage);
        let delayOnce = true;
        storage.get = async (keys) => {
          if (delayOnce) {
            delayOnce = false;
            getStartedResolve();
            await new Promise<void>((_resolve, reject) => {
              rejectGet = reject;
            });
          }
          return origGet(keys);
        };

        const reader = new ApprovalStore({ storage, now: () => 300_000 });
        const waiters = (reader as unknown as { internalWaiters: Set<(rec: unknown) => void> })
          .internalWaiters;
        const ac = new AbortController();
        const addSpy = vi.spyOn(ac.signal, "addEventListener");
        const removeSpy = vi.spyOn(ac.signal, "removeEventListener");

        const wait = reader.waitForStatus({
          approvalId: created.approvalId,
          clientSessionId: "client_a",
          profileId: "prof_1",
          browserSessionId: "bsess_1",
          tabId: 99,
          targetStatus: "approved",
          signal: ac.signal,
          deadlineAtMs: 360_000,
        });

        await getStarted;
        ac.abort();

        // Must resolve immediately before delayed storage.get settles.
        const outcome = await wait;
        expect(outcome.satisfied).toBe(false);
        expect(waiters.size).toBe(0);
        expect(addSpy).toHaveBeenCalledTimes(1);
        expect(removeSpy).toHaveBeenCalledTimes(1);

        // Late rejection must be ignored cleanly without duplicate cleanup or unhandled rejection.
        rejectGet(new Error("late ensureInit failure"));
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(removeSpy).toHaveBeenCalledTimes(1);
        expect(waiters.size).toBe(0);
      }

      // Case 2: Abort during delayed immediate pruneExpired(), which later rejects.
      {
        let nowMs = 400_000;
        const { storage } = createMemoryStorage();
        const store = new ApprovalStore({ storage, now: () => nowMs });
        const created = await store.createGrant({
          context: "normal_lane",
          binding: makeBinding({ tabId: 100 }),
          humanDetails: makeHumanDetails({ tabId: 100 }),
          redactedSummary: "delayed prune abort target",
          ttlMs: 100,
        });

        let rejectSet!: (err: Error) => void;
        let setStartedResolve!: () => void;
        const setStarted = new Promise<void>((resolve) => {
          setStartedResolve = resolve;
        });
        const origSet = storage.set.bind(storage);
        let delayOnce = true;
        storage.set = async (items) => {
          if (delayOnce) {
            delayOnce = false;
            setStartedResolve();
            await new Promise<void>((_resolve, reject) => {
              rejectSet = reject;
            });
          }
          await origSet(items);
        };

        const waiters = (store as unknown as { internalWaiters: Set<(rec: unknown) => void> })
          .internalWaiters;
        const ac = new AbortController();
        const addSpy = vi.spyOn(ac.signal, "addEventListener");
        const removeSpy = vi.spyOn(ac.signal, "removeEventListener");

        // Advance past expiresAtMs to trigger immediate pruneExpired().
        nowMs = 401_000;
        const wait = store.waitForStatus({
          approvalId: created.approvalId,
          clientSessionId: "client_a",
          profileId: "prof_1",
          browserSessionId: "bsess_1",
          tabId: 100,
          targetStatus: "approved",
          signal: ac.signal,
          deadlineAtMs: 460_000,
        });

        await setStarted;
        ac.abort();

        // Must resolve immediately before delayed storage.set settles.
        const outcome = await wait;
        expect(outcome.satisfied).toBe(false);
        expect(outcome.status).toBe("pending");
        expect(waiters.size).toBe(0);
        expect(addSpy).toHaveBeenCalledTimes(1);
        expect(removeSpy).toHaveBeenCalledTimes(1);

        // Late rejection must be ignored cleanly without duplicate cleanup or unhandled rejection.
        rejectSet(new Error("late pruneExpired failure"));
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(removeSpy).toHaveBeenCalledTimes(1);
        expect(waiters.size).toBe(0);
      }

      expect(unhandled).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("M4-R18: blocked approve() completing after TTL never wins waitForStatus over expiry prune (omitted and explicit approved)", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const targets: Array<{ label: string; targetStatus: ApprovalStatus | null }> = [
        { label: "omitted targetStatus", targetStatus: null },
        { label: "explicit approved", targetStatus: "approved" },
      ];

      for (const { label, targetStatus } of targets) {
        // (a) Expiry persistence succeeds -> wait resolves { satisfied: false, status: "expired" }.
        {
          let nowMs = 500_000;
          const { storage } = createMemoryStorage();
          const store = new ApprovalStore({ storage, now: () => nowMs });
          const created = await store.createGrant({
            context: "normal_lane",
            binding: makeBinding({ tabId: 111 }),
            humanDetails: makeHumanDetails({ tabId: 111 }),
            redactedSummary: `r18 approve race ok (${label})`,
            ttlMs: 500,
          });

          let approveWriteStartedResolve!: () => void;
          const approveWriteStarted = new Promise<void>((resolve) => {
            approveWriteStartedResolve = resolve;
          });
          let releaseApproveWrite!: () => void;
          const approveWriteGate = new Promise<void>((resolve) => {
            releaseApproveWrite = resolve;
          });

          const origSet = storage.set.bind(storage);
          let setCall = 0;
          storage.set = async (items) => {
            setCall += 1;
            if (setCall === 1) {
              approveWriteStartedResolve();
              await approveWriteGate;
            }
            await origSet(items);
          };

          const waiters = (store as unknown as { internalWaiters: Set<(rec: unknown) => void> })
            .internalWaiters;
          const ac = new AbortController();
          const addSpy = vi.spyOn(ac.signal, "addEventListener");
          const removeSpy = vi.spyOn(ac.signal, "removeEventListener");

          const approvePromise = store.approve(created.approvalId);
          await approveWriteStarted;

          // Advance past expiresAtMs while approve() persistence is blocked.
          nowMs = 501_000;
          const waitPromise = store.waitForStatus({
            approvalId: created.approvalId,
            clientSessionId: "client_a",
            profileId: "prof_1",
            browserSessionId: "bsess_1",
            tabId: 111,
            targetStatus,
            signal: ac.signal,
            deadlineAtMs: 560_000,
          });

          let waitSettled = false;
          void waitPromise.then(
            () => {
              waitSettled = true;
            },
            () => {
              waitSettled = true;
            },
          );
          await Promise.resolve();
          await Promise.resolve();
          expect(waitSettled, `${label} (ok): should wait for expiry`).toBe(false);

          releaseApproveWrite();
          await approvePromise;

          const outcome = await waitPromise;
          expect(outcome.satisfied, `${label} (ok)`).toBe(false);
          expect(outcome.status, `${label} (ok)`).toBe("expired");
          expect(store.getStatus(created.approvalId), `${label} (ok)`).toBe("expired");
          expect(waiters.size, `${label} (ok)`).toBe(0);
          expect(addSpy, `${label} (ok)`).toHaveBeenCalledTimes(1);
          expect(removeSpy, `${label} (ok)`).toHaveBeenCalledTimes(1);
          expect(removeSpy.mock.calls[0]?.[1], `${label} (ok)`).toBe(addSpy.mock.calls[0]?.[1]);
        }

        // (b) Expiry persistence rejects -> approve() fails closed to expired in memory, never satisfied: true.
        {
          let nowMs = 600_000;
          const { storage } = createMemoryStorage();
          const store = new ApprovalStore({ storage, now: () => nowMs });
          const created = await store.createGrant({
            context: "normal_lane",
            binding: makeBinding({ tabId: 112 }),
            humanDetails: makeHumanDetails({ tabId: 112 }),
            redactedSummary: `r18 approve race fail (${label})`,
            ttlMs: 500,
          });

          let approveWriteStartedResolve!: () => void;
          const approveWriteStarted = new Promise<void>((resolve) => {
            approveWriteStartedResolve = resolve;
          });
          let releaseApproveWrite!: () => void;
          const approveWriteGate = new Promise<void>((resolve) => {
            releaseApproveWrite = resolve;
          });

          const origSet = storage.set.bind(storage);
          let setCall = 0;
          storage.set = async (items) => {
            setCall += 1;
            if (setCall === 1) {
              approveWriteStartedResolve();
              await approveWriteGate;
              await origSet(items);
              return;
            }
            if (setCall === 2) {
              throw new Error(`expiry write failed (${label})`);
            }
            await origSet(items);
          };

          const waiters = (store as unknown as { internalWaiters: Set<(rec: unknown) => void> })
            .internalWaiters;
          const ac = new AbortController();
          const addSpy = vi.spyOn(ac.signal, "addEventListener");
          const removeSpy = vi.spyOn(ac.signal, "removeEventListener");

          const approvePromise = store.approve(created.approvalId);
          await approveWriteStarted;

          nowMs = 601_000;
          const waitPromise = store.waitForStatus({
            approvalId: created.approvalId,
            clientSessionId: "client_a",
            profileId: "prof_1",
            browserSessionId: "bsess_1",
            tabId: 112,
            targetStatus,
            signal: ac.signal,
            deadlineAtMs: 660_000,
          });

          await Promise.resolve();
          await Promise.resolve();

          releaseApproveWrite();
          expect(await approvePromise, `${label} (fail)`).toBeNull();

          const outcome = await waitPromise;
          expect(outcome.satisfied, `${label} (fail)`).toBe(false);
          expect(outcome.status, `${label} (fail)`).toBe("expired");
          expect(store.getStatus(created.approvalId), `${label} (fail)`).toBe("expired");
          expect(waiters.size, `${label} (fail)`).toBe(0);
          expect(addSpy, `${label} (fail)`).toHaveBeenCalledTimes(1);
          expect(removeSpy, `${label} (fail)`).toHaveBeenCalledTimes(1);
          expect(removeSpy.mock.calls[0]?.[1], `${label} (fail)`).toBe(addSpy.mock.calls[0]?.[1]);
        }
      }

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("M4-R18: pre-aborted waitForStatus settles immediately with zero observers or listeners", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const { storage } = createMemoryStorage();
      const store = new ApprovalStore({ storage, now: () => 700_000 });
      const created = await store.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 113 }),
        humanDetails: makeHumanDetails({ tabId: 113 }),
        redactedSummary: "pre-aborted pending target",
      });

      // Case 1: Initialized store with existing pending grant and targetStatus: "pending".
      {
        const waiters = (store as unknown as { internalWaiters: Set<(rec: unknown) => void> })
          .internalWaiters;
        const waiterAddSpy = vi.spyOn(waiters, "add");
        const ac = new AbortController();
        ac.abort();
        const addSpy = vi.spyOn(ac.signal, "addEventListener");
        const removeSpy = vi.spyOn(ac.signal, "removeEventListener");

        const outcome = await store.waitForStatus({
          approvalId: created.approvalId,
          clientSessionId: "client_a",
          profileId: "prof_1",
          browserSessionId: "bsess_1",
          tabId: 113,
          targetStatus: "pending",
          signal: ac.signal,
          deadlineAtMs: 760_000,
        });

        expect(outcome.satisfied).toBe(false);
        expect(outcome.status).toBe("pending");
        expect(waiters.size).toBe(0);
        expect(waiterAddSpy).not.toHaveBeenCalled();
        expect(addSpy).not.toHaveBeenCalled();
        expect(removeSpy).not.toHaveBeenCalled();
      }

      // Case 2: Uninitialized store with delayed ensureInit() (storage.get blocked).
      {
        let getCalls = 0;
        const origGet = storage.get.bind(storage);
        storage.get = async (keys) => {
          getCalls += 1;
          await new Promise(() => undefined);
          return origGet(keys);
        };

        const reader = new ApprovalStore({ storage, now: () => 700_000 });
        const waiters = (reader as unknown as { internalWaiters: Set<(rec: unknown) => void> })
          .internalWaiters;
        const waiterAddSpy = vi.spyOn(waiters, "add");
        const ac = new AbortController();
        ac.abort();
        const addSpy = vi.spyOn(ac.signal, "addEventListener");
        const removeSpy = vi.spyOn(ac.signal, "removeEventListener");

        const outcome = await reader.waitForStatus({
          approvalId: created.approvalId,
          clientSessionId: "client_a",
          profileId: "prof_1",
          browserSessionId: "bsess_1",
          tabId: 113,
          targetStatus: "pending",
          signal: ac.signal,
          deadlineAtMs: 760_000,
        });

        expect(outcome.satisfied).toBe(false);
        expect(outcome.status).toBe("not_found");
        expect(getCalls).toBe(0);
        expect(waiters.size).toBe(0);
        expect(waiterAddSpy).not.toHaveBeenCalled();
        expect(addSpy).not.toHaveBeenCalled();
        expect(removeSpy).not.toHaveBeenCalled();
      }

      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("M4-R19: blocked approve() completing after TTL returns null, never emits approved, emits expired, and handles both successful and failing expiry persistence", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      // (a) Follow-up expiry persistence succeeds.
      {
        let nowMs = 800_000;
        const alarmsApi = {
          create: vi.fn(),
          clear: vi.fn(),
        };
        const { storage, data } = createMemoryStorage();
        const store = new ApprovalStore({ storage, alarmsApi, now: () => nowMs });
        const observed: Array<{ approvalId: string; status: string }> = [];
        store.subscribe((summary) => {
          observed.push({ approvalId: summary.approvalId, status: summary.status });
        });

        const created = await store.createGrant({
          context: "normal_lane",
          binding: makeBinding({ tabId: 121 }),
          humanDetails: makeHumanDetails({ tabId: 121 }),
          redactedSummary: "r19 approve post-write expiry ok",
          ttlMs: 500,
        });
        observed.length = 0;

        let writeStartedResolve!: () => void;
        const writeStarted = new Promise<void>((resolve) => {
          writeStartedResolve = resolve;
        });
        let releaseWrite!: () => void;
        const writeGate = new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });

        const origSet = storage.set.bind(storage);
        let setCall = 0;
        storage.set = async (items) => {
          setCall += 1;
          if (setCall === 1) {
            writeStartedResolve();
            await writeGate;
          }
          await origSet(items);
        };

        const approvePromise = store.approve(created.approvalId);
        await writeStarted;
        nowMs = 801_000;
        releaseWrite();

        expect(await approvePromise).toBeNull();
        expect(setCall).toBe(2);
        expect(store.getStatus(created.approvalId)).toBe("expired");
        expect(observed).toEqual([{ approvalId: created.approvalId, status: "expired" }]);
        expect(alarmsApi.clear).toHaveBeenCalled();

        const persisted = data.get(APPROVALS_STORAGE_KEY) as {
          grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
        };
        expect(persisted.grants.find((g) => g.approvalId === created.approvalId)).toMatchObject({
          status: "expired",
          statusReason: "expired",
        });
      }

      // (b) Follow-up expiry persistence fails -> fail-closed expired in memory, unpersisted tracked, static warning logged.
      {
        let nowMs = 810_000;
        const alarmsApi = {
          create: vi.fn(),
          clear: vi.fn(),
        };
        const { storage, data } = createMemoryStorage();
        const store = new ApprovalStore({ storage, alarmsApi, now: () => nowMs });
        const observed: Array<{ approvalId: string; status: string }> = [];
        store.subscribe((summary) => {
          observed.push({ approvalId: summary.approvalId, status: summary.status });
        });

        const created = await store.createGrant({
          context: "normal_lane",
          binding: makeBinding({ tabId: 122 }),
          humanDetails: makeHumanDetails({ tabId: 122 }),
          redactedSummary: "r19 approve post-write expiry fail",
          ttlMs: 500,
        });
        observed.length = 0;

        let writeStartedResolve!: () => void;
        const writeStarted = new Promise<void>((resolve) => {
          writeStartedResolve = resolve;
        });
        let releaseWrite!: () => void;
        const writeGate = new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });

        const origSet = storage.set.bind(storage);
        let setCall = 0;
        storage.set = async (items) => {
          setCall += 1;
          if (setCall === 1) {
            writeStartedResolve();
            await writeGate;
            await origSet(items);
            return;
          }
          if (setCall === 2) {
            throw new Error("simulated expiry persist failure secret=do_not_leak");
          }
          await origSet(items);
        };

        warnSpy.mockClear();
        const approvePromise = store.approve(created.approvalId);
        await writeStarted;
        nowMs = 811_000;
        releaseWrite();

        expect(await approvePromise).toBeNull();
        expect(setCall).toBe(2);
        expect(store.getStatus(created.approvalId)).toBe("expired");
        expect(observed).toEqual([{ approvalId: created.approvalId, status: "expired" }]);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0]?.join(" ")).not.toContain("do_not_leak");

        const unpersistedExpiry = (
          store as unknown as { unpersistedExpiryIds: Set<string> }
        ).unpersistedExpiryIds;
        const unpersistedInvalidation = (
          store as unknown as { unpersistedInvalidationIds: Set<string> }
        ).unpersistedInvalidationIds;
        expect(unpersistedExpiry.has(created.approvalId)).toBe(true);
        expect(unpersistedInvalidation.has(created.approvalId)).toBe(false);

        // Retrying invalidateGrant flushes the recorded unpersisted expired state to disk.
        expect(await store.invalidateGrant(created.approvalId, "flush_expired")).toBe(true);
        expect(unpersistedExpiry.size).toBe(0);
        expect(unpersistedInvalidation.size).toBe(0);
        const flushed = data.get(APPROVALS_STORAGE_KEY) as {
          grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
        };
        expect(flushed.grants.find((g) => g.approvalId === created.approvalId)).toMatchObject({
          status: "expired",
          statusReason: "expired",
        });
      }

      // (c) Live authority epoch advances while approve() write is blocked -> returns null, emits invalidated, never approved.
      {
        let liveEpoch = 1;
        const { storage } = createMemoryStorage();
        const store = new ApprovalStore({
          storage,
          now: () => 820_000,
          getCurrentAuthorityEpoch: () => liveEpoch,
        });
        const observed: Array<{ approvalId: string; status: string }> = [];
        store.subscribe((summary) => {
          observed.push({ approvalId: summary.approvalId, status: summary.status });
        });

        const created = await store.createGrant({
          context: "normal_lane",
          binding: makeBinding({ tabId: 123 }),
          humanDetails: makeHumanDetails({ tabId: 123 }),
          redactedSummary: "r19 approve post-write epoch superseded",
          createdAuthorityEpoch: 1,
        });
        observed.length = 0;

        let writeStartedResolve!: () => void;
        const writeStarted = new Promise<void>((resolve) => {
          writeStartedResolve = resolve;
        });
        let releaseWrite!: () => void;
        const writeGate = new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });

        const origSet = storage.set.bind(storage);
        let intercept = true;
        storage.set = async (items) => {
          if (intercept) {
            intercept = false;
            writeStartedResolve();
            await writeGate;
          }
          await origSet(items);
        };

        const approvePromise = store.approve(created.approvalId);
        await writeStarted;
        liveEpoch = 2;
        releaseWrite();

        expect(await approvePromise).toBeNull();
        expect(store.getStatus(created.approvalId)).toBe("invalidated");
        expect(observed).toEqual([{ approvalId: created.approvalId, status: "invalidated" }]);
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R19: pre-TTL waitForStatus handles active expired notification via observer-initiated pruning for both successful and rejected expiry persistence", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const targets: Array<{ label: string; targetStatus: ApprovalStatus | null }> = [
        { label: "omitted targetStatus", targetStatus: null },
        { label: "explicit approved", targetStatus: "approved" },
      ];

      for (const { label, targetStatus } of targets) {
        // (a) Observer-initiated pruning succeeds.
        {
          let nowMs = 900_000;
          const { storage } = createMemoryStorage();
          const store = new ApprovalStore({ storage, now: () => nowMs });
          const created = await store.createGrant({
            context: "normal_lane",
            binding: makeBinding({ tabId: 131 }),
            humanDetails: makeHumanDetails({ tabId: 131 }),
            redactedSummary: `r19 pre-ttl observer ok (${label})`,
            ttlMs: 30_000,
          });

          const waiters = (store as unknown as { internalWaiters: Set<(rec: unknown) => void> })
            .internalWaiters;
          const notifyObservers = (
            store as unknown as { notifyObservers: (rec: unknown) => void }
          ).notifyObservers.bind(store);
          const grants = (store as unknown as { grants: Map<string, unknown> }).grants;
          const ac = new AbortController();
          const addSpy = vi.spyOn(ac.signal, "addEventListener");
          const removeSpy = vi.spyOn(ac.signal, "removeEventListener");

          // Subscribe BEFORE TTL expiry.
          const waitPromise = store.waitForStatus({
            approvalId: created.approvalId,
            clientSessionId: "client_a",
            profileId: "prof_1",
            browserSessionId: "bsess_1",
            tabId: 131,
            targetStatus,
            signal: ac.signal,
            deadlineAtMs: 960_000,
          });
          await Promise.resolve();
          await Promise.resolve();
          expect(waiters.size, `${label} (ok): waiter registered`).toBe(1);

          // Advance past TTL and deliver an active ("approved") notification with expired expiresAtMs.
          nowMs = 931_000;
          const storedRec = grants.get(created.approvalId) as Record<string, unknown>;
          notifyObservers({
            ...storedRec,
            status: "approved",
            summary: { ...(storedRec.summary as Record<string, unknown>), status: "approved" },
          });

          const outcome = await waitPromise;
          expect(outcome.satisfied, `${label} (ok)`).toBe(false);
          expect(outcome.status, `${label} (ok)`).toBe("expired");
          expect(store.getStatus(created.approvalId), `${label} (ok)`).toBe("expired");
          expect(waiters.size, `${label} (ok)`).toBe(0);
          expect(addSpy, `${label} (ok)`).toHaveBeenCalledTimes(1);
          expect(removeSpy, `${label} (ok)`).toHaveBeenCalledTimes(1);
          expect(removeSpy.mock.calls[0]?.[1], `${label} (ok)`).toBe(addSpy.mock.calls[0]?.[1]);
        }

        // (b) Observer-initiated pruning rejects.
        {
          let nowMs = 950_000;
          const { storage, failNextSet } = createMemoryStorage();
          const store = new ApprovalStore({ storage, now: () => nowMs });
          const created = await store.createGrant({
            context: "normal_lane",
            binding: makeBinding({ tabId: 132 }),
            humanDetails: makeHumanDetails({ tabId: 132 }),
            redactedSummary: `r19 pre-ttl observer fail (${label})`,
            ttlMs: 30_000,
          });

          const waiters = (store as unknown as { internalWaiters: Set<(rec: unknown) => void> })
            .internalWaiters;
          const notifyObservers = (
            store as unknown as { notifyObservers: (rec: unknown) => void }
          ).notifyObservers.bind(store);
          const grants = (store as unknown as { grants: Map<string, unknown> }).grants;
          const ac = new AbortController();
          const addSpy = vi.spyOn(ac.signal, "addEventListener");
          const removeSpy = vi.spyOn(ac.signal, "removeEventListener");

          // Subscribe BEFORE TTL expiry.
          const waitPromise = store.waitForStatus({
            approvalId: created.approvalId,
            clientSessionId: "client_a",
            profileId: "prof_1",
            browserSessionId: "bsess_1",
            tabId: 132,
            targetStatus,
            signal: ac.signal,
            deadlineAtMs: 1_010_000,
          });
          await Promise.resolve();
          await Promise.resolve();
          expect(waiters.size, `${label} (fail): waiter registered`).toBe(1);

          // Advance past TTL, fail expiry persist, and deliver an active ("approved") notification.
          nowMs = 981_000;
          failNextSet(new Error(`observer prune write failed (${label})`));
          const storedRec = grants.get(created.approvalId) as Record<string, unknown>;
          notifyObservers({
            ...storedRec,
            status: "approved",
            summary: { ...(storedRec.summary as Record<string, unknown>), status: "approved" },
          });

          await expect(waitPromise, `${label} (fail)`).rejects.toThrow(
            `observer prune write failed (${label})`,
          );
          expect(store.getStatus(created.approvalId), `${label} (fail)`).toBe("pending");
          expect(waiters.size, `${label} (fail)`).toBe(0);
          expect(addSpy, `${label} (fail)`).toHaveBeenCalledTimes(1);
          expect(removeSpy, `${label} (fail)`).toHaveBeenCalledTimes(1);
          expect(removeSpy.mock.calls[0]?.[1], `${label} (fail)`).toBe(addSpy.mock.calls[0]?.[1]);
        }
      }

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("M4-R20: simulated restart after approve() wrote approved and follow-up expiry write failed hydrates expired fail-closed, including when load persist fails, and live publishGrant/reconcileIfExpired expire approved grants", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      // (a) Simulate approve() persisting "approved" and follow-up expiry write failing.
      let nowMs = 1_100_000;
      const { storage, data } = createMemoryStorage();
      const store1 = new ApprovalStore({ storage, now: () => nowMs });
      const created = await store1.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 141, commandName: "browser_request_human" }),
        humanDetails: makeHumanDetails({ tabId: 141, commandName: "browser_request_human" }),
        redactedSummary: "r20 restart approved expired",
        ttlMs: 500,
      });

      let writeStartedResolve!: () => void;
      const writeStarted = new Promise<void>((resolve) => {
        writeStartedResolve = resolve;
      });
      let releaseWrite!: () => void;
      const writeGate = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });

      const origSet = storage.set.bind(storage);
      let setCall = 0;
      storage.set = async (items) => {
        setCall += 1;
        if (setCall === 1) {
          writeStartedResolve();
          await writeGate;
          await origSet(items);
          return;
        }
        if (setCall === 2) {
          throw new Error("simulated post-approve expiry write failure");
        }
        await origSet(items);
      };

      const approvePromise = store1.approve(created.approvalId);
      await writeStarted;
      nowMs = 1_101_000;
      releaseWrite();
      expect(await approvePromise).toBeNull();
      expect(store1.getStatus(created.approvalId)).toBe("expired");

      // Storage still has stale status: "approved" (NO intervening flush).
      const staleOnDisk = data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string }>;
      };
      expect(staleOnDisk.grants.find((g) => g.approvalId === created.approvalId)?.status).toBe(
        "approved",
      );

      // (b) Restart with storage.set STILL failing on load -> hydration MUST succeed fail-closed as "expired".
      storage.set = async () => {
        throw new Error("simulated load persist failure secret=do_not_leak");
      };
      warnSpy.mockClear();
      const reloadedFail = new ApprovalStore({ storage, now: () => nowMs });
      await reloadedFail.ensureInit();
      expect(reloadedFail.getStatus(created.approvalId)).toBe("expired");
      expect(
        (
          reloadedFail as unknown as { unpersistedExpiryIds: Set<string> }
        ).unpersistedExpiryIds.has(created.approvalId),
      ).toBe(true);
      expect(
        (
          reloadedFail as unknown as { unpersistedInvalidationIds: Set<string> }
        ).unpersistedInvalidationIds.has(created.approvalId),
      ).toBe(false);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.join(" ")).not.toContain("do_not_leak");
      expect(await reloadedFail.publishGrant(created.approvalId)).toBe("expired");
      expect(await reloadedFail.reconcileIfExpired(created.approvalId)).toBe("expired");

      // (c) Restart with storage recovered -> hydration persists "expired" to disk.
      storage.set = origSet;
      const reloadedOk = new ApprovalStore({ storage, now: () => nowMs });
      await reloadedOk.ensureInit();
      expect(reloadedOk.getStatus(created.approvalId)).toBe("expired");
      expect(await reloadedOk.publishGrant(created.approvalId)).toBe("expired");
      expect(await reloadedOk.reconcileIfExpired(created.approvalId)).toBe("expired");
      const persistedAfterLoad = data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
      };
      expect(
        persistedAfterLoad.grants.find((g) => g.approvalId === created.approvalId),
      ).toMatchObject({
        status: "expired",
        statusReason: "expired",
      });

      // (d) Live expiry after hydration: approved grant expires before publishGrant() and reconcileIfExpired().
      let liveNow = 1_200_000;
      const liveStorage = createMemoryStorage();
      const liveStore = new ApprovalStore({ storage: liveStorage.storage, now: () => liveNow });
      const liveGrant1 = await liveStore.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 142, commandName: "browser_request_human" }),
        humanDetails: makeHumanDetails({ tabId: 142, commandName: "browser_request_human" }),
        redactedSummary: "r20 live approved expiry publishGrant",
        ttlMs: 500,
      });
      const liveGrant2 = await liveStore.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 143, commandName: "browser_request_human" }),
        humanDetails: makeHumanDetails({ tabId: 143, commandName: "browser_request_human" }),
        redactedSummary: "r20 live approved expiry reconcileIfExpired",
        ttlMs: 500,
      });
      expect(await liveStore.approve(liveGrant1.approvalId)).not.toBeNull();
      expect(await liveStore.approve(liveGrant2.approvalId)).not.toBeNull();

      liveNow = 1_201_000;
      // publishGrant checks TTL on any active status BEFORE status !== "pending".
      expect(await liveStore.publishGrant(liveGrant1.approvalId)).toBe("expired");
      expect(liveStore.getStatus(liveGrant1.approvalId)).toBe("expired");

      // reconcileIfExpired fails closed to "expired" even when persist throws.
      warnSpy.mockClear();
      liveStorage.failNextSet(new Error("simulated reconcile expiry write failure secret=hidden"));
      expect(await liveStore.reconcileIfExpired(liveGrant2.approvalId)).toBe("expired");
      expect(liveStore.getStatus(liveGrant2.approvalId)).toBe("expired");
      expect(
        (
          liveStore as unknown as { unpersistedExpiryIds: Set<string> }
        ).unpersistedExpiryIds.has(liveGrant2.approvalId),
      ).toBe(true);
      expect(
        (
          liveStore as unknown as { unpersistedInvalidationIds: Set<string> }
        ).unpersistedInvalidationIds.has(liveGrant2.approvalId),
      ).toBe(false);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.join(" ")).not.toContain("hidden");

      // Absent grant returns null from reconcileIfExpired.
      expect(await liveStore.reconcileIfExpired("appr_missing")).toBeNull();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R21: loadFromStorage notifies observers for grants expired while asleep (both persist success and failure)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const baseNow = 2_000_000;
      const { storage } = createMemoryStorage();
      const seedStore = new ApprovalStore({ storage, now: () => baseNow });
      const g1 = await seedStore.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 151 }),
        humanDetails: makeHumanDetails({ tabId: 151 }),
        redactedSummary: "r21 sleep expiry 1",
        ttlMs: 1_000,
      });
      const g2 = await seedStore.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 152, commandName: "browser_request_human" }),
        humanDetails: makeHumanDetails({ tabId: 152, commandName: "browser_request_human" }),
        redactedSummary: "r21 sleep expiry 2",
        ttlMs: 1_000,
      });
      const gHidden = await seedStore.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 153, commandName: "browser_request_human" }),
        humanDetails: makeHumanDetails({ tabId: 153, commandName: "browser_request_human" }),
        redactedSummary: "r21 sleep expiry hidden",
        ttlMs: 1_000,
        unpublished: true,
      });
      const gLive = await seedStore.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 154 }),
        humanDetails: makeHumanDetails({ tabId: 154 }),
        redactedSummary: "r21 still live",
        ttlMs: 60_000,
      });
      expect(await seedStore.approve(g2.approvalId)).not.toBeNull();

      // (a) Persist succeeds during loadFromStorage.
      const wakeNow = baseNow + 2_000;
      const origGet = storage.get.bind(storage);
      const origSet = storage.set.bind(storage);
      const { storage: failMem } = createMemoryStorage();
      const initialData = await origGet(APPROVALS_STORAGE_KEY);
      await failMem.set(initialData);

      const reloadedOk = new ApprovalStore({ storage: failMem, now: () => wakeNow });
      const seenOk: Array<{ approvalId: string; status: string }> = [];
      reloadedOk.subscribe((summary) => {
        seenOk.push({ approvalId: summary.approvalId, status: summary.status });
      });
      await reloadedOk.ensureInit();

      expect(seenOk).toEqual([
        { approvalId: g1.approvalId, status: "expired" },
        { approvalId: g2.approvalId, status: "expired" },
      ]);
      expect(reloadedOk.getStatus(gHidden.approvalId)).toBe("expired");
      expect(reloadedOk.getStatus(gLive.approvalId)).toBe("pending");

      // (b) Persist fails during loadFromStorage: still notifies observers for every visible expired grant.
      const failOnlyMem = createMemoryStorage();
      await failOnlyMem.storage.set(initialData);
      failOnlyMem.storage.set = async () => {
        throw new Error("simulated sleep expiry write failure");
      };
      warnSpy.mockClear();
      const reloadedFail = new ApprovalStore({ storage: failOnlyMem.storage, now: () => wakeNow });
      const seenFail: Array<{ approvalId: string; status: string }> = [];
      reloadedFail.subscribe((summary) => {
        seenFail.push({ approvalId: summary.approvalId, status: summary.status });
      });
      await reloadedFail.ensureInit();

      expect(seenFail).toEqual([
        { approvalId: g1.approvalId, status: "expired" },
        { approvalId: g2.approvalId, status: "expired" },
      ]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(reloadedFail.getStatus(g1.approvalId)).toBe("expired");
      expect(reloadedFail.getStatus(g2.approvalId)).toBe("expired");
      expect(reloadedFail.getStatus(gHidden.approvalId)).toBe("expired");
      expect(reloadedFail.getStatus(gLive.approvalId)).toBe("pending");
      // Keep unused origSet reference clean.
      expect(typeof origSet).toBe("function");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R21: failed expiry persist does not block zero-change invalidateSupersededByAuthorityEpoch while authority invalidations stay strict", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const baseNow = 3_000_000;
      const { storage } = createMemoryStorage();
      const seedStore = new ApprovalStore({ storage, now: () => baseNow });
      const expired = await seedStore.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 161 }),
        humanDetails: makeHumanDetails({ tabId: 161 }),
        redactedSummary: "r21 expiry write failure",
        ttlMs: 1_000,
        createdAuthorityEpoch: 2,
      });
      const currentEpochGrant = await seedStore.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 162 }),
        humanDetails: makeHumanDetails({ tabId: 162 }),
        redactedSummary: "r21 active grant",
        ttlMs: 60_000,
        createdAuthorityEpoch: 2,
      });

      const origSet = storage.set.bind(storage);
      let setCalls = 0;
      let shouldFailWrites = true;
      storage.set = async (items) => {
        setCalls += 1;
        if (shouldFailWrites) {
          throw new Error("simulated approval storage write failure");
        }
        await origSet(items);
      };

      const reloaded = new ApprovalStore({ storage, now: () => baseNow + 2_000 });
      await reloaded.ensureInit();
      expect(reloaded.getStatus(expired.approvalId)).toBe("expired");
      expect(
        (reloaded as unknown as { unpersistedExpiryIds: Set<string> }).unpersistedExpiryIds.has(
          expired.approvalId,
        ),
      ).toBe(true);
      expect(
        (
          reloaded as unknown as { unpersistedInvalidationIds: Set<string> }
        ).unpersistedInvalidationIds.size,
      ).toBe(0);
      expect(setCalls).toBe(1);

      // Zero-change authority-epoch sweep MUST succeed without retrying storage.set.
      expect(await reloaded.invalidateSupersededByAuthorityEpoch(2, "boot_check")).toBe(0);
      expect(setCalls).toBe(1);

      // Explicit invalidateGrant(expiredId) MUST still flush the unpersisted expiry ID.
      await expect(reloaded.invalidateGrant(expired.approvalId, "explicit_flush")).rejects.toThrow(
        "simulated approval storage write failure",
      );
      expect(setCalls).toBe(2);

      // Once storage recovers, explicit invalidateGrant flushes and clears unpersistedExpiryIds.
      shouldFailWrites = false;
      expect(await reloaded.invalidateGrant(expired.approvalId, "explicit_flush")).toBe(true);
      expect(setCalls).toBe(3);
      expect(
        (reloaded as unknown as { unpersistedExpiryIds: Set<string> }).unpersistedExpiryIds.size,
      ).toBe(0);

      // Now verify authority invalidation durability remains strict:
      shouldFailWrites = true;
      await expect(
        reloaded.invalidateSupersededByAuthorityEpoch(3, "epoch_bump"),
      ).rejects.toThrow("simulated approval storage write failure");
      expect(reloaded.getStatus(currentEpochGrant.approvalId)).toBe("invalidated");
      expect(
        (
          reloaded as unknown as { unpersistedInvalidationIds: Set<string> }
        ).unpersistedInvalidationIds.has(currentEpochGrant.approvalId),
      ).toBe(true);

      // Zero-change authority-epoch sweep MUST still retry strictly while unpersistedInvalidationIds is non-empty.
      await expect(
        reloaded.invalidateSupersededByAuthorityEpoch(3, "boot_retry"),
      ).rejects.toThrow("simulated approval storage write failure");

      // Once storage recovers, retry flush succeeds and clears BOTH sets.
      (
        reloaded as unknown as { unpersistedExpiryIds: Set<string> }
      ).unpersistedExpiryIds.add(expired.approvalId);
      shouldFailWrites = false;
      expect(await reloaded.invalidateSupersededByAuthorityEpoch(3, "boot_retry")).toBe(0);
      expect(
        (
          reloaded as unknown as { unpersistedInvalidationIds: Set<string> }
        ).unpersistedInvalidationIds.size,
      ).toBe(0);
      expect(
        (reloaded as unknown as { unpersistedExpiryIds: Set<string> }).unpersistedExpiryIds.size,
      ).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R22: publishGrant expireLocked records unpersistedExpiryIds on persist failure and intermediate snapshots clear dirty sets", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      // (a) expireLocked persist failure records approvalId in unpersistedExpiryIds so invalidateGrant returns true on flush.
      let nowMs = 4_000_000;
      const memA = createMemoryStorage();
      const origSetA = memA.storage.set.bind(memA.storage);
      const storeA = new ApprovalStore({ storage: memA.storage, now: () => nowMs });
      const grantA = await storeA.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 171 }),
        humanDetails: makeHumanDetails({ tabId: 171 }),
        redactedSummary: "r22 expireLocked persist failure",
        ttlMs: 1_000,
        unpublished: true,
      });

      let setStep = 0;
      let shouldFailExpire = true;
      memA.storage.set = async (items) => {
        setStep += 1;
        if (setStep === 1) {
          // Phase 1 succeeds, then clock advances past TTL so expireLocked runs.
          await origSetA(items);
          nowMs += 2_000;
          return;
        }
        if (shouldFailExpire) {
          throw new Error("simulated expireLocked write failure secret=nope");
        }
        await origSetA(items);
      };

      expect(await storeA.publishGrant(grantA.approvalId)).toBe("expired");
      expect(storeA.getStatus(grantA.approvalId)).toBe("expired");
      expect(
        (storeA as unknown as { unpersistedExpiryIds: Set<string> }).unpersistedExpiryIds.has(
          grantA.approvalId,
        ),
      ).toBe(true);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.join(" ")).not.toContain("nope");

      shouldFailExpire = false;
      expect(await storeA.invalidateGrant(grantA.approvalId, "recovery_flush")).toBe(true);
      expect(
        (storeA as unknown as { unpersistedExpiryIds: Set<string> }).unpersistedExpiryIds.size,
      ).toBe(0);

      // (b) Phase 1 persist success clears dirty invalidation/expiry sets even if Phase 2 throws.
      const memB = createMemoryStorage();
      const origSetB = memB.storage.set.bind(memB.storage);
      const storeB = new ApprovalStore({ storage: memB.storage, now: () => 4_100_000 });
      const grantB = await storeB.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 172 }),
        humanDetails: makeHumanDetails({ tabId: 172 }),
        redactedSummary: "r22 phase1 clears dirty",
        ttlMs: 60_000,
        unpublished: true,
      });
      const dirtyInvB = (storeB as unknown as { unpersistedInvalidationIds: Set<string> })
        .unpersistedInvalidationIds;
      const dirtyExpB = (storeB as unknown as { unpersistedExpiryIds: Set<string> })
        .unpersistedExpiryIds;
      dirtyInvB.add("appr_stale_inv");
      dirtyExpB.add("appr_stale_exp");

      let stepB = 0;
      memB.storage.set = async (items) => {
        stepB += 1;
        if (stepB === 1) {
          await origSetB(items);
          return;
        }
        throw new Error("simulated phase2 failure");
      };
      await expect(storeB.publishGrant(grantB.approvalId)).rejects.toThrow(
        "simulated phase2 failure",
      );
      expect(dirtyInvB.size).toBe(0);
      expect(dirtyExpB.size).toBe(0);

      // (c) Phase 2 persist success clears dirty sets even if post-publish expiry persist subsequently fails.
      let nowC = 4_200_000;
      const memC = createMemoryStorage();
      const origSetC = memC.storage.set.bind(memC.storage);
      const storeC = new ApprovalStore({ storage: memC.storage, now: () => nowC });
      const grantC = await storeC.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 173 }),
        humanDetails: makeHumanDetails({ tabId: 173 }),
        redactedSummary: "r22 phase2 clears dirty",
        ttlMs: 1_000,
        unpublished: true,
      });
      const dirtyInvC = (storeC as unknown as { unpersistedInvalidationIds: Set<string> })
        .unpersistedInvalidationIds;
      const dirtyExpC = (storeC as unknown as { unpersistedExpiryIds: Set<string> })
        .unpersistedExpiryIds;

      let stepC = 0;
      memC.storage.set = async (items) => {
        stepC += 1;
        if (stepC === 1) {
          await origSetC(items);
          return;
        }
        if (stepC === 2) {
          dirtyInvC.add("appr_phase2_stale_inv");
          dirtyExpC.add("appr_phase2_stale_exp");
          await origSetC(items);
          nowC += 2_000;
          return;
        }
        throw new Error("simulated post-phase2 expire failure");
      };
      expect(await storeC.publishGrant(grantC.approvalId)).toBe("expired");
      expect(dirtyInvC.size).toBe(0);
      expect([...dirtyExpC]).toEqual([grantC.approvalId]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R22: onExpiryAlarm fails closed on persist failure, tracks unpersistedExpiryIds, emits expired, and reschedules remaining grants", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      let nowMs = 5_000_000;
      const alarmsApi = {
        create: vi.fn(async () => undefined),
        clear: vi.fn(async () => true),
      };
      const { storage } = createMemoryStorage();
      const origSet = storage.set.bind(storage);
      const store = new ApprovalStore({ storage, alarmsApi, now: () => nowMs });

      const grantA = await store.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 181 }),
        humanDetails: makeHumanDetails({ tabId: 181 }),
        redactedSummary: "r22 alarm expired grant",
        ttlMs: 1_000,
      });
      const grantB = await store.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 182 }),
        humanDetails: makeHumanDetails({ tabId: 182 }),
        redactedSummary: "r22 alarm unexpired grant",
        ttlMs: 60_000,
      });

      alarmsApi.create.mockClear();
      alarmsApi.clear.mockClear();

      const seen: Array<{ approvalId: string; status: string }> = [];
      store.subscribe((summary) => {
        seen.push({ approvalId: summary.approvalId, status: summary.status });
      });

      let failWrites = true;
      storage.set = async (items) => {
        if (failWrites) {
          throw new Error("simulated alarm write failure secret=hidden");
        }
        await origSet(items);
      };

      nowMs += 2_000;
      await expect(store.onExpiryAlarm()).resolves.toBeUndefined();

      expect(store.getStatus(grantA.approvalId)).toBe("expired");
      expect(store.getStatus(grantB.approvalId)).toBe("pending");
      expect(
        (store as unknown as { unpersistedExpiryIds: Set<string> }).unpersistedExpiryIds.has(
          grantA.approvalId,
        ),
      ).toBe(true);
      expect(seen).toEqual([{ approvalId: grantA.approvalId, status: "expired" }]);
      expect(alarmsApi.create).toHaveBeenCalledWith(
        APPROVAL_EXPIRY_ALARM_NAME,
        { when: grantB.expiresAtMs },
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "[agy-approval] failed to persist alarm expiry; committing expired in memory",
      );

      // Recovery flush clears unpersistedExpiryIds and returns true.
      failWrites = false;
      expect(await store.invalidateGrant(grantA.approvalId, "recovery_flush")).toBe(true);
      expect(
        (store as unknown as { unpersistedExpiryIds: Set<string> }).unpersistedExpiryIds.size,
      ).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R23: cold-start onExpiryAlarm retries on storage.get failure and expires/restores alarm on recovery", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      let nowMs = 6_000_000;
      const { storage } = createMemoryStorage();
      const origGet = storage.get.bind(storage);

      const writer = new ApprovalStore({ storage, now: () => nowMs });
      const overdue = await writer.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 191 }),
        humanDetails: makeHumanDetails({ tabId: 191 }),
        redactedSummary: "m4-r23 overdue grant",
        ttlMs: 1_000,
      });
      const remaining = await writer.createGrant({
        context: "normal_lane",
        binding: makeBinding({ tabId: 192 }),
        humanDetails: makeHumanDetails({ tabId: 192 }),
        redactedSummary: "m4-r23 remaining grant",
        ttlMs: 60_000,
      });

      nowMs += 2_000;
      let failReads = true;
      storage.get = async (keys) => {
        if (failReads) {
          throw new Error("simulated storage.get failure");
        }
        return origGet(keys);
      };

      const alarmsApi = {
        create: vi.fn(async () => undefined),
        clear: vi.fn(async () => true),
      };
      const cold = new ApprovalStore({ storage, alarmsApi, now: () => nowMs });

      await expect(cold.onExpiryAlarm()).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        "[agy-approval] failed to initialize approval store on expiry alarm; scheduling retry",
      );
      expect(alarmsApi.create).toHaveBeenCalledTimes(1);
      expect(alarmsApi.create).toHaveBeenCalledWith(APPROVAL_EXPIRY_ALARM_NAME, {
        when: nowMs + 5_000,
      });

      // Recovery: next onExpiryAlarm hydrates, expires overdue grant, and arms alarm for remaining grant.
      failReads = false;
      alarmsApi.create.mockClear();
      const seen: Array<{ approvalId: string; status: string }> = [];
      cold.subscribe((summary) => {
        seen.push({ approvalId: summary.approvalId, status: summary.status });
      });

      await expect(cold.onExpiryAlarm()).resolves.toBeUndefined();
      expect(cold.getStatus(overdue.approvalId)).toBe("expired");
      expect(cold.getStatus(remaining.approvalId)).toBe("pending");
      expect(seen).toEqual([{ approvalId: overdue.approvalId, status: "expired" }]);
      expect(alarmsApi.create).toHaveBeenCalledWith(APPROVAL_EXPIRY_ALARM_NAME, {
        when: remaining.expiresAtMs,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R23: ensureInit arms APPROVAL_EXPIRY_ALARM_NAME at earliest active expiresAtMs after hydration", async () => {
    const nowMs = 7_000_000;
    const { storage } = createMemoryStorage();
    const writer = new ApprovalStore({ storage, now: () => nowMs });
    const later = await writer.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 193 }),
      humanDetails: makeHumanDetails({ tabId: 193 }),
      redactedSummary: "m4-r23 later grant",
      ttlMs: 120_000,
    });
    const earlier = await writer.createGrant({
      context: "normal_lane",
      binding: makeBinding({ tabId: 194 }),
      humanDetails: makeHumanDetails({ tabId: 194 }),
      redactedSummary: "m4-r23 earlier grant",
      ttlMs: 30_000,
    });
    expect(earlier.expiresAtMs).toBeLessThan(later.expiresAtMs);

    const alarmsApi = {
      create: vi.fn(async () => undefined),
      clear: vi.fn(async () => true),
    };
    const cold = new ApprovalStore({ storage, alarmsApi, now: () => nowMs });
    await cold.ensureInit();

    expect(alarmsApi.create).toHaveBeenCalledTimes(1);
    expect(alarmsApi.create).toHaveBeenCalledWith(APPROVAL_EXPIRY_ALARM_NAME, {
      when: earlier.expiresAtMs,
    });
  });

  it("M4-R24: isInitialized tracks loadFromStorage completion and scheduleExpiryAlarmRetry logs warning and schedules +5s", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const nowMs = 8_000_000;
      const { storage } = createMemoryStorage();
      const origGet = storage.get.bind(storage);
      let failRead = true;
      storage.get = async (keys) => {
        if (failRead) {
          throw new Error("cold read error");
        }
        return origGet(keys);
      };
      const alarmsApi = {
        create: vi.fn(async () => undefined),
        clear: vi.fn(async () => true),
      };

      const store = new ApprovalStore({ storage, alarmsApi, now: () => nowMs });
      expect(store.isInitialized()).toBe(false);

      await expect(store.ensureInit()).rejects.toThrow("cold read error");
      expect(store.isInitialized()).toBe(false);

      await expect(store.scheduleExpiryAlarmRetry()).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        "[agy-approval] failed to initialize approval store on expiry alarm; scheduling retry",
      );
      expect(alarmsApi.create).toHaveBeenCalledTimes(1);
      expect(alarmsApi.create).toHaveBeenCalledWith(APPROVAL_EXPIRY_ALARM_NAME, {
        when: nowMs + 5_000,
      });

      // Empty storage completion still transitions isInitialized() -> true.
      failRead = false;
      await expect(store.ensureInit()).resolves.toBeUndefined();
      expect(store.isInitialized()).toBe(true);

      // No-storage instance also transitions isInitialized() -> true.
      const prevChrome = (globalThis as { chrome?: unknown }).chrome;
      try {
        (globalThis as { chrome?: unknown }).chrome = undefined;
        const noStorageStore = new ApprovalStore({ now: () => nowMs });
        expect(noStorageStore.isInitialized()).toBe(false);
        await noStorageStore.ensureInit();
        expect(noStorageStore.isInitialized()).toBe(true);
      } finally {
        (globalThis as { chrome?: unknown }).chrome = prevChrome;
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("M4-R25: waitForInFlightInit returns false when idle, awaits in-flight ensureInit on success or rejection without duplicate storage.get", async () => {
    const nowMs = 9_000_000;

    // 1. Idle / never started -> returns false immediately without calling storage.get.
    {
      const { storage } = createMemoryStorage();
      const getSpy = vi.spyOn(storage, "get");
      const store = new ApprovalStore({ storage, now: () => nowMs });
      await expect(store.waitForInFlightInit()).resolves.toBe(false);
      expect(getSpy).toHaveBeenCalledTimes(0);
    }

    // 2. In-flight ensureInit() that succeeds -> waitForInFlightInit awaits it and returns true (single storage.get).
    {
      const { storage } = createMemoryStorage();
      let resolveGet!: (val: Record<string, unknown>) => void;
      const getSpy = vi.spyOn(storage, "get").mockImplementation(
        () =>
          new Promise<Record<string, unknown>>((resolve) => {
            resolveGet = resolve;
          }),
      );
      const store = new ApprovalStore({ storage, now: () => nowMs });

      const initPromise = store.ensureInit();
      const waitPromise = store.waitForInFlightInit();
      expect(getSpy).toHaveBeenCalledTimes(1);

      let waitSettled = false;
      void waitPromise.then(() => {
        waitSettled = true;
      });
      await Promise.resolve();
      expect(waitSettled).toBe(false);

      resolveGet({});
      await initPromise;
      await expect(waitPromise).resolves.toBe(true);
      expect(getSpy).toHaveBeenCalledTimes(1);

      // Once initialized, subsequent waitForInFlightInit() returns true immediately.
      await expect(store.waitForInFlightInit()).resolves.toBe(true);
      expect(getSpy).toHaveBeenCalledTimes(1);
    }

    // 3. In-flight ensureInit() that rejects -> waitForInFlightInit awaits it and returns false (single storage.get).
    {
      const { storage } = createMemoryStorage();
      let rejectGet!: (err: Error) => void;
      const getSpy = vi.spyOn(storage, "get").mockImplementation(
        () =>
          new Promise<Record<string, unknown>>((_resolve, reject) => {
            rejectGet = reject;
          }),
      );
      const store = new ApprovalStore({ storage, now: () => nowMs });

      const initPromise = store.ensureInit();
      const waitPromise = store.waitForInFlightInit();
      expect(getSpy).toHaveBeenCalledTimes(1);

      rejectGet(new Error("in-flight cold read failure"));
      await expect(initPromise).rejects.toThrow("in-flight cold read failure");
      await expect(waitPromise).resolves.toBe(false);
      expect(store.isInitialized()).toBe(false);
      expect(getSpy).toHaveBeenCalledTimes(1);

      // After rejection clears initPromise, idle waitForInFlightInit() returns false without reading storage.
      await expect(store.waitForInFlightInit()).resolves.toBe(false);
      expect(getSpy).toHaveBeenCalledTimes(1);
    }
  });
});
