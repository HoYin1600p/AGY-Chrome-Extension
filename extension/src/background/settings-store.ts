/**
 * Persistent extension settings store (`chrome.storage.local`) synchronized
 * with the native host, with strict runtime validation, monotonic `policyRev`,
 * and Layer 2 domain-rule matching.
 *
 * Leaf-level module: MUST NOT import `action-executor`, `tab-scheduler`,
 * `target-resolver`, or `debugger-transport`.
 */

import type {
  AutonomyMode,
  DomainRules,
  ProtocolError,
  ScreenshotFormat,
  Settings,
} from "../shared/generated/protocol.js";
import { SETTINGS_STORAGE_KEY } from "./m4-constants.js";
import type { SettingsStorePort } from "./m4-ports.js";
import { PolicyError, type SessionStorageLike, makeProtocolError } from "./min-policy.js";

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

const HOSTNAME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

interface PersistedSettingsEnvelope {
  readonly settings: Settings;
  readonly policyRev: number;
  readonly appliedSeq: number;
}

type ParsedDomainRule =
  | { readonly kind: "exact_host"; readonly host: string }
  | { readonly kind: "wildcard_host"; readonly suffix: string }
  | { readonly kind: "origin"; readonly scheme: "http:" | "https:"; readonly host: string; readonly port: string };

export interface SettingsStoreOptions {
  readonly storage?: SessionStorageLike;
  readonly storageKey?: string;
}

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

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.+$/, "");
}

function isValidHostLiteral(host: string): boolean {
  if (host === "" || host.length > 253) return false;
  if (host === "localhost") return true;
  if (host.startsWith("[") && host.endsWith("]")) {
    try {
      const parsed = new URL(`http://${host}/`);
      return parsed.hostname.toLowerCase() === host.toLowerCase();
    } catch {
      return false;
    }
  }
  if (IPV4_RE.test(host)) {
    return host.split(".").every((octet) => {
      const n = Number(octet);
      return Number.isInteger(n) && n >= 0 && n <= 255;
    });
  }
  if (host.includes("*") || host.includes("/") || host.includes(":")) {
    return false;
  }
  const labels = host.split(".");
  if (labels.some((l) => !HOSTNAME_LABEL_RE.test(l))) {
    return false;
  }
  return true;
}

function defaultPortForScheme(protocol: string): string {
  if (protocol === "http:") return "80";
  if (protocol === "https:") return "443";
  return "";
}

function parseDomainRule(rawRule: string): ParsedDomainRule | null {
  const trimmed = rawRule.trim();
  if (trimmed === "") return null;

  if (trimmed.includes("://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== "http:" && protocol !== "https:") {
      return null;
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return null;
    }
    if ((parsed.pathname !== "" && parsed.pathname !== "/") || parsed.search !== "" || parsed.hash !== "") {
      return null;
    }
    const host = normalizeHost(parsed.hostname);
    if (host === "") return null;
    const port = parsed.port !== "" ? parsed.port : defaultPortForScheme(protocol);
    return { kind: "origin", scheme: protocol, host, port };
  }

  if (trimmed.startsWith("*.")) {
    const suffix = normalizeHost(trimmed.slice(2));
    if (!isValidHostLiteral(suffix) || suffix.startsWith("[") || IPV4_RE.test(suffix)) {
      return null;
    }
    if (!suffix.includes(".")) {
      return null;
    }
    return { kind: "wildcard_host", suffix };
  }

  const host = normalizeHost(trimmed);
  if (!isValidHostLiteral(host)) {
    return null;
  }
  return { kind: "exact_host", host };
}

