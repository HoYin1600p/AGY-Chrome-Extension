import type { UploadFilesOutput } from "../shared/generated/protocol.js";
import { type ActionDeltaRedactor } from "./action-delta.js";
import {
  assertRecipientIdentityAndPolicy,
  assertTabUrlAllowed,
  buildPostActionDelta,
  buildRequesterContext,
  mapActionError,
  readTabMetadataSafe,
  resolveLiveDocGen,
  validateRefTarget,
} from "./action-dispatch.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  ActionTargetPort,
  ActionTargetResolverPort,
  AttachmentCoordinatorPort,
  DialogCoordinatorPort,
  LifecycleTrackerPort,
  OperationContext,
  TabSchedulerPort,
  ValidatedRecipient,
} from "./m3-ports.js";
import { FILE_SCHEME_ACCESS_REQUIRED_MESSAGE } from "./m4-constants.js";
import type {
  M4GatePort,
  ResolvedTargetBinding,
  UploadDispatchRequest,
  UploadHandlerPort,
} from "./m4-ports.js";
import { type LeaseRecord, type MinPolicy, PolicyError, makeProtocolError } from "./min-policy.js";
import { computeNormalizedParamsHash } from "./policy-engine.js";
import type { PostActionSnapshotSettleConfig } from "./post-action-snapshot-settle.js";
import { validateOptionalBoolean } from "./post-action-snapshot-validate.js";
import { isSensitiveInputAttrs } from "./sensitive-input.js";
import type { TabsApiLike } from "./tab-handlers.js";
import type { OverlaySuppressor } from "./target-resolver.js";
import { dispatchFileChooserUpload } from "./upload-handler-chooser.js";
import {
  assertUploadLeaseCurrent,
  describeUploadNode,
  findUniqueDescendantFileInput,
  isFileInputNode,
  isFileSchemeNotAllowedError,
  isNonFileFormControl,
  isPathStrictlyInsideStagingRoot,
  validateStagedPayload,
} from "./upload-handler-helpers.js";

export { isPathStrictlyInsideStagingRoot };

export interface UploadHandlerDeps {
  readonly policy: MinPolicy;
  readonly tabsApi?: TabsApiLike;
  readonly targetResolver: ActionTargetResolverPort;
  readonly actionTarget: ActionTargetPort;
  readonly attachmentCoordinator: AttachmentCoordinatorPort;
  readonly dialogCoordinator: DialogCoordinatorPort;
  readonly lifecycleTracker?: LifecycleTrackerPort;
  readonly scheduler: TabSchedulerPort;
  readonly getStagingRoot: () => string | null | undefined;
  readonly getAuthorityRevision?: (tabId: number) => number;
  readonly isAllowedFileSchemeAccess?: () => Promise<boolean>;
  readonly isPaused?: () => boolean;
  readonly now?: () => number;
  readonly redactor?: ActionDeltaRedactor;
  readonly rawCdp?: CdpPort;
  readonly overlaySuppressor?: OverlaySuppressor;
  readonly snapshotSettleConfig?: PostActionSnapshotSettleConfig;
}

type UploadTargetPlan =
  | {
      readonly mode: "direct_input" | "descendant_input";
      readonly fileInputBackendNodeId: number;
      readonly tagName: string;
      readonly inputType: string;
    }
  | {
      readonly mode: "file_chooser";
      readonly tagName: string;
      readonly inputType: string;
    };

function assertMultipleAllowed(fileCount: number, attrs: Record<string, string>): void {
  if (fileCount > 1 && !("multiple" in attrs)) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        'Target <input type="file"> does not accept multiple files.',
        "not_started",
        false,
      ),
    );
  }
}

