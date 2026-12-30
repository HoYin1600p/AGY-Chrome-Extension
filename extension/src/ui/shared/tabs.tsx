import type { ExtendedUiMessage, UiStateSnapshot } from "../../background/human-handoff.js";
import { ActionButton, Badge, type BadgeTone, CountHeading, EmptyCard } from "./primitives.js";

type ControlledTab = UiStateSnapshot["controlledTabs"][number];
type RunAction = (key: string, message: ExtendedUiMessage, successText?: string) => Promise<boolean>;

function authorityTone(authority: string): BadgeTone {
  if (authority === "active") return "green";
  return authority === "paused" ? "amber" : "red";
}

const HIDE_BANNER_TOOLTIP =
  "Detach debugger to hide Chrome's top banner while keeping tab leased — Antigravity will re-attach automatically on the next command";

function canHideBanner(tab: ControlledTab, hasDialog: boolean): boolean {
  return (
    tab.runtimeState.attachment === "attached" &&
    tab.runtimeState.execution === "idle" &&
    !hasDialog
  );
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
                  background: "var(--agy-surface)",
                  border: "1px solid var(--agy-border)",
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
                        color: "var(--agy-text-subtle)",
                        wordBreak: "break-all",
                        marginTop: "2px",
                      }}
                    >
                      {tab.url}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: "4px", flexShrink: 0 }}>
                    {canHideBanner(tab, hasDialog) && (
                      <ActionButton
                        tone="neutral"
                        disabled={busyAction !== null}
                        padding="5px 9px"
                        fontSize="11px"
                        onClick={() =>
                          void runAction(
                            `detach-${tab.tabId}`,
                            { type: "ui.detach_tab", tabId: tab.tabId },
                            `Detached debugger on tab ${tab.tabId} to hide Chrome's banner.`,
                          )
                        }
                      >
                        <span title={HIDE_BANNER_TOOLTIP}>
                          {busyAction === `detach-${tab.tabId}` ? "…" : "Hide Banner"}
                        </span>
                      </ActionButton>
                    )}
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
  onHideBanner,
}: {
  tabs: readonly ControlledTab[];
  busyAction: string | null;
  onRelease: (tabId: number) => void;
  onHideBanner?: (tabId: number) => void;
}) {
  return (
    <section>
      <CountHeading title="Controlled Tabs" count={tabs.length} />
      {tabs.length === 0 ? (
        <div style={{ fontSize: "11px", color: "var(--agy-text-muted)" }}>No tabs currently controlled.</div>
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
                background: "var(--agy-surface-alt)",
                border: "1px solid var(--agy-border)",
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
                    color: "var(--agy-text-muted)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {tab.url}
                </div>
              </div>
              <div style={{ display: "flex", gap: "4px", flexShrink: 0 }}>
                {onHideBanner &&
                  canHideBanner(
                    tab,
                    Boolean(tab.hasActiveDialog || tab.runtimeState.activeDialogGeneration),
                  ) && (
                    <ActionButton
                      tone="neutral"
                      disabled={busyAction !== null}
                      padding="4px 8px"
                      fontSize="11px"
                      onClick={() => onHideBanner(tab.tabId)}
                    >
                      <span title={HIDE_BANNER_TOOLTIP}>
                        {busyAction === `detach-${tab.tabId}` ? "…" : "Hide Banner"}
                      </span>
                    </ActionButton>
                  )}
                <ActionButton
                  tone="neutral"
                  disabled={busyAction !== null}
                  padding="4px 8px"
                  fontSize="11px"
                  onClick={() => onRelease(tab.tabId)}
                >
                  {busyAction === `release-${tab.tabId}` ? "…" : "Release"}
                </ActionButton>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
