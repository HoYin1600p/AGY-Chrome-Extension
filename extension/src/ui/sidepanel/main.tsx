import { render } from "preact";
import { useCallback, useState } from "preact/hooks";
import type { ExtendedUiMessage, UiStateSnapshot } from "../../background/human-handoff.js";
import { ApprovalQueueSection } from "../shared/approvals.js";
import { HandoffQueueSection } from "../shared/handoffs.js";
import {
  AlertBanner,
  Badge,
  PauseStopControls,
  UI_FONT_FAMILY,
} from "../shared/primitives.js";
import { formatError, sendUiMessage, useUiStateSubscription } from "../shared/runtime.js";
import { ControlledTabsSection } from "../shared/tabs.js";
import { type ThemePreference, ThemeToggle, useUiTheme } from "../shared/theme.js";
import {
  type SettingsDraft,
  SettingsForm,
  draftToSettingsPayload,
  settingsToDraft,
} from "./settings-form.js";

type ActiveTab = "console" | "settings";

function TabNavButton({
  active,
  onClick,
  label,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        padding: "5px 10px",
        borderRadius: "6px",
        border: active ? "1px solid var(--agy-tab-active-border)" : "1px solid var(--agy-border)",
        background: active ? "var(--agy-tab-active-bg)" : "var(--agy-surface)",
        color: active ? "var(--agy-tab-active-fg)" : "var(--agy-text-secondary)",
        fontSize: "12px",
        fontWeight: 600,
        cursor: "pointer",
      }}
    >
      {label}
    </button>
  );
}

function SidePanelHeader({
  state,
  isPaused,
  busyAction,
  activeTab,
  attentionCount,
  draftDirty,
  onPauseToggle,
  onStop,
  onRefresh,
  onTabChange,
  themePreference,
  onThemeCycle,
}: {
  state: UiStateSnapshot | null;
  isPaused: boolean;
  busyAction: string | null;
  activeTab: ActiveTab;
  attentionCount: number;
  draftDirty: boolean;
  onPauseToggle: () => void;
  onStop: () => void;
  onRefresh: () => void;
  onTabChange: (tab: ActiveTab) => void;
  themePreference: ThemePreference;
  onThemeCycle: () => void;
}) {
  const connText = state ? (state.connected ? "Connected" : "Disconnected") : "Connecting";
  const showPaused = !state?.emergencyStopLatched && Boolean(state?.paused);
  return (
    <header style={{ position: "sticky", top: 0, zIndex: 10, background: "var(--agy-surface)", borderBottom: "1px solid var(--agy-border)", padding: "10px 12px" }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "8px", marginBottom: "8px" }}>
        <div style={{ minWidth: 0 }}>
          <h1 style={{ fontSize: "15px", fontWeight: 700, margin: 0 }}>AGY Chrome Control</h1>
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "4px" }}>
            <Badge text={connText} tone={state?.connected ? "green" : "red"} />
            <Badge text={state?.profileLabel || "Default Profile"} tone="neutral" />
            <Badge text={state?.autonomyMode ?? "unknown"} tone="blue" />
            {state?.emergencyStopLatched && <Badge text="Emergency Stop" tone="red" />}
            {showPaused && <Badge text="Paused" tone="amber" />}
          </div>
        </div>
        <ThemeToggle preference={themePreference} onCycle={onThemeCycle} />
      </div>

      <PauseStopControls
        isPaused={isPaused}
        hasState={Boolean(state)}
        busyAction={busyAction}
        onPauseToggle={onPauseToggle}
        onStop={onStop}
        trailing={
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={onRefresh}
            style={{
              padding: "6px 10px",
              borderRadius: "6px",
              border: "1px solid var(--agy-border-strong)",
              background: "var(--agy-surface-alt)",
              color: "var(--agy-text)",
              fontSize: "12px",
              cursor: "pointer",
              marginLeft: "auto",
            }}
          >
            Refresh
          </button>
        }
      />

      <nav style={{ display: "flex", gap: "6px", marginTop: "10px" }}>
        <TabNavButton
          active={activeTab === "console"}
          onClick={() => onTabChange("console")}
          label={`Queues & Tabs${attentionCount > 0 ? ` (${attentionCount})` : ""}`}
        />
        <TabNavButton
          active={activeTab === "settings"}
          onClick={() => onTabChange("settings")}
          label={`Settings${draftDirty ? " *" : ""}`}
        />
      </nav>
    </header>
  );
}