async function classifyUploadTarget(
  deps: UploadHandlerDeps,
  ctx: OperationContext,
  cdpTarget: chrome.debugger.DebuggerSession,
  binding: ResolvedTargetBinding,
  attachmentGeneration: string,
  fileCount: number,
): Promise<UploadTargetPlan> {
  const { nodeName, attrs } = await describeUploadNode(
    ctx,
    cdpTarget,
    binding.backendNodeId,
    attachmentGeneration,
  );
  const tagName = nodeName.toLowerCase();
  const inputType = (attrs.type ?? "").toLowerCase();

  if (isFileInputNode(nodeName, attrs)) {
    assertMultipleAllowed(fileCount, attrs);
    return {
      mode: "direct_input",
      fileInputBackendNodeId: binding.backendNodeId,
      tagName,
      inputType,
    };
  }
  if (isNonFileFormControl(nodeName, attrs)) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        `Upload target must be an <input type="file"> element (got <${tagName} type="${attrs.type ?? ""}">).`,
        "not_started",
        false,
      ),
    );
  }

  const descendant = await findUniqueDescendantFileInput(
    ctx,
    cdpTarget,
    binding.backendNodeId,
    attachmentGeneration,
  );
  if (descendant) {
    assertMultipleAllowed(fileCount, descendant.attrs);
    return {
      mode: "descendant_input",
      fileInputBackendNodeId: descendant.backendNodeId,
      tagName,
      inputType,
    };
  }

  const hasEventSub =
    typeof deps.rawCdp?.onEvent === "function" || typeof ctx.scopedCdp.onEvent === "function";
  if (typeof deps.actionTarget.resolvePointerTarget === "function" && hasEventSub) {
    return { mode: "file_chooser", tagName, inputType };
  }

  throw new PolicyError(
    makeProtocolError(
      "INVALID_PARAMS",
      `Upload target must be an <input type="file"> element (got <${tagName} type="${attrs.type ?? ""}">).`,
      "not_started",
      false,
    ),
  );
}

async function inspectUploadBinding(
  deps: UploadHandlerDeps,
  ctx: OperationContext,
  request: UploadDispatchRequest,
  liveDocGen: string,
  attachmentGeneration: string,
): Promise<ResolvedTargetBinding> {
  if (typeof deps.actionTarget.inspectTargetForApproval === "function") {
    return deps.actionTarget.inspectTargetForApproval(
      request.tabId,
      request.target,
      request.target.type === "ref" ? request.target.frameId ?? null : null,
      ctx.scopedCdp,
      ctx.signal,
      ctx,
    );
  }
  if (request.target.type !== "ref") {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        'File upload target must resolve to an <input type="file"> element.',
        "not_started",
        false,
      ),
    );
  }
  const pinned = deps.targetResolver.pinRefIdentity(
    request.tabId,
    liveDocGen,
    request.target.ref,
    request.target.expectedAttachmentGeneration,
  );
  const targetSession: chrome.debugger.DebuggerSession = pinned.sessionId
    ? { tabId: request.tabId, sessionId: pinned.sessionId }
    : { tabId: request.tabId };
  const { nodeName, attrs } = await describeUploadNode(
    ctx,
    targetSession,
    pinned.backendNodeId,
    attachmentGeneration,
  );
  return {
    frameId: pinned.frameId,
    sessionId: pinned.sessionId,
    sessionIncarnation: pinned.sessionIncarnation,
    childDocRevision: pinned.childDocRevision,
    backendNodeId: pinned.backendNodeId,
    ancestorFrameDeps: pinned.ancestorFrameDeps,
    sensitive: isSensitiveInputAttrs(nodeName, attrs),
    label: attrs.name ?? attrs.id,
    origin: pinned.origin,
  };
}

