/**
 * Persistence, hydration, per-tab resolve locking, listener notification, and
 * read-only barrier queries for `HumanHandoffManager`.
 */

import type { CommandName, WaitCondition } from "../shared/generated/protocol.js";
import type { HandoffState, OpenHandoffRecord } from "./m4-ports.js";
import { refreshAttentionBadge } from "./human-handoff-alerts.js";
import {
  sanitizePersistedRecord,
  type HandoffManagerContext,
  type PersistedHandoffStore,
  type PersistedTabHandoffEntry,
} from "./human-handoff-types.js";

export function withTabResolveLock<T>(
  ctx: HandoffManagerContext,
  tabId: number,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = ctx.resolveChainByTab.get(tabId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  ctx.resolveChainByTab.set(tabId, chained);
  return prev.then(fn).finally(() => {
    release();
    if (ctx.resolveChainByTab.get(tabId) === chained) {
      ctx.resolveChainByTab.delete(tabId);
    }
  });
}

export function getOrCreateEntry(
  ctx: HandoffManagerContext,
  tabId: number,
): PersistedTabHandoffEntry {
  let entry = ctx.entriesByTab.get(tabId);
  if (!entry) {
    entry = { authorityRevision: 0, open: null };
    ctx.entriesByTab.set(tabId, entry);
  }
  return entry;
}

export function snapshotPersisted(ctx: HandoffManagerContext): PersistedHandoffStore {
  const byTab: Record<string, PersistedTabHandoffEntry> = {};
  for (const [tabId, entry] of ctx.entriesByTab.entries()) {
    const clearingId = ctx.pendingClears.get(tabId);
    const effectiveOpen =
      entry.open && clearingId === entry.open.handoffId ? null : entry.open;
    if (entry.authorityRevision === 0 && effectiveOpen === null) continue;
    byTab[String(tabId)] = {
      authorityRevision: entry.authorityRevision,
      open: effectiveOpen ? { ...effectiveOpen } : null,
    };
  }
  return { byTab };
}

export function persistState(ctx: HandoffManagerContext): Promise<void> {
  if (!ctx.storage) return Promise.resolve();
  const storage = ctx.storage;
  const nextPersist = ctx.persistChain
    .catch(() => undefined)
    .then(async () => {
      const snapshot = snapshotPersisted(ctx);
      await storage.set({ [ctx.storageKey]: snapshot });
    });
  ctx.persistChain = nextPersist.catch(() => undefined);
  return nextPersist;
}

export function persistStateWithTabClear(
  ctx: HandoffManagerContext,
  tabId: number,
  handoffId: string,
): Promise<boolean> {
  if (!ctx.storage) {
    const cur = ctx.entriesByTab.get(tabId)?.open;
    return Promise.resolve(
      Boolean(cur && cur.handoffId === handoffId && cur.state === "waiting_for_human"),
    );
  }
  const storage = ctx.storage;
  const nextPersist = ctx.persistChain
    .catch(() => undefined)
    .then(async () => {
      const curEntry = ctx.entriesByTab.get(tabId);
      if (
        !curEntry?.open ||
        curEntry.open.handoffId !== handoffId ||
        curEntry.open.state !== "waiting_for_human"
      ) {
        return false;
      }
      ctx.pendingClears.set(tabId, handoffId);
      try {
        const snapshot = snapshotPersisted(ctx);
        await storage.set({ [ctx.storageKey]: snapshot });
        return true;
      } catch (err) {
        if (ctx.pendingClears.get(tabId) === handoffId) {
          ctx.pendingClears.delete(tabId);
        }
        throw err;
      }
    });
  ctx.persistChain = nextPersist.then(
    () => undefined,
    () => undefined,
  );
  return nextPersist;
}

export function notifyListeners(
  ctx: HandoffManagerContext,
  tabId: number,
  record: OpenHandoffRecord | null,
): void {
  const copy = record ? { ...record } : null;
  for (const listener of ctx.listeners) {
    try {
      listener(tabId, copy);
    } catch (err) {
      console.warn("[agy-handoff] subscriber threw", err);
    }
  }
}

function parseAuthorityRevision(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function hydrateStoredEntry(
  ctx: HandoffManagerContext,
  rawTabId: string,
  rawEntry: unknown,
): boolean {
  const tabId = Number(rawTabId);
  if (!Number.isInteger(tabId) || tabId < 0) return false;
  if (ctx.preHydrationTouchedTabs.has(tabId)) return false;
  if (!rawEntry || typeof rawEntry !== "object") return false;

  const entryObj = rawEntry as { authorityRevision?: unknown; open?: unknown };
  const rev = parseAuthorityRevision(entryObj.authorityRevision);
  const rawOpen = sanitizePersistedRecord(entryObj.open);
  // Fresh service worker has zero in-flight operations; promote persisted
  // `handoff_pending` records so they never stay permanently wedged.
  let promoted = false;
  let open = rawOpen;
  if (rawOpen && rawOpen.state === "handoff_pending") {
    promoted = true;
    open = { ...rawOpen, state: "waiting_for_human" as const, drainUnresolved: false };
  }

  ctx.entriesByTab.set(tabId, {
    authorityRevision: open ? Math.max(rev, open.authorityRevision) : rev,
    open,
  });
  return promoted;
}

async function hydrateFromStorage(ctx: HandoffManagerContext): Promise<void> {
  let promotedAny = false;
  if (ctx.storage) {
    const raw = await ctx.storage.get(ctx.storageKey);
    const stored = raw?.[ctx.storageKey] as PersistedHandoffStore | undefined;
    if (stored && typeof stored === "object" && stored.byTab && typeof stored.byTab === "object") {
      for (const [rawTabId, rawEntry] of Object.entries(stored.byTab)) {
        if (hydrateStoredEntry(ctx, rawTabId, rawEntry)) {
          promotedAny = true;
        }
      }
    }
  }
  ctx.initialized = true;
  if (promotedAny) {
    await persistState(ctx);
  }
  await refreshAttentionBadge(ctx);
}

export async function ensureStoreInit(ctx: HandoffManagerContext): Promise<void> {
  if (ctx.initialized) return;
  if (ctx.initPromise) return ctx.initPromise;
  const pending = hydrateFromStorage(ctx);
  ctx.initPromise = pending;
  try {
    await pending;
  } catch (err) {
    if (ctx.initPromise === pending) {
      ctx.initPromise = null;
    }
    throw err;
  }
}

export function getTabState(ctx: HandoffManagerContext, tabId: number): HandoffState {
  return ctx.entriesByTab.get(tabId)?.open?.state ?? "active";
}

export function getTabAuthorityRevision(ctx: HandoffManagerContext, tabId: number): number {
  return ctx.entriesByTab.get(tabId)?.authorityRevision ?? 0;
}

export function getOpenHandoff(
  ctx: HandoffManagerContext,
  tabId: number,
): OpenHandoffRecord | null {
  const open = ctx.entriesByTab.get(tabId)?.open;
  return open ? { ...open } : null;
}

export function listOpenHandoffs(ctx: HandoffManagerContext): OpenHandoffRecord[] {
  const out: OpenHandoffRecord[] = [];
  for (const entry of ctx.entriesByTab.values()) {
    if (entry.open) out.push({ ...entry.open });
  }
  out.sort((a, b) => a.createdAtMs - b.createdAtMs || a.tabId - b.tabId);
  return out;
}

export function isAdmissionBlocked(ctx: HandoffManagerContext, tabId: number): boolean {
  return getTabState(ctx, tabId) !== "active";
}

export function isOperationAllowedDuringHandoff(
  ctx: HandoffManagerContext,
  tabId: number,
  commandName: CommandName,
  waitKind?: WaitCondition["kind"],
): boolean {
  if (!isAdmissionBlocked(ctx, tabId)) return true;
  if (commandName === "browser_request_human") return true;
  if (commandName === "browser_status" || commandName === "browser_tab_list") return true;
  if (commandName === "browser_wait" && waitKind === "approval") return true;
  return false;
}
