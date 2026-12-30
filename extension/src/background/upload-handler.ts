import { MAX_UPLOAD_FILES_PER_REQUEST } from "../shared/generated/limits.js";
import type {
  StagedFileEntry,
  StagingId,
  UploadFilesOutput,
} from "../shared/generated/protocol.js";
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
import type {
  ActionTargetPort,
  ActionTargetResolverPort,
  AttachmentCoordinatorPort,
  DialogCoordinatorPort,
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
import { isSensitiveInputAttrs } from "./sensitive-input.js";
import type { TabsApiLike } from "./tab-handlers.js";

export interface UploadHandlerDeps {
  readonly policy: MinPolicy;
  readonly tabsApi?: TabsApiLike;
  readonly targetResolver: ActionTargetResolverPort;
  readonly actionTarget: ActionTargetPort;
  readonly attachmentCoordinator: AttachmentCoordinatorPort;
  readonly dialogCoordinator: DialogCoordinatorPort;
  readonly scheduler: TabSchedulerPort;
  readonly getStagingRoot: () => string | null | undefined;
  readonly getAuthorityRevision?: (tabId: number) => number;
  readonly isAllowedFileSchemeAccess?: () => Promise<boolean>;
  readonly isPaused?: () => boolean;
  readonly now?: () => number;
  readonly redactor?: ActionDeltaRedactor;
}

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PREFIX = /^\\\\/;

function isWindowsPathStyle(p: string): boolean {
  return WINDOWS_DRIVE_PREFIX.test(p) || WINDOWS_UNC_PREFIX.test(p);
}

function hasTraversalOrNul(raw: string): boolean {
  if (raw.includes("\0")) return true;
  const segments = raw.split(/[\\/]+/);
  for (const seg of segments) {
    if (seg === "..") return true;
  }
  return false;
}

function normalizeForContainment(raw: string, windowsStyle: boolean): string | null {
  if (!raw || hasTraversalOrNul(raw)) return null;
  if (windowsStyle) {
    if (!isWindowsPathStyle(raw)) return null;
    const isUnc = WINDOWS_UNC_PREFIX.test(raw);
    const slashes = raw.replace(/\\/g, "/");
    const collapsed = isUnc
      ? "//" + slashes.slice(2).replace(/\/+/g, "/")
      : slashes.replace(/\/+/g, "/");
    const stripped = collapsed.length > (isUnc ? 2 : 3) ? collapsed.replace(/\/+$/, "") : collapsed;
    return stripped.toLowerCase();
  }
  if (!raw.startsWith("/")) return null;
  if (raw.includes("\\")) return null;
  const collapsed = raw.replace(/\/+/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

/**
 * Validates strict cross-platform containment of `candidatePath` strictly
 * inside `stagingRoot` (rejects NUL, `..`, relative paths, prefix confusion
 * like `/stage2` vs `/stage`, and exact equality with `stagingRoot`).
 */
export function isPathStrictlyInsideStagingRoot(
  stagingRoot: string,
  candidatePath: string,
): boolean {
  if (!stagingRoot || !candidatePath) return false;
  const windowsStyle = isWindowsPathStyle(stagingRoot);
  const normRoot = normalizeForContainment(stagingRoot, windowsStyle);
  const normPath = normalizeForContainment(candidatePath, windowsStyle);
  if (!normRoot || !normPath) return false;
  if (normPath === normRoot) return false;
  const rootPrefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
  return normPath.startsWith(rootPrefix);
}

function validateStagedPayload(
  stagingRoot: string | null | undefined,
  stagingIds: ReadonlyArray<StagingId>,
  resolvedFiles: ReadonlyArray<StagedFileEntry>,
): void {
  if (typeof stagingRoot !== "string" || stagingRoot.trim() === "" || hasTraversalOrNul(stagingRoot)) {
    throw new PolicyError(
      makeProtocolError(
        "FILE_ACCESS_DENIED",
        "Upload staging root is unavailable or invalid.",
        "not_started",
        false,
      ),
    );
  }
  if (
    !Array.isArray(stagingIds) ||
    !Array.isArray(resolvedFiles) ||
    stagingIds.length === 0 ||
    stagingIds.length > MAX_UPLOAD_FILES_PER_REQUEST ||
    stagingIds.length !== resolvedFiles.length
  ) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        `stagingIds and resolvedFiles must have identical length in 1..=${MAX_UPLOAD_FILES_PER_REQUEST}.`,
        "not_started",
        false,
      ),
    );
  }

  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  const windowsStyle = isWindowsPathStyle(stagingRoot);

  for (let i = 0; i < stagingIds.length; i++) {
    const id = stagingIds[i]!;
    const entry = resolvedFiles[i]!;
    if (typeof id !== "string" || id.length === 0 || seenIds.has(id)) {
      throw new PolicyError(
        makeProtocolError(
          "INVALID_PARAMS",
          "stagingIds must contain non-empty unique identifiers.",
          "not_started",
          false,
        ),
      );
    }
    if (entry.stagingId !== id) {
      throw new PolicyError(
        makeProtocolError(
          "INVALID_PARAMS",
          `resolvedFiles[${i}].stagingId does not match stagingIds[${i}] in order.`,
          "not_started",
          false,
        ),
      );
    }
    if (hasTraversalOrNul(entry.fileName) || entry.fileName.includes("/") || entry.fileName.includes("\\")) {
      throw new PolicyError(
        makeProtocolError(
          "FILE_ACCESS_DENIED",
          `resolvedFiles[${i}].fileName contains invalid path characters.`,
          "not_started",
          false,
        ),
      );
    }
    if (!isPathStrictlyInsideStagingRoot(stagingRoot, entry.stagedPath)) {
      throw new PolicyError(
        makeProtocolError(
          "FILE_ACCESS_DENIED",
          `resolvedFiles[${i}].stagedPath escapes stagingRoot.`,
          "not_started",
          false,
        ),
      );
    }
    const normPath = normalizeForContainment(entry.stagedPath, windowsStyle)!;
    if (seenPaths.has(normPath)) {
      throw new PolicyError(
        makeProtocolError(
          "INVALID_PARAMS",
          "resolvedFiles must not contain duplicate staged paths.",
          "not_started",
          false,
        ),
      );
    }
    seenIds.add(id);
    seenPaths.add(normPath);
  }
}

