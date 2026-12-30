export {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  type ActionRunResult,
  type CachedTabMeta,
  DEADLINE_RESERVE_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  type DialogWitnessResult,
  HeldInputTracker,
  MAX_CLICK_COUNT,
  MAX_DELAY_MS,
  MAX_FORM_FIELDS,
  MAX_KEY_BYTES,
  MAX_POINTER_STEPS,
  MAX_TYPING_TEXT_BYTES,
  MAX_WAIT_TIMEOUT_MS,
  MIN_CLICK_COUNT,
  MIN_DELAY_MS,
  MIN_FORM_FIELDS,
  MIN_POINTER_STEPS,
  MIN_WAIT_TIMEOUT_MS,
  buildRequesterContext,
  buttonToButtonsMask,
  createInitialProgress,
  delayWithAbort,
  readTabMetadataSafe,
  resolveLiveDocGen,
} from "./action-dispatch-types.js";
export {
  validateCanonicalU64,
  validateClickInput,
  validateDialogGeneration,
  validateFillFormInput,
  validatePointerInput,
  validatePressKeyInput,
  validateRefTarget,
  validateScrollInput,
  validateTypeDelayBudget,
  validateTypeInput,
} from "./action-dispatch-validate.js";
export { validateWaitInput } from "./action-dispatch-validate-wait.js";
export {
  acquireActionOverlaySuppression,
  assertRecipientIdentityAndPolicy,
  assertTabUrlAllowed,
  executeActionInNormalLane,
  extractDialogActiveInfo,
  mapActionError,
} from "./action-dispatch-guards.js";
export {
  buildPostActionDelta,
  dispatchWithDialogWitness,
} from "./action-dispatch-dialog.js";
export { readRecipientApprovalLabel } from "./action-dispatch-labels.js";
export {
  type RunActionM4GateInput,
  inspectApprovalTarget,
  inspectScrollRefApprovalBinding,
  recipientToApprovalBinding,
  runActionM4Gate,
} from "./action-dispatch-approval.js";
export {
  type PreparedApprovalTarget,
  assertApprovalLabelUnchanged,
  assertExplicitAriaLabelMatches,
  assertRecipientMatchesApprovalBinding,
  assertScrollContainerMatchesApprovalBinding,
  normalizeApprovalLabelForComparison,
  prepareApprovalTarget,
  verifyPostGateRecipient,
} from "./action-dispatch-approval-verify.js";