async function runUploadGate(
  deps: UploadHandlerDeps,
  gate: M4GatePort,
  request: UploadDispatchRequest,
  lease: LeaseRecord,
  binding: ResolvedTargetBinding,
  meta: {
    attachmentGeneration: string;
    liveDocGen: string;
    fallbackUrl: string;
    fileNames: string[];
    totalBytes: number;
    mode: UploadTargetPlan["mode"];
  },
): Promise<void> {
  const normalizedParamsHash = await computeNormalizedParamsHash("browser_upload_files", {
    tabId: request.tabId,
    target: request.target,
    stagingIds: request.stagingIds,
    dispatchEvents: request.dispatchEvents === true,
    ...(request.includeSnapshot === true ? { includeSnapshot: true } : {}),
  });
  const gateOrigin =
    binding.origin && binding.origin !== "opaque" ? binding.origin : meta.fallbackUrl;
  const authorityRevision = deps.getAuthorityRevision?.(request.tabId) ?? 0;
  const suffix = meta.fileNames.length === 1 ? "" : "s";
  const actionDescription =
    meta.mode === "file_chooser"
      ? `Click upload target and set ${meta.fileNames.length} file(s) via intercepted file chooser`
      : `Set ${meta.fileNames.length} file(s) on <input type="file">`;
  const gateRes = await gate.checkOrConsume({
    context: "normal_lane",
    tabId: request.tabId,
    commandName: "browser_upload_files",
    origin: gateOrigin,
    targetOrigins: [gateOrigin],
    normalizedParamsHash,
    resolvedTargets: [binding],
    leaseGeneration: lease.leaseGeneration,
    attachmentGeneration: meta.attachmentGeneration,
    topDocumentGeneration: meta.liveDocGen,
    targetFrameDocumentGeneration: meta.liveDocGen,
    authorityRevision,
    sensitive: binding.sensitive,
    humanDetails: {
      commandName: "browser_upload_files",
      context: "normal_lane",
      tabId: request.tabId,
      origin: gateOrigin,
      targetOrigins: [gateOrigin],
      summary: `Upload ${meta.fileNames.length} file${suffix} (${meta.totalBytes} bytes)`,
      actionDescription,
      fileNames: meta.fileNames,
      totalBytes: meta.totalBytes,
    },
    redactedSummary: `Upload ${meta.fileNames.length} file${suffix}`,
  });
  if (!gateRes.ok) {
    throw new PolicyError(gateRes.error);
  }
}

