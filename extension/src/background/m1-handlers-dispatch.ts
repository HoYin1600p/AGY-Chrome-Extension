import type { CommandResponse, Envelope } from "../shared/generated/protocol.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import { handleReadText, handleScreenshot, handleSnapshot } from "./read-handlers.js";
import { handleTabClaim, handleTabList, handleTabRelease } from "./tab-handlers.js";
import { handleDialogCommand, handleStatusCommand } from "./m1-handlers-dialog.js";
import { handleNavigateCommand } from "./m1-handlers-navigate.js";
import { handleTabOpenCommand } from "./m1-handlers-tab-open.js";
import {
  type M1SharedDeps,
  assertLeaseOwnership,
  assertOperationAllowedForHandoff,
  assertRequestNotPaused,
  assertRequestProfileMatches,
  createAbortError,
  getM4GateForEnvelope,
  makeRequesterContext,
} from "./m1-handlers-shared.js";

function requireConfigured<T>(value: T | undefined, label: string): T {
  if (!value) {
    throw new PolicyError(
      makeProtocolError("INTERNAL_ERROR", `${label} is not configured.`, "not_started", false),
    );
  }
  return value;
}

async function dispatchTabOrReadCommand(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "request" }>,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<CommandResponse | undefined> {
  switch (env.command.tool) {
    case "browser_status":
      return {
        tool: "browser_status",
        data: await handleStatusCommand(deps, makeRequesterContext(env)),
      };

    case "browser_tab_list":
      return {
        tool: "browser_tab_list",
        data: await handleTabList(deps.getTabHandlerDeps(), env.command.params),
      };

    case "browser_tab_open":
      return {
        tool: "browser_tab_open",
        data: await handleTabOpenCommand(deps, env, env.command.params, signal, deadlineAt),
      };

    case "browser_tab_claim":
      return {
        tool: "browser_tab_claim",
        data: await handleTabClaim(deps.getTabHandlerDeps(), env, env.command.params, signal),
      };

    case "browser_tab_release":
      return {
        tool: "browser_tab_release",
        data: await handleTabRelease(deps.getTabHandlerDeps(), env, env.command.params, signal),
      };

    case "browser_snapshot":
      assertOperationAllowedForHandoff(deps, env.command.params.tabId, "browser_snapshot");
      return {
        tool: "browser_snapshot",
        data: await handleSnapshot(deps.getReadHandlerDeps(), env, env.command.params, signal),
      };

    case "browser_read_text":
      assertOperationAllowedForHandoff(deps, env.command.params.tabId, "browser_read_text");
      return {
        tool: "browser_read_text",
        data: await handleReadText(deps.getReadHandlerDeps(), env, env.command.params, signal),
      };

    case "browser_screenshot":
      assertOperationAllowedForHandoff(deps, env.command.params.tabId, "browser_screenshot");
      return {
        tool: "browser_screenshot",
        data: await handleScreenshot(
          deps.getReadHandlerDeps(),
          env,
          env.command.params,
          signal,
          deadlineAt,
        ),
      };

    default:
      return undefined;
  }
}

