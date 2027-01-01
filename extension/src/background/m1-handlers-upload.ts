import type { CommandName, CommandResponse, Envelope } from "../shared/generated/protocol.js";
import { sanitizeOutgoingString } from "../shared/metadata.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import { dispatchBrowserCommand } from "./m1-handlers-dispatch.js";
import {
  type InFlightRequest,
  type M1SharedDeps,
  NON_MUTATING_TOOLS,
  type RequestDispatchContext,
  assertOperationAllowedForHandoff,
  assertRequestNotPaused,
  assertRequestProfileMatches,
  classifyRequestCategory,
  createAbortError,
  getM4GateForEnvelope,
  inFlightKey,
  isAbortError,
  normalizeCommandError,
} from "./m1-handlers-shared.js";

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

async function raceWithAbort(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (isSignalAborted(signal)) {
    void promise.catch(() => undefined);
    throw signal.reason ?? createAbortError();
  }
  let rejectAbort!: (reason: unknown) => void;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const onAbort = (): void => {
    void promise.catch(() => undefined);
    rejectAbort(signal.reason ?? createAbortError());
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([promise, abortPromise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function awaitPreDispatchLeaseSync(
  deps: M1SharedDeps,
  entry: Omit<InFlightRequest, "controller">,
  signal: AbortSignal,
): Promise<void> {
  await deps.policy.waitForPendingLeaseMutations(signal);
  if (isSignalAborted(signal)) {
    throw signal.reason ?? createAbortError();
  }
  if (entry.tabId !== undefined && entry.session && entry.connectionId) {
    await raceWithAbort(
      deps.policy.ensurePreviousCredentialPurged(
        entry.tabId,
        entry.session,
        entry.connectionId,
      ),
      signal,
    );
  }
  if (isSignalAborted(signal)) {
    throw signal.reason ?? createAbortError();
  }
}

async function runWithInFlightRequest(
  deps: M1SharedDeps,
  params: {
    id: string;
    deadlineMs: number | null | undefined;
    commandTool: CommandName;
    entry: Omit<InFlightRequest, "controller">;
    ctx: RequestDispatchContext;
  },
  execute: (signal: AbortSignal, deadlineAt: number) => Promise<CommandResponse>,
): Promise<Envelope> {
  const key = inFlightKey(params.entry.portGeneration, params.id);
  const controller = new AbortController();

  const onExternalAbort = (): void => {
    controller.abort(params.ctx.signal?.reason ?? createAbortError("Connection aborted."));
  };
  if (params.ctx.signal) {
    if (params.ctx.signal.aborted) {
      onExternalAbort();
    } else {
      params.ctx.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  deps.inFlight.set(key, {
    ...params.entry,
    controller,
  });

  const deadlineMs =
    typeof params.deadlineMs === "number" && params.deadlineMs > 0
      ? params.deadlineMs
      : deps.navigationTimeoutMs;
  const deadlineAt = deps.now() + deadlineMs;
  const deadlineAbortReason = createAbortError("Request deadline exceeded.");
  const timer = setTimeout(() => {
    controller.abort(deadlineAbortReason);
  }, deadlineMs);

  try {
    try {
      await awaitPreDispatchLeaseSync(deps, params.entry, controller.signal);
      if (isSignalAborted(controller.signal)) {
        throw controller.signal.reason ?? createAbortError();
      }
      if (deps.now() >= deadlineAt) {
        throw new PolicyError(
          makeProtocolError(
            "TIMEOUT",
            "Request deadline exceeded.",
            "not_started",
            NON_MUTATING_TOOLS.has(params.commandTool),
          ),
        );
      }
    } catch (err) {
      if (
        err instanceof PolicyError ||
        (typeof err === "object" && err !== null && "protocolError" in err)
      ) {
        throw err;
      }
      if (isSignalAborted(controller.signal) || isAbortError(err)) {
        const reason =
          controller.signal.reason instanceof Error
            ? controller.signal.reason.message
            : err instanceof Error && err.message
              ? err.message
              : "Request cancelled.";
        const isTimeout = controller.signal.reason === deadlineAbortReason;
        throw new PolicyError(
          makeProtocolError(
            isTimeout ? "TIMEOUT" : "CANCELLED",
            sanitizeOutgoingString(reason),
            "not_started",
            isTimeout && NON_MUTATING_TOOLS.has(params.commandTool),
          ),
        );
      }
      throw new PolicyError(
        makeProtocolError(
          "INTERNAL_ERROR",
          sanitizeOutgoingString(err instanceof Error ? err.message : String(err)),
          "not_started",
          true,
        ),
      );
    }
    const result = await execute(controller.signal, deadlineAt);
    return {
      v: 1,
      kind: "response",
      id: params.id,
      body: { status: "ok", result },
    };
  } catch (err) {
    const protocolError = normalizeCommandError(err, controller.signal, params.commandTool);
    return {
      v: 1,
      kind: "response",
      id: params.id,
      body: { status: "error", error: protocolError },
    };
  } finally {
    clearTimeout(timer);
    params.ctx.signal?.removeEventListener("abort", onExternalAbort);
    const current = deps.inFlight.get(key);
    if (current && current.controller === controller) {
      deps.inFlight.delete(key);
    }
  }
}

export async function handleRequestEnvelope(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "request" }>,
  ctx: RequestDispatchContext,
): Promise<Envelope> {
  const reqTabId = (env.command.params as { tabId?: unknown } | undefined)?.tabId;
  return runWithInFlightRequest(
    deps,
    {
      id: env.id,
      deadlineMs: env.deadlineMs,
      commandTool: env.command.tool,
      entry: {
        portGeneration: ctx.portGeneration ?? 0,
        requestId: env.id,
        clientSessionId: env.clientSessionId,
        connectionId: env.connectionId ?? undefined,
        session: env.session ?? undefined,
        tabId: typeof reqTabId === "number" ? reqTabId : undefined,
        category: classifyRequestCategory(env),
      },
      ctx,
    },
    (signal, deadlineAt) => dispatchBrowserCommand(deps, env, signal, deadlineAt),
  );
}

async function executeUploadDispatch(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "upload_dispatch" }>,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<CommandResponse> {
  if (signal.aborted) {
    throw signal.reason ?? createAbortError();
  }
  assertRequestProfileMatches(deps, env.profileId);
  assertRequestNotPaused(deps);
  assertOperationAllowedForHandoff(deps, env.tabId, "browser_upload_files");
  if (!env.connectionId) {
    throw new PolicyError(
      makeProtocolError(
        "TAB_NOT_CONTROLLED",
        "Active session handle and connectionId are required.",
        "not_started",
        false,
      ),
    );
  }
  const check = deps.policy.verifyLeaseOwner(env.tabId, env.session, env.connectionId);
  if (!check.ok) {
    throw new PolicyError(check.error);
  }
  if (!deps.uploadHandler) {
    throw new PolicyError(
      makeProtocolError(
        "INTERNAL_ERROR",
        "Upload handler is not configured.",
        "not_started",
        false,
      ),
    );
  }
  const gate = getM4GateForEnvelope(deps, env);
  const uploadReqEnv: Extract<Envelope, { kind: "request" }> = {
    v: 1,
    kind: "request",
    id: env.id,
    clientSessionId: env.clientSessionId,
    connectionId: env.connectionId,
    profileId: env.profileId,
    session: env.session,
    deadlineMs: env.deadlineMs,
    approvalContinuation: env.approvalContinuation,
    command: {
      tool: "browser_upload_files",
      params: {
        tabId: env.tabId,
        target: env.target,
        stagingIds: env.stagingIds,
        dispatchEvents: env.dispatchEvents,
        includeSnapshot: env.includeSnapshot,
      },
    },
  };
  const data = await deps.uploadHandler.uploadFiles(
    {
      env: uploadReqEnv,
      tabId: env.tabId,
      target: env.target,
      stagingIds: env.stagingIds,
      resolvedFiles: env.resolvedFiles,
      dispatchEvents: env.dispatchEvents,
      includeSnapshot: env.includeSnapshot,
      approvalContinuation: env.approvalContinuation,
    },
    check.lease,
    deadlineAt,
    signal,
    gate,
  );
  return {
    tool: "browser_upload_files",
    data,
  };
}

export async function handleUploadDispatchEnvelope(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "upload_dispatch" }>,
  ctx: RequestDispatchContext,
): Promise<Envelope> {
  return runWithInFlightRequest(
    deps,
    {
      id: env.id,
      deadlineMs: env.deadlineMs,
      commandTool: "browser_upload_files",
      entry: {
        portGeneration: ctx.portGeneration ?? 0,
        requestId: env.id,
        clientSessionId: env.clientSessionId,
        connectionId: env.connectionId ?? undefined,
        session: env.session,
        tabId: env.tabId,
        category: "mutation",
      },
      ctx,
    },
    (signal, deadlineAt) => executeUploadDispatch(deps, env, signal, deadlineAt),
  );
}
