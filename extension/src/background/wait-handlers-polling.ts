import type { WaitOutput } from "../shared/generated/protocol.js";
import { resolveLiveDocGen } from "./action-dispatch.js";
import {
  type ActiveWaitContext,
  type WaitCondition,
  isRefStateSatisfied,
  makeStaleRefError,
  redactTextSnippet,
  runPollLoop,
} from "./wait-handlers-shared.js";

export async function waitForTextCondition(
  ctx: ActiveWaitContext,
  condition: Extract<WaitCondition, { kind: "text" }>,
): Promise<WaitOutput> {
  const { deps, tabId, lease, waitSignal, ownershipToken, assertLeaseCurrent, makeResult } = ctx;
  assertLeaseCurrent();
  await deps.attachmentCoordinator.ensureFullyPrepared(tabId, lease, deps.cdp, waitSignal);
  assertLeaseCurrent();

  return await runPollLoop(ctx, {
    timeoutMessage: "Text condition timed out",
    evaluate: async () => {
      const liveDocGen = resolveLiveDocGen(deps.policy, tabId, lease.documentGeneration);
      const res = await deps.targetResolver.evaluateTextPredicate(
        tabId,
        liveDocGen,
        condition.text,
        deps.cdp,
        waitSignal,
        ownershipToken,
      );
      assertLeaseCurrent();

      if (condition.present && res.evaluationComplete && res.matched) {
        return await makeResult(
          true,
          "Text present condition matched",
          redactTextSnippet(deps.redactor, res.matchedSnippet),
        );
      }
      if (!condition.present && res.evaluationComplete && !res.truncated && !res.matched) {
        return await makeResult(true, "Text absent condition matched");
      }
      return "sleep";
    },
    // Incomplete/failed eval must NEVER satisfy `present: false`.
    onOtherError: () => condition.present === false,
  });
}

export async function waitForRefStateCondition(
  ctx: ActiveWaitContext,
  condition: Extract<WaitCondition, { kind: "ref_state" }>,
): Promise<WaitOutput> {
  const { deps, tabId, lease, waitSignal, assertLeaseCurrent, makeResult } = ctx;
  assertLeaseCurrent();
  const prepared = await deps.attachmentCoordinator.ensureFullyPrepared(
    tabId,
    lease,
    deps.cdp,
    waitSignal,
  );
  assertLeaseCurrent();

  if (prepared.attachmentGeneration !== condition.expectedAttachmentGeneration) {
    throw makeStaleRefError(
      `Element ref "${condition.ref}" expected attachment generation "${condition.expectedAttachmentGeneration}" but current generation is "${prepared.attachmentGeneration}".`,
    );
  }

  const assertExpectedAttGen = (phase: string): void => {
    const liveAttGen = deps.attachmentCoordinator.getAttachmentGeneration(tabId);
    if (liveAttGen !== condition.expectedAttachmentGeneration) {
      throw makeStaleRefError(
        `Attachment generation changed while ${phase} "${condition.ref}".`,
      );
    }
  };

  const pinned = deps.targetResolver.pinRefIdentity(
    tabId,
    lease.documentGeneration,
    condition.ref,
    condition.expectedAttachmentGeneration,
  );

  return await runPollLoop(ctx, {
    timeoutMessage: `Ref "${condition.ref}" did not reach state "${condition.state}" before timeout`,
    beforeTick: () => assertExpectedAttGen("waiting on"),
    evaluate: async () => {
      const preDocGen = resolveLiveDocGen(deps.policy, tabId, lease.documentGeneration);
      const inspection = await deps.actionTarget.inspectRefState(
        tabId,
        preDocGen,
        pinned,
        deps.cdp,
        waitSignal,
      );
      assertLeaseCurrent();
      assertExpectedAttGen("inspecting");
      const postDocGen = resolveLiveDocGen(deps.policy, tabId, lease.documentGeneration);
      if (postDocGen !== preDocGen) {
        // Document generation changed mid-inspection; re-inspect instead of accepting stale state.
        return "retry_now";
      }
      if (isRefStateSatisfied(condition.state, inspection)) {
        return await makeResult(
          true,
          `Ref "${condition.ref}" reached state "${condition.state}"`,
        );
      }
      return "sleep";
    },
    onStaleError: (err) => {
      const postErrGen = deps.attachmentCoordinator.getAttachmentGeneration(tabId);
      if (postErrGen !== condition.expectedAttachmentGeneration) {
        throw err;
      }
    },
  });
}
