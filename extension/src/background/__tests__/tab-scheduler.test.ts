import { describe, expect, it, vi } from "vitest";
import type {
  AttachmentGeneration,
  DialogGeneration,
  DialogInfo,
} from "../../shared/generated/protocol.js";
import {
  type CdpDetachListener,
  type CdpPort,
  type ChromeDebuggerLike,
  DebuggerTransport,
  type StorageSessionLike,
} from "../debugger-transport.js";
import type {
  AttachmentCoordinatorPort,
  DialogCoordinatorPort,
  DialogOpeningEvent,
} from "../m3-ports.js";
import type { LeaseRecord } from "../min-policy.js";
import { PolicyError } from "../min-policy.js";
import { createTabScheduler } from "../tab-scheduler.js";

function makeDialogInfo(dialogGeneration: DialogGeneration): DialogInfo {
  return {
    dialogGeneration,
    dialogType: "alert",
    hasBrowserHandler: false,
    message: {
      origin: "https://example.com",
      boundary: "agy-untrusted-0000000000000000",
      content: "Hello",
    },
    url: "https://example.com/",
  };
}

function makeLease(tabId: number, session = "sess_1"): LeaseRecord {
  return {
    tabId,
    session,
    ownerConnectionId: "conn_1",
    clientSessionId: "cs_1",
    leaseGeneration: "1",
    documentGeneration: "1",
    resumeCredential: "a".repeat(64),
  };
}

function makeHarness(forcedDetachCeilingMs = 50) {
  const detachListeners = new Set<CdpDetachListener>();
  const dialogOpeningListeners = new Map<number, Set<(event: DialogOpeningEvent) => void>>();
  let currentAttachGen: AttachmentGeneration | undefined = "1";
  let currentPhysicalId: string | undefined = "phys_1";
  let activeDialog: { dialogGeneration: DialogGeneration; info: DialogInfo } | null = null;
  let dialogWaitResolve: (() => void) | null = null;
  const sentSignals: Array<AbortSignal | undefined> = [];
  const sentCommands: Array<{ method: string; params?: Record<string, unknown>; gen?: string }> = [];

  const sendCommandImpl = vi.fn(
    async (
      _target: chrome.debugger.DebuggerSession,
      method: string,
      params?: Record<string, unknown>,
      expectedGen?: AttachmentGeneration,
      signal?: AbortSignal,
    ) => {
      sentCommands.push({ method, params, gen: expectedGen });
      sentSignals.push(signal);
      return {};
    },
  );

  const cdp: CdpPort = {
    attach: vi.fn(async () => currentAttachGen ?? "1"),
    detach: vi.fn(async () => {}),
    sendCommand: sendCommandImpl as CdpPort["sendCommand"],
    getTargets: vi.fn(async () => []),
    onEvent: () => () => {},
    onDetach: (listener) => {
      detachListeners.add(listener);
      return () => detachListeners.delete(listener);
    },
    getAttachmentGeneration: () => currentAttachGen,
    isAttached: () => currentAttachGen !== undefined,
  };

  const attachmentCoordinator: AttachmentCoordinatorPort = {
    getReadiness: () => (currentPhysicalId ? "fully_prepared" : "detached"),
    getPhysicalAttachId: () => currentPhysicalId,
    getAttachmentGeneration: () => currentAttachGen,
    attachOnly: vi.fn(),
    ensureDialogObservable: vi.fn(),
    ensureFullyPrepared: vi.fn(),
    reserveLogicalGeneration: vi.fn(),
    commitLogicalGeneration: vi.fn(() => true),
    abortReservedGeneration: vi.fn(),
    detachTab: vi.fn(async () => true),
    emergencyDetachAll: vi.fn(async () => {}),
    registerUser: vi.fn(),
    countOtherUsers: vi.fn(() => 0),
    isRecoveryEligible: vi.fn(() => true),
    reconcileAttachment: vi.fn(),
    markUnprepared: vi.fn(),
    onPhysicalDetach: vi.fn(),
  };

  const dialogCoordinator: DialogCoordinatorPort = {
    getActiveDialog: (tabId) =>
      activeDialog
        ? {
            tabId,
            physicalAttachId: currentPhysicalId ?? "phys_1",
            dialogGeneration: activeDialog.dialogGeneration,
            state: "open",
            info: activeDialog.info,
            originatingOriginAllowed: true,
            openedSeq: 1,
          }
        : undefined,
    getDialogInfoForRequester: () => activeDialog?.info ?? null,
    listActiveDialogsForRequester: () => (activeDialog ? [activeDialog.info] : []),
    hasActiveDialog: () => activeDialog !== null,
    handleDialog: vi.fn(),
    waitForDialogState: vi.fn(async (_tabId, active) => {
      if (!active && activeDialog !== null) {
        await new Promise<void>((resolve) => {
          dialogWaitResolve = resolve;
        });
      }
      return null;
    }),
    subscribeDialogOpening: (tabId, listener) => {
      let set = dialogOpeningListeners.get(tabId);
      if (!set) {
        set = new Set();
        dialogOpeningListeners.set(tabId, set);
      }
      set.add(listener);
      return () => set!.delete(listener);
    },
    onPhysicalAttach: vi.fn(),
    onPhysicalDetach: vi.fn(),
    adoptPersistedDialog: vi.fn(async () => undefined),
  };

  const scheduler = createTabScheduler({
    cdp,
    attachmentCoordinator,
    dialogCoordinator,
    forcedDetachCeilingMs,
  });

  const openDialog = (tabId: number, dialogGeneration: DialogGeneration) => {
    const info = makeDialogInfo(dialogGeneration);
    activeDialog = { dialogGeneration, info };
    const event: DialogOpeningEvent = {
      tabId,
      physicalAttachId: currentPhysicalId ?? "phys_1",
      dialogGeneration,
      info,
      openedSeq: 1,
    };
    const set = dialogOpeningListeners.get(tabId);
    if (set) {
      for (const listener of Array.from(set)) listener(event);
    }
  };

  const closeDialog = () => {
    activeDialog = null;
    const resolve = dialogWaitResolve;
    dialogWaitResolve = null;
    resolve?.();
  };

  const emitDetach = (tabId: number) => {
    currentAttachGen = undefined;
    currentPhysicalId = undefined;
    for (const listener of Array.from(detachListeners)) {
      listener({
        tabId,
        source: { tabId },
        reason: "target_closed",
        detachOrigin: "browser",
        canceledByUser: false,
      });
    }
  };

  return {
    cdp,
    sendCommandImpl,
    sentSignals,
    sentCommands,
    attachmentCoordinator,
    dialogCoordinator,
    scheduler,
    setAttachGen: (g: AttachmentGeneration | undefined) => {
      currentAttachGen = g;
    },
    setPhysicalId: (id: string | undefined) => {
      currentPhysicalId = id;
    },
    openDialog,
    closeDialog,
    emitDetach,
  };
}

