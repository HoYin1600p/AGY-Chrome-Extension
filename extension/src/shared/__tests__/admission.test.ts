import { describe, expect, it } from "vitest";
import type { Envelope } from "../generated/protocol.js";
import {
  type TransportDirection,
  validateEnvelopeDirection,
  validateUploadDispatchSemantics,
} from "../admission.js";

const HEX64 = "a".repeat(64);

const BASE_HELLO: Extract<Envelope, { kind: "hello" }> = {
  v: 1,
  kind: "hello",
  clientName: "test-client",
  clientVersion: "0.1.0",
  minProtocolVersion: 1,
  maxProtocolVersion: 1,
  clientNonce: HEX64,
  capabilities: [],
};

const NMH_HELLO: Extract<Envelope, { kind: "hello" }> = {
  ...BASE_HELLO,
  profileId: "prof_1",
  browserSessionId: "bs_1",
  instanceId: "inst_1",
};

const HOST_DRAINING: Extract<Envelope, { kind: "event" }> = {
  v: 1,
  kind: "event",
  seq: "1",
  timestampMs: 1000,
  event: {
    type: "host.draining",
    hostGeneration: "1",
    reason: "upgrade",
    deadlineMs: 5000,
  },
};

const BROWSER_EVENT: Extract<Envelope, { kind: "event" }> = {
  v: 1,
  kind: "event",
  seq: "2",
  timestampMs: 1001,
  event: {
    type: "session.paused",
    profileId: "prof_1",
    browserSessionId: "bs_1",
    reason: "user",
  },
};

const UPLOAD_DISPATCH: Extract<Envelope, { kind: "upload_dispatch" }> = {
  v: 1,
  kind: "upload_dispatch",
  id: "req_1",
  clientSessionId: "cs_1",
  connectionId: "conn_1",
  session: "sess_1",
  deadlineMs: 30000,
  tabId: 1,
  target: { type: "coords", x: 10, y: 10, expectedDocumentGeneration: "1" },
  stagingIds: ["stg_1", "stg_2"],
  resolvedFiles: [
    { stagingId: "stg_1", stagedPath: "/tmp/stg/1", fileName: "a.txt", byteSize: 10 },
    { stagingId: "stg_2", stagedPath: "/tmp/stg/2", fileName: "b.txt", byteSize: 20 },
  ],
};

const ALL_DIRECTIONS: TransportDirection[] = [
  "ipc_client_to_host",
  "ipc_host_to_client",
  "nmh_host_to_ext",
  "nmh_ext_to_host",
];

const SAMPLES: Record<Envelope["kind"], Envelope> = {
  hello: NMH_HELLO,
  hello_ack: {
    v: 1,
    kind: "hello_ack",
    connectionId: "conn_1",
    negotiatedVersion: 1,
    profileId: "prof_1",
    browserSessionId: "bs_1",
    hostGeneration: "1",
    instanceId: "inst_host",
    capabilities: [],
    resumedSessions: [],
  },
  auth_challenge: {
    v: 1,
    kind: "auth_challenge",
    connectionId: "conn_1",
    serverNonce: HEX64,
    serverProof: HEX64,
  },
  auth_response: {
    v: 1,
    kind: "auth_response",
    connectionId: "conn_1",
    clientSessionId: "cs_1",
    clientProof: HEX64,
  },
  auth_error: {
    v: 1,
    kind: "auth_error",
    code: "AUTH_FAILED",
    message: "invalid proof",
  },
  resume_sessions_request: {
    v: 1,
    kind: "resume_sessions_request",
    id: "res_1",
    clientSessionId: "cs_1",
    connectionId: "conn_1",
    claims: [{ session: "sess_1", resumeCredential: HEX64 }],
  },
  resume_sessions_response: {
    v: 1,
    kind: "resume_sessions_response",
    id: "res_1",
    connectionId: "conn_1",
    resumed: [],
  },
  client_disconnected: {
    v: 1,
    kind: "client_disconnected",
    clientSessionId: "cs_1",
    connectionId: "conn_1",
    reason: "eof",
  },
  request: {
    v: 1,
    kind: "request",
    id: "req_status",
    clientSessionId: "cs_1",
    connectionId: "conn_1",
    deadlineMs: 5000,
    command: { tool: "browser_status", params: {} },
  },
  stage_files_request: {
    v: 1,
    kind: "stage_files_request",
    id: "sf_1",
    clientSessionId: "cs_1",
    sourcePaths: ["/srv/uploads/a.txt"],
  },
  stage_files_response: {
    v: 1,
    kind: "stage_files_response",
    id: "sf_1",
    body: {
      status: "ok",
      staged: [{ stagingId: "stg_1", fileName: "a.txt", byteSize: 10 }],
    },
  },
  upload_dispatch: UPLOAD_DISPATCH,
  response: {
    v: 1,
    kind: "response",
    id: "req_status",
    body: {
      status: "error",
      error: {
        code: "INTERNAL_ERROR",
        message: "boom",
        retryable: false,
        outcome: "unknown",
      },
    },
  },
  event: BROWSER_EVENT,
  cancel: {
    v: 1,
    kind: "cancel",
    requestId: "req_1",
    clientSessionId: "cs_1",
  },
  session_closed: {
    v: 1,
    kind: "session_closed",
    clientSessionId: "cs_1",
    reason: "closed",
    tabIds: [],
  },
  ping: { v: 1, kind: "ping", id: "p1", timestampMs: 100 },
  pong: { v: 1, kind: "pong", id: "p1", timestampMs: 101 },
};

