import { describe, expect, it } from "vitest";
import { isApprovalPendingError } from "../../shared/metadata.js";
import { ApprovalStore } from "../approval-store.js";
import {
  buildApprovalPendingError,
  buildApprovalPendingTestFixture,
  createM4Gate,
} from "../m4-gate.js";
import type { M4GateCheckInput } from "../m4-ports.js";
import type { SessionStorageLike } from "../min-policy.js";
import { PolicyEngine } from "../policy-engine.js";
import { SettingsStore } from "../settings-store.js";

function createMemoryStorage(): SessionStorageLike {
  const data = new Map<string, unknown>();
  return {
    async get(keys) {
      const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : [];
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (data.has(k)) out[k] = structuredClone(data.get(k));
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

function makeCheckInput(overrides: Partial<M4GateCheckInput> = {}): M4GateCheckInput {
  return {
    context: "normal_lane",
    tabId: 7,
    commandName: "browser_eval",
    origin: "https://example.com",
    targetOrigins: ["https://example.com"],
    normalizedParamsHash: "c".repeat(64),
    resolvedTargets: [],
    leaseGeneration: "1",
    attachmentGeneration: "2",
    topDocumentGeneration: "3",
    targetFrameDocumentGeneration: "4",
    authorityRevision: 1,
    humanDetails: {
      commandName: "browser_eval",
      context: "normal_lane",
      tabId: 7,
      origin: "https://example.com",
      targetOrigins: ["https://example.com"],
      summary: "Evaluate JS expression",
      actionDescription: "Run page script",
      expressionPreview: "document.title",
    },
    redactedSummary: "Evaluate JS on example.com",
    ...overrides,
  };
}

async function setup() {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const settingsStore = new SettingsStore({ storage: local });
  await settingsStore.ensureInit();
  const policyEngine = new PolicyEngine({
    settingsStore,
    ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
  });
  const approvalStore = new ApprovalStore({
    storage: session,
    now: () => 2_000_000,
  });
  await approvalStore.ensureInit();
  return { settingsStore, policyEngine, approvalStore };
}

describe("m4-gate", () => {
  it("exports a wire-exact APPROVAL_PENDING test fixture with strictly 3 detail keys", () => {
    const fixture = buildApprovalPendingTestFixture();
    expect(fixture.code).toBe("APPROVAL_PENDING");
    expect(fixture.outcome).toBe("not_started");
    expect(fixture.retryable).toBe(false);
    expect(Object.keys(fixture.details).sort()).toEqual([
      "approvalId",
      "expiresAtMs",
      "operationId",
    ]);
    expect(isApprovalPendingError(fixture)).toBe(true);

    // Rejects malformed details cleanly by failing closed to INTERNAL_ERROR.
    const bad = buildApprovalPendingError("bad id with spaces", "op_1", 100);
    expect(bad.protocolError.code).toBe("INTERNAL_ERROR");
  });

  it("emits wire-exact APPROVAL_PENDING and consumes grant on valid replay", async () => {
    const { policyEngine, approvalStore } = await setup();

    const firstGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });

    const first = await firstGate.checkOrConsume(makeCheckInput());
    expect(first.ok).toBe(false);
    if (first.ok) return;

    expect(first.error.code).toBe("APPROVAL_PENDING");
    expect(first.error.outcome).toBe("not_started");
    expect(first.error.retryable).toBe(false);
    expect(isApprovalPendingError(first.error)).toBe(true);

    const details = first.error.details as {
      approvalId: string;
      operationId: string;
      expiresAtMs: number;
    };
    expect(Object.keys(details).sort()).toEqual([
      "approvalId",
      "expiresAtMs",
      "operationId",
    ]);

    await approvalStore.approve(details.approvalId);

    const replayGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      approvalContinuation: {
        approvalId: details.approvalId,
        operationId: details.operationId,
      },
      policyEngine,
      approvalStore,
    });

    const replayed = await replayGate.checkOrConsume(makeCheckInput());
    expect(replayed).toEqual({ ok: true, approvalConsumed: true });

    // Second replay MUST fail (single-use).
    const secondReplay = await replayGate.checkOrConsume(makeCheckInput());
    expect(secondReplay.ok).toBe(false);
    if (!secondReplay.ok) {
      expect(secondReplay.error.code).toBe("APPROVAL_INVALIDATED");
    }
  });

  it("still validates a supplied approvalContinuation after policy relaxes to autonomous", async () => {
    const { settingsStore, policyEngine, approvalStore } = await setup();

    // Create and approve a grant in confirm_sensitive (policyRev=1).
    const initialGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });
    const pending = await initialGate.checkOrConsume(makeCheckInput());
    expect(pending.ok).toBe(false);
    if (pending.ok) return;
    const { approvalId, operationId } = pending.error.details as {
      approvalId: string;
      operationId: string;
    };
    await approvalStore.approve(approvalId);

    // Relax policy to autonomous (bumps policyRev to 2).
    await settingsStore.update({ autonomyMode: "autonomous" });

    // Replaying the stale continuation MUST still be validated and rejected with APPROVAL_INVALIDATED,
    // NOT silently bypassed because policy is now autonomous.
    const relaxedGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      approvalContinuation: { approvalId, operationId },
      policyEngine,
      approvalStore,
    });
    const afterRelax = await relaxedGate.checkOrConsume(makeCheckInput());
    expect(afterRelax.ok).toBe(false);
    if (!afterRelax.ok) {
      expect(afterRelax.error.code).toBe("APPROVAL_INVALIDATED");
    }

    // Even a bogus continuation supplied in autonomous mode MUST fail validation.
    const bogusGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      approvalContinuation: { approvalId: "appr_missing", operationId: "op_missing" },
      policyEngine,
      approvalStore,
    });
    const bogusRes = await bogusGate.checkOrConsume(makeCheckInput());
    expect(bogusRes.ok).toBe(false);
    if (!bogusRes.ok) {
      expect(bogusRes.error.code).toBe("APPROVAL_INVALIDATED");
    }
  });

  it("denies paused or domain-blocked commands without consuming an approved grant", async () => {
    const { policyEngine, approvalStore } = await setup();
    const gate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });

    const pending = await gate.checkOrConsume(makeCheckInput());
    expect(pending.ok).toBe(false);
    if (pending.ok) return;
    const { approvalId, operationId } = pending.error.details as {
      approvalId: string;
      operationId: string;
    };
    await approvalStore.approve(approvalId);

    policyEngine.setPaused(true, "operator");
    const replayGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      approvalContinuation: { approvalId, operationId },
      policyEngine,
      approvalStore,
    });
    const pausedRes = await replayGate.checkOrConsume(makeCheckInput());
    expect(pausedRes.ok).toBe(false);
    if (!pausedRes.ok) {
      expect(pausedRes.error.code).toBe("PAUSED_BY_USER");
    }
    expect(approvalStore.getSummaryForClient(approvalId, "client_1")?.status).toBe("approved");
  });

  it("reports approvalConsumed: false when policy allows without continuation", async () => {
    const { settingsStore, policyEngine, approvalStore } = await setup();
    await settingsStore.update({ autonomyMode: "autonomous" });

    const allowGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });

    const allowed = await allowGate.checkOrConsume(makeCheckInput());
    expect(allowed).toEqual({ ok: true, approvalConsumed: false });
  });

  it("invokes resolveLazyHumanLabel only on grant creation and consumption, never on allow or deny", async () => {
    const { settingsStore, policyEngine, approvalStore } = await setup();

    const makeTarget = () => [
      {
        frameId: "frame_1",
        sessionId: null,
        sessionIncarnation: null,
        childDocRevision: 0,
        backendNodeId: 42,
        ancestorFrameDeps: [],
        sensitive: false,
        origin: "https://example.com",
      },
    ];

    // 1. Allow decision in autonomous mode: MUST NOT call resolveLazyHumanLabel.
    await settingsStore.update({ autonomyMode: "autonomous" });
    let calls = 0;
    const allowGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });
    const allowRes = await allowGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: makeTarget(),
        resolveLazyHumanLabel: async () => {
          calls++;
          return "Should not run";
        },
      }),
    );
    expect(allowRes).toEqual({ ok: true, approvalConsumed: false });
    expect(calls).toBe(0);

    // 2. Deny decision (paused): MUST NOT call resolveLazyHumanLabel.
    await settingsStore.update({ autonomyMode: "confirm_sensitive" });
    policyEngine.setPaused(true, "operator");
    const denyRes = await allowGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: makeTarget(),
        resolveLazyHumanLabel: async () => {
          calls++;
          return "Should not run";
        },
      }),
    );
    expect(denyRes.ok).toBe(false);
    expect(calls).toBe(0);
    policyEngine.setPaused(false);

    // 3. Thrown error from resolveLazyHumanLabel propagates without publishing a partial grant.
    const throwGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });
    await expect(
      throwGate.checkOrConsume(
        makeCheckInput({
          resolvedTargets: makeTarget(),
          resolveLazyHumanLabel: async () => {
            throw new Error("label lookup failed");
          },
        }),
      ),
    ).rejects.toThrow("label lookup failed");
    expect(approvalStore.listPendingForClient("client_1")).toHaveLength(0);

    // 4. Grant creation calls resolveLazyHumanLabel once and binds the resolved label.
    let createCalls = 0;
    const pending = await throwGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: makeTarget(),
        resolveLazyHumanLabel: async () => {
          createCalls++;
          return "Submit form";
        },
      }),
    );
    expect(pending.ok).toBe(false);
    if (pending.ok) return;
    expect(createCalls).toBe(1);
    const { approvalId, operationId } = pending.error.details as {
      approvalId: string;
      operationId: string;
    };
    await approvalStore.approve(approvalId);

    // 5. Grant consumption with a mismatched label MUST fail binding validation.
    let mismatchCalls = 0;
    const replayGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      approvalContinuation: { approvalId, operationId },
      policyEngine,
      approvalStore,
    });
    const mismatchRes = await replayGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: makeTarget(),
        resolveLazyHumanLabel: async () => {
          mismatchCalls++;
          return "Delete account";
        },
      }),
    );
    expect(mismatchCalls).toBe(1);
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) {
      expect(mismatchRes.error.code).toBe("APPROVAL_INVALIDATED");
    }

    // 6. Fresh grant creation and consumption with the matching label succeeds and consumes the grant.
    const pending2 = await throwGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: makeTarget(),
        resolveLazyHumanLabel: async () => "Submit form",
      }),
    );
    expect(pending2.ok).toBe(false);
    if (pending2.ok) return;
    const { approvalId: approvalId2, operationId: operationId2 } = pending2.error.details as {
      approvalId: string;
      operationId: string;
    };
    await approvalStore.approve(approvalId2);

    let consumeCalls = 0;
    const replayGate2 = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      approvalContinuation: { approvalId: approvalId2, operationId: operationId2 },
      policyEngine,
      approvalStore,
    });
    const okRes = await replayGate2.checkOrConsume(
      makeCheckInput({
        resolvedTargets: makeTarget(),
        resolveLazyHumanLabel: async () => {
          consumeCalls++;
          return "Submit form";
        },
      }),
    );
    expect(consumeCalls).toBe(1);
    expect(okRes).toEqual({ ok: true, approvalConsumed: true });
  });
});
