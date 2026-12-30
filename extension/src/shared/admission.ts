import {
  MAX_UPLOAD_FILES_PER_REQUEST,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
} from "./generated/limits.js";
import type { Envelope, ErrorCode } from "./generated/protocol.js";

export type TransportDirection =
  | "ipc_client_to_host"
  | "ipc_host_to_client"
  | "nmh_host_to_ext"
  | "nmh_ext_to_host";

export type AdmissionResult =
  | { ok: true }
  | { ok: false; code: ErrorCode; message: string };

const OK: AdmissionResult = { ok: true };

function reject(code: ErrorCode, message: string): AdmissionResult {
  return { ok: false, code, message };
}

/**
 * Post-Ajv semantic checks for `upload_dispatch`:
 * - both `stagingIds` and `resolvedFiles` must be non-empty
 * - IDs in both arrays must be unique
 * - `resolvedFiles` must match `stagingIds` 1-to-1 in exact order
 */
export function validateUploadDispatchSemantics(
  env: Extract<Envelope, { kind: "upload_dispatch" }>,
): AdmissionResult {
  if (
    env.stagingIds.length === 0 ||
    env.resolvedFiles.length === 0 ||
    env.stagingIds.length > MAX_UPLOAD_FILES_PER_REQUEST ||
    env.resolvedFiles.length > MAX_UPLOAD_FILES_PER_REQUEST
  ) {
    return reject(
      "INVALID_PARAMS",
      `upload_dispatch requires 1..=${MAX_UPLOAD_FILES_PER_REQUEST} stagingIds and resolvedFiles.`,
    );
  }

  const seenStaging = new Set<string>();
  for (const id of env.stagingIds) {
    if (seenStaging.has(id)) {
      return reject(
        "INVALID_PARAMS",
        `upload_dispatch contains duplicate stagingId "${id}".`,
      );
    }
    seenStaging.add(id);
  }

  const seenResolved = new Set<string>();
  for (const entry of env.resolvedFiles) {
    if (seenResolved.has(entry.stagingId)) {
      return reject(
        "INVALID_PARAMS",
        `upload_dispatch resolvedFiles contains duplicate stagingId "${entry.stagingId}".`,
      );
    }
    seenResolved.add(entry.stagingId);
  }

  if (env.stagingIds.length !== env.resolvedFiles.length) {
    return reject(
      "INVALID_PARAMS",
      "upload_dispatch resolvedFiles must match stagingIds 1-to-1 in order.",
    );
  }

  for (let i = 0; i < env.stagingIds.length; i++) {
    if (env.stagingIds[i] !== env.resolvedFiles[i]!.stagingId) {
      return reject(
        "INVALID_PARAMS",
        "upload_dispatch resolvedFiles must match stagingIds 1-to-1 in order.",
      );
    }
  }

  return OK;
}

/**
 * Validates transport/direction admission rules matching Rust
 * `Envelope::validate_for_transport()` across all 18 envelope kinds.
 */
export function validateEnvelopeDirection(
  env: Envelope,
  direction: TransportDirection,
): AdmissionResult {
  let allowed = false;

  switch (direction) {
    case "ipc_client_to_host":
      allowed =
        env.kind === "hello" ||
        env.kind === "auth_response" ||
        env.kind === "request" ||
        env.kind === "stage_files_request" ||
        env.kind === "cancel" ||
        env.kind === "ping" ||
        env.kind === "pong";
      break;
    case "ipc_host_to_client":
      allowed =
        env.kind === "hello_ack" ||
        env.kind === "auth_challenge" ||
        env.kind === "auth_error" ||
        env.kind === "response" ||
        env.kind === "stage_files_response" ||
        env.kind === "event" ||
        env.kind === "session_closed" ||
        env.kind === "ping" ||
        env.kind === "pong";
      break;
    case "nmh_host_to_ext":
      if (env.kind === "request") {
        // Generic browser_upload_files is forbidden on NMH; must use upload_dispatch.
        allowed = env.command.tool !== "browser_upload_files";
      } else if (env.kind === "event") {
        // Host->extension events are strictly limited to host.draining.
        allowed = env.event.type === "host.draining";
      } else {
        allowed =
          env.kind === "hello_ack" ||
          env.kind === "auth_error" ||
          env.kind === "resume_sessions_request" ||
          env.kind === "client_disconnected" ||
          env.kind === "upload_dispatch" ||
          env.kind === "cancel" ||
          env.kind === "session_closed" ||
          env.kind === "ping" ||
          env.kind === "pong";
      }
      break;
    case "nmh_ext_to_host":
      if (env.kind === "event") {
        allowed = env.event.type !== "host.draining";
      } else {
        allowed =
          env.kind === "hello" ||
          env.kind === "resume_sessions_response" ||
          env.kind === "response" ||
          env.kind === "session_closed" ||
          env.kind === "ping" ||
          env.kind === "pong";
      }
      break;
  }

  if (!allowed) {
    return reject(
      "INVALID_PARAMS",
      `Envelope kind "${env.kind}" is not permitted on ${direction}.`,
    );
  }

  if (env.kind === "hello") {
    if (env.minProtocolVersion > env.maxProtocolVersion) {
      return reject(
        "PROTOCOL_VERSION_MISMATCH",
        `Inverted hello version range: ${env.minProtocolVersion} > ${env.maxProtocolVersion}.`,
      );
    }
    if (
      env.minProtocolVersion > PROTOCOL_VERSION_MAX ||
      env.maxProtocolVersion < PROTOCOL_VERSION_MIN
    ) {
      return reject(
        "PROTOCOL_VERSION_MISMATCH",
        `hello version range [${env.minProtocolVersion}, ${env.maxProtocolVersion}] does not intersect supported [${PROTOCOL_VERSION_MIN}, ${PROTOCOL_VERSION_MAX}].`,
      );
    }
  }

  if (direction === "nmh_ext_to_host" && env.kind === "hello") {
    if (!env.profileId || !env.browserSessionId || !env.instanceId) {
      return reject(
        "INVALID_PARAMS",
        "Extension hello over Native Messaging requires profileId, browserSessionId, and instanceId.",
      );
    }
  }

  if (direction === "ipc_client_to_host" && env.kind === "request") {
    if (env.connectionId !== undefined) {
      return reject(
        "INVALID_PARAMS",
        "IPC client request must not supply connectionId.",
      );
    }
  }

  if (direction === "nmh_host_to_ext") {
    if (env.kind === "request" && !env.connectionId) {
      return reject(
        "INVALID_PARAMS",
        "host->extension request requires host-assigned connectionId.",
      );
    }
    if (env.kind === "upload_dispatch" && !env.connectionId) {
      return reject(
        "INVALID_PARAMS",
        "host->extension upload_dispatch requires host-assigned connectionId.",
      );
    }
  }

  if (env.kind === "upload_dispatch") {
    return validateUploadDispatchSemantics(env);
  }

  return OK;
}
