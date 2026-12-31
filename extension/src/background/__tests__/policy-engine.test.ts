import { describe, expect, it } from "vitest";
import type { CommandName } from "../../shared/generated/protocol.js";
import type { SessionStorageLike } from "../min-policy.js";
import {
  COMMAND_POLICY_CLASS,
  PolicyEngine,
  computeNormalizedParamsHash,
  isTextInsertingKey,
} from "../policy-engine.js";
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

const ALL_23_COMMANDS: CommandName[] = [
  "browser_status",
  "browser_tab_list",
  "browser_tab_open",
  "browser_tab_claim",
  "browser_tab_release",
  "browser_snapshot",
  "browser_read_text",
  "browser_screenshot",
  "browser_console",
  "browser_network",
  "browser_downloads",
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_press_key",
  "browser_fill_form",
  "browser_pointer",
  "browser_scroll",
  "browser_dialog",
  "browser_upload_files",
  "browser_eval",
  "browser_wait",
  "browser_request_human",
];

const ALWAYS_ALLOWED: CommandName[] = [
  "browser_status",
  "browser_tab_list",
  "browser_snapshot",
  "browser_read_text",
  "browser_screenshot",
  "browser_console",
  "browser_network",
  "browser_downloads",
  "browser_wait",
  "browser_tab_release",
  "browser_request_human",
];

async function makeEngine(ownExtensionId = "abcdefghijklmnopabcdefghijklmnop") {
  const settingsStore = new SettingsStore({ storage: createMemoryStorage() });
  await settingsStore.ensureInit();
  const engine = new PolicyEngine({ settingsStore, ownExtensionId });
  return { settingsStore, engine };
}