async function dispatchTelemetryOrToolCommand(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "request" }>,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<CommandResponse | undefined> {
  switch (env.command.tool) {
    case "browser_console": {
      assertRequestNotPaused(deps);
      assertOperationAllowedForHandoff(deps, env.command.params.tabId, "browser_console");
      const lease = assertLeaseOwnership(deps, env.command.params.tabId, env);
      const consoleBuffer = requireConfigured(deps.consoleBuffer, "Console buffer");
      if (deps.ensureConsoleEnabled) {
        await deps.ensureConsoleEnabled(env.command.params.tabId, lease, signal);
      }
      return {
        tool: "browser_console",
        data: await consoleBuffer.read(env.command.params, lease, makeRequesterContext(env)),
      };
    }

    case "browser_network": {
      assertRequestNotPaused(deps);
      assertOperationAllowedForHandoff(deps, env.command.params.tabId, "browser_network");
      const lease = assertLeaseOwnership(deps, env.command.params.tabId, env);
      const networkBuffer = requireConfigured(deps.networkBuffer, "Network buffer");
      if (deps.ensureNetworkEnabled) {
        await deps.ensureNetworkEnabled(env.command.params.tabId, lease, signal);
      }
      return {
        tool: "browser_network",
        data: await networkBuffer.read(env.command.params, lease, makeRequesterContext(env)),
      };
    }

    case "browser_downloads": {
      const downloadTracker = requireConfigured(deps.downloadTracker, "Download tracker");
      return {
        tool: "browser_downloads",
        data: await downloadTracker.list(env.command.params, makeRequesterContext(env)),
      };
    }

    case "browser_eval": {
      assertRequestNotPaused(deps);
      assertOperationAllowedForHandoff(deps, env.command.params.tabId, "browser_eval");
      const lease = assertLeaseOwnership(deps, env.command.params.tabId, env);
      const evalHandler = requireConfigured(deps.evalHandler, "Eval handler");
      const gate = getM4GateForEnvelope(deps, env);
      return {
        tool: "browser_eval",
        data: await evalHandler.evaluate(env, env.command.params, lease, deadlineAt, signal, gate),
      };
    }

    case "browser_request_human": {
      const lease = assertLeaseOwnership(deps, env.command.params.tabId, env);
      const humanHandoff = requireConfigured(deps.humanHandoff, "Human handoff manager");
      return {
        tool: "browser_request_human",
        data: await humanHandoff.requestHuman({
          env,
          params: env.command.params,
          lease,
          deadlineAtMs: deadlineAt,
          signal,
        }),
      };
    }

    case "browser_upload_files":
      throw new PolicyError(
        makeProtocolError(
          "INVALID_PARAMS",
          "browser_upload_files cannot be invoked via generic request; use host-only upload_dispatch.",
          "not_started",
          false,
        ),
      );

    default:
      return undefined;
  }
}

async function handleWaitCommand(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "request" }> & {
    command: Extract<Envelope & { kind: "request" }, { kind: "request" }>["command"] & {
      tool: "browser_wait";
    };
  },
  signal: AbortSignal,
  deadlineAt: number,
): Promise<CommandResponse> {
  const waitHandlers = requireConfigured(deps.waitHandlers, "Wait handlers");
  // Approval observer MUST run BEFORE assertOwnership() and handoff barriers
  // so unbound (tabId: 0), takeover, and active-dialog approval waits succeed.
  if (env.command.params.condition.kind === "approval") {
    const existingLease = deps.policy.getLeaseForTab(env.command.params.tabId);
    const syntheticLease: LeaseRecord = existingLease ?? {
      tabId: env.command.params.tabId,
      session: env.session ?? "sess_approval_observer",
      ownerConnectionId: env.connectionId ?? "conn_approval_observer",
      clientSessionId: env.clientSessionId,
      leaseGeneration: "0",
      documentGeneration: "0",
      resumeCredential: "",
    };
    return {
      tool: "browser_wait",
      data: await waitHandlers.wait(env, env.command.params, syntheticLease, deadlineAt, signal),
    };
  }
  assertOperationAllowedForHandoff(
    deps,
    env.command.params.tabId,
    "browser_wait",
    env.command.params.condition.kind,
  );
  const lease = assertLeaseOwnership(deps, env.command.params.tabId, env);
  return {
    tool: "browser_wait",
    data: await waitHandlers.wait(env, env.command.params, lease, deadlineAt, signal),
  };
}