describe("TabScheduler", () => {
  it("enforces idle -> executing -> draining -> idle and dispatches raw CDP with signal: undefined", async () => {
    const h = makeHarness(200);
    const ac = new AbortController();
    let resolveRaw!: (v: unknown) => void;
    h.sendCommandImpl.mockImplementationOnce(
      (_target, method, params, expectedGen, signal) => {
        h.sentCommands.push({ method, params, gen: expectedGen });
        h.sentSignals.push(signal);
        return new Promise<Record<string, unknown>>((resolve) => {
          resolveRaw = () => resolve({});
        });
      },
    );

    expect(h.scheduler.getExecutionState(1)).toBe("idle");
    const runPromise = h.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      ac.signal,
      async (ctx) => {
        expect(h.scheduler.getExecutionState(1)).toBe("executing");
        // Caller aborts while raw CDP command is still pending.
        const cmdPromise = ctx.scopedCdp.sendCommand(
          { tabId: 1 },
          "Input.dispatchMouseEvent",
          { type: "mousePressed" },
          "1",
          ac.signal,
        );
        ac.abort(new Error("caller abort"));
        await expect(cmdPromise).rejects.toThrow("caller abort");
        // Terminal check stays usable before op returns.
      },
    );

    await runPromise;
    expect(h.sentSignals[0]).toBeUndefined();
    expect(h.scheduler.getExecutionState(1)).toBe("draining");

    resolveRaw({});
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(h.scheduler.getExecutionState(1)).toBe("idle");
  });

  it("forces detach recovery after ceiling ONLY for unsettled CDP commands, never for navigation settlement", async () => {
    // 1. Slow navigation settlement does NOT trigger forced detach.
    const hNav = makeHarness(40);
    let resolveNav!: () => void;
    const navRun = hNav.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async (ctx) => {
        void ctx.trackRawOperation(
          "navigation:goto",
          () =>
            new Promise<void>((resolve) => {
              resolveNav = resolve;
            }),
          { kind: "navigation" },
        );
      },
    );
    await navRun;
    expect(hNav.scheduler.getExecutionState(1)).toBe("draining");
    await new Promise<void>((r) => setTimeout(r, 80));
    expect(hNav.attachmentCoordinator.detachTab).not.toHaveBeenCalled();
    resolveNav();
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(hNav.scheduler.getExecutionState(1)).toBe("idle");

    // 2. Unsettled CDP command DOES trigger forced detach when no dialog is active.
    const hCdp = makeHarness(40);
    hCdp.sendCommandImpl.mockImplementationOnce(() => new Promise(() => {}));
    const ac = new AbortController();
    const cdpRun = hCdp.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      ac.signal,
      async (ctx) => {
        const p = ctx.scopedCdp.sendCommand({ tabId: 1 }, "DOM.getDocument", {}, "1");
        ac.abort(new Error("cancel"));
        await p.catch(() => undefined);
      },
    );
    await cdpRun;
    expect(hCdp.scheduler.getExecutionState(1)).toBe("draining");
    await new Promise<void>((r) => setTimeout(r, 80));
    expect(hCdp.attachmentCoordinator.detachTab).toHaveBeenCalledWith(
      1,
      "forced_drain_timeout",
      expect.objectContaining({
        force: true,
        expectedPhysicalAttachId: "phys_1",
        origin: "programmatic",
      }),
    );
  });

  it("fails fast on dialog_active and races reads via raceWithDialogOpen", async () => {
    const h = makeHarness(200);
    const ac = new AbortController();

    // Start a read that waits, then open a dialog mid-read.
    const readPromise = h.scheduler.raceWithDialogOpen(
      1,
      async () => new Promise(() => {}),
      ac.signal,
    );
    await new Promise<void>((r) => setTimeout(r, 5));
    h.openDialog(1, "42");

    await expect(readPromise).rejects.toMatchObject({
      name: "PolicyError",
      protocolError: {
        code: "CDP_COMMAND_FAILED",
        outcome: "not_started",
        retryable: true,
        details: { reason: "dialog_active", dialogGeneration: "42" },
      },
    });

    // Subsequent normal-lane call fails fast while dialog is active.
    try {
      await h.scheduler.runNormalLane(
        1,
        makeLease(1),
        Date.now() + 5_000,
        new AbortController().signal,
        async () => "nope",
      );
      expect.unreachable("expected dialog_active failure");
    } catch (err) {
      expect(err).toBeInstanceOf(PolicyError);
      expect((err as PolicyError).protocolError.details).toEqual({
        reason: "dialog_active",
        dialogGeneration: "42",
      });
    }
  });

  it("queues FIFO while draining and preserves logical rotation in deferred cleanup", async () => {
    const h = makeHarness(200);
    const order: string[] = [];
    let cleanupGen: AttachmentGeneration | undefined;
    let resolveRaw!: () => void;

    h.sendCommandImpl.mockImplementationOnce(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolveRaw = () => resolve({});
        }),
    );

    const first = h.scheduler.runNormalLane(
      1,
      makeLease(1, "sess_a"),
      Date.now() + 5_000,
      new AbortController().signal,
      async (ctx) => {
        order.push("op1");
        const p = ctx.scopedCdp.sendCommand({ tabId: 1 }, "Runtime.evaluate", {}, "1");
        ctx.registerCleanup("held_key", async (cleanupCtx) => {
          cleanupGen = cleanupCtx.getCurrentAttachmentGeneration();
          order.push(`cleanup:${cleanupGen}`);
        });
        // Detach caller? No, just open a dialog to defer cleanup, then close it after rotating gen!
        h.openDialog(1, "7");
        await p.catch(() => undefined);
      },
    );
    await first;
    expect(h.scheduler.getExecutionState(1)).toBe("draining");

    // Rotate logical generation (simulating takeover) while physicalAttachId stays phys_1.
    h.setAttachGen("2");
    resolveRaw();
    await new Promise<void>((r) => setTimeout(r, 10));
    // Dialog still open -> cleanup MUST NOT have run yet!
    expect(cleanupGen).toBeUndefined();

    // Close dialog -> cleanup runs with live logical gen "2".
    h.closeDialog();
    await new Promise<void>((r) => setTimeout(r, 15));
    expect(cleanupGen).toBe("2");

    // Now queue two back-to-back ops; ensure strict FIFO order.
    let releaseOp2!: () => void;
    const op2 = h.scheduler.runNormalLane(
      1,
      makeLease(1, "sess_b"),
      Date.now() + 5_000,
      new AbortController().signal,
      async () => {
        order.push("op2_start");
        await new Promise<void>((r) => {
          releaseOp2 = r;
        });
        order.push("op2_end");
      },
    );
    const op3 = h.scheduler.runNormalLane(
      1,
      makeLease(1, "sess_b"),
      Date.now() + 5_000,
      new AbortController().signal,
      async () => {
        order.push("op3");
      },
    );
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(order).toEqual(["op1", "cleanup:2", "op2_start"]);
    releaseOp2();
    await Promise.all([op2, op3]);
    expect(order).toEqual(["op1", "cleanup:2", "op2_start", "op2_end", "op3"]);
  });

  it("enables focus emulation once per physicalAttachId and re-enables after detach", async () => {
    const h = makeHarness(200);
    await h.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async (ctx) => {
        await h.scheduler.ensureFocusEmulation(1, ctx);
        await h.scheduler.ensureFocusEmulation(1, ctx);
      },
    );
    await h.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async (ctx) => {
        await h.scheduler.ensureFocusEmulation(1, ctx);
      },
    );
    expect(
      h.sentCommands.filter((c) => c.method === "Emulation.setFocusEmulationEnabled"),
    ).toHaveLength(1);

    h.emitDetach(1);
    h.setAttachGen("3");
    h.setPhysicalId("phys_2");
    await h.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async (ctx) => {
        await h.scheduler.ensureFocusEmulation(1, ctx);
      },
    );
    expect(
      h.sentCommands.filter((c) => c.method === "Emulation.setFocusEmulationEnabled"),
    ).toHaveLength(2);
  });

  it("registers action/drain user tokens, rejects aborted queued waiter as not_started, and rearms forced detach after dialog close without native onDetach", async () => {
    const h = makeHarness(40);
    const tokenEvents: string[] = [];
    vi.mocked(h.attachmentCoordinator.registerUser).mockImplementation((tabId, kind) => {
      tokenEvents.push(`acquire:${kind}`);
      return {
        id: `tok_${tokenEvents.length}`,
        tabId,
        kind,
        physicalAttachId: "phys_1",
        release: () => tokenEvents.push(`release:${kind}`),
      };
    });

    h.sendCommandImpl.mockImplementationOnce(() => new Promise(() => {}));
    const ac = new AbortController();
    let releaseOp1!: () => void;
    const op1 = h.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      ac.signal,
      async (ctx) => {
        const p = ctx.scopedCdp.sendCommand({ tabId: 1 }, "Runtime.evaluate", {}, "1");
        await new Promise<void>((r) => {
          releaseOp1 = r;
        });
        await p.catch(() => undefined);
      },
    );

    const acQueued = new AbortController();
    const opQueued = h.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      acQueued.signal,
      async () => "should_not_run",
    );
    await new Promise<void>((r) => setTimeout(r, 5));
    acQueued.abort(new Error("queue cancelled"));
    await expect(opQueued).rejects.toMatchObject({
      name: "PolicyError",
      protocolError: {
        code: "CANCELLED",
        outcome: "not_started",
      },
    });

    h.openDialog(1, "11");
    releaseOp1();
    await op1;
    expect(h.scheduler.getExecutionState(1)).toBe("draining");
    expect(tokenEvents).toContain("acquire:action");
    expect(tokenEvents).toContain("acquire:drain");
    expect(tokenEvents).toContain("release:action");

    // While dialog is open, forced detach does NOT fire.
    await new Promise<void>((r) => setTimeout(r, 70));
    expect(h.attachmentCoordinator.detachTab).not.toHaveBeenCalled();

    // Closing dialog rearms forced detach; confirmed detachTab returns true with NO native onDetach.
    h.closeDialog();
    await new Promise<void>((r) => setTimeout(r, 80));
    expect(h.attachmentCoordinator.detachTab).toHaveBeenCalledTimes(1);
    expect(h.scheduler.getExecutionState(1)).toBe("idle");
    expect(tokenEvents).toContain("release:drain");
  });

  it("handles mid-handoff lane drop without executing on a fresh idle lane, and recovers hung cleanup CDP commands", async () => {
    const h = makeHarness(40);
    let releaseOp1!: () => void;
    const op1 = h.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async () => {
        await new Promise<void>((r) => {
          releaseOp1 = r;
        });
      },
    );
    const op2 = h.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async () => "must_not_run",
    );
    await new Promise<void>((r) => setTimeout(r, 5));
    // Trigger physical detach right before op1 finishes; op2 must reject with CANCELLED / not_started.
    h.emitDetach(1);
    releaseOp1();
    await op1;
    await expect(op2).rejects.toMatchObject({
      name: "PolicyError",
      protocolError: {
        code: "CANCELLED",
        outcome: "not_started",
      },
    });

    // Reattach and test hung cleanup CDP command triggers forced-detach recovery.
    h.setAttachGen("2");
    h.setPhysicalId("phys_cleanup_hung");
    h.sendCommandImpl.mockImplementationOnce(() => new Promise(() => {}));
    const opClean = h.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async (ctx) => {
        ctx.registerCleanup("hung_release", async (cleanupCtx) => {
          await cleanupCtx.cdp.sendCommand(
            { tabId: 1 },
            "Input.dispatchMouseEvent",
            { type: "mouseReleased" },
            cleanupCtx.getCurrentAttachmentGeneration(),
          );
        });
      },
    );
    await opClean;
    expect(h.scheduler.getExecutionState(1)).toBe("draining");
    await new Promise<void>((r) => setTimeout(r, 80));
    expect(h.attachmentCoordinator.detachTab).toHaveBeenCalledWith(
      1,
      "forced_drain_timeout",
      expect.objectContaining({
        force: true,
        expectedPhysicalAttachId: "phys_cleanup_hung",
      }),
    );
  });

  it("rejects queued waiter if physical detach lands in exact post-wake, pre-execution microtask window", async () => {
    const h = makeHarness(200);
    const events: string[] = [];
    let releaseOp1!: () => void;

    const op1 = h.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async () => {
        events.push("op1_start");
        await new Promise<void>((r) => {
          releaseOp1 = r;
        });
        events.push("op1_end");
      },
    );

    const op2 = h.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async () => {
        events.push("op2_should_not_run");
        return "bad";
      },
    );

    let actionAcquireCount = 0;
    vi.mocked(h.attachmentCoordinator.registerUser).mockImplementation((tabId, kind) => {
      if (kind === "action") {
        actionAcquireCount += 1;
        if (actionAcquireCount === 1) {
          // Exact post-wake, pre-execution microtask window: wakeNextWaiterIfIdle
          // just set lane.execution = "executing" and acquired op2's action token,
          // before op2 resumes after its queued await!
          h.emitDetach(1);
        }
      }
      return {
        id: `tok_${kind}_${actionAcquireCount}`,
        tabId,
        kind,
        physicalAttachId: "phys_1",
        release: () => {},
      };
    });

    // Wait until op1 holds the lane and op2 is queued.
    await new Promise<void>((r) => setTimeout(r, 5));
    releaseOp1();
    await op1;

    await expect(op2).rejects.toMatchObject({
      name: "PolicyError",
      protocolError: {
        code: "CANCELLED",
        outcome: "not_started",
      },
    });
    expect(events).toEqual(["op1_start", "op1_end"]);

    // Subsequent op on new physical attachment acquires cleanly without any leaked state.
    h.setAttachGen("2");
    h.setPhysicalId("phys_new");
    const op3 = await h.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async () => "ok_new",
    );
    expect(op3).toBe("ok_new");
  });

  it("M4: handoff_pending blocks new admissions & waiters while letting incumbent drain; barrier retained on timeout; waiting_for_human blocks all and updates runtime state", async () => {
    const { TabScheduler } = await import("../tab-scheduler.js");
    let tabBlocked = false;
    let admissionBlocked = false;
    let authorityRevision = 1;
    let humanAuthority: "active" | "paused" | "waiting_for_human" = "active";

    const h = makeHarness(500);
    const scheduler = new TabScheduler({
      cdp: h.cdp,
      attachmentCoordinator: h.attachmentCoordinator,
      dialogCoordinator: h.dialogCoordinator,
      isTabBlocked: (id) => id === 1 && tabBlocked,
      isAdmissionBlocked: (id) => id === 1 && admissionBlocked,
      getTabAuthorityRevision: (id) => (id === 1 ? authorityRevision : 0),
      getTabHumanAuthority: (id) => (id === 1 ? humanAuthority : "active"),
    });

    let releaseOp1!: () => void;
    const op1 = scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async (ctx) => {
        await new Promise<void>((r) => {
          releaseOp1 = r;
        });
        // During handoff_pending drain, assertActive MUST NOT abort incumbent op1!
        ctx.assertActive();
        return "incumbent_done";
      },
    );

    const queuedOp = scheduler
      .runNormalLane(
        1,
        makeLease(1),
        Date.now() + 5_000,
        new AbortController().signal,
        async () => "queued_should_reject",
      )
      .catch((err: unknown) => err);

    await new Promise<void>((r) => setTimeout(r, 5));

    // Enter handoff_pending and bump per-tab authorityRevision.
    admissionBlocked = true;
    authorityRevision = 2;

    // Drain timeout expires before op1 finishes -> barrier MUST be retained!
    const drainTimedOut = await scheduler.drainActiveForHandoff(1, 15);
    expect(drainTimedOut).toEqual({ drained: false, unsettled: true });

    expect(await queuedOp).toMatchObject({
      protocolError: { code: "PAUSED_BY_USER", outcome: "not_started" },
    });

    // New admission rejected even if external admissionBlocked flips back while barrier retained.
    admissionBlocked = false;
    await expect(
      scheduler.runNormalLane(
        1,
        makeLease(1),
        Date.now() + 5_000,
        new AbortController().signal,
        async () => "sneak_in",
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "PAUSED_BY_USER", outcome: "not_started" },
    });

    // Release incumbent -> finishes cleanly, barrier clears.
    releaseOp1();
    await expect(op1).resolves.toBe("incumbent_done");

    // Once drained and not blocked, normal lane opens again.
    await expect(
      scheduler.runNormalLane(
        1,
        makeLease(1),
        Date.now() + 5_000,
        new AbortController().signal,
        async () => "after_drain",
      ),
    ).resolves.toBe("after_drain");

    // waiting_for_human blocks new admissions, active ops, and reflects in runtime snapshot.
    tabBlocked = true;
    humanAuthority = "waiting_for_human";
    expect(scheduler.getRuntimeStateSnapshot(1).state.humanAuthority).toBe("waiting_for_human");
    await expect(
      scheduler.runNormalLane(
        1,
        makeLease(1),
        Date.now() + 5_000,
        new AbortController().signal,
        async () => "blocked",
      ),
    ).rejects.toMatchObject({
      protocolError: {
        code: "PAUSED_BY_USER",
        outcome: "not_started",
        details: { reason: "waiting_for_human" },
      },
    });
    scheduler.dispose();
  });

  it("M4-R2: waitUntilHandoffDrained rejects queued waiters and stays pending past drain ceiling until incumbent finishes", async () => {
    const h = makeHarness(500);
    let releaseOp1!: () => void;
    const op1 = h.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async (ctx) => {
        await new Promise<void>((r) => {
          releaseOp1 = r;
        });
        ctx.assertActive();
        return "incumbent_finished";
      },
    );

    const queuedOp = h.scheduler
      .runNormalLane(
        1,
        makeLease(1),
        Date.now() + 5_000,
        new AbortController().signal,
        async () => "queued_must_reject",
      )
      .catch((err: unknown) => err);

    await new Promise<void>((r) => setTimeout(r, 5));

    let drainResolved = false;
    const drainPromise = (
      h.scheduler as unknown as { waitUntilHandoffDrained(tabId: number): Promise<void> }
    )
      .waitUntilHandoffDrained(1)
      .then(() => {
        drainResolved = true;
      });

    await expect(queuedOp).resolves.toMatchObject({
      protocolError: { code: "PAUSED_BY_USER", outcome: "not_started" },
    });

    // Must remain pending past a typical timeout window while incumbent is active.
    await new Promise<void>((r) => setTimeout(r, 60));
    expect(drainResolved).toBe(false);

    // New admissions blocked while barrier held.
    await expect(
      h.scheduler.runNormalLane(
        1,
        makeLease(1),
        Date.now() + 5_000,
        new AbortController().signal,
        async () => "sneak_in",
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "PAUSED_BY_USER", outcome: "not_started" },
    });

    releaseOp1();
    await expect(op1).resolves.toBe("incumbent_finished");
    await drainPromise;
    expect(drainResolved).toBe(true);

    // Normal lane accepts work again once fully drained.
    await expect(
      h.scheduler.runNormalLane(
        1,
        makeLease(1),
        Date.now() + 5_000,
        new AbortController().signal,
        async () => "post_drain_ok",
      ),
    ).resolves.toBe("post_drain_ok");
  });

  it("M4-R14: createTrackedCleanupCdp keeps unsettledOps tracked past caller timeout on real DebuggerTransport until native CDP settles", async () => {
    const storageMap = new Map<string, unknown>();
    const storage: StorageSessionLike = {
      async get(keys) {
        const out: Record<string, unknown> = {};
        if (typeof keys === "string" && storageMap.has(keys)) out[keys] = storageMap.get(keys);
        else if (Array.isArray(keys)) {
          for (const k of keys) if (storageMap.has(k)) out[k] = storageMap.get(k);
        }
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) storageMap.set(k, v);
      },
    };
    const detachListeners = new Set<(source: chrome.debugger.Debuggee, reason: string) => void>();
    const eventListeners = new Set<
      (source: chrome.debugger.DebuggerSession, method: string, params?: object) => void
    >();
    let resolveNativeRelease!: () => void;
    let releaseCalls = 0;

    const api: ChromeDebuggerLike = {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      sendCommand: vi.fn((_target, method) => {
        if (method === "Runtime.releaseObject") {
          releaseCalls += 1;
          return new Promise<object>((resolve) => {
            resolveNativeRelease = () => resolve({});
          });
        }
        return Promise.resolve({});
      }),
      getTargets: vi.fn(async () => []),
      onEvent: {
        addListener: (cb) => eventListeners.add(cb),
        removeListener: (cb) => eventListeners.delete(cb),
      },
      onDetach: {
        addListener: (cb) => detachListeners.add(cb),
        removeListener: (cb) => detachListeners.delete(cb),
      },
    };

    const transport = new DebuggerTransport({ debuggerApi: api, storage });
    const gen = await transport.attach(1);

    const attachmentCoordinator: AttachmentCoordinatorPort = {
      getReadiness: () => "fully_prepared",
      getPhysicalAttachId: () => transport.getPhysicalAttachId(1),
      getAttachmentGeneration: () => gen,
      attachOnly: vi.fn(),
      ensureDialogObservable: vi.fn(),
      ensureFullyPrepared: vi.fn(),
      reserveLogicalGeneration: vi.fn(),
      commitLogicalGeneration: vi.fn(() => true),
      abortReservedGeneration: vi.fn(),
      detachTab: vi.fn(async () => true),
      emergencyDetachAll: vi.fn(async () => {}),
      registerUser: vi.fn(),
      countOtherUsers: vi.fn(() => 0),
      isRecoveryEligible: vi.fn(() => true),
      reconcileAttachment: vi.fn(),
      markUnprepared: vi.fn(),
      onPhysicalDetach: vi.fn(),
    };
    const dialogCoordinator: DialogCoordinatorPort = {
      getActiveDialog: () => undefined,
      getDialogInfoForRequester: () => null,
      listActiveDialogsForRequester: () => [],
      hasActiveDialog: () => false,
      handleDialog: vi.fn(),
      waitForDialogState: vi.fn(async () => null),
      subscribeDialogOpening: () => () => {},
      onPhysicalAttach: vi.fn(),
      onPhysicalDetach: vi.fn(),
      adoptPersistedDialog: vi.fn(async () => undefined),
    };

    const scheduler = createTabScheduler({
      cdp: transport,
      attachmentCoordinator,
      dialogCoordinator,
      forcedDetachCeilingMs: 10_000,
    });

    const events: string[] = [];
    await scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async (ctx) => {
        ctx.registerCleanup("aa-release", async (c) => {
          const releaseSignal = AbortSignal.timeout(80);
          await c.cdp
            .sendCommand({ tabId: 1 }, "Runtime.releaseObject", { objectId: "obj-r14" }, gen, releaseSignal)
            .catch(() => {
              events.push("caller-timed-out");
            });
        });
        ctx.registerCleanup("zz-after", async () => {
          events.push("after-cleanup-ran");
        });
      },
    );

    // Caller timeout unblocks subsequent cleanups promptly while lane remains draining.
    await new Promise<void>((r) => setTimeout(r, 150));
    expect(releaseCalls).toBe(1);
    expect(events).toEqual(["caller-timed-out", "after-cleanup-ran"]);
    expect(scheduler.getExecutionState(1)).toBe("draining");

    // A follow-up op cannot complete while the native cleanup command is still unsettled.
    let followUpRan = false;
    const followUp = scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async () => {
        followUpRan = true;
        return "follow_up_ok";
      },
    );
    await new Promise<void>((r) => setTimeout(r, 30));
    expect(followUpRan).toBe(false);

    // Once the native CDP promise resolves, drain completes and the queued op runs.
    resolveNativeRelease();
    await expect(followUp).resolves.toBe("follow_up_ok");
    expect(scheduler.getExecutionState(1)).toBe("idle");
    (scheduler as { dispose?: () => void }).dispose?.();
    transport.dispose();
  });

  it("M4-R14: onLateObjectId ignores stale/replaced lanes and watches dialog clear before draining", async () => {
    // (a) Stale/replaced lane: late objectId arriving after detach + replacement lane must be ignored.
    {
      const h = makeHarness(5_000);
      let resolveLateEval!: (value: Record<string, unknown>) => void;
      const releasedIds: string[] = [];

      h.sendCommandImpl.mockImplementation(async (_t, method, params) => {
        if (method === "Runtime.evaluate") {
          return new Promise<Record<string, unknown>>((resolve) => {
            resolveLateEval = resolve;
          });
        }
        if (method === "Runtime.releaseObject" && typeof params?.objectId === "string") {
          releasedIds.push(params.objectId);
        }
        return {};
      });

      const op1 = h.scheduler
        .runNormalLane(1, makeLease(1), Date.now() + 5_000, new AbortController().signal, async (ctx) => {
          return ctx.scopedCdp.sendCommand({ tabId: 1 }, "Runtime.evaluate", { expression: "1" }, "1", ctx.signal);
        })
        .catch(() => "aborted");

      await new Promise<void>((r) => setTimeout(r, 10));
      h.openDialog(1, "1");
      await expect(op1).resolves.toBe("aborted");

      // Detach old lane and replace with a fresh physical attachment.
      h.emitDetach(1);
      h.closeDialog();
      h.setAttachGen("2");
      h.setPhysicalId("phys_2");
      await h.scheduler.runNormalLane(
        1,
        makeLease(1),
        Date.now() + 5_000,
        new AbortController().signal,
        async () => "new_lane_ok",
      );

      // Late result from old lane arrives after lane replacement.
      resolveLateEval({ result: { objectId: "late-stale-obj" } });
      await new Promise<void>((r) => setTimeout(r, 30));
      expect(releasedIds).toEqual([]);
      (h.scheduler as { dispose?: () => void }).dispose?.();
    }

    // (b) Dialog open during onLateObjectId: waits via scheduleDialogClearWatch and drains when dialog closes.
    {
      const h = makeHarness(5_000);
      let resolveLateEval!: (value: Record<string, unknown>) => void;
      const releasedIds: string[] = [];

      h.sendCommandImpl.mockImplementation(async (_t, method, params) => {
        if (method === "Runtime.evaluate") {
          return new Promise<Record<string, unknown>>((resolve) => {
            resolveLateEval = resolve;
          });
        }
        if (method === "Runtime.releaseObject" && typeof params?.objectId === "string") {
          releasedIds.push(params.objectId);
        }
        return {};
      });

      const op1 = h.scheduler
        .runNormalLane(1, makeLease(1), Date.now() + 5_000, new AbortController().signal, async (ctx) => {
          return ctx.scopedCdp.sendCommand({ tabId: 1 }, "Runtime.evaluate", { expression: "1" }, "1", ctx.signal);
        })
        .catch(() => "dialog_interrupted");

      await new Promise<void>((r) => setTimeout(r, 10));
      h.openDialog(1, "1");
      await expect(op1).resolves.toBe("dialog_interrupted");

      // Late objectId arrives while the dialog is still active.
      resolveLateEval({ result: { objectId: "late-dialog-obj" } });
      await new Promise<void>((r) => setTimeout(r, 30));
      expect(releasedIds).toEqual([]);

      // Closing the dialog must trigger automatic drain and release of the late objectId.
      h.closeDialog();
      await new Promise<void>((resolve) => {
        const deadline = Date.now() + 1_000;
        const poll = () => {
          if (
            releasedIds.includes("late-dialog-obj") &&
            h.scheduler.getExecutionState(1) === "idle"
          ) {
            resolve();
            return;
          }
          if (Date.now() >= deadline) {
            resolve();
            return;
          }
          setTimeout(poll, 10);
        };
        poll();
      });
      expect(releasedIds).toEqual(["late-dialog-obj"]);
      expect(h.scheduler.getExecutionState(1)).toBe("idle");
      (h.scheduler as { dispose?: () => void }).dispose?.();
    }
  });

  it("M4-R24: runDeferredCleanups runs non-release cleanups before deferred release: disposals while preserving FIFO order", async () => {
    const h = makeHarness(500);
    const order: string[] = [];

    await h.scheduler.runNormalLane(
      1,
      makeLease(1),
      Date.now() + 5_000,
      new AbortController().signal,
      async (ctx) => {
        ctx.registerCleanup("release:obj-1", async () => {
          order.push("release:1_start");
          await new Promise<void>((r) => setTimeout(r, 25));
          order.push("release:1_end");
        });
        ctx.registerCleanup("release:obj-2", async () => {
          order.push("release:2_start");
          await new Promise<void>((r) => setTimeout(r, 25));
          order.push("release:2_end");
        });
        ctx.registerCleanup("held_key:Enter", async () => {
          order.push("held_key:Enter");
        });
        ctx.registerCleanup("held_mouse:left", async () => {
          order.push("held_mouse:left");
        });
      },
    );

    await new Promise<void>((resolve) => {
      const deadline = Date.now() + 1_000;
      const poll = () => {
        if (h.scheduler.getExecutionState(1) === "idle" || Date.now() >= deadline) {
          resolve();
          return;
        }
        setTimeout(poll, 10);
      };
      poll();
    });

    expect(order).toEqual([
      "held_key:Enter",
      "held_mouse:left",
      "release:1_start",
      "release:1_end",
      "release:2_start",
      "release:2_end",
    ]);
    (h.scheduler as { dispose?: () => void }).dispose?.();
  });
});
