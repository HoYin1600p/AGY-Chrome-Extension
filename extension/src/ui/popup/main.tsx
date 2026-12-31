import { render } from "preact";
import { useCallback, useState } from "preact/hooks";
import type { ExtendedUiMessage, UiStateSnapshot } from "../../background/human-handoff.js";
import { ApprovalSummarySection } from "../shared/approvals.js";
import { HandoffSummarySection } from "../shared/handoffs.js";
import {
  ActionButton,
  AlertBanner,
  Badge,
  PauseStopControls,
  UI_FONT_FAMILY,
} from "../shared/primitives.js";
import { formatError, sendUiMessage, useUiStateSubscription } from "../shared/runtime.js";
import { ControlledTabsSummarySection } from "../shared/tabs.js";
import { ThemeToggle, useUiTheme } from "../shared/theme.js";

function PopupApp() {
  const { preference, cyclePreference } = useUiTheme();
  const [state, setState] = useState<UiStateSnapshot | null>(null);
  const [windowId, setWindowId] = useState<number | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);

  const refreshState = useCallback(async () => {
    try {
      const resp = await sendUiMessage({ type: "ui.get_state" });
      if (resp.state) {
        setState(resp.state);
        setPollError(null);
      } else if (resp.error) {
        setPollError(formatError(resp.error));
      }
    } catch (err) {
      setPollError(formatError(err));
    }
  }, []);

  // Cache current windowId up front so Open Side Panel invokes sidePanel.open()
  // synchronously inside the click handler (preserving the user gesture).
  const loadWindowId = useCallback(() => {
    try {
      chrome.windows?.getCurrent?.((win) => {
        if (typeof win?.id === "number") setWindowId(win.id);
      });
    } catch {
      // Non-fatal in environments without windows API.
    }
  }, []);

  useUiStateSubscription(refreshState, { onMount: loadWindowId });

  const runAction = useCallback(
    async (actionKey: string, message: ExtendedUiMessage) => {
      setBusyAction(actionKey);
      setActionError(null);
      try {
        // Wait for explicit SW acknowledgement before updating popup UI.
        const resp = await sendUiMessage(message);
        if (resp.state) setState(resp.state);
        if (resp.ok === false) {
          setActionError(formatError(resp.error));
          return;
        }
        setActionError(null);
        if (!resp.state) await refreshState();
      } catch (err) {
        setActionError(formatError(err));
      } finally {
        setBusyAction(null);
      }
    },
    [refreshState],
  );

  // MUST stay synchronous (no await before chrome.sidePanel.open) to preserve user gesture!
  const handleOpenSidePanel = () => {
    setActionError(null);
    if (typeof chrome.sidePanel?.open !== "function") {
      setActionError("Side panel API is unavailable in this browser.");
      return;
    }
    if (windowId === null) {
      setActionError("Current window ID is not ready yet. Please try again.");
      return;
    }
    try {
      const openPromise = chrome.sidePanel.open({ windowId });
      if (openPromise && typeof openPromise.catch === "function") {
        openPromise.catch((err: unknown) => setActionError(formatError(err)));
      }
    } catch (err) {
      setActionError(formatError(err));
    }
  };

  const isPaused = Boolean(state?.paused || state?.emergencyStopLatched);
  const totalAttention = (state?.pendingApprovals.length ?? 0) + (state?.openHandoffs.length ?? 0);
  const bannerError = actionError ?? pollError;

  return (
    <main style={{ width: "340px", padding: "12px", fontFamily: UI_FONT_FAMILY, color: "var(--agy-text)", background: "var(--agy-surface)", boxSizing: "border-box" }}>
      <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", marginBottom: "10px" }}>
        <div>
          <h1 style={{ fontSize: "15px", fontWeight: 700, margin: 0 }}>AGY Chrome Control</h1>
          <div style={{ fontSize: "11px", color: "var(--agy-text-subtle)", marginTop: "2px" }}>
            {state?.profileLabel || "Default Profile"} · {state?.autonomyMode ?? "loading"}
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          <ThemeToggle preference={preference} onCycle={cyclePreference} />
          <Badge
            text={state ? (state.connected ? "Connected" : "Disconnected") : "Connecting"}
            tone={state?.connected ? "green" : "red"}
          />
        </div>
      </header>

      {(state?.emergencyStopLatched || state?.paused) && (
        <AlertBanner
          role="status"
          tone={state.emergencyStopLatched ? "red" : "amber"}
          bold
          padding="6px 8px"
          text={state.emergencyStopLatched ? "Emergency Stop Active" : "Control Paused"}
        />
      )}

      {bannerError && (
        <AlertBanner
          role="alert"
          tone="red"
          padding="6px 8px"
          text={bannerError}
          onDismiss={actionError ? () => setActionError(null) : undefined}
        />
      )}

      <PauseStopControls
        isPaused={isPaused}
        hasState={Boolean(state)}
        busyAction={busyAction}
        compact
        onPauseToggle={() =>
          void runAction("pause-resume", isPaused ? { type: "ui.resume" } : { type: "ui.pause" })
        }
        onStop={() => void runAction("stop", { type: "ui.emergency_stop", reason: "Popup stop" })}
      />

      <div style={{ marginBottom: "12px", display: "flex" }}>
        <ActionButton tone="primary" flex={1} padding="7px 10px" onClick={handleOpenSidePanel}>
          Open Side Panel{totalAttention > 0 ? ` (${totalAttention})` : ""}
        </ActionButton>
      </div>

      <ApprovalSummarySection
        approvals={state?.pendingApprovals ?? []}
        busyAction={busyAction}
        onApprove={(approvalId) =>
          void runAction(`approve-${approvalId}`, { type: "ui.approve", approvalId })
        }
        onReject={(approvalId) =>
          void runAction(`reject-${approvalId}`, { type: "ui.reject", approvalId })
        }
      />
      <HandoffSummarySection handoffs={state?.openHandoffs ?? []} />
      <ControlledTabsSummarySection
        tabs={state?.controlledTabs ?? []}
        busyAction={busyAction}
        onRelease={(tabId) => void runAction(`release-${tabId}`, { type: "ui.release_tab", tabId })}
        onHideBanner={(tabId) => void runAction(`detach-${tabId}`, { type: "ui.detach_tab", tabId })}
      />
    </main>
  );
}

const root = document.getElementById("app");
if (root) {
  render(<PopupApp />, root);
}
