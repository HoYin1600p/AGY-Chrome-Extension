/**
 * Policy engine unifying exhaustive command classification across all 23 tools,
 * autonomy mode rules, Layer 1/2 URL checks, global authority epoch (pause /
 * emergency stop), and canonical SHA-256 operation-parameter hashing.
 *
 * Leaf-level module: MUST NOT import `action-executor`, `tab-scheduler`,
 * `target-resolver`, or `debugger-transport`.
 */

import type {
  CommandName,
  KeyModifier,
  Settings,
} from "../shared/generated/protocol.js";
import { normalizeModifiers, resolveKeyDefinition } from "./key-definitions.js";
import type {
  PolicyActionClass,
  PolicyDecision,
  PolicyEnginePort,
  PolicyEvaluationInput,
} from "./m4-ports.js";
import {
  type UrlPolicyResult,
  checkUrlAllowed as checkLayer1UrlAllowed,
  makeProtocolError,
} from "./min-policy.js";
import type { SettingsStore } from "./settings-store.js";

/**
 * Compile-time exhaustive classification table over all 23 `CommandName` values.
 */
export const COMMAND_POLICY_CLASS: Readonly<Record<CommandName, PolicyActionClass>> = {
  browser_status: "read",
  browser_tab_list: "tab_meta",
  browser_tab_open: "tab_open",
  browser_tab_claim: "tab_claim",
  browser_tab_release: "tab_release",
  browser_snapshot: "read",
  browser_read_text: "read",
  browser_screenshot: "read",
  browser_console: "read",
  browser_network: "read",
  browser_downloads: "read",
  browser_wait: "wait",
  browser_request_human: "human_handoff",
  browser_navigate: "navigate",
  browser_click: "action",
  browser_type: "action_sensitive",
  browser_press_key: "action_sensitive",
  browser_fill_form: "action_sensitive",
  browser_pointer: "action",
  browser_scroll: "action",
  browser_dialog: "dialog",
  browser_upload_files: "upload",
  browser_eval: "eval",
};

const NON_TEXT_NAMED_KEYS = new Set<string>([
  "Enter",
  "Tab",
  "Backspace",
  "Delete",
  "Escape",
  "Insert",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Pause",
  "PrintScreen",
  "ContextMenu",
  "Clear",
  "Alt",
  "Control",
  "Meta",
  "Shift",
  "AltGraph",
]);

/** Transport/envelope fields excluded from canonical `normalizedParamsHash`. */
const HASH_EXCLUDED_TOP_LEVEL_KEYS = new Set<string>([
  "approvalContinuation",
  "clientSessionId",
  "connectionId",
  "deadlineMs",
  "id",
  "kind",
  "profileId",
  "requestId",
  "session",
  "v",
]);

const UTF8_ENCODER = new TextEncoder();

export interface PolicyEngineOptions {
  readonly settingsStore: SettingsStore;
  readonly ownExtensionId?: string | (() => string);
  readonly onAuthorityChange?: (epoch: number, paused: boolean, emergencyStop: boolean, reason?: string) => void;
}

/**
 * Determines whether a `browser_press_key` invocation inserts text characters
 * into the focused element (and therefore triggers `confirm_sensitive` gating
 * on sensitive fields).
 *
 * Returns `false` for Enter, Tab, Escape, Backspace, Delete, arrows, navigation
 * keys, function keys, modifiers, and chords holding Control, Alt, or Meta.
 */
export function isTextInsertingKey(
  key: string,
  modifiers?: readonly KeyModifier[] | null,
): boolean {
  if (typeof key !== "string" || key.length === 0) {
    return false;
  }

  let normalizedMods: KeyModifier[];
  try {
    normalizedMods = normalizeModifiers(modifiers);
  } catch {
    return false;
  }

  if (
    normalizedMods.includes("control") ||
    normalizedMods.includes("alt") ||
    normalizedMods.includes("meta")
  ) {
    return false;
  }

  if (NON_TEXT_NAMED_KEYS.has(key) || /^F(?:[1-9]|1[0-9]|2[0-4])$/.test(key)) {
    return false;
  }

  try {
    const def = resolveKeyDefinition(key);
    if (NON_TEXT_NAMED_KEYS.has(def.key)) {
      return false;
    }
    return def.text !== undefined && def.text.length > 0;
  } catch {
    return false;
  }
}

