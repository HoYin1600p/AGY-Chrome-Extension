/**
 * Settings defaults, cloning, validation, and policy-diff helpers for `settings-store`.
 *
 * Leaf-level module: MUST NOT import `action-executor`, `tab-scheduler`,
 * `target-resolver`, or `debugger-transport`.
 */

import type {
  AutonomyMode,
  DomainRules,
  ScreenshotFormat,
  Settings,
} from "../shared/generated/protocol.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import { parseDomainRule } from "./settings-store-domain-rules.js";

export const MIN_SCREENSHOT_MAX_DIMENSION = 1;
export const MAX_SCREENSHOT_MAX_DIMENSION = 16_384;

const VALID_AUTONOMY_MODES = new Set<AutonomyMode>([
  "autonomous",
  "confirm_sensitive",
  "strict",
]);

const VALID_SCREENSHOT_FORMATS = new Set<ScreenshotFormat>([
  "jpeg",
  "webp",
  "png",
]);

const ALLOWED_SETTINGS_KEYS = new Set<string>([
  "profileLabel",
  "autonomyMode",
  "onboardingCompleted",
  "domainRules",
  "showTakeoverHud",
  "showCursorFeedback",
  "screenshotDefaultFormat",
  "screenshotMaxDimension",
  "uploadAllowedRoots",
  "captureResponseBodies",
]);

const ALLOWED_DOMAIN_RULE_KEYS = new Set<string>(["allow", "block"]);

/**
 * Returns a fresh copy of the default `Settings` matching
 * `crates/agy-protocol/src/settings.rs`.
 */
export function createDefaultSettings(): Settings {
  return {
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
  };
}

export function cloneSettings(settings: Settings): Settings {
  return {
    profileLabel: settings.profileLabel ?? null,
    autonomyMode: settings.autonomyMode,
    onboardingCompleted: settings.onboardingCompleted,
    domainRules: {
      allow: [...settings.domainRules.allow],
      block: [...settings.domainRules.block],
    },
    showTakeoverHud: settings.showTakeoverHud,
    showCursorFeedback: settings.showCursorFeedback,
    screenshotDefaultFormat: settings.screenshotDefaultFormat,
    screenshotMaxDimension: settings.screenshotMaxDimension,
    uploadAllowedRoots: [...settings.uploadAllowedRoots],
    captureResponseBodies: settings.captureResponseBodies,
  };
}

/**
 * Returns a copy of `settings` safe for IPC forwarding, stripping local host
 * `uploadAllowedRoots` paths while preserving the required array field.
 */
export function sanitizeSettingsForIpc(settings: Settings): Settings {
  const copy = cloneSettings(settings);
  copy.uploadAllowedRoots = [];
  return copy;
}