const EXPECTED_MATRIX: Record<Envelope["kind"], TransportDirection[]> = {
  hello: ["ipc_client_to_host", "nmh_ext_to_host"],
  hello_ack: ["ipc_host_to_client", "nmh_host_to_ext"],
  auth_challenge: ["ipc_host_to_client"],
  auth_response: ["ipc_client_to_host"],
  auth_error: ["ipc_host_to_client", "nmh_host_to_ext"],
  resume_sessions_request: ["nmh_host_to_ext"],
  resume_sessions_response: ["nmh_ext_to_host"],
  client_disconnected: ["nmh_host_to_ext"],
  request: ["ipc_client_to_host", "nmh_host_to_ext"],
  stage_files_request: ["ipc_client_to_host"],
  stage_files_response: ["ipc_host_to_client"],
  upload_dispatch: ["nmh_host_to_ext"],
  response: ["ipc_host_to_client", "nmh_ext_to_host"],
  event: ["ipc_host_to_client", "nmh_ext_to_host"], // browser event
  cancel: ["ipc_client_to_host", "nmh_host_to_ext"],
  session_closed: ["ipc_host_to_client", "nmh_host_to_ext", "nmh_ext_to_host"],
  ping: ALL_DIRECTIONS,
  pong: ALL_DIRECTIONS,
};

