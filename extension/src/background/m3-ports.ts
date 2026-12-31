/**
 * Frozen Milestone 3 TypeScript port and contract definitions.
 *
 * Types-only module (zero runtime code, zero circular imports). Owned by the
 * coordinator after freeze so parallel Wave B slices compile cleanly against
 * one canonical set of cross-module interfaces.
 */

import type {
  AttachmentGeneration,
  ClickInput,
  ClickOutput,
  CoordinatePoint,
  DialogGeneration,
  DialogInfo,
  DialogInput,
  DocumentGeneration,
  ElementRef,
  Envelope,
  ErrorCode,
  ExecutionState,
  FillFormInput,
  FillFormOutput,
  LoadState,
  PointerInput,
  PointerOutput,
  PressKeyInput,
  PressKeyOutput,
  ReadTextOutput,
  RefTarget,
  ScrollInput,
  ScrollOutput,
  SessionHandle,
  SnapshotOutput,
  TabRuntimeState,
  TypeInput,
  TypeOutput,
  UntrustedPageContent,
  WaitInput,
  WaitOutput,
} from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import type { LeaseRecord, OwnershipToken } from "./min-policy.js";
import type {
  BoundingBox,
  ElementRefEntry,
  FrameEntry,
  LayoutMetrics,
  ReadTextOptions,
  SnapshotCaptureOptions,
} from "./target-resolver.js";

// ---------------------------------------------------------------------------
// Physical Attachment Identity, Readiness & Detach Accounting
// ---------------------------------------------------------------------------

/** Opaque identifier stable across warm reconnects, cold SW adoption, and takeover. */
export type PhysicalAttachmentId = string;

/** Three-tier readiness state plus verified detach lifecycle states. */
export type AttachmentReadiness =
  | "detached"
  | "detaching"
  | "detach_failed"
  | "physically_attached"
  | "dialog_observable"
  | "fully_prepared";

/**
 * Discriminator indicating who initiated a detach notification.
 * Kept strictly separate from `CdpDetachPayload.source: chrome.debugger.Debuggee`.
 */
export type DetachOrigin = "programmatic" | "browser";

/** Category of active user holding a physical attachment alive. */
export type AttachmentUserKind =
  | "read"
  | "screenshot"
  | "action"
  | "drain"
  | "dialog"
  | "wait";

/** Disposable token representing one active attachment user. */
export interface AttachmentUserToken {
  readonly id: string;
  readonly tabId: number;
  readonly kind: AttachmentUserKind;
  readonly physicalAttachId: PhysicalAttachmentId;
  release(): void;
}

/** Two-step logical generation reservation for takeover / warm reconnect. */
export interface ReservedLogicalGeneration {
  readonly tabId: number;
  readonly physicalAttachId: PhysicalAttachmentId;
  readonly previousGeneration?: AttachmentGeneration;
  readonly nextGeneration: AttachmentGeneration;
}

/** Result of reconciling a tab's physical attachment on startup or reconnect. */
export interface AttachmentReconcileResult {
  readonly mode: "warm_reconnect" | "cold_adoption" | "detached" | "none";
  readonly physicalAttachId?: PhysicalAttachmentId;
  readonly previousGeneration?: AttachmentGeneration;
  readonly nextGeneration?: AttachmentGeneration;
  readonly dialogDeferredPrep: boolean;
}

export interface DetachTabOptions {
  readonly force?: boolean;
  readonly expectedLogicalGeneration?: AttachmentGeneration;
  readonly expectedPhysicalAttachId?: PhysicalAttachmentId;
  readonly origin?: DetachOrigin;
}

// ---------------------------------------------------------------------------
// Requester Identity & Serialized Dialog State Machine
// ---------------------------------------------------------------------------

/** Authenticated requester identity used to gate dialog payload disclosure. */
export interface RequesterContext {
  readonly clientSessionId?: string;
  readonly connectionId?: string;
  readonly session?: SessionHandle;
}