function canonicalizeValue(value: unknown, isTopLevel: boolean): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "bigint") {
    return value.toString(10);
  }
  if (Array.isArray(value)) {
    // Preserve array order (critical for ordered `stagingIds` and `fill_form` fields).
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item, false)));
  }
  if (typeof value === "object") {
    const input = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(input).sort();
    for (const key of keys) {
      if (isTopLevel && HASH_EXCLUDED_TOP_LEVEL_KEYS.has(key)) {
        continue;
      }
      const field = input[key];
      if (field === undefined) {
        continue;
      }
      if (isTopLevel && key === "includeSnapshot" && (field === false || field === null)) {
        continue;
      }
      sorted[key] = canonicalizeValue(field, false);
    }
    return sorted;
  }
  return undefined;
}

/**
 * Produces a deterministic JSON string with sorted object keys and preserved
 * array order over normalized, unmasked operation parameters.
 */
export function canonicalizeCommandParams(
  commandName: CommandName,
  params: unknown,
): string {
  const normalized = canonicalizeValue(params ?? {}, true);
  return JSON.stringify({
    commandName,
    params: normalized,
  });
}

function bytesToLowerHex(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let hex = "";
  for (let i = 0; i < view.length; i++) {
    hex += view[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Computes the canonical SHA-256 hex digest (64 lowercase hex chars) over
 * the complete normalized, unmasked operation parameters (excluding transport
 * IDs, deadlines, and `approvalContinuation`, while preserving ordered
 * `stagingIds` and field arrays).
 */
export async function computeNormalizedParamsHash(
  commandName: CommandName,
  params: unknown,
): Promise<string> {
  const canonical = canonicalizeCommandParams(commandName, params);
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    UTF8_ENCODER.encode(canonical),
  );
  return bytesToLowerHex(digest);
}

function isAboutBlankUrl(rawUrl?: string): boolean {
  return typeof rawUrl === "string" && rawUrl.trim().toLowerCase() === "about:blank";
}

function isMutatingWhenPaused(
  commandName: CommandName,
  actionClass: PolicyActionClass,
  closeTab?: boolean,
): boolean {
  switch (actionClass) {
    case "read":
    case "tab_meta":
    case "wait":
    case "human_handoff":
      return false;
    case "tab_release":
      return closeTab === true;
    case "tab_open":
    case "tab_claim":
    case "navigate":
    case "action":
    case "action_sensitive":
    case "dialog":
    case "upload":
    case "eval":
      return true;
    default: {
      const _exhaustive: never = actionClass;
      void _exhaustive;
      void commandName;
      return true;
    }
  }
}

/**
 * Policy engine implementing `PolicyEnginePort`.
 */
export class PolicyEngine implements PolicyEnginePort {
  private readonly settingsStore: SettingsStore;
  private readonly ownExtensionIdGetter: () => string;
  private readonly onAuthorityChange?: PolicyEngineOptions["onAuthorityChange"];

  private globalAuthorityEpoch = 0;
  private authorityTransitionSeq = 0;
  private paused = false;
  private emergencyStopLatched = false;
  private pauseReason: string | null = null;

  constructor(options: PolicyEngineOptions) {
    this.settingsStore = options.settingsStore;
    const extId = options.ownExtensionId;
    if (typeof extId === "function") {
      this.ownExtensionIdGetter = extId;
    } else if (typeof extId === "string") {
      this.ownExtensionIdGetter = () => extId;
    } else {
      this.ownExtensionIdGetter = () => globalThis.chrome?.runtime?.id ?? "";
    }
    this.onAuthorityChange = options.onAuthorityChange;
  }

  public classifyCommand(commandName: CommandName): PolicyActionClass {
    if (!Object.hasOwn(COMMAND_POLICY_CLASS, commandName)) {
      throw new Error(`Unknown command name "${String(commandName)}".`);
    }
    return COMMAND_POLICY_CLASS[commandName];
  }

  public getPolicyRevision(): number {
    return this.settingsStore.getPolicyRev();
  }

  public getGlobalAuthorityEpoch(): number {
    return this.globalAuthorityEpoch;
  }

  public getAuthorityTransitionSeq(): number {
    return this.authorityTransitionSeq;
  }

  public isPaused(): boolean {
    return this.paused || this.emergencyStopLatched;
  }

  public isEmergencyStopLatched(): boolean {
    return this.emergencyStopLatched;
  }

  public getPauseReason(): string | null {
    return this.pauseReason;
  }

  public setPaused(paused: boolean, reason?: string): void {
    if (paused) {
      this.paused = true;
      this.pauseReason = reason ?? "paused_by_user";
      this.authorityTransitionSeq += 1;
      this.globalAuthorityEpoch += 1;
      this.emitAuthorityChange(reason ?? "paused_by_user");
      return;
    }
    // `setPaused(false)` clears soft pause but never clears a latched emergency stop.
    this.paused = false;
    if (!this.emergencyStopLatched) {
      this.pauseReason = null;
      this.authorityTransitionSeq += 1;
      this.globalAuthorityEpoch += 1;
      this.emitAuthorityChange(reason ?? "resumed_by_user");
    }
  }

  /**
   * Restores persisted pause state and monotonic authority epoch during
   * service-worker hydration without emitting authority callbacks.
   * Never clears a latched emergency stop or overrides live pre-hydration transitions.
   */
  public hydratePaused(paused: boolean, reason?: string, persistedAuthorityEpoch?: number): void {
    const validPersisted =
      typeof persistedAuthorityEpoch === "number" &&
      Number.isInteger(persistedAuthorityEpoch) &&
      persistedAuthorityEpoch > 0
        ? persistedAuthorityEpoch
        : 0;
    if (this.authorityTransitionSeq > 0) {
      if (validPersisted > 0) {
        this.globalAuthorityEpoch = Math.max(
          this.globalAuthorityEpoch,
          validPersisted + this.authorityTransitionSeq,
        );
      }
      return;
    }
    if (validPersisted > this.globalAuthorityEpoch) {
      this.globalAuthorityEpoch = validPersisted;
    }
    if (this.emergencyStopLatched) {
      return;
    }
    this.paused = paused;
    this.pauseReason = paused ? (reason ?? this.pauseReason ?? "paused_by_user") : null;
  }

  public triggerEmergencyStop(reason?: string): void {
    this.emergencyStopLatched = true;
    this.paused = true;
    this.pauseReason = reason ?? "emergency_stop";
    this.authorityTransitionSeq += 1;
    this.globalAuthorityEpoch += 1;
    this.emitAuthorityChange(reason ?? "emergency_stop");
  }

  public resumeGlobal(): void {
    const wasActive = this.paused || this.emergencyStopLatched;
    this.paused = false;
    this.emergencyStopLatched = false;
    this.pauseReason = null;
    if (wasActive) {
      this.authorityTransitionSeq += 1;
      this.globalAuthorityEpoch += 1;
      this.emitAuthorityChange("resumed_by_user");
    }
  }

  private emitAuthorityChange(reason?: string): void {
    try {
      this.onAuthorityChange?.(
        this.globalAuthorityEpoch,
        this.paused,
        this.emergencyStopLatched,
        reason,
      );
    } catch {
      // Isolate callback failures from authority state transitions.
    }
  }

  public checkUrlAllowed(rawUrl: string): UrlPolicyResult {
    const layer1 = checkLayer1UrlAllowed(rawUrl, this.ownExtensionIdGetter());
    if (!layer1.ok) {
      return layer1;
    }
    const layer2Error = this.settingsStore.evaluateDomainRules(layer1.url);
    if (layer2Error) {
      return { ok: false, error: layer2Error };
    }
    return layer1;
  }

  public isDomainExplicitlyBlocked(rawUrl: string): boolean {
    if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
      return false;
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      return false;
    }
    return this.settingsStore.isDomainExplicitlyBlocked(parsed);
  }

  public getSettings(): Settings {
    return this.settingsStore.get();
  }

  public evaluateCommand(input: PolicyEvaluationInput): PolicyDecision {
    if (!Object.hasOwn(COMMAND_POLICY_CLASS, input.commandName)) {
      return {
        outcome: "deny",
        error: makeProtocolError(
          "ACTION_DENIED_BY_POLICY",
          `Unknown command "${String(input.commandName)}" denied by fail-closed policy.`,
          "not_started",
          false,
        ),
      };
    }

    const actionClass = COMMAND_POLICY_CLASS[input.commandName];

    // 1. Global pause / emergency-stop gate.
    if (this.isPaused() && isMutatingWhenPaused(input.commandName, actionClass, input.closeTab)) {
      return {
        outcome: "deny",
        error: makeProtocolError(
          "PAUSED_BY_USER",
          this.emergencyStopLatched
            ? "Browser automation is stopped by emergency stop."
            : "Browser automation is paused by the user.",
          "not_started",
          false,
        ),
      };
    }

    // 2. Layer 1 & Layer 2 URL checks on command URL and all target origins.
    if (input.url !== undefined) {
      const check = this.checkUrlAllowed(input.url);
      if (!check.ok) {
        return { outcome: "deny", error: check.error };
      }
    }
    if (input.targetOrigins) {
      for (const origin of input.targetOrigins) {
        const check = this.checkUrlAllowed(origin);
        if (!check.ok) {
          return { outcome: "deny", error: check.error };
        }
      }
    }

    const settings = this.settingsStore.get();

    // 3. Upload root allowlist applies in ALL autonomy modes (fail closed).
    if (actionClass === "upload" && settings.uploadAllowedRoots.length === 0) {
      return {
        outcome: "deny",
        error: makeProtocolError(
          "ACTION_DENIED_BY_POLICY",
          "File uploads are denied because no uploadAllowedRoots are configured.",
          "not_started",
          false,
        ),
      };
    }

    // 4. Always-allowed commands (subject to Layer 1 & Layer 2 above).
    switch (input.commandName) {
      case "browser_status":
      case "browser_tab_list":
      case "browser_snapshot":
      case "browser_read_text":
      case "browser_screenshot":
      case "browser_console":
      case "browser_network":
      case "browser_downloads":
      case "browser_wait":
      case "browser_request_human":
        return { outcome: "allow" };
      case "browser_tab_release":
        if (input.closeTab !== true) {
          return { outcome: "allow" };
        }
        break;
      default:
        break;
    }

    // 5. Mode-specific approval decisions.
    switch (settings.autonomyMode) {
      case "autonomous":
        return { outcome: "allow" };

      case "confirm_sensitive":
        return this.evaluateConfirmSensitive(input);

      case "strict":
        return this.evaluateStrict(input);

      default: {
        return {
          outcome: "deny",
          error: makeProtocolError(
            "ACTION_DENIED_BY_POLICY",
            `Unknown autonomyMode "${String(settings.autonomyMode)}" denied by fail-closed policy.`,
            "not_started",
            false,
          ),
        };
      }
    }
  }

  private evaluateConfirmSensitive(input: PolicyEvaluationInput): PolicyDecision {
    switch (input.commandName) {
      case "browser_eval":
        return {
          outcome: "require_approval",
          reason: "JavaScript evaluation requires human approval in confirm_sensitive mode.",
        };
      case "browser_upload_files":
        return {
          outcome: "require_approval",
          reason: "File upload requires human approval in confirm_sensitive mode.",
        };
      case "browser_type":
        if (input.sensitive === true) {
          return {
            outcome: "require_approval",
            reason: "Typing into a sensitive field requires human approval in confirm_sensitive mode.",
          };
        }
        return { outcome: "allow" };
      case "browser_fill_form":
        if (input.sensitive === true) {
          return {
            outcome: "require_approval",
            reason: "Filling a sensitive field requires human approval in confirm_sensitive mode.",
          };
        }
        return { outcome: "allow" };
      case "browser_press_key":
        if (input.sensitive === true && input.textInsertingKey === true) {
          return {
            outcome: "require_approval",
            reason:
              "Pressing a text-inserting key in a sensitive field requires human approval in confirm_sensitive mode.",
          };
        }
        return { outcome: "allow" };
      case "browser_tab_open":
      case "browser_tab_claim":
      case "browser_tab_release":
      case "browser_navigate":
      case "browser_click":
      case "browser_pointer":
      case "browser_scroll":
      case "browser_dialog":
        return { outcome: "allow" };
      default:
        return {
          outcome: "deny",
          error: makeProtocolError(
            "ACTION_DENIED_BY_POLICY",
            `Unhandled command "${input.commandName}" denied by fail-closed policy.`,
            "not_started",
            false,
          ),
        };
    }
  }

  private evaluateStrict(input: PolicyEvaluationInput): PolicyDecision {
    switch (input.commandName) {
      case "browser_tab_open":
        if (isAboutBlankUrl(input.url)) {
          return { outcome: "allow" };
        }
        return {
          outcome: "require_approval",
          reason: "Opening a non-blank tab requires human approval in strict mode.",
        };
      case "browser_tab_claim":
        if (input.takeover === true) {
          return {
            outcome: "require_approval",
            reason: "Taking over a tab lease requires human approval in strict mode.",
          };
        }
        return { outcome: "allow" };
      case "browser_tab_release":
        if (input.closeTab === true) {
          return {
            outcome: "require_approval",
            reason: "Closing a tab requires human approval in strict mode.",
          };
        }
        return { outcome: "allow" };
      case "browser_navigate":
      case "browser_click":
      case "browser_type":
      case "browser_press_key":
      case "browser_fill_form":
      case "browser_pointer":
      case "browser_scroll":
      case "browser_dialog":
      case "browser_upload_files":
      case "browser_eval":
        return {
          outcome: "require_approval",
          reason: `Command "${input.commandName}" requires human approval in strict mode.`,
        };
      default:
        return {
          outcome: "deny",
          error: makeProtocolError(
            "ACTION_DENIED_BY_POLICY",
            `Unhandled command "${input.commandName}" denied by fail-closed policy.`,
            "not_started",
            false,
          ),
        };
    }
  }
}

export function createPolicyEngine(options: PolicyEngineOptions): PolicyEngine {
  return new PolicyEngine(options);
}