function parseAttributes(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(raw)) return out;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const k = raw[i];
    const v = raw[i + 1];
    if (typeof k === "string" && typeof v === "string") {
      out[k.toLowerCase()] = v;
    }
  }
  return out;
}

function isFileSchemeNotAllowedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /not allowed/i.test(msg);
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
      validateRefTarget(request.target, "target");

      if (deps.isPaused?.()) {
        throw new PolicyError(
          makeProtocolError(
            "PAUSED_BY_USER",
            "Browser automation is paused by the user.",
            "not_started",
            false,
          ),
        );
      }

      // Unconditional file-scheme access preflight BEFORE requesting approval.
      const fileAccessAllowed = await checkFileSchemeAccess();
      if (!fileAccessAllowed) {
        throw new PolicyError(
          makeProtocolError(
            "FILE_SCHEME_ACCESS_REQUIRED",
            FILE_SCHEME_ACCESS_REQUIRED_MESSAGE,
            "not_started",
            false,
          ),
        );
      }

      const stagingRoot = deps.getStagingRoot();
      validateStagedPayload(stagingRoot, request.stagingIds, request.resolvedFiles);

      const cachedMeta = await readTabMetadataSafe(deps.tabsApi, request.tabId, {
        url: "",
        title: "",
      });
      assertTabUrlAllowed(deps.policy, cachedMeta.url);

      const requester = buildRequesterContext(request.env);
      const totalBytes = request.resolvedFiles.reduce((acc, f) => acc + f.byteSize, 0);
      const fileNames = request.resolvedFiles.map((f) => f.fileName);
      const stagedPaths = request.resolvedFiles.map((f) => f.stagedPath);

      return deps.scheduler.runNormalLane(
        request.tabId,
        lease,
        deadlineAtMs,
        signal,
        async (ctx) => {
          ctx.progress.witnessKind = "decisive_dispatched_or_settled";
          try {
            if (
              typeof deps.policy.isLeaseCurrent === "function" &&
              !deps.policy.isLeaseCurrent({
                tabId: request.tabId,
                session: lease.session,
                connectionId: lease.ownerConnectionId,
                leaseGeneration: lease.leaseGeneration,
              })
            ) {
              throw new PolicyError(
                makeProtocolError(
                  "TAB_LEASE_CONFLICT",
                  `Control lease for tab ${request.tabId} is no longer active.`,
                  "not_started",
                  false,
                ),
              );
            }

            const prepared = await deps.attachmentCoordinator.ensureFullyPrepared(
              request.tabId,
              lease,
              ctx.scopedCdp,
              ctx.signal,
            );
            ctx.assertActive();

            const liveDocGen = resolveLiveDocGen(
              deps.policy,
              request.tabId,
              lease.documentGeneration,
            );

            // Stage 1: Side-effect-free target inspection (zero scroll/focus/click).
            let binding: ResolvedTargetBinding;
            if (typeof deps.actionTarget.inspectTargetForApproval === "function") {
              binding = await deps.actionTarget.inspectTargetForApproval(
                request.tabId,
                request.target,
                request.target.type === "ref" ? request.target.frameId ?? null : null,
                ctx.scopedCdp,
                ctx.signal,
                ctx,
              );
            } else if (request.target.type === "ref") {
              const pinned = deps.targetResolver.pinRefIdentity(
                request.tabId,
                liveDocGen,
                request.target.ref,
                request.target.expectedAttachmentGeneration,
              );
              const targetSession: chrome.debugger.DebuggerSession = pinned.sessionId
                ? { tabId: request.tabId, sessionId: pinned.sessionId }
                : { tabId: request.tabId };
              const desc = await ctx.scopedCdp.sendCommand<{
                node?: { nodeName?: string; attributes?: string[] };
              }>(
                targetSession,
                "DOM.describeNode",
                { backendNodeId: pinned.backendNodeId },
                prepared.attachmentGeneration,
                ctx.signal,
              );
              const attrs = parseAttributes(desc?.node?.attributes);
              const nodeName = desc?.node?.nodeName ?? "";
              binding = {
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
            } else {
              throw new PolicyError(
                makeProtocolError(
                  "INVALID_PARAMS",
                  "File upload target must resolve to an <input type=\"file\"> element.",
                  "not_started",
                  false,
                ),
              );
            }

            // Inspect node attributes strictly read-only to confirm <input type="file">.
            const cdpTarget: chrome.debugger.DebuggerSession = binding.sessionId
              ? { tabId: request.tabId, sessionId: binding.sessionId }
              : { tabId: request.tabId };
            const described = await ctx.scopedCdp.sendCommand<{
              node?: { nodeName?: string; attributes?: string[] };
            }>(
              cdpTarget,
              "DOM.describeNode",
              { backendNodeId: binding.backendNodeId },
              prepared.attachmentGeneration,
              ctx.signal,
            );
            const nodeName = (described?.node?.nodeName ?? "").toUpperCase();
            const attrs = parseAttributes(described?.node?.attributes);
            if (nodeName !== "INPUT" || (attrs.type ?? "").toLowerCase() !== "file") {
              throw new PolicyError(
                makeProtocolError(
                  "INVALID_PARAMS",
                  `Upload target must be an <input type="file"> element (got <${nodeName.toLowerCase()} type="${attrs.type ?? ""}">).`,
                  "not_started",
                  false,
                ),
              );
            }
            if (request.resolvedFiles.length > 1 && !("multiple" in attrs)) {
              throw new PolicyError(
                makeProtocolError(
                  "INVALID_PARAMS",
                  "Target <input type=\"file\"> does not accept multiple files.",
                  "not_started",
                  false,
                ),
              );
            }

            // Stage 2: Gate approval binding ordered stagingIds + resolved target.
            if (gate) {
              const normalizedParamsHash = await computeNormalizedParamsHash(
                "browser_upload_files",
                {
                  tabId: request.tabId,
                  target: request.target,
                  stagingIds: request.stagingIds,
                  dispatchEvents: request.dispatchEvents === true,
                },
              );
              const gateOrigin =
                binding.origin && binding.origin !== "opaque"
                  ? binding.origin
                  : cachedMeta.url;
              const authorityRevision = deps.getAuthorityRevision?.(request.tabId) ?? 0;
              const gateRes = await gate.checkOrConsume({
                context: "normal_lane",
                tabId: request.tabId,
                commandName: "browser_upload_files",
                origin: gateOrigin,
                targetOrigins: [gateOrigin],
                normalizedParamsHash,
                resolvedTargets: [binding],
                leaseGeneration: lease.leaseGeneration,
                attachmentGeneration: prepared.attachmentGeneration,
                topDocumentGeneration: liveDocGen,
                targetFrameDocumentGeneration: liveDocGen,
                authorityRevision,
                sensitive: binding.sensitive,
                humanDetails: {
                  commandName: "browser_upload_files",
                  context: "normal_lane",
                  tabId: request.tabId,
                  origin: gateOrigin,
                  targetOrigins: [gateOrigin],
                  summary: `Upload ${fileNames.length} file${fileNames.length === 1 ? "" : "s"} (${totalBytes} bytes)`,
                  actionDescription: `Set ${fileNames.length} file(s) on <input type="file">`,
                  fileNames,
                  totalBytes,
                },
                redactedSummary: `Upload ${fileNames.length} file${fileNames.length === 1 ? "" : "s"}`,
              });
              if (!gateRes.ok) {
                throw new PolicyError(gateRes.error);
              }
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
              tagName: "input",
              inputType: "file",
              sensitive: binding.sensitive,
            };
            assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, recipient);

            const preDispatchDesc = await ctx.scopedCdp.sendCommand<{
              node?: { nodeName?: string; attributes?: string[] };
            }>(
              cdpTarget,
              "DOM.describeNode",
              { backendNodeId: binding.backendNodeId },
              prepared.attachmentGeneration,
              ctx.signal,
            );
            const preName = (preDispatchDesc?.node?.nodeName ?? "").toUpperCase();
            const preAttrs = parseAttributes(preDispatchDesc?.node?.attributes);
            if (preName !== "INPUT" || (preAttrs.type ?? "").toLowerCase() !== "file") {
              throw new PolicyError(
                makeProtocolError(
                  "STALE_ELEMENT_REF",
                  "Upload target changed before DOM.setFileInputFiles.",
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
                {
                  files: stagedPaths,
                  backendNodeId: binding.backendNodeId,
                },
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

            // Dispatch synthetic input/change ONLY when explicitly requested.
            if (request.dispatchEvents === true) {
              let objectId: string | undefined;
              try {
                const resolved = await ctx.scopedCdp.sendCommand<{ object?: { objectId?: string } }>(
                  cdpTarget,
                  "DOM.resolveNode",
                  { backendNodeId: binding.backendNodeId },
                  prepared.attachmentGeneration,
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
                    prepared.attachmentGeneration,
                    ctx.signal,
                  );
                }
              } catch {
                // Post-confirmation synthetic event failure keeps outcome: "completed".
              } finally {
                if (objectId) {
                  void ctx.scopedCdp
                    .sendCommand(
                      cdpTarget,
                      "Runtime.releaseObject",
                      { objectId },
                      prepared.attachmentGeneration,
                    )
                    .catch(() => undefined);
                }
              }
            }

            const delta = await buildPostActionDelta(
              deps,
              ctx,
              lease,
              requester,
              cachedMeta,
              `Uploaded ${request.resolvedFiles.length} file${request.resolvedFiles.length === 1 ? "" : "s"}`,
            );
            ctx.progress.phase = "completed";

            return {
              tabId: request.tabId,
              fileCount: request.resolvedFiles.length,
              delta,
            };
          } catch (err) {
            throw mapActionError(err, ctx.progress);
          }
        },
      );
    },
  };
}
