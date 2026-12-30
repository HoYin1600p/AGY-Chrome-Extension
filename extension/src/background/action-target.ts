/**
 * Leaf-verified pointer, focus, form, scroll, and wait-state targeting
 * built strictly against `ActionTargetResolverPort`.
 *
 * Security invariants:
 * - Frame origin policy is ALWAYS verified before descending into any iframe
 *   or OOPIF session (never touches disallowed, provisional, or degraded frames).
 * - Mandatory recursive recipient hit-testing runs even when `force: true`.
 * - Coordinate targets never scroll and require finite viewport coordinates.
 * - `resolveFocusedRecipient` inspects focus state directly and never clicks.
 */

import {
  inspectFormControl,
  inspectScrollTarget,
  inspectTargetForApproval,
  readContainerScroll,
  verifyFullSelectionOwned,
} from "./action-target-form-inspect.js";
import {
  getFocusedRef,
  inspectRefState,
  resolveFocusedRecipient,
} from "./action-target-hit-test.js";
import {
  resolvePointerTarget,
  revalidatePointerTarget,
} from "./action-target-resolve.js";
import type { CreateActionTargetOptions } from "./action-target-types.js";
import type {
  ActionTargetPort,
  ActionTargetResolverPort,
} from "./m3-ports.js";

export type { CreateActionTargetOptions };

export function createActionTarget(
  resolver: ActionTargetResolverPort,
  targetOptions: CreateActionTargetOptions = {},
): ActionTargetPort {
  const overlaySuppressor = targetOptions.overlaySuppressor;

  return {
    resolvePointerTarget: (tabId, documentGeneration, target, options, ctx) =>
      resolvePointerTarget(
        resolver,
        overlaySuppressor,
        tabId,
        documentGeneration,
        target,
        options,
        ctx,
      ),
    revalidatePointerTarget: (tabId, recipient, options, ctx) =>
      revalidatePointerTarget(resolver, overlaySuppressor, tabId, recipient, options, ctx),
    resolveFocusedRecipient: (tabId, documentGeneration, options, ctx) =>
      resolveFocusedRecipient(resolver, tabId, documentGeneration, options, ctx),
    inspectRefState: (tabId, documentGeneration, pinned, cdp, signal) =>
      inspectRefState(resolver, tabId, documentGeneration, pinned, cdp, signal),
    getFocusedRef: (tabId, documentGeneration, cdp, signal, cleanupHost) =>
      getFocusedRef(resolver, tabId, documentGeneration, cdp, signal, cleanupHost),
    inspectFormControl: (tabId, recipient, ctx, options) =>
      inspectFormControl(resolver, tabId, recipient, ctx, options),
    inspectScrollTarget: (tabId, documentGeneration, target, ctx) =>
      inspectScrollTarget(resolver, overlaySuppressor, tabId, documentGeneration, target, ctx),
    readContainerScroll: (tabId, recipient, containerBackendNodeId, ctx) =>
      readContainerScroll(resolver, tabId, recipient, containerBackendNodeId, ctx),
    verifyFullSelectionOwned: (tabId, recipient, ctx, options) =>
      verifyFullSelectionOwned(resolver, tabId, recipient, ctx, options),
    inspectTargetForApproval: (tabId, target, frameHint, cdp, signal, cleanupHost) =>
      inspectTargetForApproval({
        resolver,
        targetOptions,
        tabId,
        target,
        frameHint,
        cdp,
        signal,
        cleanupHost,
      }),
  };
}