async function dispatchSyntheticFileEvents(
  ctx: OperationContext,
  cdpTarget: chrome.debugger.DebuggerSession,
  backendNodeId: number,
  attachmentGeneration: string,
): Promise<void> {
  let objectId: string | undefined;
  try {
    const resolved = await ctx.scopedCdp.sendCommand<{ object?: { objectId?: string } }>(
      cdpTarget,
      "DOM.resolveNode",
      { backendNodeId },
      attachmentGeneration,
      ctx.signal,
    );
    objectId = resolved?.object?.objectId;
    if (objectId) {
      await ctx.scopedCdp.sendCommand(
        cdpTarget,
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function() {
            this.dispatchEvent(new Event("input", { bubbles: true }));
            this.dispatchEvent(new Event("change", { bubbles: true }));
          }`,
          returnByValue: true,
        },
        attachmentGeneration,
        ctx.signal,
      );
    }
  } catch {
    // Post-confirmation synthetic event failure keeps outcome: "completed".
  } finally {
    if (objectId) {
      void ctx.scopedCdp
        .sendCommand(cdpTarget, "Runtime.releaseObject", { objectId }, attachmentGeneration)
        .catch(() => undefined);
    }
  }
}

/**
 * Creates `UploadHandlerPort` enforcing:
 * 1. Unconditional `chrome.extension.isAllowedFileSchemeAccess()` preflight
 *    BEFORE requesting approval.
 * 2. Strict 1-to-1 ordered `stagingIds`/`resolvedFiles` validation and
 *    cross-platform containment inside generation-bound `stagingRoot`.
 * 3. Side-effect-free `<input type="file">` inspection + `M4GatePort` binding
 *    ordered `stagingIds` and resolved target identity.
 * 4. Revalidation of pinned target immediately before `DOM.setFileInputFiles`.
 * 5. Synthetic `input`/`change` events dispatched ONLY when `dispatchEvents === true`.
 */
export function createUploadHandler(deps: UploadHandlerDeps): UploadHandlerPort {
  const checkFileSchemeAccess =
    deps.isAllowedFileSchemeAccess ??
    (async (): Promise<boolean> => {
      const fn = globalThis.chrome?.extension?.isAllowedFileSchemeAccess;
      if (typeof fn !== "function") {
        return false;
      }
      return Boolean(await fn());
    });

  return {
    async uploadFiles(
      request: UploadDispatchRequest,
      lease: LeaseRecord,
      deadlineAtMs: number,
      signal: AbortSignal,
      gate?: M4GatePort,
    ): Promise<UploadFilesOutput> {
      validateOptionalBoolean(request.includeSnapshot, "includeSnapshot");
      validateRefTarget(request.target, "target");

      if (deps.isPaused?.()) {
        throw new PolicyError(
          makeProtocolError("PAUSED_BY_USER", "Browser automation is paused by the user.", "not_started", false),
        );
      }

      // Unconditional file-scheme access preflight BEFORE requesting approval.
      if (!(await checkFileSchemeAccess())) {
        throw new PolicyError(
          makeProtocolError("FILE_SCHEME_ACCESS_REQUIRED", FILE_SCHEME_ACCESS_REQUIRED_MESSAGE, "not_started", false),
        );
      }

      validateStagedPayload(deps.getStagingRoot(), request.stagingIds, request.resolvedFiles);

      const cachedMeta = await readTabMetadataSafe(deps.tabsApi, request.tabId, { url: "", title: "" });
      assertTabUrlAllowed(deps.policy, cachedMeta.url);

      const requester = buildRequesterContext(request.env);
      const totalBytes = request.resolvedFiles.reduce((acc, f) => acc + f.byteSize, 0);
      const fileNames = request.resolvedFiles.map((f) => f.fileName);
      const stagedPaths = request.resolvedFiles.map((f) => f.stagedPath);

      return deps.scheduler.runNormalLane(request.tabId, lease, deadlineAtMs, signal, async (ctx) => {
        ctx.progress.witnessKind = "decisive_dispatched_or_settled";
        try {
          assertUploadLeaseCurrent(deps.policy, request.tabId, lease);

          const prepared = await deps.attachmentCoordinator.ensureFullyPrepared(
            request.tabId,
            lease,
            ctx.scopedCdp,
            ctx.signal,
          );
          ctx.assertActive();

          const liveDocGen = resolveLiveDocGen(deps.policy, request.tabId, lease.documentGeneration);

          // Stage 1: Side-effect-free target inspection (zero scroll/focus/click).
          const binding = await inspectUploadBinding(
            deps,
            ctx,
            request,
            liveDocGen,
            prepared.attachmentGeneration,
          );

          const cdpTarget: chrome.debugger.DebuggerSession = binding.sessionId
            ? { tabId: request.tabId, sessionId: binding.sessionId }
            : { tabId: request.tabId };
          const plan = await classifyUploadTarget(
            deps,
            ctx,
            cdpTarget,
            binding,
            prepared.attachmentGeneration,
            request.resolvedFiles.length,
          );

          // Stage 2: Gate approval binding ordered stagingIds + resolved target.
          if (gate) {
            await runUploadGate(deps, gate, request, lease, binding, {
              attachmentGeneration: prepared.attachmentGeneration,
              liveDocGen,
              fallbackUrl: cachedMeta.url,
              fileNames,
              totalBytes,
              mode: plan.mode,
            });
          }

          // Stage 3: Revalidate pinned target immediately before irreversible dispatch.
          const recipient: ValidatedRecipient = {
            tabId: request.tabId,
            attachmentGeneration: prepared.attachmentGeneration,
            documentGeneration: liveDocGen,
            frameId: binding.frameId,
            sessionId: binding.sessionId,
            sessionIncarnation: binding.sessionIncarnation,
            origin: binding.origin,
            backendNodeId: binding.backendNodeId,
            childDocRevision: binding.childDocRevision,
            ancestorFrameDeps: binding.ancestorFrameDeps,
            tagName: plan.tagName,
            inputType: plan.inputType,
            sensitive: binding.sensitive,
          };
          assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, recipient);

          const pre = await describeUploadNode(
            ctx,
            cdpTarget,
            binding.backendNodeId,
            prepared.attachmentGeneration,
          );
          if (pre.nodeName.toLowerCase() !== plan.tagName) {
            throw new PolicyError(
              makeProtocolError(
                "STALE_ELEMENT_REF",
                "Upload target changed before file upload dispatch.",
                "not_started",
                true,
              ),
            );
          }

          let eventBackendNodeId: number;
          if (plan.mode === "file_chooser") {
            eventBackendNodeId = await dispatchFileChooserUpload({
              ctx,
              request,
              binding,
              cdpTarget,
              attachmentGeneration: prepared.attachmentGeneration,
              liveDocGen,
              stagedPaths,
              actionTarget: deps.actionTarget,
              targetResolver: deps.targetResolver,
              scheduler: deps.scheduler,
              rawCdp: deps.rawCdp,
              overlaySuppressor: deps.overlaySuppressor,
              now: deps.now ?? (() => Date.now()),
            });
          } else {
            const inputNode =
              plan.mode === "direct_input"
                ? pre
                : await describeUploadNode(
                    ctx,
                    cdpTarget,
                    plan.fileInputBackendNodeId,
                    prepared.attachmentGeneration,
                  );
            if (!isFileInputNode(inputNode.nodeName, inputNode.attrs)) {
              throw new PolicyError(
                makeProtocolError(
                  "STALE_ELEMENT_REF",
                  "Upload target changed before DOM.setFileInputFiles.",
                  "not_started",
                  true,
                ),
              );
            }
            if (request.resolvedFiles.length > 1 && !("multiple" in inputNode.attrs)) {
              throw new PolicyError(
                makeProtocolError(
                  "STALE_ELEMENT_REF",
                  'Target <input type="file"> no longer accepts multiple files.',
                  "not_started",
                  true,
                ),
              );
            }

            ctx.progress.mutatingDispatched = true;
            ctx.progress.decisiveDispatched = true;
            ctx.progress.phase = "dispatched";

            try {
              await ctx.scopedCdp.sendCommand(
                cdpTarget,
                "DOM.setFileInputFiles",
                { files: stagedPaths, backendNodeId: plan.fileInputBackendNodeId },
                prepared.attachmentGeneration,
                ctx.signal,
              );
            } catch (err) {
              if (isFileSchemeNotAllowedError(err)) {
                // Reset mutatingDispatched so mapActionError reports not_started.
                ctx.progress.mutatingDispatched = false;
                ctx.progress.decisiveDispatched = false;
                ctx.progress.phase = "preparing";
                throw new PolicyError(
                  makeProtocolError(
                    "FILE_SCHEME_ACCESS_REQUIRED",
                    FILE_SCHEME_ACCESS_REQUIRED_MESSAGE,
                    "not_started",
                    false,
                  ),
                );
              }
              throw err;
            }

            ctx.progress.confirmed = true;
            ctx.progress.phase = "confirmed";
            eventBackendNodeId = plan.fileInputBackendNodeId;
          }

          // Dispatch synthetic input/change ONLY when explicitly requested.
          if (request.dispatchEvents === true) {
            await dispatchSyntheticFileEvents(
              ctx,
              cdpTarget,
              eventBackendNodeId,
              prepared.attachmentGeneration,
            );
          }

          const count = request.resolvedFiles.length;
          const delta = await buildPostActionDelta(
            {
              ...deps,
              getTabAuthorityRevision: deps.getAuthorityRevision,
            },
            ctx,
            lease,
            requester,
            cachedMeta,
            `Uploaded ${count} file${count === 1 ? "" : "s"}`,
            { includeSnapshot: request.includeSnapshot },
          );
          ctx.progress.phase = "completed";

          return { tabId: request.tabId, fileCount: count, delta };
        } catch (err) {
          throw mapActionError(err, ctx.progress);
        }
      });
    },
  };
}