/** Ordered dialog lifecycle state machine. */
export type DialogState = "absent" | "open" | "handling" | "uncertain" | "closed";

/** Internal active dialog record bound to a physical attachment. */
export interface ActiveDialogRecord {
  readonly tabId: number;
  readonly physicalAttachId: PhysicalAttachmentId;
  readonly dialogGeneration: DialogGeneration;
  readonly state: DialogState;
  readonly info: DialogInfo;
  readonly originatingFrameId?: string;
  readonly originatingOriginAllowed: boolean;
  readonly openedSeq: number;
}

/** Result returned by `DialogCoordinatorPort.handleDialog`. */
export interface DialogHandleResult {
  readonly tabId: number;
  readonly dialogGeneration: DialogGeneration;
  readonly handled: true;
  readonly accepted: boolean;
  readonly followUpDialog: DialogInfo | null;
}

export interface DialogOpeningEvent {
  readonly tabId: number;
  readonly physicalAttachId: PhysicalAttachmentId;
  readonly dialogGeneration: DialogGeneration;
  readonly info: DialogInfo;
  readonly openedSeq: number;
}

// ---------------------------------------------------------------------------
// Action Progress, Cleanup Context & Operation Context
// ---------------------------------------------------------------------------

export type ActionPhase = "preparing" | "dispatched" | "confirmed" | "completed";

export type CompletionWitnessKind =
  | "decisive_dispatched_or_settled"
  | "settled"
  | "verified";

/** Mutable progress record driving strict 3-way error/outcome classification. */
export interface ActionProgress {
  phase: ActionPhase;
  mutatingDispatched: boolean;
  decisiveDispatched: boolean;
  confirmed: boolean;
  witnessKind: CompletionWitnessKind;
  stepsCompleted: number;
  charsTyped?: number;
  fieldsCompleted?: number;
  interruptedByDialog?: DialogInfo;
  lastErrorCode?: ErrorCode;
}

/** Context passed to deferred cleanup hooks after drain and dialog clear. */
export interface CleanupDispatchContext {
  readonly tabId: number;
  readonly physicalAttachId: PhysicalAttachmentId;
  /** Always resolves the live logical generation at cleanup dispatch time. */
  getCurrentAttachmentGeneration(): AttachmentGeneration | undefined;
  readonly cdp: CdpPort;
}

export type OperationCleanupFn = (ctx: CleanupDispatchContext) => Promise<void>;

export interface TrackRawOperationOptions {
  readonly kind?: "cdp" | "navigation" | "other";
}

/** Scheduler-owned execution context passed to normal-lane operations. */
export interface OperationContext {
  readonly tabId: number;
  readonly physicalAttachId: PhysicalAttachmentId;
  getAttachmentGeneration(): AttachmentGeneration | undefined;
  getLiveDocumentGeneration?(): DocumentGeneration | undefined;
  assertDocumentGeneration?(expectedDocGen: DocumentGeneration): void;
  /** Dialog-aware CDP port registering waiters before dispatching raw commands. */
  readonly scopedCdp: CdpPort;
  readonly signal: AbortSignal;
  readonly progress: ActionProgress;
  readonly deadlineAtMs: number;
  /** Tracks non-CDP promises (chrome.tabs.*, navigation settlement, delays). */
  trackRawOperation<T>(
    label: string,
    factory: () => Promise<T>,
    options?: TrackRawOperationOptions,
  ): Promise<T>;
  isTerminated(): boolean;
  assertActive(): void;
  registerCleanup(key: string, fn: OperationCleanupFn): void;
  unregisterCleanup(key: string): void;
}

// ---------------------------------------------------------------------------
// Leaf Recipient Identity, Geometry, Form & Wait Inspection Types
// ---------------------------------------------------------------------------