function invalidSettings(message: string): PolicyError {
  return new PolicyError(
    makeProtocolError("INVALID_PARAMS", message, "not_started", false),
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(
  rec: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  errorPrefix: string,
): void {
  for (const key of Object.keys(rec)) {
    if (!allowed.has(key)) {
      throw invalidSettings(`${errorPrefix} "${key}".`);
    }
  }
}

function validateStringArray(
  value: unknown,
  fieldName: string,
  transform?: (trimmed: string, raw: string) => string,
): string[] {
  if (!Array.isArray(value)) {
    throw invalidSettings(`${fieldName} must be an array of strings.`);
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw invalidSettings(`${fieldName} entries must be non-empty strings.`);
    }
    out.push(transform ? transform(entry.trim(), entry) : entry);
  }
  return out;
}

function validateDomainRuleArray(value: unknown, fieldName: string): string[] {
  return validateStringArray(value, fieldName, (trimmed) => {
    if (!parseDomainRule(trimmed)) {
      throw invalidSettings(`Invalid domain rule "${trimmed}" in ${fieldName}.`);
    }
    return trimmed;
  });
}

function validateDomainRules(value: unknown): DomainRules {
  if (!isPlainRecord(value)) {
    throw invalidSettings("domainRules must be an object with allow and block arrays.");
  }
  assertAllowedKeys(value, ALLOWED_DOMAIN_RULE_KEYS, "Unknown domainRules field");
  return {
    allow: validateDomainRuleArray(value.allow, "domainRules.allow"),
    block: validateDomainRuleArray(value.block, "domainRules.block"),
  };
}

function validateUploadRoots(value: unknown): string[] {
  return validateStringArray(value, "uploadAllowedRoots");
}

function readOptionalBoolean(
  rec: Record<string, unknown>,
  key: "onboardingCompleted" | "showTakeoverHud" | "showCursorFeedback" | "captureResponseBodies",
  next: Settings,
): void {
  if (!(key in rec) || rec[key] === undefined) return;
  if (typeof rec[key] !== "boolean") {
    throw invalidSettings(`${key} must be a boolean.`);
  }
  next[key] = rec[key];
}

function readOptionalEnum<T extends string>(
  rec: Record<string, unknown>,
  key: string,
  allowed: ReadonlySet<T>,
): T | undefined {
  if (!(key in rec) || rec[key] === undefined) return undefined;
  const v = rec[key];
  if (typeof v !== "string" || !allowed.has(v as T)) {
    throw invalidSettings(`Invalid ${key} "${String(v)}".`);
  }
  return v as T;
}

function readOptionalScreenshotMaxDimension(
  rec: Record<string, unknown>,
  next: Settings,
): void {
  if (!("screenshotMaxDimension" in rec) || rec.screenshotMaxDimension === undefined) return;
  const v = rec.screenshotMaxDimension;
  if (
    typeof v !== "number" ||
    !Number.isInteger(v) ||
    v < MIN_SCREENSHOT_MAX_DIMENSION ||
    v > MAX_SCREENSHOT_MAX_DIMENSION
  ) {
    throw invalidSettings(
      `screenshotMaxDimension must be an integer in ${MIN_SCREENSHOT_MAX_DIMENSION}..=${MAX_SCREENSHOT_MAX_DIMENSION}.`,
    );
  }
  next.screenshotMaxDimension = v;
}

export function validateAndMergeSettings(base: Settings, patch: Partial<Settings>): Settings {
  if (!isPlainRecord(patch)) {
    throw invalidSettings("Settings patch must be a JSON object.");
  }
  assertAllowedKeys(patch, ALLOWED_SETTINGS_KEYS, "Unknown settings field");

  const next = cloneSettings(base);

  if ("profileLabel" in patch) {
    const v = patch.profileLabel;
    if (v !== null && v !== undefined && typeof v !== "string") {
      throw invalidSettings("profileLabel must be a string or null.");
    }
    next.profileLabel = v ?? null;
  }

  const autonomyMode = readOptionalEnum(patch, "autonomyMode", VALID_AUTONOMY_MODES);
  if (autonomyMode !== undefined) next.autonomyMode = autonomyMode;

  readOptionalBoolean(patch, "onboardingCompleted", next);

  if ("domainRules" in patch && patch.domainRules !== undefined) {
    next.domainRules = validateDomainRules(patch.domainRules);
  }

  readOptionalBoolean(patch, "showTakeoverHud", next);
  readOptionalBoolean(patch, "showCursorFeedback", next);

  const screenshotFormat = readOptionalEnum(
    patch,
    "screenshotDefaultFormat",
    VALID_SCREENSHOT_FORMATS,
  );
  if (screenshotFormat !== undefined) next.screenshotDefaultFormat = screenshotFormat;

  readOptionalScreenshotMaxDimension(patch, next);

  if ("uploadAllowedRoots" in patch && patch.uploadAllowedRoots !== undefined) {
    next.uploadAllowedRoots = validateUploadRoots(patch.uploadAllowedRoots);
  }

  readOptionalBoolean(patch, "captureResponseBodies", next);

  return next;
}

function stringArraysEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function hasPolicyRelevantChange(prev: Settings, next: Settings): boolean {
  return (
    prev.autonomyMode !== next.autonomyMode ||
    prev.captureResponseBodies !== next.captureResponseBodies ||
    !stringArraysEqual(prev.uploadAllowedRoots, next.uploadAllowedRoots) ||
    !stringArraysEqual(prev.domainRules.allow, next.domainRules.allow) ||
    !stringArraysEqual(prev.domainRules.block, next.domainRules.block)
  );
}

export function isValidPersistedCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
