import { describe, expect, it } from "vitest";
import {
  type AuthFrameEventRecord,
  type ChildProbeEvidence,
  type DegradedFrameRecord,
  type FrameEntry,
  type ReconcileSessionSnapshot,
  type StagedFrameEntry,
  type StagedSessionFields,
  applyDegradedFlagsToStagedFrames,
  computeFrameCommitDiff,
  hasChildProbeContradiction,
  isEventAuthoritativeForFrame,
  isHarmlessProvisionalConfirmation,
  isMaterialFrameChange,
  isStagedEquivalentToLive,
  matchesConfirmedIdentity,
  normalizeChildProbeEvidence,
  reconcileLiveSession,
  reconcileStagedFrames,
  recordDegradedFrame,
  resolveNavAuthority,
  selectPreliminaryOopifUrl,
  stampConfirmedIdentity,
  stripUrlFragment,
  validateChildSubtreeIds,
  writeStagedFrame,
} from "../frame-reconciler.js";

const isProtectedUrl = (url: string): boolean =>
  url.startsWith("chrome-extension://") || url.startsWith("chrome://");

const isPlaceholderUrl = (url: string): boolean => {
  const trimmed = url.trim();
  if (trimmed === "") return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "about:" && parsed.pathname.toLowerCase() === "blank";
  } catch {
    return false;
  }
};

function makeFrame(overrides: Partial<FrameEntry> & { frameId: string }): FrameEntry {
  return {
    parentFrameId: "root",
    sessionId: null,
    sessionIncarnation: null,
    url: "https://example.test/page",
    origin: "https://example.test",
    allowed: true,
    ...overrides,
  };
}

function makeStaged(
  overrides: Partial<StagedFrameEntry> & { frameId: string },
): StagedFrameEntry {
  return {
    ...makeFrame(overrides),
    parentFromTree: overrides.parentFromTree ?? false,
  };
}

function makeSession(
  overrides: Partial<ReconcileSessionSnapshot> & { sessionId: string; sessionRootFrameId: string },
): ReconcileSessionSnapshot {
  return {
    incarnation: 1,
    eventRevision: 0,
    publicationRevision: 0,
    url: "https://child.test/",
    origin: "https://child.test",
    allowed: true,
    frameId: overrides.sessionRootFrameId,
    ...overrides,
  };
}