/** Ancestor frame dependency captured independently of bounding-box availability. */
export interface RecipientAncestorDep {
  readonly frameId: string;
  readonly sessionId: string | null;
  readonly sessionIncarnation: number | null;
  readonly childDocRevision: number;
}

/** Verified leaf recipient identity pinned across multi-step input dispatches. */
export interface ValidatedRecipient {
  readonly tabId: number;
  readonly attachmentGeneration: AttachmentGeneration;
  readonly documentGeneration: DocumentGeneration;
  readonly frameId: string;
  readonly sessionId: string | null;
  readonly sessionIncarnation: number | null;
  readonly origin: string;
  readonly backendNodeId: number;
  readonly pinnedBackendNodeId?: number;
  readonly pinnedLabelBackendNodeId?: number;
  readonly associatedControlBackendNodeId?: number;
  readonly actionableOwnerBackendNodeId?: number;
  readonly childDocRevision: number;
  readonly ancestorFrameDeps: ReadonlyArray<RecipientAncestorDep>;
  readonly point?: CoordinatePoint;
  readonly editable?: boolean;
  readonly tagName?: string;
  readonly inputType?: string;
  readonly sensitive?: boolean;
}

/** Pinned snapshot reference identity surviving 2,000-node ref-map replacement. */
export interface PinnedRefIdentity {
  readonly ref: ElementRef;
  readonly tabId: number;
  readonly attachmentGeneration: AttachmentGeneration;
  readonly documentGeneration: DocumentGeneration;
  readonly frameId: string;
  readonly sessionId: string | null;
  readonly sessionIncarnation: number | null;
  readonly origin: string;
  readonly backendNodeId: number;
  readonly childDocRevision: number;
  readonly ancestorFrameDeps: ReadonlyArray<RecipientAncestorDep>;
}

/** Strict visual-viewport metrics for mutation targeting (no silent fallbacks). */
export interface StrictViewportMetrics {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly pageX: number;
  readonly pageY: number;
  /** Optional; M2 removes the DPR evaluation from `getStrictViewport` (until then the resolver still evaluates DPR). */
  readonly devicePixelRatio?: number;
  readonly zoom: number;
}

/** Positive DOM inspection result for `browser_wait(ref_state)`. */
export interface RefStateInspection {
  readonly exists: boolean;
  readonly attached: boolean;
  readonly visible: boolean;
  readonly enabled: boolean;
  readonly origin?: string;
  readonly frameId?: string;
  readonly reason?:
    | "disconnected"
    | "not_found"
    | "doc_replaced"
    | "session_inaccessible"
    | "hidden"
    | "ok";
}

export interface SelectOptionInfo {
  readonly index: number;
  readonly value: string;
  readonly text: string;
  readonly disabled: boolean;
  readonly groupDisabled: boolean;
}

export interface FormControlInspection {
  readonly tagName: string;
  readonly inputType: string;
  readonly disabled: boolean;
  readonly readOnly?: boolean;
  readonly contentEditable?: boolean;
  readonly multiple: boolean;
  readonly checked?: boolean;
  readonly value: string;
  readonly selectedIndex?: number;
  readonly options?: ReadonlyArray<SelectOptionInfo>;
  readonly sensitive?: boolean;
  readonly isFocused?: boolean;
  readonly explicitAriaLabel?: string;
}

export interface ScrollTargetInspection {
  readonly isScrollableElement: boolean;
  readonly containerBackendNodeId?: number;
  readonly scrollLeft: number;
  readonly scrollTop: number;
  readonly maxScrollLeft: number;
  readonly maxScrollTop: number;
  readonly point: CoordinatePoint;
  readonly recipient: ValidatedRecipient;
}

export interface TextPredicateResult {
  readonly evaluationComplete: boolean;
  readonly matched: boolean;
  readonly truncated: boolean;
  readonly matchedSnippet?: UntrustedPageContent;
}

export interface ExpectedExplicitAriaLabel {
  readonly initial?: string;
  readonly approvedLabel?: string;
}

