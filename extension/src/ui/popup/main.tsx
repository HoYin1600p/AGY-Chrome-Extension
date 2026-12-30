import { render } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import type { ExtendedUiMessage, UiStateSnapshot } from "../../background/human-handoff.js";

interface SwActionResponse {
  ok?: boolean;
  state?: UiStateSnapshot;
  error?: string | { message?: string };
}

function formatError(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg.length > 0) return msg;
  }
  return "Request failed.";
}

function sendUiMessage(message: ExtendedUiMessage): Promise<SwActionResponse> {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response: unknown) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message ?? "Extension runtime error."));
          return;
        }
        resolve((response ?? {}) as SwActionResponse);
      });
    } catch (err) {
      reject(err);
    }
  });
}

function truncateText(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

function PopupApp() {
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

  useEffect(() => {
    // Cache current windowId up front so Open Side Panel invokes sidePanel.open()
    // synchronously inside the click handler (preserving the user gesture).
    try {
      chrome.windows?.getCurrent?.((win) => {
        if (typeof win?.id === "number") {
          setWindowId(win.id);
        }
      });
    } catch {
      // Non-fatal in environments without windows API.
    }

    void refreshState();
    const timer = window.setInterval(() => {
      void refreshState();
    }, 2000);

    const onMessage = (msg: unknown) => {
      if (
        msg &&
        typeof msg === "object" &&
        (msg as { type?: unknown }).type === "ui.state_changed"
      ) {
        void refreshState();
      }
    };
    chrome.runtime?.onMessage?.addListener?.(onMessage);

    return () => {
      window.clearInterval(timer);
      chrome.runtime?.onMessage?.removeListener?.(onMessage);
    };
  }, [refreshState]);

  const runAction = useCallback(
    async (actionKey: string, message: ExtendedUiMessage) => {
      setBusyAction(actionKey);
      setActionError(null);
      try {
        // Wait for explicit SW acknowledgement before updating popup UI.
        const resp = await sendUiMessage(message);
        if (resp.state) {
          setState(resp.state);
        }
        if (resp.ok === false) {
          setActionError(formatError(resp.error));
          return;
        }
        setActionError(null);
        if (!resp.state) {
          await refreshState();
        }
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
        openPromise.catch((err: unknown) => {
          setActionError(formatError(err));
        });
      }
    } catch (err) {
      setActionError(formatError(err));
    }
  };

  const isPaused = Boolean(state?.paused || state?.emergencyStopLatched);
  const approvalCount = state?.pendingApprovals.length ?? 0;
  const handoffCount = state?.openHandoffs.length ?? 0;
  const tabCount = state?.controlledTabs.length ?? 0;
  const totalAttention = approvalCount + handoffCount;
  const bannerError = actionError ?? pollError;

  return (
    <main
      style={{
        width: "340px",
        padding: "12px",
        fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        color: "#0f172a",
        background: "#ffffff",
        boxSizing: "border-box",
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          marginBottom: "10px",
        }}
      >
        <div>
          <h1 style={{ fontSize: "15px", fontWeight: 700, margin: 0 }}>AGY Chrome Control</h1>
          <div style={{ fontSize: "11px", color: "#475569", marginTop: "2px" }}>
            {state?.profileLabel || "Default Profile"} · {state?.autonomyMode ?? "loading"}
          </div>
        </div>
        <span
          style={{
            fontSize: "11px",
            fontWeight: 600,
            padding: "3px 8px",
            borderRadius: "9999px",
            background: state?.connected ? "#dcfce7" : "#fee2e2",
            color: state?.connected ? "#166534" : "#991b1b",
          }}
        >
          {state ? (state.connected ? "Connected" : "Disconnected") : "Connecting"}
        </span>
      </header>

      {(state?.emergencyStopLatched || state?.paused) && (
        <div
          role="status"
          style={{
            padding: "6px 8px",
            borderRadius: "6px",
            marginBottom: "10px",
            fontSize: "12px",
            fontWeight: 600,
            background: state.emergencyStopLatched ? "#fee2e2" : "#fef3c7",
            color: state.emergencyStopLatched ? "#991b1b" : "#92400e",
            border: `1px solid ${state.emergencyStopLatched ? "#fca5a5" : "#fcd34d"}`,
          }}
        >
          {state.emergencyStopLatched ? "Emergency Stop Active" : "Control Paused"}
        </div>
      )}

      {bannerError && (
        <div
          role="alert"
          style={{
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: "8px",
            padding: "6px 8px",
            borderRadius: "6px",
            marginBottom: "10px",
            fontSize: "12px",
            background: "#fee2e2",
            color: "#991b1b",
            border: "1px solid #fca5a5",
            wordBreak: "break-word",
          }}
        >
          <span style={{ flex: 1, minWidth: 0 }}>{bannerError}</span>
          {actionError && (
            <button
              type="button"
              onClick={() => setActionError(null)}
              style={{
                padding: "2px 6px",
                borderRadius: "4px",
                border: "1px solid #fca5a5",
                background: "#ffffff",
                color: "#991b1b",
                fontSize: "11px",
                fontWeight: 600,
                cursor: "pointer",
                flexShrink: 0,
              }}
            >
              Dismiss
            </button>
          )}
        </div>
      )}

      <div style={{ display: "flex", gap: "6px", marginBottom: "10px" }}>
        <button
          type="button"
          disabled={busyAction !== null || !state}
          onClick={() =>
            void runAction("pause-resume", isPaused ? { type: "ui.resume" } : { type: "ui.pause" })
          }
          style={{
            flex: 1,
            padding: "7px 10px",
            borderRadius: "6px",
            border: "1px solid #cbd5e1",
            background: isPaused ? "#0f766e" : "#f8fafc",
            color: isPaused ? "#ffffff" : "#0f172a",
            fontWeight: 600,
            fontSize: "12px",
            cursor: busyAction !== null || !state ? "not-allowed" : "pointer",
          }}
        >
          {busyAction === "pause-resume" ? "Working…" : isPaused ? "Resume" : "Pause"}
        </button>

        <button
          type="button"
          onClick={() => void runAction("stop", { type: "ui.emergency_stop", reason: "Popup stop" })}
          style={{
            flex: 1,
            padding: "7px 10px",
            borderRadius: "6px",
            border: "1px solid #dc2626",
            background: "#dc2626",
            color: "#ffffff",
            fontWeight: 600,
            fontSize: "12px",
            cursor: "pointer",
          }}
        >
          {busyAction === "stop" ? "Stopping…" : "Emergency Stop"}
        </button>
      </div>

      <button
        type="button"
        onClick={handleOpenSidePanel}
        style={{
          width: "100%",
          padding: "7px 10px",
          borderRadius: "6px",
          border: "1px solid #2563eb",
          background: "#2563eb",
          color: "#ffffff",
          fontWeight: 600,
          fontSize: "12px",
          cursor: "pointer",
          marginBottom: "12px",
        }}
      >
        Open Side Panel{totalAttention > 0 ? ` (${totalAttention})` : ""}
      </button>

      <section style={{ marginBottom: "10px" }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            fontSize: "12px",
            fontWeight: 700,
            marginBottom: "4px",
          }}
        >
          <span>Pending Approvals</span>
          <span
            style={{
              padding: "0 6px",
              borderRadius: "9999px",
              background: approvalCount > 0 ? "#fee2e2" : "#e2e8f0",
              color: approvalCount > 0 ? "#991b1b" : "#334155",
            }}
          >
            {approvalCount}
          </span>
        </div>
        {approvalCount === 0 ? (
          <div style={{ fontSize: "11px", color: "#64748b" }}>No pending approvals.</div>
        ) : (
          <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
            {state!.pendingApprovals.slice(0, 3).map((item) => (
              <li
                key={item.approvalId}
                style={{
                  fontSize: "11px",
                  padding: "5px 6px",
                  marginBottom: "4px",
                  borderRadius: "4px",
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                }}
              >
                <div style={{ fontWeight: 600 }}>
                  {item.commandName} · Tab {item.tabId}
                </div>
                <div style={{ color: "#475569" }}>{truncateText(item.origin || item.summary, 64)}</div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section style={{ marginBottom: "10px" }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            fontSize: "12px",
            fontWeight: 700,
            marginBottom: "4px",
          }}
        >
          <span>Human Requests</span>
          <span
            style={{
              padding: "0 6px",
              borderRadius: "9999px",
              background: handoffCount > 0 ? "#fef3c7" : "#e2e8f0",
              color: handoffCount > 0 ? "#92400e" : "#334155",
            }}
          >
            {handoffCount}
          </span>
        </div>
        {handoffCount === 0 ? (
          <div style={{ fontSize: "11px", color: "#64748b" }}>No open human requests.</div>
        ) : (
          <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
            {state!.openHandoffs.slice(0, 3).map((req) => (
              <li
                key={req.handoffId}
                style={{
                  fontSize: "11px",
                  padding: "5px 6px",
                  marginBottom: "4px",
                  borderRadius: "4px",
                  background: req.drainUnresolved ? "#fef2f2" : "#fffbeb",
                  border: `1px solid ${req.drainUnresolved ? "#fca5a5" : "#fde68a"}`,
                }}
              >
                <div style={{ fontWeight: 600 }}>
                  Tab {req.tabId} · {req.drainUnresolved ? "Drain Unresolved" : req.state}
                </div>
                <div style={{ color: "#475569" }}>{truncateText(req.reason, 64)}</div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            fontSize: "12px",
            fontWeight: 700,
            marginBottom: "4px",
          }}
        >
          <span>Controlled Tabs</span>
          <span
            style={{
              padding: "0 6px",
              borderRadius: "9999px",
              background: "#e2e8f0",
              color: "#334155",
            }}
          >
            {tabCount}
          </span>
        </div>
        {tabCount === 0 ? (
          <div style={{ fontSize: "11px", color: "#64748b" }}>No tabs currently controlled.</div>
        ) : (
          <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
            {state!.controlledTabs.map((tab) => (
              <li
                key={tab.tabId}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "6px",
                  fontSize: "11px",
                  padding: "5px 6px",
                  marginBottom: "4px",
                  borderRadius: "4px",
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div
                    style={{
                      fontWeight: 600,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    #{tab.tabId} {tab.title || "Untitled"}
                  </div>
                  <div
                    style={{
                      color: "#64748b",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {tab.url}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void runAction(`release-${tab.tabId}`, { type: "ui.release_tab", tabId: tab.tabId })}
                  style={{
                    padding: "4px 8px",
                    borderRadius: "4px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#0f172a",
                    fontSize: "11px",
                    fontWeight: 600,
                    cursor: busyAction !== null ? "not-allowed" : "pointer",
                  }}
                >
                  {busyAction === `release-${tab.tabId}` ? "…" : "Release"}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}

const root = document.getElementById("app");
if (root) {
  render(<PopupApp />, root);
}