describe("frame-reconciler", () => {
  describe("stripUrlFragment", () => {
    it("removes #fragment and leaves urls without fragment unchanged", () => {
      expect(stripUrlFragment("https://example.test/a?q=1#sec")).toBe("https://example.test/a?q=1");
      expect(stripUrlFragment("https://example.test/a#")).toBe("https://example.test/a");
      expect(stripUrlFragment("https://example.test/a")).toBe("https://example.test/a");
    });
  });

  describe("selectPreliminaryOopifUrl", () => {
    it("keeps fresh protected rootTree url over stale exempt/allowed getTargets url", () => {
      expect(
        selectPreliminaryOopifUrl(
          { url: "chrome-extension://own/popup.html" },
          "data:text/html,ok",
          "https://child.test/",
          isProtectedUrl,
          isPlaceholderUrl,
        ),
      ).toBe("chrome-extension://own/popup.html");

      expect(
        selectPreliminaryOopifUrl(
          { url: "chrome-extension://own/popup.html" },
          "about:srcdoc",
          "about:blank",
          isProtectedUrl,
          isPlaceholderUrl,
        ),
      ).toBe("chrome-extension://own/popup.html");
    });

    it("follows restored order: protected existing -> protected liveTargetUrl -> non-placeholder liveTargetUrl -> existing -> session", () => {
      // Protected existing beats allowed liveTargetUrl
      expect(
        selectPreliminaryOopifUrl(
          { url: "chrome-extension://own/existing.html" },
          "https://allowed.test/frame",
          "https://session.test/frame",
          isProtectedUrl,
          isPlaceholderUrl,
        ),
      ).toBe("chrome-extension://own/existing.html");

      // Protected liveTargetUrl beats non-protected existing
      expect(
        selectPreliminaryOopifUrl(
          { url: "https://child.test/frame" },
          "chrome://settings",
          "https://child.test/frame",
          isProtectedUrl,
          isPlaceholderUrl,
        ),
      ).toBe("chrome://settings");

      // Empty/placeholder liveTargetUrl falls back to protected sessionUrl
      expect(
        selectPreliminaryOopifUrl(
          { url: "about:blank" },
          "",
          "chrome-extension://own/popup.html",
          isProtectedUrl,
          isPlaceholderUrl,
        ),
      ).toBe("chrome-extension://own/popup.html");

      // Fresh allowed liveTargetUrl recovers from stale protected sessionUrl
      expect(
        selectPreliminaryOopifUrl(
          { url: "https://child.test/frame" },
          "https://fresh-allowed.test/frame",
          "chrome-extension://own/stale.html",
          isProtectedUrl,
          isPlaceholderUrl,
        ),
      ).toBe("https://fresh-allowed.test/frame");
    });

    it("prefers non-placeholder liveTargetUrl, then existing, then session, then fallback", () => {
      expect(
        selectPreliminaryOopifUrl(
          { url: "https://existing.test/" },
          "https://live.test/",
          "https://session.test/",
          isProtectedUrl,
          isPlaceholderUrl,
        ),
      ).toBe("https://live.test/");

      expect(
        selectPreliminaryOopifUrl(
          { url: "https://existing.test/" },
          "about:blank",
          "https://session.test/",
          isProtectedUrl,
          isPlaceholderUrl,
        ),
      ).toBe("https://existing.test/");

      expect(
        selectPreliminaryOopifUrl(
          { url: "about:blank#frag" },
          "",
          "https://session.test/",
          isProtectedUrl,
          isPlaceholderUrl,
        ),
      ).toBe("https://session.test/");

      expect(
        selectPreliminaryOopifUrl(
          undefined,
          "",
          "about:blank",
          isProtectedUrl,
          isPlaceholderUrl,
        ),
      ).toBe("about:blank");
    });
  });

  describe("writeStagedFrame", () => {
    it("always clones incoming entries", () => {
      const map = new Map<string, StagedFrameEntry>();
      const incoming = makeStaged({ frameId: "f1", parentFromTree: true });
      writeStagedFrame(map, incoming, { isProtectedUrl, authoritativeParent: false });
      incoming.url = "https://mutated.test/";
      expect(map.get("f1")?.url).toBe("https://example.test/page");
    });

    it("preserves fresh tree parent over provisional writes with parentFromTree=false", () => {
      const map = new Map<string, StagedFrameEntry>();
      writeStagedFrame(
        map,
        makeStaged({
          frameId: "oopif-1",
          parentFrameId: "protected-parent",
          parentFromTree: true,
          sessionId: "s1",
          sessionIncarnation: 1,
          url: "about:blank",
          origin: "opaque",
          allowed: false,
          blockedCode: "PROTECTED_ORIGIN",
        }),
        { isProtectedUrl, authoritativeParent: true },
      );

      // Provisional write (e.g. !preliminaryPolicy.allowed / empty childTree / catch)
      writeStagedFrame(
        map,
        makeStaged({
          frameId: "oopif-1",
          parentFrameId: "root",
          parentFromTree: false,
          sessionId: "s1",
          sessionIncarnation: 1,
          url: "https://allowed.test/",
          origin: "https://allowed.test",
          allowed: false,
          blockedCode: "CDP_COMMAND_FAILED",
        }),
        { isProtectedUrl, authoritativeParent: false },
      );

      expect(map.get("oopif-1")?.parentFrameId).toBe("protected-parent");
      expect(map.get("oopif-1")?.parentFromTree).toBe(true);
    });

    it("never downgrades a protected entry unconditionally", () => {
      const map = new Map<string, StagedFrameEntry>();
      writeStagedFrame(
        map,
        makeStaged({
          frameId: "ext-frame",
          parentFrameId: "protected-parent",
          parentFromTree: true,
          url: "chrome-extension://own/secret.html",
          origin: "opaque",
          allowed: false,
          blockedCode: "OWN_ORIGIN_BLOCKED",
          loaderId: "L-ext",
        }),
        { isProtectedUrl, authoritativeParent: true },
      );

      writeStagedFrame(
        map,
        makeStaged({
          frameId: "ext-frame",
          parentFrameId: "root",
          parentFromTree: false,
          url: "https://allowed.test/innocent",
          origin: "https://allowed.test",
          allowed: true,
          loaderId: "L-other",
        }),
        { isProtectedUrl, authoritativeParent: false },
      );

      expect(map.get("ext-frame")).toMatchObject({
        parentFrameId: "protected-parent",
        parentFromTree: true,
        url: "chrome-extension://own/secret.html",
        origin: "opaque",
        allowed: false,
        blockedCode: "OWN_ORIGIN_BLOCKED",
        loaderId: "L-ext",
      });
    });

    it("preserves fresh loaderId when preserveFreshLoader is true on same url and incarnation", () => {
      const map = new Map<string, StagedFrameEntry>();
      writeStagedFrame(
        map,
        makeStaged({
          frameId: "f-meta",
          parentFrameId: "root",
          parentFromTree: true,
          sessionId: "s1",
          sessionIncarnation: 1,
          url: "https://child.test/doc",
          origin: "https://child.test",
          allowed: true,
          loaderId: "L2",
        }),
        { isProtectedUrl, authoritativeParent: true },
      );

      writeStagedFrame(
        map,
        makeStaged({
          frameId: "f-meta",
          parentFrameId: "root",
          parentFromTree: false,
          sessionId: "s1",
          sessionIncarnation: 1,
          url: "https://child.test/doc",
          origin: "https://child.test",
          allowed: true,
          loaderId: "L1",
        }),
        { isProtectedUrl, authoritativeParent: false, preserveFreshLoader: true },
      );

      expect(map.get("f-meta")?.loaderId).toBe("L2");

      // Different incarnation does not inherit the old incarnation's loaderId
      writeStagedFrame(
        map,
        makeStaged({
          frameId: "f-meta",
          parentFrameId: "root",
          parentFromTree: false,
          sessionId: "s2",
          sessionIncarnation: 2,
          url: "https://child.test/doc",
          origin: "https://child.test",
          allowed: true,
          loaderId: "L3",
        }),
        { isProtectedUrl, authoritativeParent: false, preserveFreshLoader: true },
      );

      expect(map.get("f-meta")?.loaderId).toBe("L3");
    });

    it("derives provisional strictly from !mergedParentFromTree in both directions", () => {
      const map = new Map<string, StagedFrameEntry>();

      // Incoming claims provisional: false, but parent is NOT tree-confirmed -> provisional: true
      writeStagedFrame(
        map,
        makeStaged({
          frameId: "f-prov",
          parentFrameId: "root",
          parentFromTree: false,
          provisional: false,
        }),
        { isProtectedUrl, authoritativeParent: false },
      );
      expect(map.get("f-prov")?.provisional).toBe(true);
      expect(map.get("f-prov")?.parentFromTree).toBe(false);

      // Existing is tree-confirmed; incoming claims provisional: true without authority -> stays provisional: false
      writeStagedFrame(
        map,
        makeStaged({
          frameId: "f-prov",
          parentFrameId: "confirmed-parent",
          parentFromTree: true,
          provisional: false,
        }),
        { isProtectedUrl, authoritativeParent: true },
      );
      writeStagedFrame(
        map,
        makeStaged({
          frameId: "f-prov",
          parentFrameId: "root",
          parentFromTree: false,
          provisional: true,
        }),
        { isProtectedUrl, authoritativeParent: false },
      );
      expect(map.get("f-prov")?.provisional).toBe(false);
      expect(map.get("f-prov")?.parentFromTree).toBe(true);
      expect(map.get("f-prov")?.parentFrameId).toBe("confirmed-parent");
    });
  });

  describe("reconcileLiveSession", () => {
    it("flags protectedConflict on same-incarnation protected-to-allowed transition", () => {
      const nextFramesById = new Map<string, StagedFrameEntry>([
        [
          "f1",
          makeStaged({
            frameId: "f1",
            parentFrameId: "protected-parent",
            parentFromTree: true,
            sessionId: "s1",
            sessionIncarnation: 2,
            url: "chrome-extension://own/a.html",
            origin: "opaque",
            allowed: false,
            blockedCode: "OWN_ORIGIN_BLOCKED",
          }),
        ],
      ]);
      const session = makeSession({
        sessionId: "s1",
        sessionRootFrameId: "f1",
        incarnation: 2,
        eventRevision: 1,
        url: "https://allowed.test/",
        origin: "https://allowed.test",
        allowed: true,
      });

      const res = reconcileLiveSession({
        session,
        rootFrameId: "root",
        nextFramesById,
        liveFramesById: new Map(),
        startLifecycleSeq: 0,
        lastAuthRemovalSeqByFrame: new Map(),
        lastDomRemovalSeqByFrame: new Map(),
        lastAuthParentEventByFrame: new Map(),
        lastAuthNavEventByFrame: new Map(),
        isProtectedUrl,
      });
      expect(res.protectedConflict).toBe(true);
    });

    it("does not flag protectedConflict on empty/disallowed session url and ignores stale parentFromTree after DOM removal", () => {
      const nextFramesById = new Map<string, StagedFrameEntry>([
        [
          "f1",
          makeStaged({
            frameId: "f1",
            parentFrameId: "old-tree-parent",
            parentFromTree: true,
            sessionId: "s1",
            sessionIncarnation: 2,
            url: "chrome-extension://own/a.html",
            origin: "opaque",
            allowed: false,
            blockedCode: "OWN_ORIGIN_BLOCKED",
          }),
        ],
      ]);
      const emptySession = makeSession({
        sessionId: "s1",
        sessionRootFrameId: "f1",
        incarnation: 2,
        eventRevision: 1,
        url: "",
        origin: "opaque",
        allowed: false,
        blockedCode: "PROTECTED_ORIGIN",
      });

      const emptyRes = reconcileLiveSession({
        session: emptySession,
        rootFrameId: "root",
        nextFramesById,
        liveFramesById: new Map(),
        startLifecycleSeq: 0,
        lastAuthRemovalSeqByFrame: new Map(),
        lastDomRemovalSeqByFrame: new Map([["f1", 1]]),
        lastAuthParentEventByFrame: new Map(),
        lastAuthNavEventByFrame: new Map(),
        isProtectedUrl,
      });

      expect(emptyRes.protectedConflict).toBe(false);
      // DOM removal prevents reusing stale tree parent, and unconfirmed parent stays provisional
      expect(nextFramesById.get("f1")).toMatchObject({
        parentFrameId: "root",
        parentFromTree: false,
        provisional: true,
        url: "chrome-extension://own/a.html",
        allowed: false,
      });
    });

    it("preserves tree parent when no authoritative parent event occurred", () => {
      const nextFramesById = new Map<string, StagedFrameEntry>();
      const session = makeSession({
        sessionId: "s2",
        sessionRootFrameId: "f1",
        incarnation: 3,
        eventRevision: 1,
        url: "https://child.test/new",
        origin: "https://child.test",
        allowed: true,
      });
      const liveFramesById = new Map<string, FrameEntry>([
        [
          "f1",
          makeFrame({
            frameId: "f1",
            parentFrameId: "root",
            sessionId: "s2",
            sessionIncarnation: 3,
            url: "https://child.test/new",
            loaderId: "L-3",
            provisional: false,
          }),
        ],
      ]);

      const res = reconcileLiveSession({
        session,
        rootFrameId: "root",
        nextFramesById,
        liveFramesById,
        startLifecycleSeq: 0,
        lastAuthRemovalSeqByFrame: new Map(),
        lastDomRemovalSeqByFrame: new Map(),
        lastAuthParentEventByFrame: new Map(),
        lastAuthNavEventByFrame: new Map(),
        preservedTreeParentByFrameId: new Map([["f1", "real-parent"]]),
        isProtectedUrl,
      });

      expect(res.protectedConflict).toBe(false);
      expect(nextFramesById.get("f1")).toMatchObject({
        parentFrameId: "real-parent",
        parentFromTree: true,
        sessionId: "s2",
        sessionIncarnation: 3,
        loaderId: "L-3",
        provisional: false,
      });
    });

    it("uses live parent only when authoritative parent event is post-start, post-removal, and matches incarnation", () => {
      const nextFramesById = new Map<string, StagedFrameEntry>([
        [
          "f1",
          makeStaged({
            frameId: "f1",
            parentFrameId: "old-parent",
            parentFromTree: true,
            sessionId: "s1",
            sessionIncarnation: 2,
          }),
        ],
      ]);
      const session = makeSession({
        sessionId: "s1",
        sessionRootFrameId: "f1",
        incarnation: 2,
        eventRevision: 2,
      });
      const liveFramesById = new Map<string, FrameEntry>([
        [
          "f1",
          makeFrame({
            frameId: "f1",
            parentFrameId: "reparented-parent",
            sessionId: "s1",
            sessionIncarnation: 2,
            url: "https://child.test/",
          }),
        ],
      ]);

      // Matching post-removal incarnation event confirms live parent
      const res = reconcileLiveSession({
        session,
        rootFrameId: "root",
        nextFramesById,
        liveFramesById,
        startLifecycleSeq: 1,
        lastAuthRemovalSeqByFrame: new Map([["f1", 2]]),
        lastDomRemovalSeqByFrame: new Map([["f1", 2]]),
        lastAuthParentEventByFrame: new Map([["f1", { seq: 3, sessionIncarnation: 2 }]]),
        lastAuthNavEventByFrame: new Map(),
        isProtectedUrl,
      });

      expect(res.protectedConflict).toBe(false);
      expect(nextFramesById.get("f1")?.parentFrameId).toBe("reparented-parent");
      expect(nextFramesById.get("f1")?.parentFromTree).toBe(true);
      expect(nextFramesById.get("f1")?.provisional).toBe(false);

      // Old-incarnation or pre-removal parent event does NOT confirm replacement fallback parent
      expect(
        isEventAuthoritativeForFrame(
          { seq: 5, sessionIncarnation: 1 },
          "f1",
          2,
          1,
          new Map([["f1", 2]]),
          new Map(),
        ),
      ).toBe(false);
      expect(
        isEventAuthoritativeForFrame(
          { seq: 2, sessionIncarnation: 2 },
          "f1",
          2,
          1,
          new Map([["f1", 3]]),
          new Map(),
        ),
      ).toBe(false);
    });
  });

  describe("reconcileStagedFrames", () => {
    it("sweeps dead session incarnations, prunes orphaned descendants, and preserves parent on same-ID replacement", () => {
      const newSession = makeSession({
        sessionId: "s-new",
        sessionRootFrameId: "oopif-a",
        incarnation: 2,
        eventRevision: 0,
        url: "https://reattached.test/",
        origin: "https://reattached.test",
        allowed: true,
      });
      const nextFramesById = new Map<string, StagedFrameEntry>([
        ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
        [
          "oopif-a",
          makeStaged({
            frameId: "oopif-a",
            parentFrameId: "protected-parent",
            parentFromTree: true,
            sessionId: "s-old",
            sessionIncarnation: 1,
          }),
        ],
        [
          "oopif-dead",
          makeStaged({
            frameId: "oopif-dead",
            parentFrameId: "root",
            parentFromTree: true,
            sessionId: "s-dead",
            sessionIncarnation: 1,
          }),
        ],
        [
          "orphan-child",
          makeStaged({
            frameId: "orphan-child",
            parentFrameId: "oopif-dead",
            parentFromTree: true,
            sessionId: null,
            sessionIncarnation: null,
          }),
        ],
      ]);
      const liveFramesById = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null })],
        [
          "oopif-a",
          makeFrame({
            frameId: "oopif-a",
            parentFrameId: "root",
            sessionId: "s-new",
            sessionIncarnation: 2,
            url: "https://reattached.test/",
            origin: "https://reattached.test",
            provisional: true,
          }),
        ],
      ]);

      const res = reconcileStagedFrames({
        rootFrameId: "root",
        nextFramesById,
        liveFramesById,
        sessionsById: new Map([["s-new", newSession]]),
        startSessions: new Set(),
        startEventRevBySession: new Map(),
        startLifecycleSeq: 0,
        lastSwapSeqByFrame: new Map(),
        lastAuthUrlEventByFrame: new Map(),
        lastAuthRemovalSeqByFrame: new Map(),
        lastDomRemovalSeqByFrame: new Map(),
        lastAuthParentEventByFrame: new Map(),
        lastAuthNavEventByFrame: new Map(),
        isProtectedUrl,
      });

      expect(res.protectedConflict).toBe(false);
      expect(nextFramesById.has("oopif-dead")).toBe(false);
      expect(nextFramesById.has("orphan-child")).toBe(false);
      // Same-ID replacement keeps tree-derived parent because domRemovalRevision did not change.
      expect(nextFramesById.get("oopif-a")).toMatchObject({
        parentFrameId: "protected-parent",
        parentFromTree: true,
        sessionId: "s-new",
        sessionIncarnation: 2,
        provisional: false,
      });
    });

    it("removes frames on authoritative removal or dom removal and does not let stale targetInfoChanged overwrite protected parent", () => {
      const s1 = makeSession({
        sessionId: "s1",
        sessionRootFrameId: "oopif-1",
        incarnation: 1,
        eventRevision: 1,
        url: "https://allowed.test/",
        origin: "https://allowed.test",
        allowed: true,
      });
      const nextFramesById = new Map<string, StagedFrameEntry>([
        ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
        [
          "oopif-1",
          makeStaged({
            frameId: "oopif-1",
            parentFrameId: "protected-parent",
            parentFromTree: true,
            sessionId: "s1",
            sessionIncarnation: 1,
            url: "about:blank",
            origin: "opaque",
            allowed: false,
            blockedCode: "PROTECTED_ORIGIN",
          }),
        ],
        [
          "removed-frame",
          makeStaged({
            frameId: "removed-frame",
            parentFrameId: "root",
            parentFromTree: true,
          }),
        ],
      ]);
      const liveFramesById = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null })],
        [
          "oopif-1",
          makeFrame({
            frameId: "oopif-1",
            parentFrameId: "root",
            sessionId: "s1",
            sessionIncarnation: 1,
            url: "https://allowed.test/",
            origin: "https://allowed.test",
            allowed: true,
            provisional: true,
          }),
        ],
      ]);

      const res = reconcileStagedFrames({
        rootFrameId: "root",
        nextFramesById,
        liveFramesById,
        sessionsById: new Map([["s1", s1]]),
        startSessions: new Set([s1]),
        startEventRevBySession: new Map([[s1, 0]]),
        startLifecycleSeq: 0,
        lastSwapSeqByFrame: new Map(),
        lastAuthUrlEventByFrame: new Map([["oopif-1", { seq: 1, sessionIncarnation: 1 }]]),
        lastAuthRemovalSeqByFrame: new Map([["removed-frame", 1]]),
        lastDomRemovalSeqByFrame: new Map(),
        lastAuthParentEventByFrame: new Map(),
        lastAuthNavEventByFrame: new Map(),
        isProtectedUrl,
      });

      expect(res.protectedConflict).toBe(false);
      expect(nextFramesById.has("removed-frame")).toBe(false);
      expect(nextFramesById.get("oopif-1")?.parentFrameId).toBe("protected-parent");
      expect(nextFramesById.get("oopif-1")?.parentFromTree).toBe(true);
    });

    it("returns protectedConflict when authoritative URL event tries to change staged protected frame to allowed", () => {
      const nextFramesById = new Map<string, StagedFrameEntry>([
        ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
        [
          "f-ext",
          makeStaged({
            frameId: "f-ext",
            parentFrameId: "root",
            parentFromTree: true,
            url: "chrome-extension://own/a.html",
            origin: "opaque",
            allowed: false,
            blockedCode: "OWN_ORIGIN_BLOCKED",
          }),
        ],
      ]);
      const liveFramesById = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null })],
        [
          "f-ext",
          makeFrame({
            frameId: "f-ext",
            parentFrameId: "root",
            url: "https://allowed.test/",
            origin: "https://allowed.test",
            allowed: true,
          }),
        ],
      ]);

      const res = reconcileStagedFrames({
        rootFrameId: "root",
        nextFramesById,
        liveFramesById,
        sessionsById: new Map(),
        startSessions: new Set(),
        startEventRevBySession: new Map(),
        startLifecycleSeq: 0,
        lastSwapSeqByFrame: new Map(),
        lastAuthUrlEventByFrame: new Map([["f-ext", { seq: 1, sessionIncarnation: null }]]),
        lastAuthRemovalSeqByFrame: new Map(),
        lastDomRemovalSeqByFrame: new Map(),
        lastAuthParentEventByFrame: new Map(),
        lastAuthNavEventByFrame: new Map(),
        isProtectedUrl,
      });

      expect(res.protectedConflict).toBe(true);
    });

    it("copies live protected frame on explicit post-effStartSeq swap and ignores pre-probe nav event", () => {
      const extraSession = makeSession({
        sessionId: "s-swap",
        sessionRootFrameId: "f-swap",
        incarnation: 2,
        eventRevision: 0,
        url: "about:srcdoc",
        origin: "opaque",
        allowed: true,
      });
      const nextFramesById = new Map<string, StagedFrameEntry>([
        ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
        [
          "f-swap",
          makeStaged({
            frameId: "f-swap",
            parentFrameId: "real-parent",
            parentFromTree: true,
            sessionId: "s-swap",
            sessionIncarnation: 2,
            url: "about:srcdoc",
            origin: "opaque",
            allowed: true,
          }),
        ],
      ]);
      const liveFramesById = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null })],
        [
          "f-swap",
          makeFrame({
            frameId: "f-swap",
            parentFrameId: "root",
            sessionId: "s-swap",
            sessionIncarnation: 2,
            url: "chrome-extension://own/panel.html",
            origin: "opaque",
            allowed: false,
            blockedCode: "OWN_ORIGIN_BLOCKED",
          }),
        ],
      ]);

      const res = reconcileStagedFrames({
        rootFrameId: "root",
        nextFramesById,
        liveFramesById,
        sessionsById: new Map([["s-swap", extraSession]]),
        startSessions: new Set([extraSession]),
        startEventRevBySession: new Map([[extraSession, 0]]),
        startLifecycleSeq: 0,
        // Pre-probe nav event at seq=2 (<= effStartSeq=3) must be ignored; swap at seq=4 (> 3) applies.
        probeStartSeqBySession: new Map([[extraSession, 3]]),
        lastSwapSeqByFrame: new Map([["f-swap", 4]]),
        lastAuthUrlEventByFrame: new Map([["f-swap", { seq: 2, sessionIncarnation: 2 }]]),
        lastAuthRemovalSeqByFrame: new Map(),
        lastDomRemovalSeqByFrame: new Map(),
        lastAuthParentEventByFrame: new Map(),
        lastAuthNavEventByFrame: new Map(),
        isProtectedUrl,
      });

      expect(res.protectedConflict).toBe(false);
      expect(nextFramesById.get("f-swap")).toMatchObject({
        url: "chrome-extension://own/panel.html",
        allowed: false,
        blockedCode: "OWN_ORIGIN_BLOCKED",
        parentFrameId: "real-parent",
        parentFromTree: true,
      });
    });

    it("prunes stale staged-only descendants on same-ID replacement after DOM removal and preserves fresh loader on metadata event", () => {
      const replacementSession = makeSession({
        sessionId: "s-rep",
        sessionRootFrameId: "same-id",
        incarnation: 2,
        eventRevision: 0,
        url: "https://new.test/",
        origin: "https://new.test",
        allowed: true,
      });
      const nextFramesById = new Map<string, StagedFrameEntry>([
        ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
        [
          "same-id",
          makeStaged({
            frameId: "same-id",
            parentFrameId: "old-parent",
            parentFromTree: true,
            sessionId: "s-old",
            sessionIncarnation: 1,
          }),
        ],
        [
          "stale-descendant",
          makeStaged({
            frameId: "stale-descendant",
            parentFrameId: "same-id",
            parentFromTree: true,
            sessionId: null,
            sessionIncarnation: null,
          }),
        ],
        [
          "meta-frame",
          makeStaged({
            frameId: "meta-frame",
            parentFrameId: "root",
            parentFromTree: true,
            sessionId: null,
            sessionIncarnation: null,
            url: "https://meta.test/page",
            origin: "https://meta.test",
            allowed: true,
            loaderId: "L2",
          }),
        ],
      ]);
      const liveFramesById = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null })],
        [
          "same-id",
          makeFrame({
            frameId: "same-id",
            parentFrameId: "root",
            sessionId: "s-rep",
            sessionIncarnation: 2,
            url: "https://new.test/",
            origin: "https://new.test",
            provisional: true,
          }),
        ],
        [
          "meta-frame",
          makeFrame({
            frameId: "meta-frame",
            parentFrameId: "root",
            url: "https://meta.test/page",
            origin: "https://meta.test",
            allowed: true,
            loaderId: "L1",
          }),
        ],
      ]);

      const res = reconcileStagedFrames({
        rootFrameId: "root",
        nextFramesById,
        liveFramesById,
        sessionsById: new Map([["s-rep", replacementSession]]),
        startSessions: new Set(),
        startEventRevBySession: new Map(),
        startLifecycleSeq: 0,
        lastSwapSeqByFrame: new Map(),
        lastAuthUrlEventByFrame: new Map([["meta-frame", { seq: 1, sessionIncarnation: null }]]),
        lastAuthRemovalSeqByFrame: new Map([["same-id", 1]]),
        lastDomRemovalSeqByFrame: new Map([["same-id", 1]]),
        lastAuthParentEventByFrame: new Map(),
        lastAuthNavEventByFrame: new Map(),
        isProtectedUrl,
      });

      expect(res.protectedConflict).toBe(false);
      // Stale staged-only descendant must be pruned even though same-id exists in liveFramesById
      expect(nextFramesById.has("stale-descendant")).toBe(false);
      // DOM removal stops stale old-parent reuse and marks replacement provisional
      expect(nextFramesById.get("same-id")).toMatchObject({
        parentFrameId: "root",
        parentFromTree: false,
        sessionId: "s-rep",
        sessionIncarnation: 2,
        provisional: true,
      });
      // Metadata-only event (no navRev change) keeps fresh L2 instead of stale cached L1
      expect(nextFramesById.get("meta-frame")?.loaderId).toBe("L2");
    });

    it("Step 3 keeps fresh protected rootTree and post-removal probed extra session; Step 5 preserves staged L2 and reconstructs deleted live session", () => {
      const extraSession = makeSession({
        sessionId: "s-extra",
        sessionRootFrameId: "extra-f",
        incarnation: 2,
        eventRevision: 0,
        url: "https://extra.test/doc",
        origin: "https://extra.test",
        allowed: true,
      });
      const oopifMetaSession = makeSession({
        sessionId: "s-meta",
        sessionRootFrameId: "oopif-meta",
        incarnation: 1,
        eventRevision: 1,
        url: "https://meta.test/doc",
        origin: "https://meta.test",
        allowed: true,
      });
      const deletedSession = makeSession({
        sessionId: "s-reconstruct",
        sessionRootFrameId: "reconstruct-f",
        incarnation: 3,
        eventRevision: 0,
        url: "https://recon.test/doc",
        origin: "https://recon.test",
        allowed: true,
      });

      const nextFramesById = new Map<string, StagedFrameEntry>([
        ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
        [
          "prot-auth-rem",
          makeStaged({
            frameId: "prot-auth-rem",
            parentFrameId: "root",
            parentFromTree: true,
            sessionId: null,
            sessionIncarnation: null,
            url: "chrome-extension://own/keep.html",
            origin: "opaque",
            allowed: false,
            blockedCode: "OWN_ORIGIN_BLOCKED",
          }),
        ],
        [
          "extra-f",
          makeStaged({
            frameId: "extra-f",
            parentFrameId: "confirmed-parent",
            parentFromTree: true,
            sessionId: "s-extra",
            sessionIncarnation: 2,
            url: "https://extra.test/doc",
            origin: "https://extra.test",
            allowed: true,
            provisional: false,
          }),
        ],
        [
          "oopif-meta",
          makeStaged({
            frameId: "oopif-meta",
            parentFrameId: "root",
            parentFromTree: true,
            sessionId: "s-meta",
            sessionIncarnation: 1,
            url: "https://meta.test/doc",
            origin: "https://meta.test",
            allowed: true,
            loaderId: "L2",
          }),
        ],
        [
          "reconstruct-f",
          makeStaged({
            frameId: "reconstruct-f",
            parentFrameId: "root",
            parentFromTree: true,
            sessionId: "s-old",
            sessionIncarnation: 1,
          }),
        ],
      ]);

      const liveFramesById = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null })],
        [
          "extra-f",
          makeFrame({
            frameId: "extra-f",
            parentFrameId: "root",
            sessionId: "s-extra",
            sessionIncarnation: 2,
            url: "https://extra.test/doc",
            origin: "https://extra.test",
            provisional: true,
          }),
        ],
        [
          "oopif-meta",
          makeFrame({
            frameId: "oopif-meta",
            parentFrameId: "root",
            sessionId: "s-meta",
            sessionIncarnation: 1,
            url: "https://meta.test/doc",
            origin: "https://meta.test",
            loaderId: "L1",
          }),
        ],
        [
          "reconstruct-f",
          makeFrame({
            frameId: "reconstruct-f",
            parentFrameId: "root",
            sessionId: "s-reconstruct",
            sessionIncarnation: 3,
            url: "https://recon.test/doc",
            origin: "https://recon.test",
            provisional: true,
          }),
        ],
      ]);

      const res = reconcileStagedFrames({
        rootFrameId: "root",
        nextFramesById,
        liveFramesById,
        sessionsById: new Map([
          ["s-extra", extraSession],
          ["s-meta", oopifMetaSession],
          ["s-reconstruct", deletedSession],
        ]),
        startSessions: new Set([extraSession, oopifMetaSession, deletedSession]),
        startEventRevBySession: new Map([
          [extraSession, 0],
          [oopifMetaSession, 0],
          [deletedSession, 0],
        ]),
        startLifecycleSeq: 0,
        probeStartSeqBySession: new Map([[extraSession, 2]]),
        lastSwapSeqByFrame: new Map(),
        lastAuthUrlEventByFrame: new Map(),
        lastAuthRemovalSeqByFrame: new Map([
          ["prot-auth-rem", 1],
          ["extra-f", 1],
        ]),
        lastDomRemovalSeqByFrame: new Map([["extra-f", 2]]),
        lastAuthParentEventByFrame: new Map(),
        lastAuthNavEventByFrame: new Map(),
        isProtectedUrl,
      });

      expect(res.protectedConflict).toBe(false);
      // Step 3 keeps fresh protected rootTree entry when !domRemoved
      expect(nextFramesById.get("prot-auth-rem")).toMatchObject({
        url: "chrome-extension://own/keep.html",
        allowed: false,
      });
      // Step 3 keeps extra-pass probed replacement verified AFTER removal
      expect(nextFramesById.get("extra-f")).toMatchObject({
        parentFrameId: "confirmed-parent",
        parentFromTree: true,
        provisional: false,
      });
      // Step 5 preserves staged L2 over live L1 when !navRevChanged
      expect(nextFramesById.get("oopif-meta")?.loaderId).toBe("L2");
      // Step 5 reconstructs live session whose stale staged incarnation was swept
      expect(nextFramesById.get("reconstruct-f")).toMatchObject({
        sessionId: "s-reconstruct",
        sessionIncarnation: 3,
        url: "https://recon.test/doc",
        provisional: false,
      });
    });

    it("monotonic lifecycleSeq deletes descendant removed during extra-pass probe while preserving replacement root and fragment-only L2", () => {
      const extraRoot = makeSession({
        sessionId: "s-root",
        sessionRootFrameId: "rep-root",
        incarnation: 2,
        eventRevision: 0,
        url: "https://root-child.test/page#two",
        origin: "https://root-child.test",
        allowed: true,
      });
      const fragStep6 = makeSession({
        sessionId: "s-frag6",
        sessionRootFrameId: "frag-6",
        incarnation: 1,
        eventRevision: 0,
        url: "https://frag6.test/page#two",
        origin: "https://frag6.test",
        allowed: true,
      });

      const nextFramesById = new Map<string, StagedFrameEntry>([
        ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
        [
          "rep-root",
          makeStaged({
            frameId: "rep-root",
            parentFrameId: "confirmed-p",
            parentFromTree: true,
            sessionId: "s-root",
            sessionIncarnation: 2,
            url: "https://root-child.test/page#one",
            origin: "https://root-child.test",
            allowed: true,
            loaderId: "L2",
            provisional: false,
          }),
        ],
        [
          "rep-desc",
          makeStaged({
            frameId: "rep-desc",
            parentFrameId: "rep-root",
            parentFromTree: true,
            sessionId: "s-root",
            sessionIncarnation: 2,
          }),
        ],
        [
          "frag-6",
          makeStaged({
            frameId: "frag-6",
            parentFrameId: "root",
            parentFromTree: true,
            sessionId: "s-frag6",
            sessionIncarnation: 1,
            url: "https://frag6.test/page#one",
            origin: "https://frag6.test",
            allowed: true,
            loaderId: "L2",
          }),
        ],
      ]);

      const liveFramesById = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null })],
        [
          "rep-root",
          makeFrame({
            frameId: "rep-root",
            parentFrameId: "root",
            sessionId: "s-root",
            sessionIncarnation: 2,
            url: "https://root-child.test/page#two",
            origin: "https://root-child.test",
            loaderId: "L1",
            provisional: true,
          }),
        ],
        [
          "frag-6",
          makeFrame({
            frameId: "frag-6",
            parentFrameId: "root",
            sessionId: "s-frag6",
            sessionIncarnation: 1,
            url: "https://frag6.test/page#two",
            origin: "https://frag6.test",
            loaderId: "L1",
          }),
        ],
      ]);

      const lastAuthParentEventByFrame = new Map<string, AuthFrameEventRecord>([
        ["rep-root", { seq: 1, sessionIncarnation: 1 }],
      ]);

      const res = reconcileStagedFrames({
        rootFrameId: "root",
        nextFramesById,
        liveFramesById,
        sessionsById: new Map([
          ["s-root", extraRoot],
          ["s-frag6", fragStep6],
        ]),
        startSessions: new Set([extraRoot, fragStep6]),
        startEventRevBySession: new Map([
          [extraRoot, 0],
          [fragStep6, 0],
        ]),
        startLifecycleSeq: 0,
        // rep-root was removed at seq=2 and extra-pass probe started at seq=3; rep-desc was removed at seq=4
        probeStartSeqBySession: new Map([[extraRoot, 3]]),
        lastSwapSeqByFrame: new Map(),
        lastAuthUrlEventByFrame: new Map([["frag-6", { seq: 5, sessionIncarnation: 1 }]]),
        lastAuthRemovalSeqByFrame: new Map([["rep-root", 2]]),
        lastDomRemovalSeqByFrame: new Map([
          ["rep-root", 2],
          ["rep-desc", 4],
        ]),
        lastAuthParentEventByFrame,
        lastAuthNavEventByFrame: new Map(),
        isProtectedUrl,
      });

      expect(res.protectedConflict).toBe(false);
      // Descendant removed at seq=4 (> probeStartSeq 3) must be deleted
      expect(nextFramesById.has("rep-desc")).toBe(false);
      // Replacement root removed at seq=2 (<= probeStartSeq 3) survives with fresh L2 across fragment change
      expect(nextFramesById.get("rep-root")).toMatchObject({
        parentFrameId: "confirmed-p",
        parentFromTree: true,
        provisional: false,
        loaderId: "L2",
      });
      // Step 6 preserves fresh L2 over cached L1 on fragment-only URL change
      expect(nextFramesById.get("frag-6")?.loaderId).toBe("L2");
    });

    it("R12: effStartSeq ignores pre-probe events, old-incarnation URL events, and Step 4 prunes inherited-routing grandchildren while preserving OOPIF roots", () => {
      const extraSession = makeSession({
        sessionId: "s-extra",
        sessionRootFrameId: "extra-f",
        incarnation: 2,
        eventRevision: 0,
        url: "https://extra-probed.test/doc",
        origin: "https://extra-probed.test",
        allowed: true,
      });
      const nestedOopif = makeSession({
        sessionId: "s-nested",
        sessionRootFrameId: "nested-oopif",
        incarnation: 4,
        eventRevision: 0,
        url: "https://nested.test/",
        origin: "https://nested.test",
        allowed: true,
      });
      const parentOwner = makeSession({
        sessionId: "s-owner",
        sessionRootFrameId: "owner-oopif",
        incarnation: 1,
        eventRevision: 0,
        url: "https://owner.test/",
        origin: "https://owner.test",
        allowed: true,
      });

      const nextFramesById = new Map<string, StagedFrameEntry>([
        ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
        [
          "extra-f",
          makeStaged({
            frameId: "extra-f",
            parentFrameId: "probed-parent",
            parentFromTree: true,
            sessionId: "s-extra",
            sessionIncarnation: 2,
            url: "https://extra-probed.test/doc",
            origin: "https://extra-probed.test",
            allowed: true,
            loaderId: "L-probed",
            provisional: false,
          }),
        ],
        [
          "owner-oopif",
          makeStaged({
            frameId: "owner-oopif",
            parentFrameId: "root",
            parentFromTree: true,
            sessionId: "s-owner",
            sessionIncarnation: 1,
            url: "https://owner.test/",
            origin: "https://owner.test",
            allowed: true,
            provisional: false,
          }),
        ],
        [
          "mid-same-proc",
          makeStaged({
            frameId: "mid-same-proc",
            parentFrameId: "owner-oopif",
            parentFromTree: true,
            sessionId: "s-owner",
            sessionIncarnation: 1,
            url: "https://owner.test/mid",
            origin: "https://owner.test",
            allowed: true,
            provisional: false,
          }),
        ],
        [
          "grandchild-same-proc",
          makeStaged({
            frameId: "grandchild-same-proc",
            parentFrameId: "mid-same-proc",
            parentFromTree: true,
            // Inherits routing from live s-owner, but is NOT its sessionRootFrameId -> must be pruned!
            sessionId: "s-owner",
            sessionIncarnation: 1,
            url: "https://owner.test/gc",
            origin: "https://owner.test",
            allowed: true,
            provisional: false,
          }),
        ],
        [
          "nested-oopif",
          makeStaged({
            frameId: "nested-oopif",
            parentFrameId: "mid-same-proc",
            parentFromTree: true,
            // Independently live OOPIF session root -> exempt from Step 4 pruning!
            sessionId: "s-nested",
            sessionIncarnation: 4,
            url: "https://nested.test/",
            origin: "https://nested.test",
            allowed: true,
            provisional: false,
          }),
        ],
      ]);

      const liveFramesById = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null })],
        [
          "extra-f",
          makeFrame({
            frameId: "extra-f",
            parentFrameId: "stale-event-parent",
            sessionId: "s-extra",
            sessionIncarnation: 2,
            url: "https://stale-old-inc.test/",
            origin: "https://stale-old-inc.test",
            allowed: true,
            loaderId: "L-stale",
          }),
        ],
        [
          "owner-oopif",
          makeFrame({
            frameId: "owner-oopif",
            parentFrameId: "root",
            sessionId: "s-owner",
            sessionIncarnation: 1,
          }),
        ],
        [
          "nested-oopif",
          makeFrame({
            frameId: "nested-oopif",
            parentFrameId: "mid-same-proc",
            sessionId: "s-nested",
            sessionIncarnation: 4,
            url: "https://nested.test/",
            origin: "https://nested.test",
          }),
        ],
      ]);

      const res = reconcileStagedFrames({
        rootFrameId: "root",
        nextFramesById,
        liveFramesById,
        sessionsById: new Map([
          ["s-extra", extraSession],
          ["s-owner", parentOwner],
          ["s-nested", nestedOopif],
        ]),
        startSessions: new Set([extraSession, parentOwner, nestedOopif]),
        startEventRevBySession: new Map([
          [extraSession, 0],
          [parentOwner, 0],
          [nestedOopif, 0],
        ]),
        startLifecycleSeq: 0,
        // Pre-probe events at seq=2/3 must NOT override extra-pass probe started at seq=5
        probeStartSeqBySession: new Map([[extraSession, 5]]),
        lastSwapSeqByFrame: new Map(),
        lastAuthUrlEventByFrame: new Map([["extra-f", { seq: 2, sessionIncarnation: 1 }]]),
        lastAuthRemovalSeqByFrame: new Map(),
        lastDomRemovalSeqByFrame: new Map([["mid-same-proc", 6]]),
        lastAuthParentEventByFrame: new Map([["extra-f", { seq: 3, sessionIncarnation: 2 }]]),
        lastAuthNavEventByFrame: new Map([["extra-f", { seq: 4, sessionIncarnation: 2 }]]),
        isProtectedUrl,
      });

      expect(res.protectedConflict).toBe(false);
      // Pre-probe parent/nav & old-incarnation URL events must NOT overwrite extra-pass result
      expect(nextFramesById.get("extra-f")).toMatchObject({
        parentFrameId: "probed-parent",
        url: "https://extra-probed.test/doc",
        origin: "https://extra-probed.test",
        loaderId: "L-probed",
        provisional: false,
      });
      // Step 4 removes mid-same-proc AND inherited-routing grandchild-same-proc
      expect(nextFramesById.has("mid-same-proc")).toBe(false);
      expect(nextFramesById.has("grandchild-same-proc")).toBe(false);
      // Independently live OOPIF session root survives Step 4
      expect(nextFramesById.has("nested-oopif")).toBe(true);
    });
  });

  describe("isHarmlessProvisionalConfirmation", () => {
    it("accepts first confirmation on same session incarnation with matching doc identity", () => {
      const prev = makeFrame({
        frameId: "oopif",
        sessionId: "s1",
        sessionIncarnation: 1,
        parentFrameId: "root",
        url: "https://child.test/a#1",
        origin: "https://child.test",
        allowed: true,
        provisional: true,
      });
      const next = makeFrame({
        frameId: "oopif",
        sessionId: "s1",
        sessionIncarnation: 1,
        parentFrameId: "middle",
        url: "https://child.test/a#2",
        origin: "https://child.test",
        allowed: true,
        provisional: false,
      });
      expect(isHarmlessProvisionalConfirmation(prev, next, isPlaceholderUrl)).toBe(true);
    });

    it("accepts confirmation from placeholder url on same incarnation", () => {
      const prev = makeFrame({
        frameId: "oopif",
        sessionId: "s1",
        sessionIncarnation: 1,
        url: "about:blank",
        origin: "opaque",
        allowed: false,
        provisional: true,
      });
      const next = makeFrame({
        frameId: "oopif",
        sessionId: "s1",
        sessionIncarnation: 1,
        url: "https://child.test/loaded",
        origin: "https://child.test",
        allowed: true,
        provisional: false,
      });
      expect(isHarmlessProvisionalConfirmation(prev, next, isPlaceholderUrl)).toBe(true);
    });

    it("rejects mismatched incarnation, loaderId, or non-provisional prev", () => {
      const base = makeFrame({
        frameId: "oopif",
        sessionId: "s1",
        sessionIncarnation: 1,
        url: "https://child.test/a",
        origin: "https://child.test",
        allowed: true,
        loaderId: "L1",
        provisional: true,
      });
      expect(
        isHarmlessProvisionalConfirmation(
          base,
          { ...base, sessionIncarnation: 2, provisional: false },
          isPlaceholderUrl,
        ),
      ).toBe(false);
      expect(
        isHarmlessProvisionalConfirmation(
          base,
          { ...base, loaderId: "L2", provisional: false },
          isPlaceholderUrl,
        ),
      ).toBe(false);
      expect(
        isHarmlessProvisionalConfirmation(
          { ...base, provisional: false },
          { ...base, provisional: false },
          isPlaceholderUrl,
        ),
      ).toBe(false);
      // Placeholder -> placeholder is not a completed confirmation
      expect(
        isHarmlessProvisionalConfirmation(
          { ...base, url: "about:blank", origin: "opaque", allowed: false },
          { ...base, url: "about:blank", origin: "opaque", allowed: false, provisional: false },
          isPlaceholderUrl,
        ),
      ).toBe(false);
    });
  });

  describe("isMaterialFrameChange", () => {
    it("detects one-sided loaderId on confirmed frames and empty URL continuity", () => {
      const confirmedWithLoader = makeFrame({
        frameId: "f1",
        url: "https://a.test/doc",
        loaderId: "L1",
        provisional: false,
      });
      const missingLoader = makeFrame({
        frameId: "f1",
        url: "https://a.test/doc",
        provisional: false,
      });
      expect(isMaterialFrameChange(confirmedWithLoader, missingLoader)).toBe(true);
      expect(isMaterialFrameChange(missingLoader, confirmedWithLoader)).toBe(true);

      // Provisional without loaderId transitioning to L2 on same doc URL is not forced material
      const provisionalNoLoader = makeFrame({
        frameId: "f1",
        url: "https://a.test/doc",
        provisional: true,
      });
      expect(
        isMaterialFrameChange(provisionalNoLoader, { ...confirmedWithLoader, loaderId: "L2" }),
      ).toBe(false);

      // Empty URL vs non-empty URL is material; empty vs empty is unchanged
      const empty = makeFrame({ frameId: "f1", url: "", origin: "opaque", allowed: false });
      const nonEmpty = makeFrame({
        frameId: "f1",
        url: "https://a.test/",
        origin: "opaque",
        allowed: false,
      });
      expect(isMaterialFrameChange(empty, nonEmpty)).toBe(true);
      expect(isMaterialFrameChange(empty, { ...empty })).toBe(false);

      // Confirmed -> provisional transition is material; provisional -> confirmed is harmless
      const confirmed = makeFrame({ frameId: "f1", provisional: false });
      const provisional = makeFrame({ frameId: "f1", provisional: true });
      expect(isMaterialFrameChange(confirmed, provisional)).toBe(true);
      expect(isMaterialFrameChange(provisional, confirmed)).toBe(false);

      // Pure confirmed -> provisional bumps changedFrameIds without retiring refs
      const pureDiff = computeFrameCommitDiff(
        new Map([["f1", confirmed]]),
        new Map([["f1", provisional]]),
        isPlaceholderUrl,
      );
      expect(pureDiff.changedFrameIds).toEqual(new Set(["f1"]));
      expect(pureDiff.invalidatedRefFrameIds).toEqual(new Set());
      expect(pureDiff.anyTopologyOrContentChange).toBe(true);
    });

    it("R12: preserves confirmedIdentity across provisional intervals to catch L1->L2 and parent drift while allowing clean L1 reconfirmation", () => {
      const confirmedL1 = stampConfirmedIdentity(
        undefined,
        makeFrame({
          frameId: "oopif",
          parentFrameId: "p-a",
          sessionId: "s1",
          sessionIncarnation: 1,
          url: "https://child.test/doc#1",
          origin: "https://child.test",
          allowed: true,
          loaderId: "L1",
          provisional: false,
        }),
      );
      expect(confirmedL1.confirmedIdentity).toEqual({
        parentFrameId: "p-a",
        origin: "https://child.test",
        url: "https://child.test/doc",
        loaderId: "L1",
        sessionId: "s1",
        sessionIncarnation: 1,
      });

      const provL1 = stampConfirmedIdentity(confirmedL1, {
        ...confirmedL1,
        provisional: true,
      });
      expect(provL1.confirmedIdentity).toEqual(confirmedL1.confirmedIdentity);

      const provNoLoader = stampConfirmedIdentity(provL1, {
        ...provL1,
        loaderId: undefined,
        provisional: true,
      });
      expect(provNoLoader.confirmedIdentity).toEqual(confirmedL1.confirmedIdentity);

      // Clean reconfirmation with matching L1 (fragment change ignored) recovers without retiring refs
      const reconfirmedL1 = stampConfirmedIdentity(provNoLoader, {
        ...provNoLoader,
        url: "https://child.test/doc#2",
        loaderId: "L1",
        provisional: false,
      });
      expect(matchesConfirmedIdentity(provNoLoader.confirmedIdentity!, reconfirmedL1)).toBe(true);
      const cleanDiff = computeFrameCommitDiff(
        new Map([["oopif", provNoLoader]]),
        new Map([["oopif", reconfirmedL1]]),
        isPlaceholderUrl,
      );
      expect(cleanDiff.invalidatedRefFrameIds.size).toBe(0);

      // Reconfirmation with L2 retires refs via preserved confirmedIdentity
      const reconfirmedL2 = stampConfirmedIdentity(provNoLoader, {
        ...provNoLoader,
        loaderId: "L2",
        provisional: false,
      });
      const loaderDriftDiff = computeFrameCommitDiff(
        new Map([["oopif", provNoLoader]]),
        new Map([["oopif", reconfirmedL2]]),
        isPlaceholderUrl,
      );
      expect(loaderDriftDiff.changedFrameIds).toEqual(new Set(["oopif"]));
      expect(loaderDriftDiff.invalidatedRefFrameIds).toEqual(new Set(["oopif"]));

      // Reconfirmation with changed parentFrameId retires refs
      const reconfirmedNewParent = stampConfirmedIdentity(provL1, {
        ...provL1,
        parentFrameId: "p-b",
        provisional: false,
      });
      const parentDriftDiff = computeFrameCommitDiff(
        new Map([["oopif", provL1]]),
        new Map([["oopif", reconfirmedNewParent]]),
        isPlaceholderUrl,
      );
      expect(parentDriftDiff.changedFrameIds).toEqual(new Set(["oopif"]));
      expect(parentDriftDiff.invalidatedRefFrameIds).toEqual(new Set(["oopif"]));
      // isHarmlessProvisionalConfirmation rejects entries that already have confirmedIdentity
      expect(isHarmlessProvisionalConfirmation(provL1, reconfirmedNewParent, isPlaceholderUrl)).toBe(
        false,
      );
    });

    it("R13: allows SPA pushState with same loaderId and reports zero change for unchanged blocked frames", () => {
      const spaPrev = stampConfirmedIdentity(
        undefined,
        makeFrame({
          frameId: "spa",
          parentFrameId: "root",
          sessionId: "s1",
          sessionIncarnation: 1,
          url: "https://app.test/route-a",
          origin: "https://app.test",
          allowed: true,
          loaderId: "L-spa",
          provisional: false,
        }),
      );
      const spaNext = stampConfirmedIdentity(spaPrev, {
        ...spaPrev,
        url: "https://app.test/route-b",
        loaderId: "L-spa",
        provisional: false,
      });
      expect(matchesConfirmedIdentity(spaPrev.confirmedIdentity!, spaNext)).toBe(true);
      const spaDiff = computeFrameCommitDiff(
        new Map([["spa", spaPrev]]),
        new Map([["spa", spaNext]]),
        isPlaceholderUrl,
      );
      expect(spaDiff.changedFrameIds.size).toBe(0);
      expect(spaDiff.invalidatedRefFrameIds.size).toBe(0);

      // Unchanged blocked confirmed frame does not stamp confirmedIdentity or report churn
      const blockedPrev = stampConfirmedIdentity(
        undefined,
        makeFrame({
          frameId: "blk",
          parentFrameId: "root",
          url: "about:srcdoc",
          origin: "opaque",
          allowed: false,
          blockedCode: "PROTECTED_ORIGIN",
          provisional: false,
        }),
      );
      expect(blockedPrev.confirmedIdentity).toBeUndefined();
      const blockedNext = stampConfirmedIdentity(blockedPrev, {
        ...blockedPrev,
      });
      const blockedDiff = computeFrameCommitDiff(
        new Map([["blk", blockedPrev]]),
        new Map([["blk", blockedNext]]),
        isPlaceholderUrl,
      );
      expect(blockedDiff.changedFrameIds.size).toBe(0);
      expect(blockedDiff.invalidatedRefFrameIds.size).toBe(0);
      expect(blockedDiff.anyTopologyOrContentChange).toBe(false);
    });
  });

  describe("computeFrameCommitDiff", () => {
    it("marks changedFrameIds for harmless provisional parent update without invalidating its refs", () => {
      const prev = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null })],
        [
          "oopif",
          makeFrame({
            frameId: "oopif",
            parentFrameId: "root",
            sessionId: "s1",
            sessionIncarnation: 1,
            url: "https://child.test/doc",
            origin: "https://child.test",
            provisional: true,
          }),
        ],
      ]);
      const next = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null })],
        [
          "oopif",
          makeFrame({
            frameId: "oopif",
            parentFrameId: "parent-a",
            sessionId: "s1",
            sessionIncarnation: 1,
            url: "https://child.test/doc",
            origin: "https://child.test",
            provisional: false,
          }),
        ],
      ]);

      const diff = computeFrameCommitDiff(prev, next, isPlaceholderUrl);
      expect(diff.changedFrameIds).toEqual(new Set(["oopif"]));
      expect(diff.invalidatedRefFrameIds).toEqual(new Set());
      expect(diff.anyTopologyOrContentChange).toBe(true);
    });

    it("transitively invalidates descendants across both prev and next maps on material change", () => {
      const prev = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null })],
        ["p", makeFrame({ frameId: "p", parentFrameId: "root", url: "https://a.test/1", loaderId: "L1" })],
        ["old-child", makeFrame({ frameId: "old-child", parentFrameId: "p" })],
      ]);
      const next = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null })],
        ["p", makeFrame({ frameId: "p", parentFrameId: "root", url: "https://a.test/1", loaderId: "L2" })],
        ["new-child", makeFrame({ frameId: "new-child", parentFrameId: "p" })],
      ]);

      expect(isMaterialFrameChange(prev.get("p")!, next.get("p"))).toBe(true);
      const diff = computeFrameCommitDiff(prev, next, isPlaceholderUrl);
      expect(diff.changedFrameIds).toEqual(new Set(["p", "old-child"]));
      expect(diff.invalidatedRefFrameIds).toEqual(new Set(["p", "old-child", "new-child"]));
      expect(diff.anyTopologyOrContentChange).toBe(true);
    });

    it("detects fragment-only change as topology/content change without material change", () => {
      const prev = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null, url: "https://a.test/#1" })],
      ]);
      const next = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null, url: "https://a.test/#2" })],
      ]);
      const diff = computeFrameCommitDiff(prev, next, isPlaceholderUrl);
      expect(diff.changedFrameIds.size).toBe(0);
      expect(diff.invalidatedRefFrameIds.size).toBe(0);
      expect(diff.anyTopologyOrContentChange).toBe(true);
    });
  });

  describe("isStagedEquivalentToLive", () => {
    it("returns true when frames and live staged sessions match", () => {
      const s1 = makeSession({
        sessionId: "s1",
        sessionRootFrameId: "oopif",
        incarnation: 1,
        eventRevision: 0,
        url: "https://child.test/",
        origin: "https://child.test",
        allowed: true,
      });
      const frame = makeFrame({
        frameId: "oopif",
        parentFrameId: "root",
        sessionId: "s1",
        sessionIncarnation: 1,
        url: "https://child.test/",
        origin: "https://child.test",
        loaderId: "L1",
      });
      const liveFrames = new Map([["oopif", frame]]);
      const nextFrames = new Map([["oopif", { ...frame }]]);
      const stagedSessions = new Map<ReconcileSessionSnapshot, StagedSessionFields>([
        [
          s1,
          {
            url: s1.url,
            origin: s1.origin,
            allowed: s1.allowed,
            blockedCode: s1.blockedCode,
            frameId: s1.frameId!,
          },
        ],
      ]);

      expect(
        isStagedEquivalentToLive(
          liveFrames,
          new Map([["s1", s1]]),
          nextFrames,
          stagedSessions,
          new Map([[s1, 0]]),
        ),
      ).toBe(true);

      // Provisional-only difference fails equivalence
      const provisionalDiff = new Map([["oopif", { ...frame, provisional: true }]]);
      expect(
        isStagedEquivalentToLive(
          liveFrames,
          new Map([["s1", s1]]),
          provisionalDiff,
          stagedSessions,
          new Map([[s1, 0]]),
        ),
      ).toBe(false);

      // Mismatched loaderId fails equivalence
      const diffFrames = new Map([["oopif", { ...frame, loaderId: "L2" }]]);
      expect(
        isStagedEquivalentToLive(
          liveFrames,
          new Map([["s1", s1]]),
          diffFrames,
          stagedSessions,
          new Map([[s1, 0]]),
        ),
      ).toBe(false);

      // Mismatched live session field fails equivalence when eventRevision still matches
      const diffStaged = new Map<ReconcileSessionSnapshot, StagedSessionFields>([
        [
          s1,
          {
            url: "https://other.test/",
            origin: "https://other.test",
            allowed: true,
            frameId: "oopif",
          },
        ],
      ]);
      expect(
        isStagedEquivalentToLive(
          liveFrames,
          new Map([["s1", s1]]),
          nextFrames,
          diffStaged,
          new Map([[s1, 0]]),
        ),
      ).toBe(false);

      // Staged session whose eventRevision changed is ignored by equivalence check
      expect(
        isStagedEquivalentToLive(
          liveFrames,
          new Map([["s1", s1]]),
          nextFrames,
          diffStaged,
          new Map([[s1, 99]]),
        ),
      ).toBe(true);
    });
  });

  describe("hasChildProbeContradiction", () => {
    const baseProbe: ChildProbeEvidence = {
      outcome: "ok",
      sessionIncarnation: 1,
      parentFrameId: "p1",
      url: "https://child.test/old",
      allowed: true,
      loaderId: "L1",
      hasProtectedUrl: false,
    };

    it("flags protected URLs unconditionally even when nav URL and parent are authoritative", () => {
      expect(
        hasChildProbeContradiction({
          probe: {
            ...baseProbe,
            outcome: "policy_blocked",
            url: "chrome-extension://own/a.html",
            allowed: false,
            hasProtectedUrl: true,
          },
          liveSessionUrl: "https://child.test/new",
          liveSessionAllowed: true,
          stagedParentId: "p1",
          liveParentId: "p1",
          stagedLoaderId: "L1",
          liveLoaderId: "L1",
          stagedUrl: "https://child.test/new",
          liveUrl: "https://child.test/new",
          navUrlAuthoritative: true,
          navParentAuthoritative: true,
          phase: "post_probe",
          isProtectedUrl,
          isPlaceholderUrl,
        }),
      ).toBe(true);

      expect(
        hasChildProbeContradiction({
          probe: { ...baseProbe, hasProtectedUrl: true },
          liveSessionUrl: "chrome-extension://own/a.html",
          liveSessionAllowed: false,
          stagedParentId: "p1",
          liveParentId: "p1",
          stagedLoaderId: "L1",
          liveLoaderId: "L1",
          stagedUrl: "chrome-extension://own/a.html",
          liveUrl: "chrome-extension://own/a.html",
          navUrlAuthoritative: true,
          navParentAuthoritative: true,
          phase: "response_time",
          isProtectedUrl,
          isPlaceholderUrl,
        }),
      ).toBe(false);
    });

    it("allows authoritative nav events to override non-protected mismatches for their respective fields", () => {
      expect(
        hasChildProbeContradiction({
          probe: { ...baseProbe, parentFrameId: "p2", url: "https://child.test/new", loaderId: "L2" },
          liveSessionUrl: "https://child.test/old",
          liveSessionAllowed: true,
          stagedParentId: "p1",
          liveParentId: "p1",
          stagedLoaderId: "L1",
          liveLoaderId: "L1",
          stagedUrl: "https://child.test/old",
          liveUrl: "https://child.test/old",
          navUrlAuthoritative: true,
          navParentAuthoritative: true,
          phase: "response_time",
          isProtectedUrl,
          isPlaceholderUrl,
        }),
      ).toBe(false);

      // URL authority alone does not override a parent mismatch.
      expect(
        hasChildProbeContradiction({
          probe: { ...baseProbe, parentFrameId: "p2", url: "https://child.test/new", loaderId: "L2" },
          liveSessionUrl: "https://child.test/old",
          liveSessionAllowed: true,
          stagedParentId: "p1",
          liveParentId: "p1",
          stagedLoaderId: "L1",
          liveLoaderId: "L1",
          stagedUrl: "https://child.test/old",
          liveUrl: "https://child.test/old",
          navUrlAuthoritative: true,
          navParentAuthoritative: false,
          phase: "response_time",
          isProtectedUrl,
          isPlaceholderUrl,
        }),
      ).toBe(true);
    });

    it("detects parent mismatch and data: policy contradiction while skipping about:blank placeholders", () => {
      expect(
        hasChildProbeContradiction({
          probe: { ...baseProbe, parentFrameId: "p-other" },
          liveSessionUrl: "https://child.test/old",
          liveSessionAllowed: true,
          stagedParentId: "p1",
          liveParentId: "p1",
          stagedLoaderId: "L1",
          liveLoaderId: "L1",
          stagedUrl: "https://child.test/old",
          liveUrl: "https://child.test/old",
          navUrlAuthoritative: false,
          navParentAuthoritative: false,
          phase: "post_probe",
          isProtectedUrl,
          isPlaceholderUrl,
        }),
      ).toBe(true);

      expect(
        hasChildProbeContradiction({
          probe: { ...baseProbe, outcome: "policy_blocked", url: "data:text/html,secret", allowed: false },
          liveSessionUrl: "https://child.test/old",
          liveSessionAllowed: true,
          stagedParentId: "p1",
          liveParentId: "p1",
          stagedLoaderId: "L1",
          liveLoaderId: "L1",
          stagedUrl: "https://child.test/old",
          liveUrl: "https://child.test/old",
          navUrlAuthoritative: false,
          navParentAuthoritative: false,
          phase: "post_probe",
          isProtectedUrl,
          isPlaceholderUrl,
        }),
      ).toBe(true);

      expect(
        hasChildProbeContradiction({
          probe: { ...baseProbe, outcome: "policy_blocked", url: "about:blank", allowed: false },
          liveSessionUrl: "https://child.test/old",
          liveSessionAllowed: true,
          stagedParentId: "p1",
          liveParentId: "p1",
          stagedLoaderId: "L1",
          liveLoaderId: "L1",
          stagedUrl: "https://child.test/old",
          liveUrl: "https://child.test/old",
          navUrlAuthoritative: false,
          navParentAuthoritative: false,
          phase: "post_probe",
          isProtectedUrl,
          isPlaceholderUrl,
        }),
      ).toBe(false);
    });

    it("flags command_failed and mismatched_root outcomes against allowed live metadata", () => {
      for (const outcome of ["command_failed", "mismatched_root"] as const) {
        expect(
          hasChildProbeContradiction({
            probe: { ...baseProbe, outcome, url: "about:blank", allowed: false },
            liveSessionUrl: "https://child.test/old",
            liveSessionAllowed: true,
            stagedParentId: "p1",
            liveParentId: "p1",
            stagedLoaderId: "L1",
            liveLoaderId: "L1",
            stagedUrl: "https://child.test/old",
            liveUrl: "https://child.test/old",
            navUrlAuthoritative: false,
            navParentAuthoritative: false,
            phase: "post_probe",
            isProtectedUrl,
            isPlaceholderUrl,
          }),
        ).toBe(true);
      }
    });

    it("preserves superseding blocked live session for policy and URL mismatches", () => {
      expect(
        hasChildProbeContradiction({
          probe: { ...baseProbe, outcome: "policy_blocked", url: "data:text/html,secret", allowed: false },
          liveSessionUrl: "https://blocked.test/",
          liveSessionAllowed: false,
          stagedParentId: "p1",
          liveParentId: "p1",
          stagedLoaderId: "L1",
          liveLoaderId: "L1",
          stagedUrl: "https://blocked.test/",
          liveUrl: "https://blocked.test/",
          navUrlAuthoritative: false,
          navParentAuthoritative: false,
          phase: "post_probe",
          isProtectedUrl,
          isPlaceholderUrl,
        }),
      ).toBe(false);

      expect(
        hasChildProbeContradiction({
          probe: { ...baseProbe, url: "https://child.test/new", allowed: true },
          liveSessionUrl: "https://blocked.test/",
          liveSessionAllowed: false,
          stagedParentId: "p1",
          liveParentId: "p1",
          stagedLoaderId: "L1",
          liveLoaderId: "L1",
          stagedUrl: "https://blocked.test/",
          liveUrl: "https://blocked.test/",
          navUrlAuthoritative: false,
          navParentAuthoritative: false,
          phase: "response_time",
          isProtectedUrl,
          isPlaceholderUrl,
        }),
      ).toBe(false);
    });

    it("applies response_time vs post_probe URL and loader rules including staged/live baseline split", () => {
      // Fragment-only difference is never a contradiction
      expect(
        hasChildProbeContradiction({
          probe: { ...baseProbe, url: "https://child.test/old#a" },
          liveSessionUrl: "https://child.test/old#b",
          liveSessionAllowed: true,
          stagedParentId: "p1",
          liveParentId: "p1",
          stagedLoaderId: "L1",
          liveLoaderId: "L1",
          stagedUrl: "https://child.test/old#b",
          liveUrl: "https://child.test/old#b",
          navUrlAuthoritative: false,
          navParentAuthoritative: false,
          phase: "post_probe",
          isProtectedUrl,
          isPlaceholderUrl,
        }),
      ).toBe(false);

      // /new + L2 vs /old + L1 contradicts in both phases
      for (const phase of ["response_time", "post_probe"] as const) {
        expect(
          hasChildProbeContradiction({
            probe: { ...baseProbe, url: "https://child.test/new", loaderId: "L2" },
            liveSessionUrl: "https://child.test/old",
            liveSessionAllowed: true,
            stagedParentId: "p1",
            liveParentId: "p1",
            stagedLoaderId: "L1",
            liveLoaderId: "L1",
            stagedUrl: "https://child.test/old",
            liveUrl: "https://child.test/old",
            navUrlAuthoritative: false,
            navParentAuthoritative: false,
            phase,
            isProtectedUrl,
            isPlaceholderUrl,
          }),
        ).toBe(true);
      }

      // Staged === probe === L2 while live === L1 contradicts in response_time
      expect(
        hasChildProbeContradiction({
          probe: { ...baseProbe, url: "https://child.test/new", loaderId: "L2" },
          liveSessionUrl: "https://child.test/new",
          liveSessionAllowed: true,
          stagedParentId: "p1",
          liveParentId: "p1",
          stagedLoaderId: "L2",
          liveLoaderId: "L1",
          stagedUrl: "https://child.test/new",
          liveUrl: "https://child.test/new",
          navUrlAuthoritative: false,
          navParentAuthoritative: false,
          phase: "response_time",
          isProtectedUrl,
          isPlaceholderUrl,
        }),
      ).toBe(true);

      // Same loader L1 with /new vs /old is tolerated in response_time (SPA), caught in post_probe
      expect(
        hasChildProbeContradiction({
          probe: { ...baseProbe, url: "https://child.test/new", loaderId: "L1" },
          liveSessionUrl: "https://child.test/old",
          liveSessionAllowed: true,
          stagedParentId: "p1",
          liveParentId: "p1",
          stagedLoaderId: "L1",
          liveLoaderId: "L1",
          stagedUrl: "https://child.test/old",
          liveUrl: "https://child.test/old",
          navUrlAuthoritative: false,
          navParentAuthoritative: false,
          phase: "response_time",
          isProtectedUrl,
          isPlaceholderUrl,
        }),
      ).toBe(false);

      // Same loader L1 with /new vs /old (outcome: "ok") is tolerated in both response_time and post_probe (SPA pushState)
      expect(
        hasChildProbeContradiction({
          probe: { ...baseProbe, outcome: "ok", url: "https://child.test/new", loaderId: "L1" },
          liveSessionUrl: "https://child.test/old",
          liveSessionAllowed: true,
          stagedParentId: "p1",
          liveParentId: "p1",
          stagedLoaderId: "L1",
          liveLoaderId: "L1",
          stagedUrl: "https://child.test/old",
          liveUrl: "https://child.test/old",
          navUrlAuthoritative: false,
          navParentAuthoritative: false,
          phase: "post_probe",
          isProtectedUrl,
          isPlaceholderUrl,
        }),
      ).toBe(false);

      // Missing loader on either side compares stripped URL in response_time as well
      expect(
        hasChildProbeContradiction({
          probe: { ...baseProbe, url: "https://child.test/new", loaderId: undefined },
          liveSessionUrl: "https://child.test/old",
          liveSessionAllowed: true,
          stagedParentId: "p1",
          liveParentId: "p1",
          stagedLoaderId: "L1",
          liveLoaderId: "L1",
          stagedUrl: "https://child.test/old",
          liveUrl: "https://child.test/old",
          navUrlAuthoritative: false,
          navParentAuthoritative: false,
          phase: "response_time",
          isProtectedUrl,
          isPlaceholderUrl,
        }),
      ).toBe(true);
    });
  });

  describe("validateChildSubtreeIds", () => {
    it("accepts a valid unique child subtree and rejects mismatched, root-colliding, missing, or duplicate IDs", () => {
      expect(
        validateChildSubtreeIds(
          {
            frame: { id: "c1" },
            childFrames: [
              { frame: { id: "c1-a" }, childFrames: [{ frame: { id: "c1-a-1" } }] },
              { frame: { id: "c1-b" } },
            ],
          },
          "c1",
          "root",
        ),
      ).toBe(true);

      // Mismatched root ID
      expect(validateChildSubtreeIds({ frame: { id: "other" } }, "c1", "root")).toBe(false);
      // Descendant matching tab root frame ID
      expect(
        validateChildSubtreeIds(
          { frame: { id: "c1" }, childFrames: [{ frame: { id: "root" } }] },
          "c1",
          "root",
        ),
      ).toBe(false);
      // Duplicate descendant ID
      expect(
        validateChildSubtreeIds(
          { frame: { id: "c1" }, childFrames: [{ frame: { id: "dup" } }, { frame: { id: "dup" } }] },
          "c1",
          "root",
        ),
      ).toBe(false);
      // Missing/empty descendant ID
      expect(
        validateChildSubtreeIds(
          { frame: { id: "c1" }, childFrames: [{ frame: { id: "" } }] },
          "c1",
          "root",
        ),
      ).toBe(false);
    });
  });

  describe("resolveNavAuthority", () => {
    it("separates URL and parent authority and detects metadata-superseded nav events", () => {
      const noRem = new Map<string, number>();

      // Page.frameNavigated(data:) followed by Target.targetInfoChanged(/old)
      expect(
        resolveNavAuthority(
          { seq: 2, sessionIncarnation: 1, url: "data:text/html,secret", hasExplicitParent: false },
          { seq: 3, sessionIncarnation: 1 },
          undefined,
          "oopif",
          1,
          0,
          "https://child.test/old",
          noRem,
          noRem,
        ),
      ).toEqual({ anyNavOccurred: true, urlAuthoritative: false, parentAuthoritative: false });

      // Unparented matching Page.frameNavigated grants URL authority but not parent authority
      expect(
        resolveNavAuthority(
          { seq: 2, sessionIncarnation: 1, url: "https://child.test/new", hasExplicitParent: false },
          { seq: 1, sessionIncarnation: 1 },
          undefined,
          "oopif",
          1,
          0,
          "https://child.test/new#frag",
          noRem,
          noRem,
        ),
      ).toEqual({ anyNavOccurred: true, urlAuthoritative: true, parentAuthoritative: false });

      // Explicit parent grants parent authority too
      expect(
        resolveNavAuthority(
          { seq: 2, sessionIncarnation: 1, url: "https://child.test/new", hasExplicitParent: true },
          undefined,
          undefined,
          "oopif",
          1,
          0,
          "https://child.test/new",
          noRem,
          noRem,
        ),
      ).toEqual({ anyNavOccurred: true, urlAuthoritative: true, parentAuthoritative: true });
    });
  });

  describe("reconcileStagedFrames completedChildProbeByFrame checks", () => {
    it("Step 5 returns protectedConflict when completed probe has data: url or /new+L2 contradicted by metadata-only /old", () => {
      for (const probe of [
        {
          outcome: "policy_blocked",
          sessionIncarnation: 1,
          parentFrameId: "root",
          url: "data:text/html,secret",
          allowed: false,
          hasProtectedUrl: false,
        },
        {
          outcome: "ok",
          sessionIncarnation: 1,
          parentFrameId: "root",
          url: "https://child.test/new",
          allowed: true,
          loaderId: "L2",
          hasProtectedUrl: false,
        },
      ] satisfies ChildProbeEvidence[]) {
        const s1 = makeSession({
          sessionId: "s1",
          sessionRootFrameId: "oopif",
          incarnation: 1,
          eventRevision: 1,
          url: "https://child.test/old",
          origin: "https://child.test",
          allowed: true,
        });
        const nextFramesById = new Map<string, StagedFrameEntry>([
          ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
          [
            "oopif",
            makeStaged({
              frameId: "oopif",
              parentFrameId: "root",
              parentFromTree: true,
              sessionId: "s1",
              sessionIncarnation: 1,
              url: probe.url,
              origin: probe.allowed ? "https://child.test" : "opaque",
              allowed: probe.allowed,
              ...(probe.loaderId !== undefined ? { loaderId: probe.loaderId } : {}),
            }),
          ],
        ]);
        const liveFramesById = new Map<string, FrameEntry>([
          ["root", makeFrame({ frameId: "root", parentFrameId: null })],
          [
            "oopif",
            makeFrame({
              frameId: "oopif",
              parentFrameId: "root",
              sessionId: "s1",
              sessionIncarnation: 1,
              url: "https://child.test/old",
              origin: "https://child.test",
              allowed: true,
              loaderId: "L1",
              provisional: true,
            }),
          ],
        ]);

        const res = reconcileStagedFrames({
          rootFrameId: "root",
          nextFramesById,
          liveFramesById,
          sessionsById: new Map([["s1", s1]]),
          startSessions: new Set([s1]),
          startEventRevBySession: new Map([[s1, 0]]),
          startLifecycleSeq: 0,
          lastSwapSeqByFrame: new Map(),
          lastAuthUrlEventByFrame: new Map([["oopif", { seq: 1, sessionIncarnation: 1 }]]),
          lastAuthRemovalSeqByFrame: new Map(),
          lastDomRemovalSeqByFrame: new Map(),
          lastAuthParentEventByFrame: new Map(),
          lastAuthNavEventByFrame: new Map(),
          completedChildProbeByFrame: new Map([["oopif", probe]]),
          isProtectedUrl,
          isPlaceholderUrl,
        });

        expect(res).toEqual({ protectedConflict: true, conflictReason: "probe_contradiction" });
      }
    });

    it("Step 6 returns protectedConflict (skipping Step 5) when completed probe has data: url or /new+L2 contradicted by metadata-only /old", () => {
      for (const probe of [
        {
          outcome: "policy_blocked",
          sessionIncarnation: 1,
          parentFrameId: "root",
          url: "data:text/html,secret",
          allowed: false,
          hasProtectedUrl: false,
        },
        {
          outcome: "ok",
          sessionIncarnation: 1,
          parentFrameId: "root",
          url: "https://child.test/new",
          allowed: true,
          loaderId: "L2",
          hasProtectedUrl: false,
        },
      ] satisfies ChildProbeEvidence[]) {
        const s1 = makeSession({
          sessionId: "s1",
          sessionRootFrameId: "oopif",
          incarnation: 1,
          eventRevision: 0,
          url: "https://child.test/old",
          origin: "https://child.test",
          allowed: true,
        });
        // Stage "oopif" AND keep session.eventRevision === startEventRevBySession so Step 5 skips it
        // and Step 6 genuinely catches the contradiction.
        const nextFramesById = new Map<string, StagedFrameEntry>([
          ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
          [
            "oopif",
            makeStaged({
              frameId: "oopif",
              parentFrameId: "root",
              parentFromTree: true,
              sessionId: "s1",
              sessionIncarnation: 1,
              url: probe.url,
              origin: probe.allowed ? "https://child.test" : "opaque",
              allowed: probe.allowed,
              ...(probe.loaderId !== undefined ? { loaderId: probe.loaderId } : {}),
            }),
          ],
        ]);
        const liveFramesById = new Map<string, FrameEntry>([
          ["root", makeFrame({ frameId: "root", parentFrameId: null })],
          [
            "oopif",
            makeFrame({
              frameId: "oopif",
              parentFrameId: "root",
              sessionId: "s1",
              sessionIncarnation: 1,
              url: "https://child.test/old",
              origin: "https://child.test",
              allowed: true,
              loaderId: "L1",
              provisional: true,
            }),
          ],
        ]);

        const res = reconcileStagedFrames({
          rootFrameId: "root",
          nextFramesById,
          liveFramesById,
          sessionsById: new Map([["s1", s1]]),
          startSessions: new Set([s1]),
          startEventRevBySession: new Map([[s1, 0]]),
          startLifecycleSeq: 0,
          lastSwapSeqByFrame: new Map(),
          lastAuthUrlEventByFrame: new Map([["oopif", { seq: 1, sessionIncarnation: 1 }]]),
          lastAuthRemovalSeqByFrame: new Map(),
          lastDomRemovalSeqByFrame: new Map(),
          lastAuthParentEventByFrame: new Map(),
          lastAuthNavEventByFrame: new Map(),
          completedChildProbeByFrame: new Map([["oopif", probe]]),
          isProtectedUrl,
          isPlaceholderUrl,
        });

        expect(res).toEqual({ protectedConflict: true, conflictReason: "probe_contradiction" });
      }
    });
  });

  describe("computeFrameCommitDiff reconfirmation ref retention", () => {
    it("retains refs on provisional (no loader, confirmedIdentity L1) -> confirmed L1 (/route-b) after confirmed L1 (/route-a)", () => {
      const confirmedA = stampConfirmedIdentity(
        undefined,
        makeFrame({
          frameId: "oopif",
          parentFrameId: "root",
          sessionId: "s1",
          sessionIncarnation: 1,
          url: "https://app.test/route-a",
          origin: "https://app.test",
          allowed: true,
          loaderId: "L1",
          provisional: false,
        }),
      );
      const provisionalMidRouteA: FrameEntry = stampConfirmedIdentity(confirmedA, {
        frameId: "oopif",
        parentFrameId: "root",
        sessionId: "s1",
        sessionIncarnation: 1,
        url: "https://app.test/route-a",
        origin: "https://app.test",
        allowed: true,
        provisional: true,
      });
      const provisionalMidRouteB: FrameEntry = stampConfirmedIdentity(confirmedA, {
        frameId: "oopif",
        parentFrameId: "root",
        sessionId: "s1",
        sessionIncarnation: 1,
        url: "https://app.test/route-b",
        origin: "https://app.test",
        allowed: true,
        provisional: true,
      });
      expect(provisionalMidRouteA.loaderId).toBeUndefined();
      expect(provisionalMidRouteA.confirmedIdentity).toEqual(confirmedA.confirmedIdentity);
      expect(provisionalMidRouteB.loaderId).toBeUndefined();
      expect(provisionalMidRouteB.confirmedIdentity).toEqual(confirmedA.confirmedIdentity);

      const confirmedB = stampConfirmedIdentity(
        provisionalMidRouteB,
        makeFrame({
          frameId: "oopif",
          parentFrameId: "root",
          sessionId: "s1",
          sessionIncarnation: 1,
          url: "https://app.test/route-b",
          origin: "https://app.test",
          allowed: true,
          loaderId: "L1",
          provisional: false,
        }),
      );

      // Direct confirmed -> provisional commit with dropped loaderId still retires refs
      // (Target.targetInfoChanged writes provisional state directly without computeFrameCommitDiff).
      const diff1 = computeFrameCommitDiff(
        new Map([["oopif", confirmedA]]),
        new Map([["oopif", provisionalMidRouteB]]),
        isPlaceholderUrl,
      );
      expect(diff1.changedFrameIds).toEqual(new Set(["oopif"]));
      expect(diff1.invalidatedRefFrameIds).toEqual(new Set(["oopif"]));

      // Reconfirmation from provisional (/route-a, no loader, confirmedIdentity L1) to confirmed L1 (/route-b)
      // hits isMaterialFrameChange and retains refs via reconfirmedMatchingIdentity.
      const diff2a = computeFrameCommitDiff(
        new Map([["oopif", provisionalMidRouteA]]),
        new Map([["oopif", confirmedB]]),
        isPlaceholderUrl,
      );
      expect(diff2a.changedFrameIds).toEqual(new Set(["oopif"]));
      expect(diff2a.invalidatedRefFrameIds).toEqual(new Set());

      // Reconfirmation from provisional (/route-b, no loader, confirmedIdentity L1) to confirmed L1 (/route-b)
      // is non-material and retains refs.
      const diff2b = computeFrameCommitDiff(
        new Map([["oopif", provisionalMidRouteB]]),
        new Map([["oopif", confirmedB]]),
        isPlaceholderUrl,
      );
      expect(diff2b.changedFrameIds).toEqual(new Set());
      expect(diff2b.invalidatedRefFrameIds).toEqual(new Set());
      expect(diff2b.anyTopologyOrContentChange).toBe(true);
    });
  });

  describe("Round 17 pure reconciler checks", () => {
    it("detects hasProtectedEvidence-only changes in computeFrameCommitDiff and isStagedEquivalentToLive", () => {
      const s1 = makeSession({
        sessionId: "s1",
        sessionRootFrameId: "oopif",
        incarnation: 1,
        eventRevision: 0,
        url: "about:blank",
        origin: "opaque",
        allowed: false,
        blockedCode: "PROTECTED_ORIGIN",
      });
      const base = makeFrame({
        frameId: "oopif",
        parentFrameId: "root",
        sessionId: "s1",
        sessionIncarnation: 1,
        url: "about:blank",
        origin: "opaque",
        allowed: false,
        blockedCode: "PROTECTED_ORIGIN",
        provisional: true,
      });
      const withEvidence: FrameEntry = { ...base, hasProtectedEvidence: true };

      const diff = computeFrameCommitDiff(
        new Map([["oopif", base]]),
        new Map([["oopif", withEvidence]]),
        isPlaceholderUrl,
      );
      expect(diff.anyTopologyOrContentChange).toBe(true);

      const stagedSessions = new Map<ReconcileSessionSnapshot, StagedSessionFields>([
        [
          s1,
          {
            url: s1.url,
            origin: s1.origin,
            allowed: s1.allowed,
            blockedCode: s1.blockedCode,
            frameId: s1.frameId!,
          },
        ],
      ]);
      expect(
        isStagedEquivalentToLive(
          new Map([["oopif", base]]),
          new Map([["s1", s1]]),
          new Map([["oopif", withEvidence]]),
          stagedSessions,
          new Map([[s1, 0]]),
        ),
      ).toBe(false);
    });

    it("Step 7 preserves hasProtectedEvidence when live frame carries protected evidence", () => {
      const s1 = makeSession({
        sessionId: "s1",
        sessionRootFrameId: "oopif",
        incarnation: 1,
        eventRevision: 0,
        url: "about:blank",
        origin: "opaque",
        allowed: false,
        blockedCode: "PROTECTED_ORIGIN",
      });
      const nextFramesById = new Map<string, StagedFrameEntry>([
        ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
        [
          "oopif",
          makeStaged({
            frameId: "oopif",
            parentFrameId: "root",
            parentFromTree: true,
            sessionId: "s1",
            sessionIncarnation: 1,
            url: "about:blank",
            origin: "opaque",
            allowed: false,
            blockedCode: "PROTECTED_ORIGIN",
          }),
        ],
      ]);
      const liveFramesById = new Map<string, FrameEntry>([
        ["root", makeFrame({ frameId: "root", parentFrameId: null })],
        [
          "oopif",
          makeFrame({
            frameId: "oopif",
            parentFrameId: "root",
            sessionId: "s1",
            sessionIncarnation: 1,
            url: "about:blank",
            origin: "opaque",
            allowed: false,
            blockedCode: "PROTECTED_ORIGIN",
            hasProtectedEvidence: true,
          }),
        ],
      ]);

      const res = reconcileStagedFrames({
        rootFrameId: "root",
        nextFramesById,
        liveFramesById,
        sessionsById: new Map([["s1", s1]]),
        startSessions: new Set([s1]),
        startEventRevBySession: new Map([[s1, 0]]),
        startLifecycleSeq: 0,
        lastSwapSeqByFrame: new Map([["oopif", 2]]),
        lastAuthUrlEventByFrame: new Map(),
        lastAuthRemovalSeqByFrame: new Map(),
        lastDomRemovalSeqByFrame: new Map(),
        lastAuthParentEventByFrame: new Map(),
        lastAuthNavEventByFrame: new Map(),
        isProtectedUrl,
        isPlaceholderUrl,
      });

      expect(res.protectedConflict).toBe(false);
      expect(nextFramesById.get("oopif")?.hasProtectedEvidence).toBe(true);
      expect(nextFramesById.get("oopif")?.allowed).toBe(false);
    });

    it("validateChildSubtreeIds rejects cross-tree unrelated staged descendant while allowing nested OOPIF stubs", () => {
      const existingFrames = new Map<string, StagedFrameEntry>([
        ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
        ["sib", makeStaged({ frameId: "sib", parentFrameId: "root", parentFromTree: true })],
        ["dId", makeStaged({ frameId: "dId", parentFrameId: "sib", parentFromTree: true })],
        ["P", makeStaged({ frameId: "P", parentFrameId: "root", parentFromTree: true })],
        ["C", makeStaged({ frameId: "C", parentFrameId: "P", parentFromTree: true })],
      ]);

      expect(
        validateChildSubtreeIds(
          { frame: { id: "P" }, childFrames: [{ frame: { id: "dId" } }] },
          "P",
          "root",
          existingFrames,
        ),
      ).toBe(false);

      expect(
        validateChildSubtreeIds(
          { frame: { id: "P" }, childFrames: [{ frame: { id: "C" } }] },
          "P",
          "root",
          existingFrames,
        ),
      ).toBe(true);
    });

    it("reconcileStagedFrames catches protected AuthNavEventRecord and hasProtectedEvidence without completedChildProbeByFrame", () => {
      // Case A: protected AuthNavEventRecord followed by metadata repeating allowed /old
      {
        const s1 = makeSession({
          sessionId: "s1",
          sessionRootFrameId: "oopif",
          incarnation: 1,
          eventRevision: 1,
          url: "https://child.test/old",
          origin: "https://child.test",
          allowed: true,
        });
        const nextFramesById = new Map<string, StagedFrameEntry>([
          ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
          [
            "oopif",
            makeStaged({
              frameId: "oopif",
              parentFrameId: "root",
              parentFromTree: true,
              sessionId: "s1",
              sessionIncarnation: 1,
              url: "https://child.test/old",
              origin: "https://child.test",
              allowed: true,
            }),
          ],
        ]);
        const liveFramesById = new Map<string, FrameEntry>([
          ["root", makeFrame({ frameId: "root", parentFrameId: null })],
          [
            "oopif",
            makeFrame({
              frameId: "oopif",
              parentFrameId: "root",
              sessionId: "s1",
              sessionIncarnation: 1,
              url: "https://child.test/old",
              origin: "https://child.test",
              allowed: true,
            }),
          ],
        ]);
        const res = reconcileStagedFrames({
          rootFrameId: "root",
          nextFramesById,
          liveFramesById,
          sessionsById: new Map([["s1", s1]]),
          startSessions: new Set([s1]),
          startEventRevBySession: new Map([[s1, 0]]),
          startLifecycleSeq: 0,
          lastSwapSeqByFrame: new Map(),
          lastAuthUrlEventByFrame: new Map([["oopif", { seq: 3, sessionIncarnation: 1 }]]),
          lastAuthRemovalSeqByFrame: new Map(),
          lastDomRemovalSeqByFrame: new Map(),
          lastAuthParentEventByFrame: new Map(),
          lastAuthNavEventByFrame: new Map([
            ["oopif", { seq: 2, sessionIncarnation: 1, url: "chrome-extension://own/secret.html" }],
          ]),
          isProtectedUrl,
          isPlaceholderUrl,
        });
        expect(res).toEqual({ protectedConflict: true, conflictReason: "protected" });
      }

      // Case B: liveFrame.hasProtectedEvidence === true on same incarnation vs allowed metadata
      {
        const s1 = makeSession({
          sessionId: "s1",
          sessionRootFrameId: "oopif",
          incarnation: 1,
          eventRevision: 0,
          url: "https://child.test/old",
          origin: "https://child.test",
          allowed: true,
        });
        const nextFramesById = new Map<string, StagedFrameEntry>([
          ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
          [
            "oopif",
            makeStaged({
              frameId: "oopif",
              parentFrameId: "root",
              parentFromTree: true,
              sessionId: "s1",
              sessionIncarnation: 1,
              url: "https://child.test/old",
              origin: "https://child.test",
              allowed: true,
            }),
          ],
        ]);
        const liveFramesById = new Map<string, FrameEntry>([
          ["root", makeFrame({ frameId: "root", parentFrameId: null })],
          [
            "oopif",
            makeFrame({
              frameId: "oopif",
              parentFrameId: "root",
              sessionId: "s1",
              sessionIncarnation: 1,
              url: "https://child.test/old",
              origin: "https://child.test",
              allowed: true,
              hasProtectedEvidence: true,
            }),
          ],
        ]);
        const res = reconcileStagedFrames({
          rootFrameId: "root",
          nextFramesById,
          liveFramesById,
          sessionsById: new Map([["s1", s1]]),
          startSessions: new Set([s1]),
          startEventRevBySession: new Map([[s1, 0]]),
          startLifecycleSeq: 0,
          lastSwapSeqByFrame: new Map(),
          lastAuthUrlEventByFrame: new Map([["oopif", { seq: 1, sessionIncarnation: 1 }]]),
          lastAuthRemovalSeqByFrame: new Map(),
          lastDomRemovalSeqByFrame: new Map(),
          lastAuthParentEventByFrame: new Map(),
          lastAuthNavEventByFrame: new Map(),
          isProtectedUrl,
          isPlaceholderUrl,
        });
        expect(res).toEqual({ protectedConflict: true, conflictReason: "protected" });
      }
    });

    it("normalizeChildProbeEvidence normalizes ok, policy_blocked, mismatched_root, and command_failed outcomes", () => {
      expect(
        normalizeChildProbeEvidence({
          sessionIncarnation: 2,
          preliminaryUrl: "https://child.test/pre",
          preliminaryHasProtectedUrl: false,
          subtreeValid: true,
          returnedFrame: { id: "c1", parentId: "root", loaderId: "L2" },
          returnedUrl: "https://child.test/ok",
          returnedAllowed: true,
          treeHasProtectedUrl: false,
        }),
      ).toEqual({
        outcome: "ok",
        sessionIncarnation: 2,
        parentFrameId: "root",
        url: "https://child.test/ok",
        allowed: true,
        loaderId: "L2",
        hasProtectedUrl: false,
      });

      expect(
        normalizeChildProbeEvidence({
          sessionIncarnation: 2,
          preliminaryUrl: "https://child.test/pre",
          preliminaryHasProtectedUrl: false,
          subtreeValid: true,
          returnedFrame: { id: "c1", parentId: "root" },
          returnedUrl: "data:text/html,blocked",
          returnedAllowed: false,
          treeHasProtectedUrl: false,
        }),
      ).toEqual({
        outcome: "policy_blocked",
        sessionIncarnation: 2,
        parentFrameId: "root",
        url: "data:text/html,blocked",
        allowed: false,
        hasProtectedUrl: false,
      });

      expect(
        normalizeChildProbeEvidence({
          sessionIncarnation: 2,
          preliminaryUrl: "https://child.test/pre",
          preliminaryHasProtectedUrl: false,
          subtreeValid: false,
          returnedFrame: { id: "root" },
          returnedUrl: "chrome-extension://own/a.html",
          returnedAllowed: false,
          treeHasProtectedUrl: true,
        }),
      ).toEqual({
        outcome: "mismatched_root",
        sessionIncarnation: 2,
        parentFrameId: null,
        url: "https://child.test/pre",
        allowed: false,
        hasProtectedUrl: true,
      });

      expect(
        normalizeChildProbeEvidence({
          sessionIncarnation: 2,
          preliminaryUrl: "https://child.test/pre",
          preliminaryHasProtectedUrl: false,
          subtreeValid: false,
          returnedFrame: undefined,
          returnedUrl: "",
          returnedAllowed: false,
          treeHasProtectedUrl: false,
          overrideOutcome: "command_failed",
        }),
      ).toEqual({
        outcome: "command_failed",
        sessionIncarnation: 2,
        parentFrameId: null,
        url: "https://child.test/pre",
        allowed: false,
        hasProtectedUrl: false,
      });
    });
  });

  describe("Round 18 pure reconciler checks", () => {
    it("validateChildSubtreeIds accepts child-first incoming intermediate chain, rejects structural parentId mismatch, and tolerates incomplete intermediate chain", () => {
      // Child-first root -> P -> X -> C where X is in incoming tree and C is already staged under X
      const childFirstExisting = new Map<string, StagedFrameEntry>([
        ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
        ["P", makeStaged({ frameId: "P", parentFrameId: "root", parentFromTree: true })],
        ["C", makeStaged({ frameId: "C", parentFrameId: "X", parentFromTree: true })],
      ]);
      expect(
        validateChildSubtreeIds(
          {
            frame: { id: "P" },
            childFrames: [
              { frame: { id: "X", parentId: "P" }, childFrames: [{ frame: { id: "C", parentId: "X" } }] },
            ],
          },
          "P",
          "root",
          childFirstExisting,
        ),
      ).toBe(true);

      // Structural parentId mismatch on descendant rejects
      expect(
        validateChildSubtreeIds(
          {
            frame: { id: "P" },
            childFrames: [{ frame: { id: "X", parentId: "wrong-parent" } }],
          },
          "P",
          "root",
          childFirstExisting,
        ),
      ).toBe(false);

      // Incomplete intermediate chain (not reaching tab root or null) is not falsely rejected
      expect(
        validateChildSubtreeIds(
          {
            frame: { id: "P" },
            childFrames: [{ frame: { id: "C" } }],
          },
          "P",
          "root",
          childFirstExisting,
        ),
      ).toBe(true);
    });

    it("validateChildSubtreeIds rejects child-tree root self-cycle and root-descendant cycle", () => {
      // Self-cycle: root parentId === root id
      expect(
        validateChildSubtreeIds(
          { frame: { id: "P", parentId: "P" } },
          "P",
          "root",
        ),
      ).toBe(false);

      // Direct child cycle: root parentId === direct child id
      expect(
        validateChildSubtreeIds(
          {
            frame: { id: "P", parentId: "C1" },
            childFrames: [{ frame: { id: "C1", parentId: "P" } }],
          },
          "P",
          "root",
        ),
      ).toBe(false);

      // Deeper descendant cycle: root parentId === grandchild id
      expect(
        validateChildSubtreeIds(
          {
            frame: { id: "P", parentId: "G1" },
            childFrames: [
              {
                frame: { id: "C1", parentId: "P" },
                childFrames: [{ frame: { id: "G1", parentId: "C1" } }],
              },
            ],
          },
          "P",
          "root",
        ),
      ).toBe(false);

      // Valid external parentId (tab root or intermediate ancestor) stays allowed
      expect(
        validateChildSubtreeIds(
          {
            frame: { id: "P", parentId: "root" },
            childFrames: [{ frame: { id: "C1", parentId: "P" } }],
          },
          "P",
          "root",
        ),
      ).toBe(true);
      expect(
        validateChildSubtreeIds(
          {
            frame: { id: "P", parentId: "outer-parent" },
            childFrames: [{ frame: { id: "C1", parentId: "P" } }],
          },
          "P",
          "root",
        ),
      ).toBe(true);
    });

    it("hasChildProbeContradiction allows post_probe same-loader SPA pushState while rejecting L2 vs L1", () => {
      const baseInput = {
        liveSessionUrl: "https://child.test/route-a",
        liveSessionAllowed: true,
        stagedParentId: "root",
        liveParentId: "root",
        stagedLoaderId: "L1",
        liveLoaderId: "L1",
        stagedUrl: "https://child.test/route-a",
        liveUrl: "https://child.test/route-a",
        navUrlAuthoritative: false,
        navParentAuthoritative: false,
        phase: "post_probe" as const,
        isProtectedUrl,
        isPlaceholderUrl,
      };
      expect(
        hasChildProbeContradiction({
          ...baseInput,
          probe: {
            outcome: "ok",
            sessionIncarnation: 1,
            parentFrameId: "root",
            url: "https://child.test/route-b",
            allowed: true,
            loaderId: "L1",
            hasProtectedUrl: false,
          },
        }),
      ).toBe(false);

      expect(
        hasChildProbeContradiction({
          ...baseInput,
          probe: {
            outcome: "ok",
            sessionIncarnation: 1,
            parentFrameId: "root",
            url: "https://child.test/route-b",
            allowed: true,
            loaderId: "L2",
            hasProtectedUrl: false,
          },
        }),
      ).toBe(true);
    });

    it("isStagedEquivalentToLive detects session.hasProtectedEvidence differences", () => {
      const s1 = makeSession({
        sessionId: "s1",
        sessionRootFrameId: "oopif",
        incarnation: 1,
        eventRevision: 0,
        url: "about:blank",
        origin: "opaque",
        allowed: false,
        blockedCode: "PROTECTED_ORIGIN",
        hasProtectedEvidence: false,
      });
      const frame = makeFrame({
        frameId: "oopif",
        parentFrameId: "root",
        sessionId: "s1",
        sessionIncarnation: 1,
        url: "about:blank",
        origin: "opaque",
        allowed: false,
        blockedCode: "PROTECTED_ORIGIN",
      });
      const stagedWithEvidence = new Map<ReconcileSessionSnapshot, StagedSessionFields>([
        [
          s1,
          {
            url: s1.url,
            origin: s1.origin,
            allowed: s1.allowed,
            blockedCode: s1.blockedCode,
            frameId: s1.frameId!,
            hasProtectedEvidence: true,
          },
        ],
      ]);
      expect(
        isStagedEquivalentToLive(
          new Map([["oopif", frame]]),
          new Map([["s1", s1]]),
          new Map([["oopif", { ...frame }]]),
          stagedWithEvidence,
          new Map([[s1, 0]]),
        ),
      ).toBe(false);

      const stagedMatching = new Map<ReconcileSessionSnapshot, StagedSessionFields>([
        [
          s1,
          {
            url: s1.url,
            origin: s1.origin,
            allowed: s1.allowed,
            blockedCode: s1.blockedCode,
            frameId: s1.frameId!,
            hasProtectedEvidence: false,
          },
        ],
      ]);
      expect(
        isStagedEquivalentToLive(
          new Map([["oopif", frame]]),
          new Map([["s1", s1]]),
          new Map([["oopif", { ...frame }]]),
          stagedMatching,
          new Map([[s1, 0]]),
        ),
      ).toBe(true);
    });
  });

  describe("Slice B1 Phase 0B degradation & identityDegraded", () => {
    it("stampConfirmedIdentity never stamps confirmedIdentity when identityDegraded is true", () => {
      const prev = stampConfirmedIdentity(
        undefined,
        makeFrame({
          frameId: "f1",
          sessionId: "s1",
          sessionIncarnation: 1,
          url: "https://child.test/a",
          origin: "https://child.test",
          allowed: true,
          provisional: false,
          loaderId: "L1",
        }),
      );
      expect(prev.confirmedIdentity).toBeDefined();

      const degraded = stampConfirmedIdentity(prev, {
        ...prev,
        identityDegraded: true,
        degradedReason: "probe_contradiction",
      });
      expect(degraded.identityDegraded).toBe(true);
      expect(degraded.degradedReason).toBe("probe_contradiction");
      expect(degraded.confirmedIdentity).toBeUndefined();
    });

    it("isMaterialFrameChange and computeFrameCommitDiff treat identityDegraded transitions as material and non-equivalent", () => {
      const clean = makeFrame({
        frameId: "f1",
        url: "https://child.test/a",
        origin: "https://child.test",
        allowed: true,
        provisional: false,
        loaderId: "L1",
      });
      const degraded: FrameEntry = {
        ...clean,
        identityDegraded: true,
        degradedReason: "probe_contradiction",
      };
      expect(isMaterialFrameChange(clean, degraded)).toBe(true);
      expect(isMaterialFrameChange(degraded, clean)).toBe(true);

      const diff = computeFrameCommitDiff(
        new Map([["f1", clean]]),
        new Map([["f1", degraded]]),
        isPlaceholderUrl,
      );
      expect(diff.changedFrameIds.has("f1")).toBe(true);
      expect(diff.invalidatedRefFrameIds.has("f1")).toBe(true);
      expect(diff.anyTopologyOrContentChange).toBe(true);

      expect(
        isStagedEquivalentToLive(
          new Map([["f1", clean]]),
          new Map(),
          new Map([["f1", degraded]]),
          new Map(),
          new Map(),
        ),
      ).toBe(false);
    });

    it("mixed-sibling reconciliation gives protected conflict strict precedence regardless of iteration order", () => {
      for (const order of [["non-prot-first"], ["prot-first"]] as const) {
        const sNonProt = makeSession({
          sessionId: "s-np",
          sessionRootFrameId: "f-np",
          incarnation: 1,
          eventRevision: 1,
          url: "https://child.test/old",
          origin: "https://child.test",
          allowed: true,
        });
        const sProt = makeSession({
          sessionId: "s-pr",
          sessionRootFrameId: "f-pr",
          incarnation: 1,
          eventRevision: 1,
          url: "https://child.test/old",
          origin: "https://child.test",
          allowed: true,
        });
        const sessions =
          order[0] === "non-prot-first"
            ? new Map([
                ["s-np", sNonProt],
                ["s-pr", sProt],
              ])
            : new Map([
                ["s-pr", sProt],
                ["s-np", sNonProt],
              ]);
        const nextFramesById = new Map<string, StagedFrameEntry>([
          ["root", makeStaged({ frameId: "root", parentFrameId: null, parentFromTree: true })],
          ["f-np", makeStaged({ frameId: "f-np", parentFrameId: "root", parentFromTree: true, sessionId: "s-np", sessionIncarnation: 1, url: "https://child.test/old", origin: "https://child.test", allowed: true })],
          ["f-pr", makeStaged({ frameId: "f-pr", parentFrameId: "root", parentFromTree: true, sessionId: "s-pr", sessionIncarnation: 1, url: "https://child.test/old", origin: "https://child.test", allowed: true })],
        ]);
        const liveFramesById = new Map<string, FrameEntry>([
          ["root", makeFrame({ frameId: "root", parentFrameId: null })],
          ["f-np", makeFrame({ frameId: "f-np", parentFrameId: "root", sessionId: "s-np", sessionIncarnation: 1, url: "https://child.test/old", allowed: true })],
          ["f-pr", makeFrame({ frameId: "f-pr", parentFrameId: "root", sessionId: "s-pr", sessionIncarnation: 1, url: "https://child.test/old", allowed: true })],
        ]);
        const degradedFramesOut = new Map<string, DegradedFrameRecord>();
        const res = reconcileStagedFrames({
          rootFrameId: "root",
          nextFramesById,
          liveFramesById,
          sessionsById: sessions,
          startSessions: new Set([sNonProt, sProt]),
          startEventRevBySession: new Map([
            [sNonProt, 0],
            [sProt, 0],
          ]),
          startLifecycleSeq: 0,
          lastSwapSeqByFrame: new Map(),
          lastAuthUrlEventByFrame: new Map([
            ["f-np", { seq: 1, sessionIncarnation: 1 }],
            ["f-pr", { seq: 1, sessionIncarnation: 1 }],
          ]),
          lastAuthRemovalSeqByFrame: new Map(),
          lastDomRemovalSeqByFrame: new Map(),
          lastAuthParentEventByFrame: new Map(),
          lastAuthNavEventByFrame: new Map(),
          completedChildProbeByFrame: new Map([
            [
              "f-np",
              {
                outcome: "policy_blocked",
                sessionIncarnation: 1,
                parentFrameId: "root",
                url: "data:text/html,oops",
                allowed: false,
                hasProtectedUrl: false,
              },
            ],
            [
              "f-pr",
              {
                outcome: "policy_blocked",
                sessionIncarnation: 1,
                parentFrameId: "root",
                url: "chrome-extension://own/secret.html",
                allowed: false,
                hasProtectedUrl: true,
              },
            ],
          ]),
          degradedFramesOut,
          isProtectedUrl,
          isPlaceholderUrl,
        });
        expect(res.protectedConflict).toBe(true);
        expect(res.conflictReason).toBe("protected");
      }
    });

    it("degradedFramesOut accumulates non-protected conflicts and applyDegradedFlagsToStagedFrames marks frame degraded", () => {
      const degraded = new Map<string, DegradedFrameRecord>();
      recordDegradedFrame(degraded, "f1", 1, "command_failed");
      recordDegradedFrame(degraded, "f1", 1, "probe_contradiction");
      expect(degraded.size).toBe(1);
      const next = new Map<string, StagedFrameEntry>([
        ["f1", makeStaged({ frameId: "f1", sessionId: "s1", sessionIncarnation: 1, allowed: true, parentFromTree: true })],
      ]);
      applyDegradedFlagsToStagedFrames(next, degraded);
      expect(next.get("f1")?.identityDegraded).toBe(true);
      expect(next.get("f1")?.degradedReason).toBe("command_failed");
    });
  });
});
