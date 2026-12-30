import { render } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import type { AutonomyMode, ScreenshotFormat, Settings } from "../../shared/generated/protocol.js";
import type { ExtendedUiMessage, UiStateSnapshot } from "../../background/human-handoff.js";

interface SwActionResponse {
  ok?: boolean;
  state?: UiStateSnapshot;
  error?: string | { message?: string };
}

type ActiveTab = "console" | "settings";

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

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatCountdown(expiresAtMs: number, nowMs: number): string {
  const remaining = Math.max(0, Math.floor((expiresAtMs - nowMs) / 1000));
  if (remaining === 0) return "Expired";
  const mins = Math.floor(remaining / 60);
  const secs = remaining % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function parseLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

interface SettingsDraft {
  profileLabel: string;
  autonomyMode: AutonomyMode;
  allowText: string;
  blockText: string;
  uploadRootsText: string;
  showTakeoverHud: boolean;
  showCursorFeedback: boolean;
  screenshotDefaultFormat: ScreenshotFormat;
  screenshotMaxDimension: number;
  captureResponseBodies: boolean;
}

function settingsToDraft(settings: Settings): SettingsDraft {
  return {
    profileLabel: settings.profileLabel ?? "",
    autonomyMode: settings.autonomyMode,
    allowText: (settings.domainRules?.allow ?? []).join("\n"),
    blockText: (settings.domainRules?.block ?? []).join("\n"),
    uploadRootsText: (settings.uploadAllowedRoots ?? []).join("\n"),
    showTakeoverHud: Boolean(settings.showTakeoverHud),
    showCursorFeedback: Boolean(settings.showCursorFeedback),
    screenshotDefaultFormat: settings.screenshotDefaultFormat,
    screenshotMaxDimension: settings.screenshotMaxDimension,
    captureResponseBodies: Boolean(settings.captureResponseBodies),
  };
}

function Badge({
  text,
  tone = "neutral",
}: {
  text: string;
  tone?: "neutral" | "green" | "amber" | "red" | "blue";
}) {
  const colors = {
    neutral: { bg: "#e2e8f0", fg: "#334155" },
    green: { bg: "#dcfce7", fg: "#166534" },
    amber: { bg: "#fef3c7", fg: "#92400e" },
    red: { bg: "#fee2e2", fg: "#991b1b" },
    blue: { bg: "#dbeafe", fg: "#1e40af" },
  }[tone];

  return (
    <span
      style={{
        display: "inline-block",
        fontSize: "11px",
        fontWeight: 600,
        padding: "2px 7px",
        borderRadius: "9999px",
        background: colors.bg,
        color: colors.fg,
        whiteSpace: "nowrap",
      }}
    >
      {text}
    </span>
  );
}

function SidePanelApp() {
  const [state, setState] = useState<UiStateSnapshot | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>("console");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [rejectReasons, setRejectReasons] = useState<Record<string, string>>({});
  const [handoffNotes, setHandoffNotes] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [draftDirty, setDraftDirty] = useState(false);

  const applySnapshot = useCallback((snapshot: UiStateSnapshot) => {
    setState(snapshot);
    setDraft((prev) => (prev === null ? settingsToDraft(snapshot.settings) : prev));
  }, []);

  const refreshState = useCallback(async () => {
    try {
      const resp = await sendUiMessage({ type: "ui.get_state" });
      if (resp.state) {
        applySnapshot(resp.state);
      } else if (resp.error) {
        setErrorMsg(formatError(resp.error));
      }
    } catch (err) {
      setErrorMsg(formatError(err));
    }
  }, [applySnapshot]);

  useEffect(() => {
    void refreshState();
    const pollTimer = window.setInterval(() => {
      void refreshState();
    }, 2000);
    const clockTimer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);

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
      window.clearInterval(pollTimer);
      window.clearInterval(clockTimer);
      chrome.runtime?.onMessage?.removeListener?.(onMessage);
    };
  }, [refreshState]);

  const runAction = useCallback(
    async (actionKey: string, message: ExtendedUiMessage, successText?: string): Promise<boolean> => {
      setBusyAction(actionKey);
      setErrorMsg(null);
      setStatusMsg(null);
      try {
        const resp = await sendUiMessage(message);
        if (resp.state) {
          applySnapshot(resp.state);
        }
        if (resp.ok === false) {
          setErrorMsg(formatError(resp.error));
          return false;
        }
        if (!resp.state) {
          await refreshState();
        }
        if (successText) setStatusMsg(successText);
        return true;
      } catch (err) {
        setErrorMsg(formatError(err));
        return false;
      } finally {
        setBusyAction(null);
      }
    },
    [applySnapshot, refreshState],
  );

  const handleSaveSettings = async (ev: Event) => {
    ev.preventDefault();
    if (!draft) return;
    const clampedDim = Math.max(256, Math.min(4096, Math.round(draft.screenshotMaxDimension || 1280)));
    const ok = await runAction(
      "settings-save",
      {
        type: "ui.settings_update",
        settings: {
          profileLabel: draft.profileLabel.trim() || null,
          autonomyMode: draft.autonomyMode,
          domainRules: {
            allow: parseLines(draft.allowText),
            block: parseLines(draft.blockText),
          },
          uploadAllowedRoots: parseLines(draft.uploadRootsText),
          showTakeoverHud: draft.showTakeoverHud,
          showCursorFeedback: draft.showCursorFeedback,
          screenshotDefaultFormat: draft.screenshotDefaultFormat,
          screenshotMaxDimension: clampedDim,
          captureResponseBodies: draft.captureResponseBodies,
        },
      },
      "Settings saved.",
    );
    if (ok) {
      setDraftDirty(false);
    }
  };

  const isPaused = Boolean(state?.paused || state?.emergencyStopLatched);
  const approvalCount = state?.pendingApprovals.length ?? 0;
  const handoffCount = state?.openHandoffs.length ?? 0;
  const attentionCount = approvalCount + handoffCount;

  const updateDraft = <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) => {
    setDraftDirty(true);
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  return (
    <div
      style={{
        fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        color: "#0f172a",
        background: "#f8fafc",
        minHeight: "100vh",
        boxSizing: "border-box",
      }}
    >
      {/* Persistent Top Control Bar */}
      <header
        style={{
          position: "sticky",
          top: 0,
          zIndex: 10,
          background: "#ffffff",
          borderBottom: "1px solid #e2e8f0",
          padding: "10px 12px",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            marginBottom: "8px",
          }}
        >
          <div style={{ minWidth: 0 }}>
            <h1 style={{ fontSize: "15px", fontWeight: 700, margin: 0 }}>AGY Chrome Control</h1>
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "4px" }}>
              <Badge
                text={state ? (state.connected ? "Connected" : "Disconnected") : "Connecting"}
                tone={state?.connected ? "green" : "red"}
              />
              <Badge text={state?.profileLabel || "Default Profile"} tone="neutral" />
              <Badge text={state?.autonomyMode ?? "unknown"} tone="blue" />
              {state?.emergencyStopLatched && <Badge text="Emergency Stop" tone="red" />}
              {!state?.emergencyStopLatched && state?.paused && <Badge text="Paused" tone="amber" />}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
          <button
            type="button"
            disabled={busyAction !== null || !state}
            onClick={() =>
              void runAction(
                "pause-resume",
                isPaused ? { type: "ui.resume" } : { type: "ui.pause" },
                isPaused ? "Control resumed." : "Control paused.",
              )
            }
            style={{
              padding: "6px 10px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: isPaused ? "#0f766e" : "#ffffff",
              color: isPaused ? "#ffffff" : "#0f172a",
              fontSize: "12px",
              fontWeight: 600,
              cursor: busyAction !== null || !state ? "not-allowed" : "pointer",
            }}
          >
            {isPaused ? "Resume" : "Pause"}
          </button>

          <button
            type="button"
            onClick={() =>
              void runAction(
                "stop",
                { type: "ui.emergency_stop", reason: "Side panel stop" },
                "Emergency stop activated.",
              )
            }
            style={{
              padding: "6px 10px",
              borderRadius: "6px",
              border: "1px solid #dc2626",
              background: "#dc2626",
              color: "#ffffff",
              fontSize: "12px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            {busyAction === "stop" ? "Stopping…" : "Emergency Stop"}
          </button>

          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void refreshState()}
            style={{
              padding: "6px 10px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#f8fafc",
              color: "#0f172a",
              fontSize: "12px",
              cursor: "pointer",
              marginLeft: "auto",
            }}
          >
            Refresh
          </button>
        </div>

        <nav style={{ display: "flex", gap: "6px", marginTop: "10px" }}>
          <button
            type="button"
            onClick={() => setActiveTab("console")}
            style={{
              padding: "5px 10px",
              borderRadius: "6px",
              border: activeTab === "console" ? "1px solid #2563eb" : "1px solid #e2e8f0",
              background: activeTab === "console" ? "#eff6ff" : "#ffffff",
              color: activeTab === "console" ? "#1d4ed8" : "#334155",
              fontSize: "12px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Queues & Tabs{attentionCount > 0 ? ` (${attentionCount})` : ""}
          </button>
          <button
            type="button"
            onClick={() => {
              if (!draft && state) setDraft(settingsToDraft(state.settings));
              setActiveTab("settings");
            }}
            style={{
              padding: "5px 10px",
              borderRadius: "6px",
              border: activeTab === "settings" ? "1px solid #2563eb" : "1px solid #e2e8f0",
              background: activeTab === "settings" ? "#eff6ff" : "#ffffff",
              color: activeTab === "settings" ? "#1d4ed8" : "#334155",
              fontSize: "12px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Settings{draftDirty ? " *" : ""}
          </button>
        </nav>
      </header>

      <main style={{ padding: "12px" }}>
        {errorMsg && (
          <div
            role="alert"
            style={{
              padding: "8px 10px",
              borderRadius: "6px",
              marginBottom: "10px",
              fontSize: "12px",
              background: "#fee2e2",
              color: "#991b1b",
              border: "1px solid #fca5a5",
              wordBreak: "break-word",
            }}
          >
            {errorMsg}
          </div>
        )}

        {statusMsg && (
          <div
            role="status"
            style={{
              padding: "8px 10px",
              borderRadius: "6px",
              marginBottom: "10px",
              fontSize: "12px",
              background: "#dcfce7",
              color: "#166534",
              border: "1px solid #86efac",
            }}
          >
            {statusMsg}
          </div>
        )}

        {activeTab === "console" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
            {/* Approvals Queue */}
            <section>
              <h2 style={{ fontSize: "13px", fontWeight: 700, margin: "0 0 8px" }}>
                Approvals Queue ({approvalCount})
              </h2>
              {approvalCount === 0 ? (
                <div
                  style={{
                    fontSize: "12px",
                    color: "#64748b",
                    padding: "10px",
                    background: "#ffffff",
                    borderRadius: "8px",
                    border: "1px solid #e2e8f0",
                  }}
                >
                  No approvals awaiting decision.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  {state!.pendingApprovals.map((item) => {
                    const maskedEntries = item.maskedFields ? Object.entries(item.maskedFields) : [];
                    return (
                      <article
                        key={item.approvalId}
                        style={{
                          background: "#ffffff",
                          border: "1px solid #cbd5e1",
                          borderRadius: "8px",
                          padding: "10px",
                          fontSize: "12px",
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            gap: "6px",
                            flexWrap: "wrap",
                            marginBottom: "6px",
                          }}
                        >
                          <strong>{item.commandName}</strong>
                          <div style={{ display: "flex", gap: "4px", alignItems: "center" }}>
                            <Badge text={`Tab ${item.tabId}`} tone="neutral" />
                            <Badge text={item.context} tone="blue" />
                            <Badge text={formatCountdown(item.expiresAtMs, nowMs)} tone="amber" />
                          </div>
                        </div>

                        <div style={{ color: "#334155", marginBottom: "6px" }}>
                          <div>
                            <strong>Origin:</strong>{" "}
                            <span style={{ wordBreak: "break-all" }}>{item.origin || "(none)"}</span>
                          </div>
                          {item.targetOrigins.length > 0 && (
                            <div>
                              <strong>Targets:</strong>{" "}
                              <span style={{ wordBreak: "break-all" }}>
                                {item.targetOrigins.join(", ")}
                              </span>
                            </div>
                          )}
                          <div style={{ marginTop: "4px" }}>{item.actionDescription}</div>
                        </div>

                        {item.sensitiveField && (
                          <div style={{ marginBottom: "6px" }}>
                            <Badge text="Sensitive Field (masked)" tone="red" />
                          </div>
                        )}

                        {maskedEntries.length > 0 && (
                          <dl
                            style={{
                              margin: "0 0 6px",
                              padding: "6px 8px",
                              background: "#f1f5f9",
                              borderRadius: "4px",
                              fontSize: "11px",
                            }}
                          >
                            {maskedEntries.map(([k, v]) => (
                              <div key={k} style={{ display: "flex", gap: "6px" }}>
                                <dt style={{ fontWeight: 600 }}>{k}:</dt>
                                <dd style={{ margin: 0, wordBreak: "break-all" }}>{v}</dd>
                              </div>
                            ))}
                          </dl>
                        )}

                        {item.expressionPreview !== undefined && (() => {
                          const totalLength =
                            typeof item.expressionLength === "number" &&
                            Number.isFinite(item.expressionLength)
                              ? item.expressionLength
                              : item.expressionPreview.length;
                          const isTruncated =
                            (typeof item.expressionLength === "number" &&
                              item.expressionLength > item.expressionPreview.length) ||
                            item.expressionPreview.endsWith("...") ||
                            item.expressionPreview.includes(" [truncated, total ");
                          return (
                            <div style={{ marginBottom: "6px" }}>
                              <div style={{ fontSize: "11px", fontWeight: 600, marginBottom: "2px" }}>
                                Eval Expression ({totalLength} chars{isTruncated ? ", truncated" : ""})
                              </div>
                              <pre
                                style={{
                                  margin: 0,
                                  padding: "8px",
                                  borderRadius: "4px",
                                  background: "#0f172a",
                                  color: "#f8fafc",
                                  fontSize: "11px",
                                  overflow: "auto",
                                  whiteSpace: "pre-wrap",
                                  wordBreak: "break-word",
                                  maxHeight: "220px",
                                }}
                              >
                                <code>{item.expressionPreview}</code>
                              </pre>
                            </div>
                          );
                        })()}

                        {(item.fileNames?.length ?? 0) > 0 && (
                          <div
                            style={{
                              marginBottom: "6px",
                              padding: "6px 8px",
                              background: "#f1f5f9",
                              borderRadius: "4px",
                              fontSize: "11px",
                            }}
                          >
                            <strong>
                              Upload Files ({item.fileNames!.length}
                              {typeof item.totalBytes === "number"
                                ? `, ${formatBytes(item.totalBytes)}`
                                : ""}
                              ):
                            </strong>
                            <ul style={{ margin: "4px 0 0 16px", padding: 0 }}>
                              {item.fileNames!.map((name, idx) => (
                                <li key={`${name}-${idx}`} style={{ wordBreak: "break-all" }}>
                                  {name}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {item.dialogType && (
                          <div style={{ fontSize: "11px", marginBottom: "6px" }}>
                            <strong>Dialog Type:</strong> {item.dialogType}
                          </div>
                        )}

                        {item.handoffReason && (
                          <div style={{ fontSize: "11px", marginBottom: "4px" }}>
                            <strong>Handoff Reason:</strong> {item.handoffReason}
                          </div>
                        )}
                        {item.handoffPrompt && (
                          <div style={{ fontSize: "11px", marginBottom: "6px" }}>
                            <strong>Prompt:</strong> {item.handoffPrompt}
                          </div>
                        )}

                        <div style={{ marginBottom: "6px" }}>
                          <input
                            type="text"
                            placeholder="Optional rejection reason"
                            value={rejectReasons[item.approvalId] ?? ""}
                            onInput={(ev) => {
                              const val = (ev.currentTarget as HTMLInputElement).value;
                              setRejectReasons((prev) => ({ ...prev, [item.approvalId]: val }));
                            }}
                            style={{
                              width: "100%",
                              boxSizing: "border-box",
                              padding: "5px 8px",
                              fontSize: "12px",
                              borderRadius: "4px",
                              border: "1px solid #cbd5e1",
                            }}
                          />
                        </div>

                        <div style={{ display: "flex", gap: "6px" }}>
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() =>
                              void runAction(
                                `approve-${item.approvalId}`,
                                { type: "ui.approve", approvalId: item.approvalId },
                                "Approval granted.",
                              )
                            }
                            style={{
                              flex: 1,
                              padding: "6px 10px",
                              borderRadius: "6px",
                              border: "1px solid #16a34a",
                              background: "#16a34a",
                              color: "#ffffff",
                              fontSize: "12px",
                              fontWeight: 600,
                              cursor: busyAction !== null ? "not-allowed" : "pointer",
                            }}
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() =>
                              void runAction(
                                `reject-${item.approvalId}`,
                                {
                                  type: "ui.reject",
                                  approvalId: item.approvalId,
                                  reason: rejectReasons[item.approvalId] || undefined,
                                },
                                "Approval rejected.",
                              )
                            }
                            style={{
                              flex: 1,
                              padding: "6px 10px",
                              borderRadius: "6px",
                              border: "1px solid #dc2626",
                              background: "#ffffff",
                              color: "#dc2626",
                              fontSize: "12px",
                              fontWeight: 600,
                              cursor: busyAction !== null ? "not-allowed" : "pointer",
                            }}
                          >
                            Reject
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Human Requests Queue */}
            <section>
              <h2 style={{ fontSize: "13px", fontWeight: 700, margin: "0 0 8px" }}>
                Human Requests ({handoffCount})
              </h2>
              {handoffCount === 0 ? (
                <div
                  style={{
                    fontSize: "12px",
                    color: "#64748b",
                    padding: "10px",
                    background: "#ffffff",
                    borderRadius: "8px",
                    border: "1px solid #e2e8f0",
                  }}
                >
                  No open human handoff requests.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  {state!.openHandoffs.map((req) => (
                    <article
                      key={req.handoffId}
                      style={{
                        background: "#ffffff",
                        border: req.drainUnresolved ? "1px solid #ef4444" : "1px solid #f59e0b",
                        borderRadius: "8px",
                        padding: "10px",
                        fontSize: "12px",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          gap: "6px",
                          marginBottom: "6px",
                        }}
                      >
                        <strong>Tab {req.tabId}</strong>
                        <Badge
                          text={req.state}
                          tone={req.state === "handoff_pending" ? "red" : "amber"}
                        />
                      </div>

                      {req.drainUnresolved && (
                        <div
                          role="alert"
                          style={{
                            padding: "6px 8px",
                            borderRadius: "4px",
                            marginBottom: "6px",
                            fontSize: "11px",
                            fontWeight: 600,
                            background: "#fee2e2",
                            color: "#991b1b",
                            border: "1px solid #fca5a5",
                          }}
                        >
                          Warning: An in-flight operation did not finish draining before the timeout
                          ceiling. The handoff barrier remains active until resolved.
                        </div>
                      )}

                      <div style={{ marginBottom: "4px" }}>
                        <strong>Reason:</strong> {req.reason}
                      </div>
                      <div style={{ marginBottom: "8px", color: "#334155", whiteSpace: "pre-wrap" }}>
                        {req.prompt}
                      </div>

                      <input
                        type="text"
                        placeholder="Optional operator note"
                        value={handoffNotes[req.handoffId] ?? ""}
                        onInput={(ev) => {
                          const val = (ev.currentTarget as HTMLInputElement).value;
                          setHandoffNotes((prev) => ({ ...prev, [req.handoffId]: val }));
                        }}
                        style={{
                          width: "100%",
                          boxSizing: "border-box",
                          padding: "5px 8px",
                          fontSize: "12px",
                          borderRadius: "4px",
                          border: "1px solid #cbd5e1",
                          marginBottom: "6px",
                        }}
                      />

                      <div style={{ display: "flex", gap: "6px" }}>
                        {req.approvalId ? (
                          <>
                            <button
                              type="button"
                              disabled={busyAction !== null || req.state === "handoff_pending"}
                              onClick={() =>
                                void runAction(
                                  `handoff-approve-${req.handoffId}`,
                                  {
                                    type: "ui.handoff_resolve",
                                    tabId: req.tabId,
                                    handoffId: req.handoffId,
                                    status: "approved",
                                    note: handoffNotes[req.handoffId] || undefined,
                                  },
                                  "Human handoff approved.",
                                )
                              }
                              style={{
                                flex: 1,
                                padding: "6px 10px",
                                borderRadius: "6px",
                                border: "1px solid #16a34a",
                                background: "#16a34a",
                                color: "#ffffff",
                                fontSize: "12px",
                                fontWeight: 600,
                                cursor:
                                  busyAction !== null || req.state === "handoff_pending"
                                    ? "not-allowed"
                                    : "pointer",
                              }}
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              disabled={busyAction !== null || req.state === "handoff_pending"}
                              onClick={() =>
                                void runAction(
                                  `handoff-reject-${req.handoffId}`,
                                  {
                                    type: "ui.handoff_resolve",
                                    tabId: req.tabId,
                                    handoffId: req.handoffId,
                                    status: "rejected",
                                    note: handoffNotes[req.handoffId] || undefined,
                                  },
                                  "Human handoff rejected.",
                                )
                              }
                              style={{
                                flex: 1,
                                padding: "6px 10px",
                                borderRadius: "6px",
                                border: "1px solid #dc2626",
                                background: "#ffffff",
                                color: "#dc2626",
                                fontSize: "12px",
                                fontWeight: 600,
                                cursor:
                                  busyAction !== null || req.state === "handoff_pending"
                                    ? "not-allowed"
                                    : "pointer",
                              }}
                            >
                              Reject
                            </button>
                          </>
                        ) : req.requireApproval ? (
                          <button
                            type="button"
                            disabled={busyAction !== null || req.state === "handoff_pending"}
                            onClick={() =>
                              void runAction(
                                `handoff-reject-${req.handoffId}`,
                                {
                                  type: "ui.handoff_resolve",
                                  tabId: req.tabId,
                                  handoffId: req.handoffId,
                                  status: "rejected",
                                  note: handoffNotes[req.handoffId] || undefined,
                                },
                                "Human handoff rejected.",
                              )
                            }
                            style={{
                              flex: 1,
                              padding: "6px 10px",
                              borderRadius: "6px",
                              border: "1px solid #dc2626",
                              background: "#ffffff",
                              color: "#dc2626",
                              fontSize: "12px",
                              fontWeight: 600,
                              cursor:
                                busyAction !== null || req.state === "handoff_pending"
                                  ? "not-allowed"
                                  : "pointer",
                            }}
                          >
                            Reject
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={busyAction !== null || req.state === "handoff_pending"}
                            onClick={() =>
                              void runAction(
                                `handoff-done-${req.handoffId}`,
                                {
                                  type: "ui.handoff_resolve",
                                  tabId: req.tabId,
                                  handoffId: req.handoffId,
                                  status: "completed",
                                  note: handoffNotes[req.handoffId] || undefined,
                                },
                                "Human handoff completed.",
                              )
                            }
                            style={{
                              flex: 1,
                              padding: "6px 10px",
                              borderRadius: "6px",
                              border: "1px solid #2563eb",
                              background: "#2563eb",
                              color: "#ffffff",
                              fontSize: "12px",
                              fontWeight: 600,
                              cursor:
                                busyAction !== null || req.state === "handoff_pending"
                                  ? "not-allowed"
                                  : "pointer",
                            }}
                          >
                            Done
                          </button>
                        )}
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>

            {/* Controlled Tabs */}
            <section>
              <h2 style={{ fontSize: "13px", fontWeight: 700, margin: "0 0 8px" }}>
                Controlled Tabs ({state?.controlledTabs.length ?? 0})
              </h2>
              {(state?.controlledTabs.length ?? 0) === 0 ? (
                <div
                  style={{
                    fontSize: "12px",
                    color: "#64748b",
                    padding: "10px",
                    background: "#ffffff",
                    borderRadius: "8px",
                    border: "1px solid #e2e8f0",
                  }}
                >
                  No tabs currently controlled.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                  {state!.controlledTabs.map((tab) => {
                    const hasDialog = Boolean(
                      tab.hasActiveDialog || tab.runtimeState.activeDialogGeneration,
                    );
                    return (
                      <article
                        key={tab.tabId}
                        style={{
                          background: "#ffffff",
                          border: "1px solid #e2e8f0",
                          borderRadius: "8px",
                          padding: "10px",
                          fontSize: "12px",
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "flex-start",
                            gap: "8px",
                          }}
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontWeight: 700, wordBreak: "break-word" }}>
                              #{tab.tabId} — {tab.title || "Untitled"}
                            </div>
                            <div
                              style={{
                                fontSize: "11px",
                                color: "#475569",
                                wordBreak: "break-all",
                                marginTop: "2px",
                              }}
                            >
                              {tab.url}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() =>
                              void runAction(
                                `release-${tab.tabId}`,
                                { type: "ui.release_tab", tabId: tab.tabId },
                                `Released tab ${tab.tabId}.`,
                              )
                            }
                            style={{
                              padding: "5px 9px",
                              borderRadius: "6px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#0f172a",
                              fontSize: "11px",
                              fontWeight: 600,
                              cursor: busyAction !== null ? "not-allowed" : "pointer",
                            }}
                          >
                            Release
                          </button>
                        </div>

                        <div style={{ display: "flex", gap: "4px", flexWrap: "wrap", marginTop: "6px" }}>
                          <Badge
                            text={`attach: ${tab.runtimeState.attachment}`}
                            tone={tab.runtimeState.attachment === "attached" ? "blue" : "neutral"}
                          />
                          <Badge
                            text={`authority: ${tab.runtimeState.humanAuthority}`}
                            tone={
                              tab.runtimeState.humanAuthority === "active"
                                ? "green"
                                : tab.runtimeState.humanAuthority === "paused"
                                  ? "amber"
                                  : "red"
                            }
                          />
                          <Badge
                            text={`exec: ${tab.runtimeState.execution}`}
                            tone={tab.runtimeState.execution === "executing" ? "blue" : "neutral"}
                          />
                          {hasDialog && <Badge text="Active Dialog" tone="red" />}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {activeTab === "settings" && (
          <form
            onSubmit={(ev) => void handleSaveSettings(ev)}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "12px",
              background: "#ffffff",
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
              padding: "12px",
              fontSize: "12px",
            }}
          >
            {!draft ? (
              <div style={{ color: "#64748b" }}>Loading settings…</div>
            ) : (
              <>
                <label style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                  <span style={{ fontWeight: 600 }}>Profile Label</span>
                  <input
                    type="text"
                    value={draft.profileLabel}
                    placeholder="e.g. Work Profile"
                    onInput={(ev) => updateDraft("profileLabel", (ev.currentTarget as HTMLInputElement).value)}
                    style={{
                      padding: "6px 8px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "12px",
                    }}
                  />
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                  <span style={{ fontWeight: 600 }}>Autonomy Mode</span>
                  <select
                    value={draft.autonomyMode}
                    onChange={(ev) =>
                      updateDraft(
                        "autonomyMode",
                        (ev.currentTarget as HTMLSelectElement).value as AutonomyMode,
                      )
                    }
                    style={{
                      padding: "6px 8px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "12px",
                      background: "#ffffff",
                    }}
                  >
                    <option value="autonomous">autonomous</option>
                    <option value="confirm_sensitive">confirm_sensitive</option>
                    <option value="strict">strict</option>
                  </select>
                </label>

                <div
                  style={{
                    padding: "8px",
                    borderRadius: "6px",
                    background: "#eff6ff",
                    border: "1px solid #bfdbfe",
                    fontSize: "11px",
                    color: "#1e40af",
                  }}
                >
                  <strong>Domain rule precedence:</strong> <code>block</code> always overrides{" "}
                  <code>allow</code>.
                </div>

                <label style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                  <span style={{ fontWeight: 600 }}>Domain Allow List (one pattern per line)</span>
                  <textarea
                    rows={3}
                    value={draft.allowText}
                    placeholder="example.com"
                    onInput={(ev) => updateDraft("allowText", (ev.currentTarget as HTMLTextAreaElement).value)}
                    style={{
                      padding: "6px 8px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "12px",
                      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                    }}
                  />
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                  <span style={{ fontWeight: 600 }}>Domain Block List (one pattern per line)</span>
                  <textarea
                    rows={3}
                    value={draft.blockText}
                    placeholder="bank.example.com"
                    onInput={(ev) => updateDraft("blockText", (ev.currentTarget as HTMLTextAreaElement).value)}
                    style={{
                      padding: "6px 8px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "12px",
                      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                    }}
                  />
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                  <span style={{ fontWeight: 600 }}>
                    Upload Allowed Roots (one absolute path per line)
                  </span>
                  <textarea
                    rows={3}
                    value={draft.uploadRootsText}
                    placeholder="C:\Users\you\Documents\uploads"
                    onInput={(ev) =>
                      updateDraft("uploadRootsText", (ev.currentTarget as HTMLTextAreaElement).value)
                    }
                    style={{
                      padding: "6px 8px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "12px",
                      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                    }}
                  />
                  <div
                    style={{
                      marginTop: "4px",
                      padding: "6px 8px",
                      borderRadius: "6px",
                      background:
                        state?.fileSchemeAccess === false ? "#fef3c7" : "#f8fafc",
                      border: `1px solid ${state?.fileSchemeAccess === false ? "#fcd34d" : "#e2e8f0"}`,
                      fontSize: "11px",
                      color: state?.fileSchemeAccess === false ? "#92400e" : "#475569",
                    }}
                  >
                    <strong>File upload setup:</strong> Enable Chrome&apos;s{" "}
                    <strong>&ldquo;Allow access to file URLs&rdquo;</strong> toggle on{" "}
                    <code>chrome://extensions</code> for this extension before uploading files.
                    {state?.fileSchemeAccess !== undefined && (
                      <span>
                        {" "}
                        Current status: {state.fileSchemeAccess ? "Enabled" : "Disabled"}.
                      </span>
                    )}
                  </div>
                </label>

                <label style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <input
                    type="checkbox"
                    checked={draft.showTakeoverHud}
                    onChange={(ev) =>
                      updateDraft("showTakeoverHud", (ev.currentTarget as HTMLInputElement).checked)
                    }
                  />
                  <span>Show Takeover HUD</span>
                </label>

                <label style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <input
                    type="checkbox"
                    checked={draft.showCursorFeedback}
                    onChange={(ev) =>
                      updateDraft(
                        "showCursorFeedback",
                        (ev.currentTarget as HTMLInputElement).checked,
                      )
                    }
                  />
                  <span>Show Cursor Feedback</span>
                </label>

                <div style={{ display: "flex", gap: "8px" }}>
                  <label style={{ flex: 1, display: "flex", flexDirection: "column", gap: "4px" }}>
                    <span style={{ fontWeight: 600 }}>Screenshot Format</span>
                    <select
                      value={draft.screenshotDefaultFormat}
                      onChange={(ev) =>
                        updateDraft(
                          "screenshotDefaultFormat",
                          (ev.currentTarget as HTMLSelectElement).value as ScreenshotFormat,
                        )
                      }
                      style={{
                        padding: "6px 8px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        fontSize: "12px",
                        background: "#ffffff",
                      }}
                    >
                      <option value="jpeg">jpeg</option>
                      <option value="webp">webp</option>
                      <option value="png">png</option>
                    </select>
                  </label>

                  <label style={{ flex: 1, display: "flex", flexDirection: "column", gap: "4px" }}>
                    <span style={{ fontWeight: 600 }}>Max Dimension (px)</span>
                    <input
                      type="number"
                      min={256}
                      max={4096}
                      step={1}
                      value={draft.screenshotMaxDimension}
                      onInput={(ev) =>
                        updateDraft(
                          "screenshotMaxDimension",
                          Number((ev.currentTarget as HTMLInputElement).value),
                        )
                      }
                      style={{
                        padding: "6px 8px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        fontSize: "12px",
                      }}
                    />
                  </label>
                </div>

                <label style={{ display: "flex", alignItems: "flex-start", gap: "8px" }}>
                  <input
                    type="checkbox"
                    checked={draft.captureResponseBodies}
                    onChange={(ev) =>
                      updateDraft(
                        "captureResponseBodies",
                        (ev.currentTarget as HTMLInputElement).checked,
                      )
                    }
                    style={{ marginTop: "2px" }}
                  />
                  <span>
                    <strong>Capture Response Bodies</strong> (default off)
                    <div style={{ fontSize: "11px", color: "#64748b", marginTop: "2px" }}>
                      Captures redacted text response bodies in memory for network inspection.
                    </div>
                  </span>
                </label>

                <div style={{ display: "flex", gap: "8px", marginTop: "4px" }}>
                  <button
                    type="submit"
                    disabled={busyAction !== null}
                    style={{
                      flex: 1,
                      padding: "8px 12px",
                      borderRadius: "6px",
                      border: "1px solid #2563eb",
                      background: "#2563eb",
                      color: "#ffffff",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: busyAction !== null ? "not-allowed" : "pointer",
                    }}
                  >
                    {busyAction === "settings-save" ? "Saving…" : "Save Settings"}
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null || !state}
                    onClick={() => {
                      if (state) {
                        setDraft(settingsToDraft(state.settings));
                        setDraftDirty(false);
                      }
                    }}
                    style={{
                      padding: "8px 12px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#0f172a",
                      fontSize: "12px",
                      cursor: busyAction !== null || !state ? "not-allowed" : "pointer",
                    }}
                  >
                    Reset
                  </button>
                </div>
              </>
            )}
          </form>
        )}
      </main>
    </div>
  );
}

const root = document.getElementById("app");
if (root) {
  render(<SidePanelApp />, root);
}