function SidePanelApp() {
  const { preference, cyclePreference } = useUiTheme();
  const [state, setState] = useState<UiStateSnapshot | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>("console");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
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

  const nowMs = useUiStateSubscription(refreshState, { withClock: true });

  const runAction = useCallback(
    async (actionKey: string, message: ExtendedUiMessage, successText?: string): Promise<boolean> => {
      setBusyAction(actionKey);
      setErrorMsg(null);
      setStatusMsg(null);
      try {
        const resp = await sendUiMessage(message);
        if (resp.state) applySnapshot(resp.state);
        if (resp.ok === false) {
          setErrorMsg(formatError(resp.error));
          return false;
        }
        if (!resp.state) await refreshState();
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
    const ok = await runAction(
      "settings-save",
      { type: "ui.settings_update", settings: draftToSettingsPayload(draft) },
      "Settings saved.",
    );
    if (ok) setDraftDirty(false);
  };

  const updateDraft = <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) => {
    setDraftDirty(true);
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const isPaused = Boolean(state?.paused || state?.emergencyStopLatched);
  const attentionCount = (state?.pendingApprovals.length ?? 0) + (state?.openHandoffs.length ?? 0);

  return (
    <div style={{ fontFamily: UI_FONT_FAMILY, color: "var(--agy-text)", background: "var(--agy-bg)", minHeight: "100vh", boxSizing: "border-box" }}>
      <SidePanelHeader
        state={state}
        isPaused={isPaused}
        busyAction={busyAction}
        activeTab={activeTab}
        attentionCount={attentionCount}
        draftDirty={draftDirty}
        themePreference={preference}
        onThemeCycle={cyclePreference}
        onPauseToggle={() =>
          void runAction(
            "pause-resume",
            isPaused ? { type: "ui.resume" } : { type: "ui.pause" },
            isPaused ? "Control resumed." : "Control paused.",
          )
        }
        onStop={() =>
          void runAction(
            "stop",
            { type: "ui.emergency_stop", reason: "Side panel stop" },
            "Emergency stop activated.",
          )
        }
        onRefresh={() => void refreshState()}
        onTabChange={(tab) => {
          if (tab === "settings" && !draft && state) setDraft(settingsToDraft(state.settings));
          setActiveTab(tab);
        }}
      />

      <main style={{ padding: "12px" }}>
        {errorMsg && <AlertBanner role="alert" tone="red" text={errorMsg} />}
        {statusMsg && <AlertBanner role="status" tone="green" text={statusMsg} />}

        {activeTab === "console" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
            <ApprovalQueueSection
              approvals={state?.pendingApprovals ?? []}
              nowMs={nowMs}
              busyAction={busyAction}
              rejectReasons={rejectReasons}
              onRejectReasonChange={(id, val) =>
                setRejectReasons((prev) => ({ ...prev, [id]: val }))
              }
              runAction={runAction}
            />
            <HandoffQueueSection
              handoffs={state?.openHandoffs ?? []}
              busyAction={busyAction}
              handoffNotes={handoffNotes}
              onNoteChange={(id, val) => setHandoffNotes((prev) => ({ ...prev, [id]: val }))}
              runAction={runAction}
            />
            <ControlledTabsSection
              tabs={state?.controlledTabs ?? []}
              busyAction={busyAction}
              runAction={runAction}
            />
          </div>
        )}

        {activeTab === "settings" && (
          <SettingsForm
            draft={draft}
            fileSchemeAccess={state?.fileSchemeAccess}
            busyAction={busyAction}
            hasState={Boolean(state)}
            onUpdate={updateDraft}
            onSubmit={(ev) => void handleSaveSettings(ev)}
            onReset={() => {
              if (state) {
                setDraft(settingsToDraft(state.settings));
                setDraftDirty(false);
              }
            }}
          />
        )}
      </main>
    </div>
  );
}

const root = document.getElementById("app");
if (root) {
  render(<SidePanelApp />, root);
}