export interface InspectFormControlOptions {
  readonly deferRelease?: boolean;
  readonly skipEditableValue?: boolean;
  readonly skipValue?: boolean;
  readonly skipLabelRedirect?: boolean;
}

export interface VerifySelectionOptions {
  readonly expectedExplicitAriaLabel?: ExpectedExplicitAriaLabel;
  readonly allowedSensitive?: boolean;
}

export interface ResolvePointerOptions {
  readonly force?: boolean;
  readonly allowScroll?: boolean;
  readonly allowLabelHit?: boolean;
  readonly labelForBackendNodeId?: number;
  readonly allowDifferentNode?: boolean;
}

export interface ResolveFocusedOptions {
  readonly requireEditable?: boolean;
  readonly expectedTarget?: RefTarget | null;
  readonly expectedRecipient?: ValidatedRecipient | null;
  readonly allowAncestorMatch?: boolean;
}

export interface WaitLoadStateOptions {
  readonly requireFreshAfter?: number;
}

export interface WaitLoadStateResult {
  readonly satisfied: boolean;
  readonly loaderId: string | null;
}

// ---------------------------------------------------------------------------
// Cross-Module Port Interfaces
// ---------------------------------------------------------------------------

/** Coordinates physical attachment state, 3-tier readiness, and detach rules. */
export interface AttachmentCoordinatorPort {
  getReadiness(tabId: number): AttachmentReadiness;
  getPhysicalAttachId(tabId: number): PhysicalAttachmentId | undefined;
  getAttachmentGeneration(tabId: number): AttachmentGeneration | undefined;
  attachOnly(
    tabId: number,
    lease: LeaseRecord,
    signal: AbortSignal,
  ): Promise<{ physicalAttachId: PhysicalAttachmentId; attachmentGeneration: AttachmentGeneration }>;
  ensureDialogObservable(
    tabId: number,
    lease: LeaseRecord,
    signal: AbortSignal,
  ): Promise<{ physicalAttachId: PhysicalAttachmentId; attachmentGeneration: AttachmentGeneration }>;
  ensureFullyPrepared(
    tabId: number,
    lease: LeaseRecord,
    cdp: CdpPort | undefined,
    signal: AbortSignal,
  ): Promise<{ physicalAttachId: PhysicalAttachmentId; attachmentGeneration: AttachmentGeneration }>;
  reserveLogicalGeneration(tabId: number): Promise<ReservedLogicalGeneration | undefined>;
  commitLogicalGeneration(reservation: ReservedLogicalGeneration): boolean;
  abortReservedGeneration(reservation: ReservedLogicalGeneration): void;
  detachTab(tabId: number, reason: string, options?: DetachTabOptions): Promise<boolean>;
  emergencyDetachAll(): Promise<void>;
  registerUser(tabId: number, kind: AttachmentUserKind): AttachmentUserToken;
  countOtherUsers(tabId: number, excludeIds: ReadonlySet<string>): number;
  isRecoveryEligible(tabId: number, excludeIds: ReadonlySet<string>): boolean;
  reconcileAttachment(
    tabId: number,
    lease: LeaseRecord,
    liveAttached: boolean,
    preDetachEpoch?: number,
    options?: { isCurrent?: () => boolean },
  ): Promise<AttachmentReconcileResult>;
  markUnprepared(tabId: number): void;
  onPhysicalDetach(
    tabId: number,
    origin: DetachOrigin,
    reason: string,
    expectedLogicalGen?: AttachmentGeneration,
  ): void;
  subscribePhysicalLifecycle?(listener: {
    onAttach?: (tabId: number, physicalAttachId: PhysicalAttachmentId) => void;
    onDetach?: (tabId: number, physicalAttachId?: PhysicalAttachmentId) => void;
  }): () => void;
}

