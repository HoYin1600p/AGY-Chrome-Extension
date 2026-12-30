/**
 * Persistent extension settings store (`chrome.storage.local`) synchronized
 * with the native host, with strict runtime validation, monotonic `policyRev`,
 * and Layer 2 domain-rule matching.
 *
 * Leaf-level module: MUST NOT import `action-executor`, `tab-scheduler`,
 * `target-resolver`, or `debugger-transport`.
 */

import type { ProtocolError, Settings } from "../shared/generated/protocol.js";
import { SETTINGS_STORAGE_KEY } from "./m4-constants.js";
import type { SettingsStorePort } from "./m4-ports.js";
import type { SessionStorageLike } from "./min-policy.js";
import {
  evaluateDomainRulesForUrl,
  isUrlExplicitlyBlockedByRules,
} from "./settings-store-domain-rules.js";
import {
  MAX_SCREENSHOT_MAX_DIMENSION,
  MIN_SCREENSHOT_MAX_DIMENSION,
  cloneSettings,
  createDefaultSettings,
  hasPolicyRelevantChange,
  isValidPersistedCounter,
  sanitizeSettingsForIpc,
  validateAndMergeSettings,
} from "./settings-store-validation.js";

export {
  MAX_SCREENSHOT_MAX_DIMENSION,
  MIN_SCREENSHOT_MAX_DIMENSION,
  cloneSettings,
  createDefaultSettings,
  evaluateDomainRulesForUrl,
  isUrlExplicitlyBlockedByRules,
  sanitizeSettingsForIpc,
};

interface PersistedSettingsEnvelope {
  readonly settings: Settings;
  readonly policyRev: number;
  readonly appliedSeq: number;
}

export interface SettingsStoreOptions {
  readonly storage?: SessionStorageLike;
  readonly storageKey?: string;
}

function parseStoredSettings(raw: unknown): Settings {
  try {
    return validateAndMergeSettings(createDefaultSettings(), raw as Partial<Settings>);
  } catch {
    return createDefaultSettings();
  }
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
      this.settings = parseStoredSettings(record.settings);
      if (isValidPersistedCounter(record.policyRev) && record.policyRev >= 1) {
        this.policyRev = record.policyRev;
      }
      if (isValidPersistedCounter(record.appliedSeq)) {
        this.appliedSeq = record.appliedSeq;
      }
      return;
    }

    // Legacy bare settings object fallback.
    this.settings = parseStoredSettings(stored);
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