describe("validateEnvelopeDirection (18x4 matrix)", () => {
  it("matches the exact transport admission table", () => {
    for (const [kind, sample] of Object.entries(SAMPLES) as Array<[Envelope["kind"], Envelope]>) {
      const allowed = new Set(EXPECTED_MATRIX[kind]);
      for (const dir of ALL_DIRECTIONS) {
        const testSample: Envelope =
          sample.kind === "request" && dir === "ipc_client_to_host"
            ? { ...sample, connectionId: undefined }
            : sample;
        const res = validateEnvelopeDirection(testSample, dir);
        expect(res.ok, `${kind} on ${dir}`).toBe(allowed.has(dir));
      }
    }
  });

  it("rejects inverted and disjoint hello version ranges", () => {
    for (const [minV, maxV] of [
      [0, 0],
      [2, 2],
      [2, 1],
    ] as const) {
      const bad = validateEnvelopeDirection(
        { ...BASE_HELLO, minProtocolVersion: minV, maxProtocolVersion: maxV },
        "ipc_client_to_host",
      );
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.code).toBe("PROTOCOL_VERSION_MISMATCH");
    }
    expect(
      validateEnvelopeDirection(
        { ...BASE_HELLO, minProtocolVersion: 1, maxProtocolVersion: 2 },
        "ipc_client_to_host",
      ).ok,
    ).toBe(true);
  });

  it("enforces host-assigned connectionId boundaries", () => {
    const reqBase: Extract<Envelope, { kind: "request" }> = {
      v: 1,
      kind: "request",
      id: "q_cid",
      clientSessionId: "cs_1",
      deadlineMs: 1000,
      command: { tool: "browser_status", params: {} },
    };
    expect(validateEnvelopeDirection(reqBase, "ipc_client_to_host").ok).toBe(true);
    expect(
      validateEnvelopeDirection({ ...reqBase, connectionId: "conn_1" }, "ipc_client_to_host").ok,
    ).toBe(false);
    expect(validateEnvelopeDirection(reqBase, "nmh_host_to_ext").ok).toBe(false);
    expect(
      validateEnvelopeDirection({ ...reqBase, connectionId: "conn_1" }, "nmh_host_to_ext").ok,
    ).toBe(true);
    expect(
      validateEnvelopeDirection(
        { ...UPLOAD_DISPATCH, connectionId: undefined },
        "nmh_host_to_ext",
      ).ok,
    ).toBe(false);
  });

  it("restricts host.draining strictly to host->ext and ipc host->client", () => {
    expect(validateEnvelopeDirection(HOST_DRAINING, "nmh_host_to_ext").ok).toBe(true);
    expect(validateEnvelopeDirection(HOST_DRAINING, "ipc_host_to_client").ok).toBe(true);
    expect(validateEnvelopeDirection(HOST_DRAINING, "nmh_ext_to_host").ok).toBe(false);
    expect(validateEnvelopeDirection(HOST_DRAINING, "ipc_client_to_host").ok).toBe(false);
  });

  it("rejects browser_upload_files inside generic request on nmh_host_to_ext", () => {
    const uploadReq: Envelope = {
      v: 1,
      kind: "request",
      id: "req_u",
      clientSessionId: "cs_1",
      deadlineMs: 5000,
      command: {
        tool: "browser_upload_files",
        params: {
          tabId: 1,
          target: { type: "coords", x: 5, y: 5, expectedDocumentGeneration: "1" },
          stagingIds: ["stg_1"],
        },
      },
    };
    expect(validateEnvelopeDirection(uploadReq, "ipc_client_to_host").ok).toBe(true);
    expect(validateEnvelopeDirection(uploadReq, "nmh_host_to_ext").ok).toBe(false);
  });

  it("requires profileId, browserSessionId, and instanceId for nmh_ext_to_host hello", () => {
    expect(validateEnvelopeDirection(BASE_HELLO, "ipc_client_to_host").ok).toBe(true);
    expect(validateEnvelopeDirection(BASE_HELLO, "nmh_ext_to_host").ok).toBe(false);
    expect(validateEnvelopeDirection(NMH_HELLO, "nmh_ext_to_host").ok).toBe(true);
  });
});

describe("validateUploadDispatchSemantics", () => {
  it("accepts matching non-empty unique stagingIds and resolvedFiles in order", () => {
    expect(validateUploadDispatchSemantics(UPLOAD_DISPATCH).ok).toBe(true);
  });

  it("rejects duplicates, reordering, length mismatch, and empty arrays", () => {
    expect(
      validateUploadDispatchSemantics({
        ...UPLOAD_DISPATCH,
        stagingIds: ["stg_1", "stg_1"],
      }).ok,
    ).toBe(false);

    expect(
      validateUploadDispatchSemantics({
        ...UPLOAD_DISPATCH,
        resolvedFiles: [UPLOAD_DISPATCH.resolvedFiles[1]!, UPLOAD_DISPATCH.resolvedFiles[0]!],
      }).ok,
    ).toBe(false);

    expect(
      validateUploadDispatchSemantics({
        ...UPLOAD_DISPATCH,
        resolvedFiles: [UPLOAD_DISPATCH.resolvedFiles[0]!],
      }).ok,
    ).toBe(false);

    expect(
      validateUploadDispatchSemantics({
        ...UPLOAD_DISPATCH,
        stagingIds: [] as unknown as typeof UPLOAD_DISPATCH.stagingIds,
        resolvedFiles: [] as unknown as typeof UPLOAD_DISPATCH.resolvedFiles,
      }).ok,
    ).toBe(false);
  });
});