function matchesDomainRule(parsedUrl: URL, rule: ParsedDomainRule): boolean {
  const protocol = parsedUrl.protocol.toLowerCase();
  const host = normalizeHost(parsedUrl.hostname);

  switch (rule.kind) {
    case "exact_host":
      return host === rule.host;
    case "wildcard_host":
      return host.length > rule.suffix.length + 1 && host.endsWith(`.${rule.suffix}`);
    case "origin": {
      if (protocol !== rule.scheme || host !== rule.host) {
        return false;
      }
      const urlPort = parsedUrl.port !== "" ? parsedUrl.port : defaultPortForScheme(protocol);
      return urlPort === rule.port;
    }
  }
}

function isAboutBlank(parsedUrl: URL): boolean {
  return parsedUrl.protocol.toLowerCase() === "about:" && parsedUrl.href.toLowerCase() === "about:blank";
}

function validateDomainRuleArray(value: unknown, fieldName: string): string[] {
  if (!Array.isArray(value)) {
    throw invalidSettings(`${fieldName} must be an array of strings.`);
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw invalidSettings(`${fieldName} entries must be non-empty strings.`);
    }
    const trimmed = entry.trim();
    if (!parseDomainRule(trimmed)) {
      throw invalidSettings(`Invalid domain rule "${trimmed}" in ${fieldName}.`);
    }
    out.push(trimmed);
  }
  return out;
}

function validateDomainRules(value: unknown): DomainRules {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidSettings("domainRules must be an object with allow and block arrays.");
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_DOMAIN_RULE_KEYS.has(key)) {
      throw invalidSettings(`Unknown domainRules field "${key}".`);
    }
  }
  return {
    allow: validateDomainRuleArray(obj.allow, "domainRules.allow"),
    block: validateDomainRuleArray(obj.block, "domainRules.block"),
  };
}

function validateUploadRoots(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw invalidSettings("uploadAllowedRoots must be an array of strings.");
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw invalidSettings("uploadAllowedRoots entries must be non-empty strings.");
    }
    out.push(entry);
  }
  return out;
}

function validateAndMergeSettings(base: Settings, patch: Partial<Settings>): Settings {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
    throw invalidSettings("Settings patch must be a JSON object.");
  }
  const rec = patch as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_SETTINGS_KEYS.has(key)) {
      throw invalidSettings(`Unknown settings field "${key}".`);
    }
  }

  const next = cloneSettings(base);

  if ("profileLabel" in rec) {
    const v = rec.profileLabel;
    if (v !== null && v !== undefined && typeof v !== "string") {
      throw invalidSettings("profileLabel must be a string or null.");
    }
    next.profileLabel = v ?? null;
  }

  if ("autonomyMode" in rec && rec.autonomyMode !== undefined) {
    if (typeof rec.autonomyMode !== "string" || !VALID_AUTONOMY_MODES.has(rec.autonomyMode as AutonomyMode)) {
      throw invalidSettings(`Invalid autonomyMode "${String(rec.autonomyMode)}".`);
    }
    next.autonomyMode = rec.autonomyMode as AutonomyMode;
  }

  if ("onboardingCompleted" in rec && rec.onboardingCompleted !== undefined) {
    if (typeof rec.onboardingCompleted !== "boolean") {
      throw invalidSettings("onboardingCompleted must be a boolean.");
    }
    next.onboardingCompleted = rec.onboardingCompleted;
  }

  if ("domainRules" in rec && rec.domainRules !== undefined) {
    next.domainRules = validateDomainRules(rec.domainRules);
  }

  if ("showTakeoverHud" in rec && rec.showTakeoverHud !== undefined) {
    if (typeof rec.showTakeoverHud !== "boolean") {
      throw invalidSettings("showTakeoverHud must be a boolean.");
    }
    next.showTakeoverHud = rec.showTakeoverHud;
  }

  if ("showCursorFeedback" in rec && rec.showCursorFeedback !== undefined) {
    if (typeof rec.showCursorFeedback !== "boolean") {
      throw invalidSettings("showCursorFeedback must be a boolean.");
    }
    next.showCursorFeedback = rec.showCursorFeedback;
  }

  if ("screenshotDefaultFormat" in rec && rec.screenshotDefaultFormat !== undefined) {
    if (
      typeof rec.screenshotDefaultFormat !== "string" ||
      !VALID_SCREENSHOT_FORMATS.has(rec.screenshotDefaultFormat as ScreenshotFormat)
    ) {
      throw invalidSettings(`Invalid screenshotDefaultFormat "${String(rec.screenshotDefaultFormat)}".`);
    }
    next.screenshotDefaultFormat = rec.screenshotDefaultFormat as ScreenshotFormat;
  }

  if ("screenshotMaxDimension" in rec && rec.screenshotMaxDimension !== undefined) {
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

  if ("uploadAllowedRoots" in rec && rec.uploadAllowedRoots !== undefined) {
    next.uploadAllowedRoots = validateUploadRoots(rec.uploadAllowedRoots);
  }

  if ("captureResponseBodies" in rec && rec.captureResponseBodies !== undefined) {
    if (typeof rec.captureResponseBodies !== "boolean") {
      throw invalidSettings("captureResponseBodies must be a boolean.");
    }
    next.captureResponseBodies = rec.captureResponseBodies;
  }

  return next;
}

function stringArraysEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hasPolicyRelevantChange(prev: Settings, next: Settings): boolean {
  return (
    prev.autonomyMode !== next.autonomyMode ||
    prev.captureResponseBodies !== next.captureResponseBodies ||
    !stringArraysEqual(prev.uploadAllowedRoots, next.uploadAllowedRoots) ||
    !stringArraysEqual(prev.domainRules.allow, next.domainRules.allow) ||
    !stringArraysEqual(prev.domainRules.block, next.domainRules.block)
  );
}

function isValidPersistedCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Evaluates Layer 2 domain rules against a parsed URL.
 *
 * Rules:
 * - `about:blank` is always exempt.
 * - `block` ALWAYS overrides `allow`.
 * - Supports exact host, `*.domain.tld`, and `scheme://host[:port]`.
 * - If `allow` is non-empty, URLs not matching any `allow` rule are denied.
 */
export function evaluateDomainRulesForUrl(
  rules: DomainRules,
  parsedUrl: URL,
): ProtocolError | null {
  if (isAboutBlank(parsedUrl)) {
    return null;
  }

  for (const rawBlock of rules.block) {
    const parsed = parseDomainRule(rawBlock);
    if (parsed && matchesDomainRule(parsedUrl, parsed)) {
      return makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        `URL origin "${parsedUrl.origin}" is blocked by domain policy rule "${rawBlock}".`,
        "not_started",
        false,
      );
    }
  }

  if (rules.allow.length > 0) {
    let allowed = false;
    for (const rawAllow of rules.allow) {
      const parsed = parseDomainRule(rawAllow);
      if (parsed && matchesDomainRule(parsedUrl, parsed)) {
        allowed = true;
        break;
      }
    }
    if (!allowed) {
      return makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        `URL origin "${parsedUrl.origin}" is not permitted by domain allow rules.`,
        "not_started",
        false,
      );
    }
  }

  return null;
}

/**
 * Returns `true` if `parsedUrl` matches an explicit `domainRules.block` rule.
 * `about:blank` is always exempt.
 */
export function isUrlExplicitlyBlockedByRules(rules: DomainRules, parsedUrl: URL): boolean {
  if (isAboutBlank(parsedUrl)) {
    return false;
  }
  for (const rawBlock of rules.block) {
    const parsed = parseDomainRule(rawBlock);
    if (parsed && matchesDomainRule(parsedUrl, parsed)) {
      return true;
    }
  }
  return false;
}

/**
 * Persistent settings store implementing `SettingsStorePort` with monotonic
 * `policyRev` tracking and Layer 2 domain-rule evaluation.
 */
export class SettingsStore implements SettingsStorePort {
  private readonly storage: SessionStorageLike | undefined;
  private readonly storageKey: string;
  private readonly listeners = new Set<(settings: Settings, appliedSeq: number) => void>();

