import { MAX_UPLOAD_FILES_PER_REQUEST } from "../shared/generated/limits.js";
import type {
  StagedFileEntry,
  StagingId,
} from "../shared/generated/protocol.js";
import type { OperationContext } from "./m3-ports.js";
import { type LeaseRecord, type MinPolicy, PolicyError, makeProtocolError } from "./min-policy.js";

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PREFIX = /^\\\\/;

export function isWindowsPathStyle(p: string): boolean {
  return WINDOWS_DRIVE_PREFIX.test(p) || WINDOWS_UNC_PREFIX.test(p);
}

export function hasTraversalOrNul(raw: string): boolean {
  if (raw.includes("\0")) return true;
  const segments = raw.split(/[\\/]+/);
  for (const seg of segments) {
    if (seg === "..") return true;
  }
  return false;
}

export function normalizeForContainment(raw: string, windowsStyle: boolean): string | null {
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

export function validateStagedPayload(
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
        makeProtocolError("INVALID_PARAMS", "stagingIds must contain non-empty unique identifiers.", "not_started", false),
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
        makeProtocolError("INVALID_PARAMS", "resolvedFiles must not contain duplicate staged paths.", "not_started", false),
      );
    }
    seenIds.add(id);
    seenPaths.add(normPath);
  }
}

export function parseNodeAttributes(raw: unknown): Record<string, string> {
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

export function isFileSchemeNotAllowedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /not allowed/i.test(msg);
}

export function assertUploadLeaseCurrent(
  policy: MinPolicy,
  tabId: number,
  lease: LeaseRecord,
): void {
  if (
    typeof policy.isLeaseCurrent === "function" &&
    !policy.isLeaseCurrent({
      tabId,
      session: lease.session,
      connectionId: lease.ownerConnectionId,
      leaseGeneration: lease.leaseGeneration,
    })
  ) {
    throw new PolicyError(
      makeProtocolError(
        "TAB_LEASE_CONFLICT",
        `Control lease for tab ${tabId} is no longer active.`,
        "not_started",
        false,
      ),
    );
  }
}

export async function describeUploadNode(
  ctx: OperationContext,
  target: chrome.debugger.DebuggerSession,
  backendNodeId: number,
  attachmentGeneration: string,
): Promise<{ nodeName: string; attrs: Record<string, string> }> {
  const desc = await ctx.scopedCdp.sendCommand<{
    node?: { nodeName?: string; attributes?: string[] };
  }>(
    target,
    "DOM.describeNode",
    { backendNodeId },
    attachmentGeneration,
    ctx.signal,
  );
  return {
    nodeName: desc?.node?.nodeName ?? "",
    attrs: parseNodeAttributes(desc?.node?.attributes),
  };
}

export function isFileInputNode(nodeName: string, attrs: Record<string, string>): boolean {
  return nodeName.toUpperCase() === "INPUT" && (attrs.type ?? "").toLowerCase() === "file";
}