/** Manages serialized dialog opening, persistence, handling, and privacy. */
export interface DialogCoordinatorPort {
  getActiveDialog(tabId: number): ActiveDialogRecord | undefined;
  getDialogInfoForRequester(
    tabId: number,
    requester: RequesterContext,
  ): DialogInfo | null;
  listActiveDialogsForRequester(requester: RequesterContext): DialogInfo[];
  hasActiveDialog(tabId: number): boolean;
  handleDialog(
    tabId: number,
    input: DialogInput,
    lease: LeaseRecord,
    requester: RequesterContext,
    signal: AbortSignal,
  ): Promise<DialogHandleResult>;
  waitForDialogState(
    tabId: number,
    active: boolean,
    signal: AbortSignal,
  ): Promise<DialogInfo | null>;
  subscribeDialogOpening(
    tabId: number,
    listener: (event: DialogOpeningEvent) => void,
  ): () => void;
  onPhysicalAttach(tabId: number, physicalAttachId: PhysicalAttachmentId): void;
  onPhysicalDetach(
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    origin: DetachOrigin,
  ): void;
  onLogicalGenerationRotated?(
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    nextLogicalGen: AttachmentGeneration,
  ): void;
  clearDialogForTab?(tabId: number, origin: DetachOrigin): void;
  adoptPersistedDialog(
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    previousLogicalGen: AttachmentGeneration,
  ): Promise<ActiveDialogRecord | undefined>;
}

/** Tracks top-frame loader identity, pending navigation, and lifecycle events. */
export interface LifecycleTrackerPort {
  onTabPrepared(tabId: number, physicalAttachId: PhysicalAttachmentId): void;
  setTopFrameId?(tabId: number, frameId: string): void;
  onPhysicalDetach(tabId: number): void;
  markPendingNavigation(tabId: number, reason?: string, targetUrl?: string): number | void;
  clearPendingNavigation(tabId: number, expectedEpoch?: number): void;
  hasUnresolvedNavigation(tabId: number): boolean;
  getCurrentLoaderId(tabId: number): string | null;
  waitForLoadState(
    tabId: number,
    state: LoadState,
    signal: AbortSignal,
    options?: WaitLoadStateOptions,
  ): Promise<WaitLoadStateResult>;
}

/**
 * Narrow resolver surface consumed by `action-target.ts`, `wait-handlers.ts`,
 * and `attachment-coordinator.ts`. All CDP-issuing calls accept an explicit
 * optional `cdp` port (never mutating a global transport override).
 */