  private settings: Settings = createDefaultSettings();
  private policyRev = 1;
  private appliedSeq = 0;
  private initPromise: Promise<void> | null = null;
  private txChain: Promise<void> = Promise.resolve();

  constructor(options: SettingsStoreOptions = {}) {
    this.storage = options.storage ?? globalThis.chrome?.storage?.local;
    this.storageKey = options.storageKey ?? SETTINGS_STORAGE_KEY;
  }

  public async ensureInit(): Promise<void> {
    if (!this.initPromise) {
      const attempt = this.loadFromStorage().catch((err: unknown) => {
        if (this.initPromise === attempt) {
          this.initPromise = null;
        }
        throw err;
      });
      this.initPromise = attempt;
    }
    await this.initPromise;
  }

  private async loadFromStorage(): Promise<void> {
    if (!this.storage) return;
    const raw = await this.storage.get(this.storageKey);
    const stored = raw[this.storageKey];
    if (typeof stored !== "object" || stored === null || Array.isArray(stored)) {
      return;
    }

    const record = stored as Record<string, unknown>;
    if ("settings" in record && typeof record.settings === "object" && record.settings !== null) {
      try {
        this.settings = validateAndMergeSettings(
          createDefaultSettings(),
          record.settings as Partial<Settings>,
        );
      } catch {
        this.settings = createDefaultSettings();
      }
      if (isValidPersistedCounter(record.policyRev) && record.policyRev >= 1) {
        this.policyRev = record.policyRev;
      }
      if (isValidPersistedCounter(record.appliedSeq)) {
        this.appliedSeq = record.appliedSeq;
      }
      return;
    }

    // Legacy bare settings object fallback.
    try {
      this.settings = validateAndMergeSettings(
        createDefaultSettings(),
        stored as Partial<Settings>,
      );
    } catch {
      this.settings = createDefaultSettings();
    }
  }

  public get(): Settings {
    return cloneSettings(this.settings);
  }

  public getPolicyRev(): number {
    return this.policyRev;
  }

  public getAppliedSeq(): number {
    return this.appliedSeq;
  }

  public evaluateDomainRules(parsedUrl: URL): ProtocolError | null {
    return evaluateDomainRulesForUrl(this.settings.domainRules, parsedUrl);
  }

  public isDomainExplicitlyBlocked(parsedUrl: URL): boolean {
    return isUrlExplicitlyBlockedByRules(this.settings.domainRules, parsedUrl);
  }

  public subscribe(listener: (settings: Settings, appliedSeq: number) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public async update(patch: Partial<Settings>): Promise<Settings> {
    await this.ensureInit();

    const prev = this.txChain;
    let release!: () => void;
    this.txChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;

    try {
      const nextSettings = validateAndMergeSettings(this.settings, patch);
      const bumpPolicyRev = hasPolicyRelevantChange(this.settings, nextSettings);
      const nextPolicyRev = bumpPolicyRev ? this.policyRev + 1 : this.policyRev;
      const nextAppliedSeq = this.appliedSeq + 1;

      if (this.storage) {
        const envelope: PersistedSettingsEnvelope = {
          settings: cloneSettings(nextSettings),
          policyRev: nextPolicyRev,
          appliedSeq: nextAppliedSeq,
        };
        // Persist before committing in-memory state so failed writes never diverge.
        await this.storage.set({ [this.storageKey]: envelope });
      }

      this.settings = nextSettings;
      this.policyRev = nextPolicyRev;
      this.appliedSeq = nextAppliedSeq;

      for (const listener of this.listeners) {
        try {
          listener(cloneSettings(this.settings), this.appliedSeq);
        } catch {
          // Isolate listener errors from settings persistence.
        }
      }

      return cloneSettings(this.settings);
    } finally {
      release();
    }
  }
}

export function createSettingsStore(options: SettingsStoreOptions = {}): SettingsStore {
  return new SettingsStore(options);
}
