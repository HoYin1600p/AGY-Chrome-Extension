import { describe, expect, it, vi } from "vitest";
import type { Settings } from "../../shared/generated/protocol.js";
import { SETTINGS_STORAGE_KEY } from "../m4-constants.js";
import { PolicyError, type SessionStorageLike } from "../min-policy.js";
import {
  SettingsStore,
  createDefaultSettings,
  sanitizeSettingsForIpc,
} from "../settings-store.js";

function createMemoryStorage(initial: Record<string, unknown> = {}): {
  storage: SessionStorageLike;
  data: Map<string, unknown>;
  failNextSet: (err?: Error) => void;
} {
  const data = new Map<string, unknown>(Object.entries(initial));
  let nextErr: Error | null = null;
  const storage: SessionStorageLike = {
    async get(keys) {
      if (keys == null) {
        return Object.fromEntries(data.entries());
      }
      const list = Array.isArray(keys)
        ? keys
        : typeof keys === "string"
          ? [keys]
          : Object.keys(keys);
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (data.has(k)) {
          out[k] = structuredClone(data.get(k));
        }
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
    failNextSet: (err = new Error("storage quota exceeded")) => {
      nextErr = err;
    },
  };
}

describe("SettingsStore", () => {
  it("initializes with defaults matching crates/agy-protocol/src/settings.rs", async () => {
    const { storage } = createMemoryStorage();
    const store = new SettingsStore({ storage });
    await store.ensureInit();

    expect(store.get()).toEqual({
      profileLabel: null,
      autonomyMode: "confirm_sensitive",
      onboardingCompleted: false,
      domainRules: { allow: [], block: [] },
      showTakeoverHud: true,
      showCursorFeedback: true,
      screenshotDefaultFormat: "jpeg",
      screenshotMaxDimension: 1280,
      uploadAllowedRoots: [],
      captureResponseBodies: false,
    });
    expect(store.getPolicyRev()).toBe(1);
    expect(store.getAppliedSeq()).toBe(0);
  });

  it("persists under SETTINGS_STORAGE_KEY and restores across restart", async () => {
    const { storage, data } = createMemoryStorage();
    const storeA = new SettingsStore({ storage });
    await storeA.update({
      autonomyMode: "strict",
      uploadAllowedRoots: ["C:\\allowed"],
      captureResponseBodies: true,
      profileLabel: "Work",
      domainRules: { allow: ["example.com"], block: ["*.ads.example.com"] },
    });

    expect(data.has(SETTINGS_STORAGE_KEY)).toBe(true);
    expect(storeA.getPolicyRev()).toBe(2);
    expect(storeA.getAppliedSeq()).toBe(1);

    const storeB = new SettingsStore({ storage });
    await storeB.ensureInit();
    expect(storeB.get()).toEqual(storeA.get());
    expect(storeB.getPolicyRev()).toBe(2);
    expect(storeB.getAppliedSeq()).toBe(1);
  });

  it("bumps policyRev only on policy-relevant edits and notifies subscribers", async () => {
    const { storage } = createMemoryStorage();
    const store = new SettingsStore({ storage });
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    // Non-policy UI edits do NOT bump policyRev.
    await store.update({
      showTakeoverHud: false,
      showCursorFeedback: false,
      screenshotDefaultFormat: "png",
      screenshotMaxDimension: 800,
      onboardingCompleted: true,
      profileLabel: "Testing",
    });
    expect(store.getPolicyRev()).toBe(1);
    expect(store.getAppliedSeq()).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);

    // Each policy-relevant field bumps policyRev.
    await store.update({ autonomyMode: "autonomous" });
    expect(store.getPolicyRev()).toBe(2);
    await store.update({ domainRules: { allow: [], block: ["evil.example"] } });
    expect(store.getPolicyRev()).toBe(3);
    await store.update({ uploadAllowedRoots: ["/tmp/uploads"] });
    expect(store.getPolicyRev()).toBe(4);
    await store.update({ captureResponseBodies: true });
    expect(store.getPolicyRev()).toBe(5);

    // No-op policy write does NOT bump policyRev.
    await store.update({ autonomyMode: "autonomous" });
    expect(store.getPolicyRev()).toBe(5);

    unsubscribe();
    await store.update({ showTakeoverHud: true });
    expect(listener).toHaveBeenCalledTimes(6);
  });

  it("rejects unknown fields and invalid values without mutating state", async () => {
    const { storage } = createMemoryStorage();
    const store = new SettingsStore({ storage });
    await store.ensureInit();

    const invalidPatches: unknown[] = [
      { unknownKey: true },
      { autonomyMode: "yolo" },
      { screenshotDefaultFormat: "bmp" },
      { screenshotMaxDimension: 0 },
      { screenshotMaxDimension: 16385 },
      { screenshotMaxDimension: 1280.5 },
      { domainRules: { allow: [], block: [], extra: [] } },
      { domainRules: { allow: ["javascript://alert(1)"], block: [] } },
      { domainRules: { allow: ["*.com"], block: [] } },
      { domainRules: { allow: ["a.*.example.com"], block: [] } },
      { uploadAllowedRoots: [""] },
      { captureResponseBodies: "yes" },
    ];

    for (const patch of invalidPatches) {
      await expect(store.update(patch as Partial<Settings>)).rejects.toBeInstanceOf(PolicyError);
      try {
        await store.update(patch as Partial<Settings>);
      } catch (err) {
        expect((err as PolicyError).protocolError.code).toBe("INVALID_PARAMS");
        expect((err as PolicyError).protocolError.outcome).toBe("not_started");
      }
    }

    expect(store.get()).toEqual(createDefaultSettings());
    expect(store.getPolicyRev()).toBe(1);
    expect(store.getAppliedSeq()).toBe(0);
  });

  it("does not commit in-memory changes when storage.set fails", async () => {
    const { storage, failNextSet } = createMemoryStorage();
    const store = new SettingsStore({ storage });
    const listener = vi.fn();
    store.subscribe(listener);

    failNextSet(new Error("disk full"));
    await expect(store.update({ autonomyMode: "strict" })).rejects.toThrow("disk full");

    expect(store.get().autonomyMode).toBe("confirm_sensitive");
    expect(store.getPolicyRev()).toBe(1);
    expect(store.getAppliedSeq()).toBe(0);
    expect(listener).not.toHaveBeenCalled();
  });

  it("evaluates Layer 2 domain rules: block overrides allow, wildcards, origin+port, about:blank exempt", async () => {
    const { storage } = createMemoryStorage();
    const store = new SettingsStore({ storage });
    await store.update({
      domainRules: {
        allow: [
          "example.com",
          "*.allowed.test",
          "https://app.origin.test:8443",
        ],
        block: [
          "example.com",
          "*.secret.allowed.test",
          "https://app.origin.test:8443",
        ],
      },
    });

    // about:blank is always exempt even when allowlist is non-empty.
    expect(store.evaluateDomainRules(new URL("about:blank"))).toBeNull();

    // Block ALWAYS overrides allow (exact host).
    const blockedExact = store.evaluateDomainRules(new URL("https://example.com/page"));
    expect(blockedExact?.code).toBe("ACTION_DENIED_BY_POLICY");
    expect(blockedExact?.outcome).toBe("not_started");

    // Wildcard subdomain allowed, nested blocked wildcard overrides allow.
    expect(store.evaluateDomainRules(new URL("https://sub.allowed.test/ok"))).toBeNull();
    expect(
      store.evaluateDomainRules(new URL("https://a.secret.allowed.test/no"))?.code,
    ).toBe("ACTION_DENIED_BY_POLICY");

    // Suffix spoof and bare apex do NOT match `*.allowed.test`.
    expect(
      store.evaluateDomainRules(new URL("https://notallowed.test/"))?.code,
    ).toBe("ACTION_DENIED_BY_POLICY");
    expect(
      store.evaluateDomainRules(new URL("https://allowed.test/"))?.code,
    ).toBe("ACTION_DENIED_BY_POLICY");

    // Origin + port rule: block overrides allow.
    expect(
      store.evaluateDomainRules(new URL("https://app.origin.test:8443/"))?.code,
    ).toBe("ACTION_DENIED_BY_POLICY");
    // Different port or scheme is not in allowlist.
    expect(
      store.evaluateDomainRules(new URL("http://app.origin.test:8443/"))?.code,
    ).toBe("ACTION_DENIED_BY_POLICY");
    expect(
      store.evaluateDomainRules(new URL("https://other.test/"))?.code,
    ).toBe("ACTION_DENIED_BY_POLICY");
  });

  it("matches scheme://host default port vs explicit port accurately", async () => {
    const { storage } = createMemoryStorage();
    const store = new SettingsStore({ storage });
    await store.update({
      domainRules: {
        allow: ["https://portal.example.org"],
        block: [],
      },
    });

    expect(store.evaluateDomainRules(new URL("https://portal.example.org/a"))).toBeNull();
    expect(store.evaluateDomainRules(new URL("https://portal.example.org:443/a"))).toBeNull();
    expect(
      store.evaluateDomainRules(new URL("https://portal.example.org:8443/a"))?.code,
    ).toBe("ACTION_DENIED_BY_POLICY");
    expect(
      store.evaluateDomainRules(new URL("http://portal.example.org/a"))?.code,
    ).toBe("ACTION_DENIED_BY_POLICY");
  });

  it("falls back cleanly on corrupted storage payload", async () => {
    const { storage } = createMemoryStorage({
      [SETTINGS_STORAGE_KEY]: { settings: { autonomyMode: "invalid" }, policyRev: -5, appliedSeq: "bad" },
    });
    const store = new SettingsStore({ storage });
    await store.ensureInit();

    expect(store.get()).toEqual(createDefaultSettings());
    expect(store.getPolicyRev()).toBe(1);
    expect(store.getAppliedSeq()).toBe(0);
  });

  it("sanitizes uploadAllowedRoots for IPC without mutating original settings", () => {
    const settings = createDefaultSettings();
    settings.uploadAllowedRoots = ["C:\\Users\\demo\\docs", "/tmp/safe"];

    const sanitized = sanitizeSettingsForIpc(settings);
    expect(sanitized.uploadAllowedRoots).toEqual([]);
    expect(settings.uploadAllowedRoots).toEqual(["C:\\Users\\demo\\docs", "/tmp/safe"]);
    expect(sanitized).not.toBe(settings);
  });

  it("M4-R16: ensureInit recovers after transient storage.get failure and loads persisted settings", async () => {
    const { storage } = createMemoryStorage();
    const writer = new SettingsStore({ storage });
    await writer.update({
      autonomyMode: "strict",
      profileLabel: "Recovered",
      domainRules: { allow: ["example.com"], block: ["blocked.example.com"] },
      captureResponseBodies: true,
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

    const reader = new SettingsStore({ storage });
    await expect(reader.ensureInit()).rejects.toThrow("transient storage.get failure");

    // Second ensureInit retries and loads persisted settings cleanly.
    await reader.ensureInit();
    expect(reader.get()).toEqual(writer.get());
    expect(reader.getPolicyRev()).toBe(writer.getPolicyRev());
    expect(reader.getAppliedSeq()).toBe(writer.getAppliedSeq());
  });
});
