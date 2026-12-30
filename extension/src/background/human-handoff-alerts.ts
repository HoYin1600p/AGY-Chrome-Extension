/**
 * Toolbar attention badge, Chrome notifications, and overlay synchronization
 * helpers for `HumanHandoffManager`.
 */

import type { ApprovalId } from "../shared/generated/protocol.js";
import type { ApprovalHumanDetails, OpenHandoffRecord } from "./m4-ports.js";
import { truncate, type HandoffManagerContext } from "./human-handoff-types.js";

export const DEFAULT_NOTIFICATION_ICON = "icons/icon-128.png";

export async function refreshAttentionBadge(ctx: HandoffManagerContext): Promise<void> {
  if (!ctx.actionBadge?.setBadgeText) return;
  let total = 0;
  for (const entry of ctx.entriesByTab.values()) {
    if (entry.open) total += 1;
  }
  try {
    total += Math.max(0, ctx.getPendingApprovalCount());
  } catch {
    // Ignore badge provider errors.
  }
  try {
    if (total > 0) {
      await ctx.actionBadge.setBadgeText({ text: "!" });
      await ctx.actionBadge.setBadgeBackgroundColor?.({ color: "#dc2626" });
    } else {
      await ctx.actionBadge.setBadgeText({ text: "" });
    }
  } catch {
    // Non-fatal in environments without toolbar action API.
  }
}

export async function clearHandoffNotification(
  ctx: HandoffManagerContext,
  handoffId: string,
): Promise<void> {
  if (!ctx.notifications?.clear) return;
  try {
    await ctx.notifications.clear(`agy_handoff_${handoffId}`);
  } catch {
    // Non-fatal.
  }
}

export async function clearApprovalNotification(
  ctx: HandoffManagerContext,
  approvalId: ApprovalId,
): Promise<void> {
  if (!ctx.notifications?.clear) return;
  try {
    await ctx.notifications.clear(`agy_approval_${approvalId}`);
  } catch {
    // Non-fatal.
  }
}

export async function notifyHandoff(
  ctx: HandoffManagerContext,
  record: OpenHandoffRecord,
): Promise<void> {
  if (!ctx.notifications?.create) return;
  const notifId = `agy_handoff_${record.handoffId}`;
  try {
    const title = record.drainUnresolved
      ? `Action Needed (Tab ${record.tabId} — Draining)`
      : `Action Needed (Tab ${record.tabId})`;
    await ctx.notifications.create(notifId, {
      type: "basic",
      iconUrl: ctx.notificationIconUrl,
      title,
      message: truncate(record.reason || record.prompt, 240),
      priority: 2,
    });
  } catch {
    return;
  }
  const liveOpen = ctx.entriesByTab.get(record.tabId)?.open ?? null;
  if (!liveOpen || liveOpen.handoffId !== record.handoffId) {
    await clearHandoffNotification(ctx, record.handoffId);
  }
}

function isApprovalNotificationEligible(
  ctx: HandoffManagerContext,
  details: ApprovalHumanDetails,
  isStillPending?: () => boolean,
): boolean {
  if (details.expiresAtMs <= ctx.now()) return false;
  if (isStillPending) {
    let pending: boolean;
    try {
      pending = isStillPending();
    } catch {
      pending = false;
    }
    if (!pending) return false;
  }
  if (details.commandName === "browser_request_human") {
    const open = ctx.entriesByTab.get(details.tabId)?.open ?? null;
    if (!open || open.approvalId !== details.approvalId) {
      return false;
    }
  }
  return true;
}

export async function notifyPendingApproval(
  ctx: HandoffManagerContext,
  details: ApprovalHumanDetails,
  isStillPending?: () => boolean,
): Promise<void> {
  await refreshAttentionBadge(ctx);
  if (!ctx.notifications?.create) return;
  if (!isApprovalNotificationEligible(ctx, details, isStillPending)) return;
  try {
    await ctx.notifications.create(`agy_approval_${details.approvalId}`, {
      type: "basic",
      iconUrl: ctx.notificationIconUrl,
      title: `Approval Required (${details.commandName})`,
      message: truncate(details.summary || details.actionDescription, 240),
      priority: 2,
    });
  } catch {
    return;
  }
  if (!isApprovalNotificationEligible(ctx, details, isStillPending)) {
    await clearApprovalNotification(ctx, details.approvalId);
  }
}

export async function syncOverlayForTab(
  ctx: HandoffManagerContext,
  tabId: number,
  knownUrl?: string,
): Promise<boolean> {
  if (!ctx.overlaySync) return false;
  const entry = ctx.entriesByTab.get(tabId);
  const open = entry?.open ?? null;
  return ctx.overlaySync.syncTab(
    tabId,
    {
      paused: ctx.isGloballyPaused(),
      handoffState: open ? open.state : "active",
      reason: open?.reason,
      prompt: open?.prompt,
    },
    knownUrl,
  );
}

export async function syncAllOpenOverlays(ctx: HandoffManagerContext): Promise<void> {
  if (!ctx.overlaySync) return;
  const tasks: Promise<boolean>[] = [];
  for (const [tabId, entry] of ctx.entriesByTab.entries()) {
    if (entry.open) {
      tasks.push(syncOverlayForTab(ctx, tabId));
    }
  }
  await Promise.all(tasks);
}