describe("PolicyEngine", () => {
  it("normalizes top-level includeSnapshot omitted/false/null to the same hash while binding true", async () => {
    const base = {
      tabId: 7,
      target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
      stagingIds: ["stg-1"],
      dispatchEvents: false,
    };
    const hOmitted = await computeNormalizedParamsHash("browser_upload_files", base);
    const hFalse = await computeNormalizedParamsHash("browser_upload_files", {
      ...base,
      includeSnapshot: false,
    });
    const hNull = await computeNormalizedParamsHash("browser_upload_files", {
      ...base,
      includeSnapshot: null,
    });
    const hTrue = await computeNormalizedParamsHash("browser_upload_files", {
      ...base,
      includeSnapshot: true,
    });

    expect(hFalse).toBe(hOmitted);
    expect(hNull).toBe(hOmitted);
    expect(hTrue).not.toBe(hOmitted);
  });

  it("classifies all 23 tools exhaustively and fails closed on unknown commands", async () => {
    const { engine } = await makeEngine();
    expect(Object.keys(COMMAND_POLICY_CLASS)).toHaveLength(23);
    for (const cmd of ALL_23_COMMANDS) {
      expect(typeof engine.classifyCommand(cmd)).toBe("string");
    }

    const unknown = engine.evaluateCommand({
      commandName: "browser_nonexistent" as CommandName,
      context: "normal_lane",
    });
    expect(unknown.outcome).toBe("deny");
    if (unknown.outcome === "deny") {
      expect(unknown.error.code).toBe("ACTION_DENIED_BY_POLICY");
    }
  });

  it("allows always-allowed commands across all autonomy modes unless blocked by Layer 1/2", async () => {
    const { settingsStore, engine } = await makeEngine();
    for (const mode of ["autonomous", "confirm_sensitive", "strict"] as const) {
      await settingsStore.update({ autonomyMode: mode });
      for (const commandName of ALWAYS_ALLOWED) {
        const res = engine.evaluateCommand({
          commandName,
          context: "normal_lane",
          url: "https://example.com/",
          closeTab: false,
        });
        expect(res.outcome).toBe("allow");
      }
    }

    // Layer 1 hard block cannot be overridden by domainRules.allow.
    await settingsStore.update({
      autonomyMode: "autonomous",
      domainRules: { allow: ["example.com"], block: [] },
    });
    const ownExt = engine.evaluateCommand({
      commandName: "browser_snapshot",
      context: "normal_lane",
      url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html",
    });
    expect(ownExt.outcome).toBe("deny");
    if (ownExt.outcome === "deny") {
      expect(ownExt.error.code).toBe("OWN_ORIGIN_BLOCKED");
    }

    // Layer 2 domain block applies even in autonomous mode.
    await settingsStore.update({
      domainRules: { allow: ["example.com"], block: ["example.com"] },
    });
    expect(engine.isDomainExplicitlyBlocked("https://example.com/foo")).toBe(true);
    const blocked = engine.evaluateCommand({
      commandName: "browser_navigate",
      context: "normal_lane",
      url: "https://example.com/foo",
    });
    expect(blocked.outcome).toBe("deny");
    if (blocked.outcome === "deny") {
      expect(blocked.error.code).toBe("ACTION_DENIED_BY_POLICY");
    }
  });

  it("enforces uploadAllowedRoots even in autonomous mode", async () => {
    const { settingsStore, engine } = await makeEngine();
    await settingsStore.update({ autonomyMode: "autonomous", uploadAllowedRoots: [] });

    const denied = engine.evaluateCommand({
      commandName: "browser_upload_files",
      context: "normal_lane",
      url: "https://example.com/",
    });
    expect(denied.outcome).toBe("deny");
    if (denied.outcome === "deny") {
      expect(denied.error.code).toBe("ACTION_DENIED_BY_POLICY");
    }

    await settingsStore.update({ uploadAllowedRoots: ["/allowed/uploads"] });
    const allowed = engine.evaluateCommand({
      commandName: "browser_upload_files",
      context: "normal_lane",
      url: "https://example.com/",
    });
    expect(allowed.outcome).toBe("allow");
  });

  it("gates confirm_sensitive accurately including text-inserting vs non-text keys", async () => {
    const { settingsStore, engine } = await makeEngine();
    await settingsStore.update({ uploadAllowedRoots: ["/allowed"] });

    expect(
      engine.evaluateCommand({ commandName: "browser_eval", context: "normal_lane" }).outcome,
    ).toBe("require_approval");
    expect(
      engine.evaluateCommand({ commandName: "browser_upload_files", context: "normal_lane" })
        .outcome,
    ).toBe("require_approval");
    expect(
      engine.evaluateCommand({ commandName: "browser_click", context: "normal_lane" }).outcome,
    ).toBe("allow");

    // Sensitive fields require approval for type / fill_form.
    expect(
      engine.evaluateCommand({
        commandName: "browser_type",
        context: "normal_lane",
        sensitive: false,
      }).outcome,
    ).toBe("allow");
    expect(
      engine.evaluateCommand({
        commandName: "browser_type",
        context: "normal_lane",
        sensitive: true,
      }).outcome,
    ).toBe("require_approval");
    expect(
      engine.evaluateCommand({
        commandName: "browser_fill_form",
        context: "normal_lane",
        sensitive: true,
      }).outcome,
    ).toBe("require_approval");

    // press_key text-inserting vs Enter/Tab/Escape/arrows/modifiers.
    expect(isTextInsertingKey("a")).toBe(true);
    expect(isTextInsertingKey("A", ["shift"])).toBe(true);
    expect(isTextInsertingKey("Space")).toBe(true);
    expect(isTextInsertingKey(" ")).toBe(true);
    expect(isTextInsertingKey("Enter")).toBe(false);
    expect(isTextInsertingKey("Tab")).toBe(false);
    expect(isTextInsertingKey("Escape")).toBe(false);
    expect(isTextInsertingKey("ArrowDown")).toBe(false);
    expect(isTextInsertingKey("Shift")).toBe(false);
    expect(isTextInsertingKey("Control")).toBe(false);
    expect(isTextInsertingKey("a", ["control"])).toBe(false);
    expect(isTextInsertingKey("v", ["meta"])).toBe(false);

    expect(
      engine.evaluateCommand({
        commandName: "browser_press_key",
        context: "normal_lane",
        sensitive: true,
        textInsertingKey: isTextInsertingKey("a"),
      }).outcome,
    ).toBe("require_approval");
    expect(
      engine.evaluateCommand({
        commandName: "browser_press_key",
        context: "normal_lane",
        sensitive: true,
        textInsertingKey: isTextInsertingKey("Enter"),
      }).outcome,
    ).toBe("allow");
    expect(
      engine.evaluateCommand({
        commandName: "browser_press_key",
        context: "normal_lane",
        sensitive: true,
        textInsertingKey: isTextInsertingKey("Tab"),
      }).outcome,
    ).toBe("allow");
    expect(
      engine.evaluateCommand({
        commandName: "browser_press_key",
        context: "normal_lane",
        sensitive: false,
        textInsertingKey: isTextInsertingKey("a"),
      }).outcome,
    ).toBe("allow");
  });

  it("gates strict mode for all 13 potentially gated tools with about:blank, takeover, and closeTab exceptions", async () => {
    const { settingsStore, engine } = await makeEngine();
    await settingsStore.update({ autonomyMode: "strict", uploadAllowedRoots: ["/allowed"] });

    expect(
      engine.evaluateCommand({
        commandName: "browser_tab_open",
        context: "unbound_tab_open",
        url: "about:blank",
      }).outcome,
    ).toBe("allow");
    expect(
      engine.evaluateCommand({
        commandName: "browser_tab_open",
        context: "unbound_tab_open",
        url: "https://example.com/",
      }).outcome,
    ).toBe("require_approval");

    expect(
      engine.evaluateCommand({
        commandName: "browser_tab_claim",
        context: "lease_takeover_or_close",
        takeover: false,
      }).outcome,
    ).toBe("allow");
    expect(
      engine.evaluateCommand({
        commandName: "browser_tab_claim",
        context: "lease_takeover_or_close",
        takeover: true,
      }).outcome,
    ).toBe("require_approval");

    expect(
      engine.evaluateCommand({
        commandName: "browser_tab_release",
        context: "lease_takeover_or_close",
        closeTab: false,
      }).outcome,
    ).toBe("allow");
    expect(
      engine.evaluateCommand({
        commandName: "browser_tab_release",
        context: "lease_takeover_or_close",
        closeTab: true,
      }).outcome,
    ).toBe("require_approval");

    for (const cmd of [
      "browser_navigate",
      "browser_click",
      "browser_type",
      "browser_press_key",
      "browser_fill_form",
      "browser_pointer",
      "browser_scroll",
      "browser_dialog",
      "browser_upload_files",
      "browser_eval",
    ] as CommandName[]) {
      expect(
        engine.evaluateCommand({
          commandName: cmd,
          context: cmd === "browser_dialog" ? "dialog_control" : "normal_lane",
        }).outcome,
      ).toBe("require_approval");
    }
  });

  it("manages pause, emergency stop latch, resume, and globalAuthorityEpoch", async () => {
    const { engine } = await makeEngine();
    expect(engine.getGlobalAuthorityEpoch()).toBe(0);

    engine.setPaused(true, "operator");
    expect(engine.isPaused()).toBe(true);
    expect(engine.getGlobalAuthorityEpoch()).toBe(1);

    const pausedClick = engine.evaluateCommand({
      commandName: "browser_click",
      context: "normal_lane",
    });
    expect(pausedClick.outcome).toBe("deny");
    if (pausedClick.outcome === "deny") {
      expect(pausedClick.error.code).toBe("PAUSED_BY_USER");
    }
    expect(
      engine.evaluateCommand({ commandName: "browser_status", context: "normal_lane" }).outcome,
    ).toBe("allow");

    engine.triggerEmergencyStop("stop");
    expect(engine.isEmergencyStopLatched()).toBe(true);
    expect(engine.getGlobalAuthorityEpoch()).toBe(2);

    // setPaused(false) must NOT clear a latched emergency stop.
    engine.setPaused(false);
    expect(engine.isPaused()).toBe(true);
    expect(engine.isEmergencyStopLatched()).toBe(true);

    engine.resumeGlobal();
    expect(engine.isPaused()).toBe(false);
    expect(engine.isEmergencyStopLatched()).toBe(false);
    expect(engine.getGlobalAuthorityEpoch()).toBe(3);
  });

  it("computes canonical SHA-256 normalizedParamsHash excluding transport fields and preserving array order", async () => {
    const h1 = await computeNormalizedParamsHash("browser_upload_files", {
      tabId: 5,
      stagingIds: ["stg_1", "stg_2"],
      target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
      deadlineMs: 30000,
      approvalContinuation: { approvalId: "appr_1", operationId: "op_1" },
      requestId: "req-a",
    });
    const h2 = await computeNormalizedParamsHash("browser_upload_files", {
      target: { expectedAttachmentGeneration: "1", ref: "@e1", type: "ref" },
      stagingIds: ["stg_1", "stg_2"],
      tabId: 5,
      deadlineMs: 12000,
      requestId: "req-b",
    });
    const hReordered = await computeNormalizedParamsHash("browser_upload_files", {
      tabId: 5,
      stagingIds: ["stg_2", "stg_1"],
      target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
    });

    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(hReordered);

    // Unmasked text values must produce distinct hashes.
    const t1 = await computeNormalizedParamsHash("browser_type", { tabId: 1, text: "alpha" });
    const t2 = await computeNormalizedParamsHash("browser_type", { tabId: 1, text: "beta" });
    expect(t1).not.toBe(t2);
  });

  it("hydratePaused restores persisted pause without bumping epoch and preserves emergency stop latch", async () => {
    const settingsStore = new SettingsStore({ storage: createMemoryStorage() });
    await settingsStore.ensureInit();
    const events: Array<{ epoch: number; paused: boolean; emergencyStop: boolean; reason?: string }> = [];
    const engine = new PolicyEngine({
      settingsStore,
      ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
      onAuthorityChange: (epoch, paused, emergencyStop, reason) => {
        events.push({ epoch, paused, emergencyStop, reason });
      },
    });

    // Hydrating paused=true must block mutating commands without bumping epoch or emitting.
    engine.hydratePaused(true, "persisted_pause");
    expect(engine.isPaused()).toBe(true);
    expect(engine.isEmergencyStopLatched()).toBe(false);
    expect(engine.getPauseReason()).toBe("persisted_pause");
    expect(engine.getGlobalAuthorityEpoch()).toBe(0);
    expect(events).toHaveLength(0);
    expect(
      engine.evaluateCommand({ commandName: "browser_click", context: "normal_lane" }).outcome,
    ).toBe("deny");

    // First resumeGlobal transitions paused -> active and bumps epoch once.
    engine.resumeGlobal();
    expect(engine.isPaused()).toBe(false);
    expect(engine.getGlobalAuthorityEpoch()).toBe(1);
    expect(events).toHaveLength(1);

    // Redundant resumeGlobal must NOT bump epoch or emit again.
    engine.resumeGlobal();
    expect(engine.getGlobalAuthorityEpoch()).toBe(1);
    expect(events).toHaveLength(1);

    // Subsequent pause works immediately with the single monotonic epoch.
    engine.setPaused(true, "manual_pause");
    expect(engine.isPaused()).toBe(true);
    expect(engine.getGlobalAuthorityEpoch()).toBe(2);
    expect(events).toHaveLength(2);

    // Emergency stop latch must survive hydratePaused(false) and hydratePaused(true).
    engine.triggerEmergencyStop("stop_latched");
    expect(engine.getGlobalAuthorityEpoch()).toBe(3);
    expect(events).toHaveLength(3);

    engine.hydratePaused(false, "stale_hydration");
    expect(engine.isPaused()).toBe(true);
    expect(engine.isEmergencyStopLatched()).toBe(true);
    expect(engine.getPauseReason()).toBe("stop_latched");
    expect(engine.getGlobalAuthorityEpoch()).toBe(3);
    expect(events).toHaveLength(3);

    engine.hydratePaused(true, "other_reason");
    expect(engine.isEmergencyStopLatched()).toBe(true);
    expect(engine.getPauseReason()).toBe("stop_latched");
    expect(engine.getGlobalAuthorityEpoch()).toBe(3);
    expect(events).toHaveLength(3);
  });
});