async function dispatchActionOrWaitCommand(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "request" }>,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<CommandResponse> {
  switch (env.command.tool) {
    case "browser_navigate":
      assertOperationAllowedForHandoff(deps, env.command.params.tabId, "browser_navigate");
      return {
        tool: "browser_navigate",
        data: await handleNavigateCommand(deps, env, env.command.params, signal, deadlineAt),
      };

    case "browser_click": {
      assertRequestNotPaused(deps);
      assertOperationAllowedForHandoff(deps, env.command.params.tabId, "browser_click");
      const lease = assertLeaseOwnership(deps, env.command.params.tabId, env);
      const executor = requireConfigured(deps.actionExecutor, "Action executor");
      return {
        tool: "browser_click",
        data: await executor.click(env, env.command.params, lease, deadlineAt, signal),
      };
    }

    case "browser_type": {
      assertRequestNotPaused(deps);
      assertOperationAllowedForHandoff(deps, env.command.params.tabId, "browser_type");
      const lease = assertLeaseOwnership(deps, env.command.params.tabId, env);
      const executor = requireConfigured(deps.actionExecutor, "Action executor");
      return {
        tool: "browser_type",
        data: await executor.type(env, env.command.params, lease, deadlineAt, signal),
      };
    }

    case "browser_press_key": {
      assertRequestNotPaused(deps);
      assertOperationAllowedForHandoff(deps, env.command.params.tabId, "browser_press_key");
      const lease = assertLeaseOwnership(deps, env.command.params.tabId, env);
      const executor = requireConfigured(deps.actionExecutor, "Action executor");
      return {
        tool: "browser_press_key",
        data: await executor.pressKey(env, env.command.params, lease, deadlineAt, signal),
      };
    }

    case "browser_fill_form": {
      assertRequestNotPaused(deps);
      assertOperationAllowedForHandoff(deps, env.command.params.tabId, "browser_fill_form");
      const lease = assertLeaseOwnership(deps, env.command.params.tabId, env);
      const executor = requireConfigured(deps.actionExecutor, "Action executor");
      return {
        tool: "browser_fill_form",
        data: await executor.fillForm(env, env.command.params, lease, deadlineAt, signal),
      };
    }

    case "browser_pointer": {
      assertRequestNotPaused(deps);
      assertOperationAllowedForHandoff(deps, env.command.params.tabId, "browser_pointer");
      const lease = assertLeaseOwnership(deps, env.command.params.tabId, env);
      const executor = requireConfigured(deps.actionExecutor, "Action executor");
      return {
        tool: "browser_pointer",
        data: await executor.pointer(env, env.command.params, lease, deadlineAt, signal),
      };
    }

    case "browser_scroll": {
      assertRequestNotPaused(deps);
      assertOperationAllowedForHandoff(deps, env.command.params.tabId, "browser_scroll");
      const lease = assertLeaseOwnership(deps, env.command.params.tabId, env);
      const executor = requireConfigured(deps.actionExecutor, "Action executor");
      return {
        tool: "browser_scroll",
        data: await executor.scroll(env, env.command.params, lease, deadlineAt, signal),
      };
    }

    case "browser_dialog":
      return {
        tool: "browser_dialog",
        data: await handleDialogCommand(deps, env, env.command.params, signal, deadlineAt),
      };

    case "browser_wait":
      return handleWaitCommand(
        deps,
        env as Extract<Envelope, { kind: "request" }> & {
          command: Extract<Envelope & { kind: "request" }, { kind: "request" }>["command"] & {
            tool: "browser_wait";
          };
        },
        signal,
        deadlineAt,
      );

    default:
      throw new PolicyError(
        makeProtocolError(
          "INVALID_PARAMS",
          `Command "${(env.command as { tool: string }).tool}" is not implemented.`,
          "not_started",
          false,
        ),
      );
  }
}

export async function dispatchBrowserCommand(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "request" }>,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<CommandResponse> {
  if (signal.aborted) {
    throw signal.reason ?? createAbortError();
  }

  // Explicit profileId targeting must match this profile.
  assertRequestProfileMatches(deps, env.profileId);

  const tabOrRead = await dispatchTabOrReadCommand(deps, env, signal, deadlineAt);
  if (tabOrRead !== undefined) return tabOrRead;

  const telemetryOrTool = await dispatchTelemetryOrToolCommand(deps, env, signal, deadlineAt);
  if (telemetryOrTool !== undefined) return telemetryOrTool;

  return dispatchActionOrWaitCommand(deps, env, signal, deadlineAt);
}