export interface ActionTargetResolverPort {
  ensureTabPrepared(
    tabId: number,
    signal?: AbortSignal,
    options?: {
      cdp?: CdpPort;
      physicalAttachId?: PhysicalAttachmentId;
      ownershipToken?: OwnershipToken;
    },
  ): Promise<AttachmentGeneration>;
  rotateLogicalGeneration(tabId: number, newGeneration: AttachmentGeneration): void;
  refreshFrameTreeForAction(
    tabId: number,
    attachmentGeneration: AttachmentGeneration,
    cdp?: CdpPort,
    signal?: AbortSignal,
  ): Promise<FrameEntry>;
  captureSnapshot(
    tabId: number,
    documentGeneration: DocumentGeneration,
    options?: SnapshotCaptureOptions,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<{ snapshot: SnapshotOutput; visibleRefs: ElementRefEntry[]; publish?: () => boolean }>;
  readText(
    tabId: number,
    documentGeneration: DocumentGeneration,
    options?: ReadTextOptions,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<ReadTextOutput>;
  refreshRefBoxes(
    tabId: number,
    documentGeneration: DocumentGeneration,
    refs: ElementRefEntry[],
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<ElementRefEntry[]>;
  verifyScreenshotFramePolicy(
    tabId: number,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<{ attachmentGeneration: AttachmentGeneration }>;
  getLayoutMetrics(
    tabId: number,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<LayoutMetrics>;
  getStrictViewport(
    tabId: number,
    cdp?: CdpPort,
    signal?: AbortSignal,
  ): Promise<StrictViewportMetrics>;
  evaluateTextPredicate(
    tabId: number,
    documentGeneration: DocumentGeneration,
    text: string,
    cdp?: CdpPort,
    signal?: AbortSignal,
    ownershipToken?: OwnershipToken,
  ): Promise<TextPredicateResult>;
  pinRefIdentity(
    tabId: number,
    documentGeneration: DocumentGeneration,
    ref: ElementRef,
    expectedAttachmentGeneration: AttachmentGeneration,
  ): PinnedRefIdentity;
  isFrameAndAncestorsAllowedById(tabId: number, frameId: string): boolean;
  hasFrameTree?(tabId: number): boolean;
  /** Returns `true` only when a non-empty ref map is published for `(currentAttachmentGeneration, docGen)`. Absent means unknown; callers keep conservative behavior. */
  hasPublishedRefsForDoc?(tabId: number, docGen: DocumentGeneration): boolean;
  markUnprepared?(tabId: number): void;
  getRootFrameId?(tabId: number): string | undefined;
  getTabNavRevision?(tabId: number): number;
  getFrameEntry(tabId: number, frameId: string): FrameEntry | undefined;
  getSessionIncarnation(tabId: number, sessionId: string | null): number | null;
  getChildDocRevision(tabId: number, frameId: string): number;
  captureAncestorFrameDeps(
    tabId: number,
    frameId: string,
  ): ReadonlyArray<RecipientAncestorDep>;
  findActiveRefByBackendNode(
    tabId: number,
    documentGeneration: DocumentGeneration,
    frameId: string,
    backendNodeId: number,
  ): ElementRefEntry | undefined;
  projectBoxToRoot(
    tabId: number,
    frameId: string,
    box: BoundingBox,
    cdp?: CdpPort,
    signal?: AbortSignal,
  ): Promise<BoundingBox | null>;
}

/** Leaf-verified pointer, focus, form, scroll, and wait-state targeting port. */
export interface ActionTargetPort {
  resolvePointerTarget(
    tabId: number,
    documentGeneration: DocumentGeneration,
    target: RefTarget,
    options: ResolvePointerOptions,
    ctx: OperationContext,
  ): Promise<ValidatedRecipient>;
  revalidatePointerTarget(
    tabId: number,
    recipient: ValidatedRecipient,
    options: ResolvePointerOptions,
    ctx: OperationContext,
  ): Promise<ValidatedRecipient>;
  resolveFocusedRecipient(
    tabId: number,
    documentGeneration: DocumentGeneration,
    options: ResolveFocusedOptions,
    ctx: OperationContext,
  ): Promise<ValidatedRecipient>;
  inspectRefState(
    tabId: number,
    documentGeneration: DocumentGeneration,
    pinned: PinnedRefIdentity,
    cdp: CdpPort,
    signal: AbortSignal,
  ): Promise<RefStateInspection>;
  getFocusedRef(
    tabId: number,
    documentGeneration: DocumentGeneration,
    cdp: CdpPort,
    signal: AbortSignal,
    cleanupHost?: Pick<OperationContext, "registerCleanup" | "unregisterCleanup">,
  ): Promise<ElementRef | null>;
  inspectFormControl(
    tabId: number,
    recipient: ValidatedRecipient,
    ctx: OperationContext,
    options?: InspectFormControlOptions,
  ): Promise<FormControlInspection>;
  inspectScrollTarget(
    tabId: number,
    documentGeneration: DocumentGeneration,
    target: RefTarget | null | undefined,
    ctx: OperationContext,
  ): Promise<ScrollTargetInspection>;
  readContainerScroll?(
    tabId: number,
    recipient: ValidatedRecipient,
    containerBackendNodeId: number,
    ctx: OperationContext,
  ): Promise<{
    scrollLeft: number;
    scrollTop: number;
    maxScrollLeft: number;
    maxScrollTop: number;
  }>;
  verifyFullSelectionOwned(
    tabId: number,
    recipient: ValidatedRecipient,
    ctx: OperationContext,
    options?: VerifySelectionOptions,
  ): Promise<boolean>;
  inspectTargetForApproval?(
    tabId: number,
    target: RefTarget,
    frameHint?: string | null,
    cdp?: CdpPort,
    signal?: AbortSignal,
    cleanupHost?: Pick<OperationContext, "registerCleanup" | "unregisterCleanup">,
  ): Promise<{
    readonly frameId: string;
    readonly sessionId: string | null;
    readonly sessionIncarnation: number | null;
    readonly childDocRevision: number;
    readonly backendNodeId: number;
    readonly ancestorFrameDeps: ReadonlyArray<RecipientAncestorDep>;
    readonly sensitive: boolean;
    readonly label?: string;
    readonly associatedControlAbsent?: boolean;
    readonly origin: string;
  }>;
}

export interface TabRuntimeStateSnapshot {
  readonly execution: ExecutionState;
  readonly activeDialogGeneration: DialogGeneration | null;
  readonly state: TabRuntimeState;
}

/** Two-lane per-tab scheduler enforcing `idle -> executing -> draining -> idle`. */
export interface TabSchedulerPort {
  getExecutionState(tabId: number): ExecutionState;
  assertNoActiveDialog(tabId: number): void;
  raceWithDialogOpen<T>(
    tabId: number,
    factory: (scopedCdp: CdpPort, opSignal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T>;
  runNormalLane<T>(
    tabId: number,
    lease: LeaseRecord,
    deadlineAtMs: number,
    signal: AbortSignal,
    op: (ctx: OperationContext) => Promise<T>,
  ): Promise<T>;
  registerResource(
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    key: string,
    cleanup: OperationCleanupFn,
  ): void;
  ensureFocusEmulation(tabId: number, ctx: OperationContext): Promise<void>;
  onTabRemoved(tabId: number): void;
  onEmergencyStop(): void;
  getRuntimeStateSnapshot(tabId: number): TabRuntimeStateSnapshot;
}

export type RequestEnvelope = Extract<Envelope, { kind: "request" }>;

/** Facade executing the 6 trusted M3 action commands inside the normal lane. */
export interface ActionExecutorPort {
  click(
    env: RequestEnvelope,
    params: ClickInput,
    lease: LeaseRecord,
    deadlineAtMs: number,
    signal: AbortSignal,
  ): Promise<ClickOutput>;
  type(
    env: RequestEnvelope,
    params: TypeInput,
    lease: LeaseRecord,
    deadlineAtMs: number,
    signal: AbortSignal,
  ): Promise<TypeOutput>;
  pressKey(
    env: RequestEnvelope,
    params: PressKeyInput,
    lease: LeaseRecord,
    deadlineAtMs: number,
    signal: AbortSignal,
  ): Promise<PressKeyOutput>;
  fillForm(
    env: RequestEnvelope,
    params: FillFormInput,
    lease: LeaseRecord,
    deadlineAtMs: number,
    signal: AbortSignal,
  ): Promise<FillFormOutput>;
  pointer(
    env: RequestEnvelope,
    params: PointerInput,
    lease: LeaseRecord,
    deadlineAtMs: number,
    signal: AbortSignal,
  ): Promise<PointerOutput>;
  scroll(
    env: RequestEnvelope,
    params: ScrollInput,
    lease: LeaseRecord,
    deadlineAtMs: number,
    signal: AbortSignal,
  ): Promise<ScrollOutput>;
}

/** Cancellable non-mutating wait observer running outside the normal lane. */
export interface WaitHandlersPort {
  wait(
    env: RequestEnvelope,
    params: WaitInput,
    lease: LeaseRecord,
    deadlineAtMs: number,
    signal: AbortSignal,
  ): Promise<WaitOutput>;
}
