import type { ExtendedUiMessage, UiStateSnapshot } from "../../background/human-handoff.js";
import { ActionButton, Badge, type BadgeTone, CountHeading, EmptyCard } from "./primitives.js";

type ControlledTab = UiStateSnapshot["controlledTabs"][number];
type RunAction = (key: string, message: ExtendedUiMessage, successText?: string) => Promise<boolean>;

function authorityTone(authority: string): BadgeTone {
  if (authority === "active") return "green";
  return authority === "paused" ? "amber" : "red";
}

export function ControlledTabsSection({
  tabs,
  busyAction,
  runAction,
}: {
  tabs: readonly ControlledTab[];
  busyAction: string | null;
  runAction: RunAction;
}) {
  return (
    <section>
      <h2 style={{ fontSize: "13px", fontWeight: 700, margin: "0 0 8px" }}>
        Controlled Tabs ({tabs.length})
      </h2>
      {tabs.length === 0 ? (
        <EmptyCard text="No tabs currently controlled." />
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          {tabs.map((tab) => {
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
                  <ActionButton
                    tone="neutral"
                    disabled={busyAction !== null}
                    padding="5px 9px"
                    fontSize="11px"
                    onClick={() =>
                      void runAction(
                        `release-${tab.tabId}`,
                        { type: "ui.release_tab", tabId: tab.tabId },
                        `Released tab ${tab.tabId}.`,
                      )
                    }
                  >
                    Release
                  </ActionButton>
                </div>

                <div style={{ display: "flex", gap: "4px", flexWrap: "wrap", marginTop: "6px" }}>
                  <Badge
                    text={`attach: ${tab.runtimeState.attachment}`}
                    tone={tab.runtimeState.attachment === "attached" ? "blue" : "neutral"}
                  />
                  <Badge
                    text={`authority: ${tab.runtimeState.humanAuthority}`}
                    tone={authorityTone(tab.runtimeState.humanAuthority)}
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
  );
}

export function ControlledTabsSummarySection({
  tabs,
  busyAction,
  onRelease,
}: {
  tabs: readonly ControlledTab[];
  busyAction: string | null;
  onRelease: (tabId: number) => void;
}) {
  return (
    <section>
      <CountHeading title="Controlled Tabs" count={tabs.length} />
      {tabs.length === 0 ? (
        <div style={{ fontSize: "11px", color: "#64748b" }}>No tabs currently controlled.</div>
      ) : (
        <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
          {tabs.map((tab) => (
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
              <ActionButton
                tone="neutral"
                disabled={busyAction !== null}
                padding="4px 8px"
                fontSize="11px"
                onClick={() => onRelease(tab.tabId)}
              >
                {busyAction === `release-${tab.tabId}` ? "…" : "Release"}
              </ActionButton>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
