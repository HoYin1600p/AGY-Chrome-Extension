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

  const makeTarget = (label?: string) => ({
    frameId: "frame_1",
    sessionId: null,
    sessionIncarnation: null,
    childDocRevision: 0,
    backendNodeId: 42,
    ancestorFrameDeps: [],
    sensitive: false,
    ...(label !== undefined ? { label } : {}),
    origin: "https://example.com",
  });

  it("skips resolveLazyHumanLabel on allow and deny decisions", async () => {
    const { settingsStore, policyEngine, approvalStore } = await setup();
    let calls = 0;

    await settingsStore.update({ autonomyMode: "autonomous" });
    const gate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });
    const allowRes = await gate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget()],
        resolveLazyHumanLabel: async () => {
          calls++;
          return "Should not run";
        },
      }),
    );
    expect(allowRes).toEqual({ ok: true, approvalConsumed: false });
    expect(calls).toBe(0);

    await settingsStore.update({ autonomyMode: "confirm_sensitive" });
    policyEngine.setPaused(true, "operator");
    const denyRes = await gate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget()],
        resolveLazyHumanLabel: async () => {
          calls++;
          return "Should not run";
        },
      }),
    );
    expect(denyRes.ok).toBe(false);
    expect(calls).toBe(0);
  });

  it("uses buildHumanDetails(resolvedLabel) on grant creation and returns resolvedLazyLabel on allow-retry and consume", async () => {
    const { settingsStore, policyEngine, approvalStore } = await setup();

    const baseInput = makeCheckInput({ resolvedTargets: [makeTarget()] });
    const seenLabels: Array<string | undefined> = [];
    const buildHumanDetails = (label: string | undefined) => {
      seenLabels.push(label);
      return {
        humanDetails: {
          ...baseInput.humanDetails,
          summary: `Approve ${label ?? "target"}`,
          actionDescription: `Target label: ${label ?? "unknown"}`,
        },
        redactedSummary: `Summary for ${label ?? "target"}`,
      };
    };

    const createGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });
    const pending = await createGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget()],
        buildHumanDetails,
        resolveLazyHumanLabel: async () => "Submit form",
      }),
    );
    expect(pending.ok).toBe(false);
    if (pending.ok) return;
    expect(seenLabels).toEqual(["Submit form"]);
    const { approvalId, operationId } = pending.error.details as {
      approvalId: string;
      operationId: string;
    };
    expect(approvalStore.getHumanDetails(approvalId)?.summary).toBe("Approve Submit form");
    expect(approvalStore.getHumanDetails(approvalId)?.actionDescription).toBe(
      "Target label: Submit form",
    );
    expect(approvalStore.getSummaryForClient(approvalId, "client_1")?.summary).toBe(
      "Summary for Submit form",
    );

    await approvalStore.approve(approvalId);
    const replayGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      approvalContinuation: { approvalId, operationId },
      policyEngine,
      approvalStore,
    });
    const consumed = await replayGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget()],
        resolveLazyHumanLabel: async () => "Submit form",
      }),
    );
    expect(consumed).toEqual({
      ok: true,
      approvalConsumed: true,
      resolvedLazyLabel: "Submit form",
    });

    // If policy relaxes to autonomous during suspended lazy resolution on create,
    // checkOrConsume returns ok: true with resolvedLazyLabel without creating a grant.
    const relaxedRes = await createGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget()],
        buildHumanDetails,
        resolveLazyHumanLabel: async () => {
          await settingsStore.update({ autonomyMode: "autonomous" });
          return "Submit form";
        },
      }),
    );
    expect(relaxedRes).toEqual({
      ok: true,
      approvalConsumed: false,
      resolvedLazyLabel: "Submit form",
    });
    expect(approvalStore.listPendingForClient("client_1")).toHaveLength(0);
    expect(seenLabels).toEqual(["Submit form"]);
  });

  it("denies with PAUSED_BY_USER and does not publish a grant when paused during resolveLazyHumanLabel", async () => {
    const { policyEngine, approvalStore } = await setup();
    const gate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });

    const res = await gate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget()],
        resolveLazyHumanLabel: async () => {
          policyEngine.setPaused(true, "operator");
          return "Submit form";
        },
      }),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("PAUSED_BY_USER");
      expect(res.error.outcome).toBe("not_started");
    }
    expect(approvalStore.listPendingForClient("client_1")).toHaveLength(0);
  });

  it("does not publish a grant with the new epoch after pause and resume during resolveLazyHumanLabel", async () => {
    const { policyEngine, approvalStore } = await setup();
    const epochBefore = policyEngine.getGlobalAuthorityEpoch();
    const gate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });

    const res = await gate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget()],
        resolveLazyHumanLabel: async () => {
          policyEngine.setPaused(true, "operator");
          policyEngine.setPaused(false, "operator");
          return "Submit form";
        },
      }),
    );
    expect(policyEngine.getGlobalAuthorityEpoch()).toBeGreaterThan(epochBefore);
    expect(policyEngine.isPaused()).toBe(false);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("APPROVAL_INVALIDATED");
      expect(res.error.outcome).toBe("not_started");
      expect(res.error.retryable).toBe(true);
    }
    expect(approvalStore.listPendingForClient("client_1")).toHaveLength(0);
  });

  it("denies cleanly on policy change to deny during suspended resolveLazyHumanLabel without creating or consuming", async () => {
    const { settingsStore, policyEngine, approvalStore } = await setup();
    const createGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });

    // First verify grant-creation path.
    const createRes = await createGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget()],
        resolveLazyHumanLabel: async () => {
          await settingsStore.update({
            domainRules: { allow: [], block: ["example.com"] },
          });
          return "Submit form";
        },
      }),
    );
    expect(createRes.ok).toBe(false);
    if (!createRes.ok) {
      expect(createRes.error.code).toBe("ACTION_DENIED_BY_POLICY");
      expect(createRes.error.outcome).toBe("not_started");
    }
    expect(approvalStore.listPendingForClient("client_1")).toHaveLength(0);

    // Reset domain rules, create & approve a grant, then verify continuation-consume path.
    await settingsStore.update({ domainRules: { allow: [], block: [] } });
    const pending = await createGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget()],
        resolveLazyHumanLabel: async () => "Submit form",
      }),
    );
    expect(pending.ok).toBe(false);
    if (pending.ok) return;
    const { approvalId, operationId } = pending.error.details as {
      approvalId: string;
      operationId: string;
    };
    await approvalStore.approve(approvalId);

    const replayGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      approvalContinuation: { approvalId, operationId },
      policyEngine,
      approvalStore,
    });
    const consumeRes = await replayGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget()],
        resolveLazyHumanLabel: async () => {
          await settingsStore.update({
            domainRules: { allow: [], block: ["example.com"] },
          });
          return "Submit form";
        },
      }),
    );
    expect(consumeRes.ok).toBe(false);
    if (!consumeRes.ok) {
      expect(consumeRes.error.code).toBe("ACTION_DENIED_BY_POLICY");
    }
    expect(approvalStore.getSummaryForClient(approvalId, "client_1")?.status).toBe("approved");
  });

  it("preserves approved grant as reusable when resolveLazyHumanLabel throws during continuation consume", async () => {
    const { policyEngine, approvalStore } = await setup();
    const createGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });

    await expect(
      createGate.checkOrConsume(
        makeCheckInput({
          resolvedTargets: [makeTarget()],
          resolveLazyHumanLabel: async () => {
            throw new Error("create lookup failed");
          },
        }),
      ),
    ).rejects.toThrow("create lookup failed");
    expect(approvalStore.listPendingForClient("client_1")).toHaveLength(0);

    const pending = await createGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget()],
        resolveLazyHumanLabel: async () => "Submit form",
      }),
    );
    expect(pending.ok).toBe(false);
    if (pending.ok) return;
    const { approvalId, operationId } = pending.error.details as {
      approvalId: string;
      operationId: string;
    };
    await approvalStore.approve(approvalId);

    const replayGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      approvalContinuation: { approvalId, operationId },
      policyEngine,
      approvalStore,
    });

    await expect(
      replayGate.checkOrConsume(
        makeCheckInput({
          resolvedTargets: [makeTarget()],
          resolveLazyHumanLabel: async () => {
            throw new Error("consume lookup failed");
          },
        }),
      ),
    ).rejects.toThrow("consume lookup failed");
    expect(approvalStore.getSummaryForClient(approvalId, "client_1")?.status).toBe("approved");

    const retryOk = await replayGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget()],
        resolveLazyHumanLabel: async () => "Submit form",
      }),
    );
    expect(retryOk).toEqual({
      ok: true,
      approvalConsumed: true,
      resolvedLazyLabel: "Submit form",
    });
  });

  it("uses fresh lazy label authoritatively over conflicting eager label on both create and consume", async () => {
    const { policyEngine, approvalStore } = await setup();
    const createGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });

    const pending = await createGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget("Stale Save")],
        resolveLazyHumanLabel: async () => "Delete",
      }),
    );
    expect(pending.ok).toBe(false);
    if (pending.ok) return;
    const { approvalId, operationId } = pending.error.details as {
      approvalId: string;
      operationId: string;
    };
    await approvalStore.approve(approvalId);

    // Replay with the same eager label ("Stale Save") but a different fresh lazy label ("Archive")
    // MUST fail binding validation instead of silently keeping the eager label.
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
        resolvedTargets: [makeTarget("Stale Save")],
        resolveLazyHumanLabel: async () => "Archive",
      }),
    );
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) {
      expect(mismatchRes.error.code).toBe("APPROVAL_INVALIDATED");
    }

    // Fresh grant bound with eager "Stale Save" / lazy "Delete" succeeds on consume when
    // lazy label matches "Delete" even if eager label differs ("Other Eager").
    const pending2 = await createGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget("Stale Save")],
        resolveLazyHumanLabel: async () => "Delete",
      }),
    );
    expect(pending2.ok).toBe(false);
    if (pending2.ok) return;
    const { approvalId: approvalId2, operationId: operationId2 } = pending2.error.details as {
      approvalId: string;
      operationId: string;
    };
    await approvalStore.approve(approvalId2);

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
        resolvedTargets: [makeTarget("Other Eager")],
        resolveLazyHumanLabel: async () => "Delete",
      }),
    );
    expect(okRes).toEqual({
      ok: true,
      approvalConsumed: true,
      resolvedLazyLabel: "Delete",
    });
  });

  it("fails closed with INTERNAL_ERROR when resolveLazyHumanLabel is supplied for 0 or 2 targets", async () => {
    const { policyEngine, approvalStore } = await setup();
    const gate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });
    let calls = 0;

    const emptyRes = await gate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [],
        resolveLazyHumanLabel: async () => {
          calls++;
          return "Should not run";
        },
      }),
    );
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) {
      expect(emptyRes.error.code).toBe("INTERNAL_ERROR");
      expect(emptyRes.error.outcome).toBe("not_started");
    }

    const multiRes = await gate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget("One"), { ...makeTarget("Two"), backendNodeId: 43 }],
        resolveLazyHumanLabel: async () => {
          calls++;
          return "Should not run";
        },
      }),
    );
    expect(multiRes.ok).toBe(false);
    if (!multiRes.ok) {
      expect(multiRes.error.code).toBe("INTERNAL_ERROR");
      expect(multiRes.error.outcome).toBe("not_started");
    }
    expect(calls).toBe(0);
  });

  it("does not mutate caller-owned resolvedTargets[0] or humanDetails", async () => {
    const { policyEngine, approvalStore } = await setup();
    const gate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });

    const callerTarget = makeTarget("Eager Label");
    const callerTargetSnapshot = structuredClone(callerTarget);
    const callerHumanDetails = {
      ...makeCheckInput().humanDetails,
      summary: "Original summary",
    };
    const callerHumanDetailsSnapshot = structuredClone(callerHumanDetails);

    const pending = await gate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [callerTarget],
        humanDetails: callerHumanDetails,
        buildHumanDetails: (label) => ({
          humanDetails: {
            ...callerHumanDetails,
            summary: `Updated: ${label}`,
          },
          redactedSummary: `Redacted: ${label}`,
        }),
        resolveLazyHumanLabel: async () => "Fresh Label",
      }),
    );
    expect(pending.ok).toBe(false);
    expect(callerTarget).toEqual(callerTargetSnapshot);
    expect(callerHumanDetails).toEqual(callerHumanDetailsSnapshot);
    if (!pending.ok) {
      const { approvalId } = pending.error.details as { approvalId: string };
      expect(approvalStore.getHumanDetails(approvalId)?.summary).toBe("Updated: Fresh Label");
    }
  });

  it("M2-FIX: returns retryable: false on epoch and policyRev APPROVAL_INVALIDATED during continuation consume", async () => {
    const { settingsStore, policyEngine, approvalStore } = await setup();
    const createGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      policyEngine,
      approvalStore,
    });

    const pending = await createGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget("Pay")],
        resolveLazyHumanLabel: async () => "Pay",
      }),
    );
    expect(pending.ok).toBe(false);
    if (pending.ok) return;
    const { approvalId, operationId } = pending.error.details as {
      approvalId: string;
      operationId: string;
    };
    await approvalStore.approve(approvalId);

    const replayGate = createM4Gate({
      profileId: "prof_1",
      browserSessionId: "bsess_1",
      requester: { clientSessionId: "client_1" },
      approvalContinuation: { approvalId, operationId },
      policyEngine,
      approvalStore,
    });

    // Global authority epoch drift (pause + resume) during continuation consume -> retryable: false.
    const epochDriftRes = await replayGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget("Pay")],
        resolveLazyHumanLabel: async () => {
          policyEngine.setPaused(true, "operator");
          policyEngine.setPaused(false, "operator");
          return "Pay";
        },
      }),
    );
    expect(epochDriftRes.ok).toBe(false);
    if (!epochDriftRes.ok) {
      expect(epochDriftRes.error.code).toBe("APPROVAL_INVALIDATED");
      expect(epochDriftRes.error.retryable).toBe(false);
    }

    // policyRev drift during continuation consume -> retryable: false.
    const policyDriftRes = await replayGate.checkOrConsume(
      makeCheckInput({
        resolvedTargets: [makeTarget("Pay")],
        resolveLazyHumanLabel: async () => {
          await settingsStore.update({ autonomyMode: "autonomous" });
          return "Pay";
        },
      }),
    );
    expect(policyDriftRes.ok).toBe(false);
    if (!policyDriftRes.ok) {
      expect(policyDriftRes.error.code).toBe("APPROVAL_INVALIDATED");
      expect(policyDriftRes.error.retryable).toBe(false);
    }
  });
});
