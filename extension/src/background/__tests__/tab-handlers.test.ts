import { describe, expect, it, vi } from "vitest";
import type { Envelope } from "../../shared/generated/protocol.js";
import type { CdpPort } from "../debugger-transport.js";
import type { AttachmentCoordinatorPort, ReservedLogicalGeneration } from "../m3-ports.js";
import { MinPolicy } from "../min-policy.js";
import { buildTabSummary } from "../tab-handlers-helpers.js";
import { handleTabClaim, handleTabRelease } from "../tab-handlers.js";

function makeReq(
  id: string,
  session: string,
  connectionId: string,
  clientSessionId: string,
): Extract<Envelope, { kind: "request" }> {
  return {
    v: 1,
    kind: "request",
    id,
    clientSessionId,
    connectionId,
    session,
    deadlineMs: 5_000,
    command: { tool: "browser_status", params: {} },
  };
}

function makeDeps(options?: { failSwap?: boolean }) {
  const policy = new MinPolicy({ ownExtensionId: "abcdefghijklmnopabcdefghijklmnop" });
  const cdp: CdpPort = {
    attach: vi.fn(async () => "1"),
    detach: vi.fn(async () => {}),
    sendCommand: vi.fn(async () => ({}) as never),
    getTargets: vi.fn(async () => []),
    onEvent: () => () => {},
    onDetach: () => () => {},
    getAttachmentGeneration: () => "4",
    isAttached: () => true,
  };

  const reservation: ReservedLogicalGeneration = {
    tabId: 10,
    physicalAttachId: "phys_10",
    previousGeneration: "4",
    nextGeneration: "5",
  };

  const attachmentCoordinator: AttachmentCoordinatorPort = {
    getReadiness: () => "fully_prepared",
    getPhysicalAttachId: () => "phys_10",
    getAttachmentGeneration: () => "4",
    attachOnly: vi.fn(),
    ensureDialogObservable: vi.fn(),
    ensureFullyPrepared: vi.fn(),
    reserveLogicalGeneration: vi.fn(async () => reservation),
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

  if (options?.failSwap) {
    vi.spyOn(policy, "swapLeaseForTakeover").mockRejectedValueOnce(new Error("storage failed"));
  }

  const targetResolver = {
    onTabDetached: vi.fn(),
    rotateLogicalGeneration: vi.fn(),
  };

  const tabsApi = {
    get: vi.fn(async (tabId: number) => ({
      id: tabId,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url: "https://example.com/",
      title: "Example",
    })),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(async () => {}),
    reload: vi.fn(),
    goBack: vi.fn(),
    goForward: vi.fn(),
  };

  const deps = {
    policy,
    debuggerTransport: cdp,
    attachmentCoordinator,
    tabsApi,
    tabGroupsApi: undefined,
    windowsApi: undefined,
    targetResolver,
    getIdentity: () => ({
      profileId: "prof_1",
      browserSessionId: "bs_1",
      instanceId: "inst_1",
    }),
    isEffectivelyPaused: () => false,
    assertMutationAllowed: vi.fn(),
    assertOwnership: (tabId: number, env: Extract<Envelope, { kind: "request" }>) => {
      const check = policy.verifyLeaseOwner(tabId, env.session!, env.connectionId!);
      if (!check.ok) throw new Error(check.error.message);
      return check.lease;
    },
    buildRuntimeState: () => ({
      attachment: "attached" as const,
      execution: "idle" as const,
      humanAuthority: "active" as const,
      activeDialogGeneration: null,
    }),
    useTabGroup: false,
    agyGroupIdByWindow: new Map<number, number>(),
    tabClaimLocks: new Map<number, Promise<void>>(),
    now: () => Date.now(),
    randomHex: () => "a".repeat(32),
    onLeaseChanged: vi.fn(),
    onTabReleased: vi.fn(),
  };

  return { deps, policy, cdp, attachmentCoordinator, targetResolver, reservation };
}

describe("tab-handlers M3 integration", () => {
  it("performs two-step logical rotation on takeover while preserving physical attachment", async () => {
    const h = makeDeps();
    await h.policy.createLease({
      session: "sess_a",
      ownerConnectionId: "conn_a",
      clientSessionId: "cs_a",
      tabId: 10,
      attachmentGeneration: "4",
    });

    const out = await handleTabClaim(
      h.deps,
      makeReq("r_tk", "sess_b", "conn_b", "cs_b"),
      { tabId: 10, takeover: true },
      new AbortController().signal,
    );

    expect(out.lease.sessionHandle).toBe("sess_b");
    expect(out.lease.attachmentGeneration).toBe("5");
    expect(h.attachmentCoordinator.reserveLogicalGeneration).toHaveBeenCalledWith(10);
    expect(h.attachmentCoordinator.commitLogicalGeneration).toHaveBeenCalledWith(h.reservation);
    expect(h.attachmentCoordinator.abortReservedGeneration).not.toHaveBeenCalled();
    expect(h.targetResolver.onTabDetached).not.toHaveBeenCalled();
    expect(h.attachmentCoordinator.detachTab).not.toHaveBeenCalled();
  });

  it("clears uncommitted attachmentGeneration when commitLogicalGeneration returns false", async () => {
    const h = makeDeps();
    vi.mocked(h.attachmentCoordinator.commitLogicalGeneration).mockReturnValueOnce(false);
    await h.policy.createLease({
      session: "sess_a",
      ownerConnectionId: "conn_a",
      clientSessionId: "cs_a",
      tabId: 10,
      attachmentGeneration: "4",
    });

    const out = await handleTabClaim(
      h.deps,
      makeReq("r_tk_race", "sess_b", "conn_b", "cs_b"),
      { tabId: 10, takeover: true },
      new AbortController().signal,
    );

    expect(out.lease.sessionHandle).toBe("sess_b");
    expect(out.lease.attachmentGeneration).toBeNull();
    expect(h.policy.getLeaseForTab(10)?.attachmentGeneration).toBeUndefined();
  });

  it("aborts reserved logical generation and preserves original owner when swapLeaseForTakeover fails", async () => {
    const h = makeDeps({ failSwap: true });
    await h.policy.createLease({
      session: "sess_a",
      ownerConnectionId: "conn_a",
      clientSessionId: "cs_a",
      tabId: 10,
      attachmentGeneration: "4",
    });

    await expect(
      handleTabClaim(
        h.deps,
        makeReq("r_tk_fail", "sess_b", "conn_b", "cs_b"),
        { tabId: 10, takeover: true },
        new AbortController().signal,
      ),
    ).rejects.toThrow("storage failed");

    expect(h.attachmentCoordinator.abortReservedGeneration).toHaveBeenCalledWith(h.reservation);
    expect(h.attachmentCoordinator.commitLogicalGeneration).not.toHaveBeenCalled();
    expect(h.targetResolver.rotateLogicalGeneration).not.toHaveBeenCalled();
    expect(h.policy.getLeaseForTab(10)?.session).toBe("sess_a");
  });

  it("detaches via AttachmentCoordinator on post-takeover cancellation and on release", async () => {
    const h = makeDeps();
    await h.policy.createLease({
      session: "sess_a",
      ownerConnectionId: "conn_a",
      clientSessionId: "cs_a",
      tabId: 10,
      attachmentGeneration: "4",
    });

    const ac = new AbortController();
    const origSwap = h.policy.swapLeaseForTakeover.bind(h.policy);
    vi.spyOn(h.policy, "swapLeaseForTakeover").mockImplementationOnce(async (input) => {
      const res = await origSwap(input);
      ac.abort(new Error("cancelled after swap"));
      return res;
    });

    await expect(
      handleTabClaim(
        h.deps,
        makeReq("r_tk_cancel", "sess_b", "conn_b", "cs_b"),
        { tabId: 10, takeover: true },
        ac.signal,
      ),
    ).rejects.toThrow();

    expect(h.policy.getLeaseForTab(10)).toBeUndefined();
    expect(h.attachmentCoordinator.detachTab).toHaveBeenCalledWith(
      10,
      "post_takeover_blocked",
      expect.objectContaining({ expectedLogicalGeneration: "5", origin: "programmatic" }),
    );
    expect(h.deps.onLeaseChanged).toHaveBeenCalledWith(
      10,
      null,
      "post_takeover_blocked",
      "1",
    );
    expect(h.deps.onTabReleased).toHaveBeenCalledWith(10, false);

    // Release path also uses AttachmentCoordinator.detachTab.
    await h.policy.createLease({
      session: "sess_c",
      ownerConnectionId: "conn_c",
      clientSessionId: "cs_c",
      tabId: 10,
      attachmentGeneration: "4",
    });
    vi.mocked(h.attachmentCoordinator.detachTab).mockClear();
    const rel = await handleTabRelease(
      h.deps,
      makeReq("r_rel", "sess_c", "conn_c", "cs_c"),
      { tabId: 10, closeTab: false },
      new AbortController().signal,
    );
    expect(rel).toEqual({ tabId: 10, released: true, closed: false });
    expect(h.attachmentCoordinator.detachTab).toHaveBeenCalledWith(
      10,
      "released",
      expect.objectContaining({ expectedLogicalGeneration: "4", origin: "programmatic" }),
    );
  });

  it("still emits onLeaseChanged with displaced generation when releaseTabLease rejects after committed takeover", async () => {
    const h = makeDeps();
    const initial = await h.policy.createLease({
      session: "sess_a",
      ownerConnectionId: "conn_a",
      clientSessionId: "cs_a",
      tabId: 10,
      attachmentGeneration: "4",
    });
    expect(initial.leaseGeneration).toBe("1");

    const ac = new AbortController();
    const origSwap = h.policy.swapLeaseForTakeover.bind(h.policy);
    vi.spyOn(h.policy, "swapLeaseForTakeover").mockImplementationOnce(async (input) => {
      const res = await origSwap(input);
      ac.abort(new Error("cancelled after swap"));
      return res;
    });
    vi.spyOn(h.policy, "releaseTabLease").mockRejectedValueOnce(new Error("release write failed"));

    await expect(
      handleTabClaim(
        h.deps,
        makeReq("r_tk_rel_fail", "sess_b", "conn_b", "cs_b"),
        { tabId: 10, takeover: true },
        ac.signal,
      ),
    ).rejects.toThrow("release write failed");

    const remaining = h.policy.getLeaseForTab(10);
    expect(remaining?.leaseGeneration).toBe("2");
    expect(remaining?.session).toBe("sess_b");
    expect(h.deps.onLeaseChanged).toHaveBeenCalledWith(
      10,
      remaining,
      "post_takeover_blocked",
      "1",
    );
    expect(h.deps.onTabReleased).not.toHaveBeenCalled();
  });

  it("buildTabSummary omits favIconUrl even when tab carries a data URL favicon", () => {
    const summary = buildTabSummary(
      {
        id: 10,
        index: 0,
        windowId: 1,
        highlighted: false,
        active: true,
        pinned: false,
        incognito: false,
        selected: false,
        discarded: false,
        autoDiscardable: true,
        groupId: -1,
        frozen: false,
        lastAccessed: 0,
        url: "https://example.com/",
        title: "Example",
        favIconUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      },
      {
        attachment: "detached",
        execution: "idle",
        humanAuthority: "active",
        activeDialogGeneration: null,
      },
    );
    expect("favIconUrl" in summary).toBe(false);
    expect(summary.favIconUrl).toBeUndefined();
    expect(summary.url).toBe("https://example.com/");
    expect(summary.title).toBe("Example");
  });
});
