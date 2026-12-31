import type { ExtendedUiMessage, UiStateSnapshot } from "../../background/human-handoff.js";
import { ActionButton, AlertBanner, Badge, CountHeading, EmptyCard } from "./primitives.js";
import { truncateText } from "./runtime.js";

type OpenHandoff = UiStateSnapshot["openHandoffs"][number];
type RunAction = (key: string, message: ExtendedUiMessage, successText?: string) => Promise<boolean>;

function HandoffActions({
  req,
  disabled,
  note,
  runAction,
}: {
  req: OpenHandoff;
  disabled: boolean;
  note: string | undefined;
  runAction: RunAction;
}) {
  const resolve = (
    keyPrefix: string,
    status: "approved" | "rejected" | "completed",
    successText: string,
  ) =>
    void runAction(
      `${keyPrefix}-${req.handoffId}`,
      {
        type: "ui.handoff_resolve",
        tabId: req.tabId,
        handoffId: req.handoffId,
        status,
        note: note || undefined,
      },
      successText,
    );

  if (req.approvalId) {
    return (
      <>
        <ActionButton
          tone="success"
          flex={1}
          disabled={disabled}
          onClick={() => resolve("handoff-approve", "approved", "Human handoff approved.")}
        >
          Approve
        </ActionButton>
        <ActionButton
          tone="dangerOutline"
          flex={1}
          disabled={disabled}
          onClick={() => resolve("handoff-reject", "rejected", "Human handoff rejected.")}
        >
          Reject
        </ActionButton>
      </>
    );
  }
  if (req.requireApproval) {
    return (
      <ActionButton
        tone="dangerOutline"
        flex={1}
        disabled={disabled}
        onClick={() => resolve("handoff-reject", "rejected", "Human handoff rejected.")}
      >
        Reject
      </ActionButton>
    );
  }
  return (
    <ActionButton
      tone="primary"
      flex={1}
      disabled={disabled}
      onClick={() => resolve("handoff-done", "completed", "Human handoff completed.")}
    >
      Done
    </ActionButton>
  );
}

export function HandoffQueueSection({
  handoffs,
  busyAction,
  handoffNotes,
  onNoteChange,
  runAction,
}: {
  handoffs: readonly OpenHandoff[];
  busyAction: string | null;
  handoffNotes: Record<string, string>;
  onNoteChange: (handoffId: string, value: string) => void;
  runAction: RunAction;
}) {
  return (
    <section>
      <h2 style={{ fontSize: "13px", fontWeight: 700, margin: "0 0 8px" }}>
        Human Requests ({handoffs.length})
      </h2>
      {handoffs.length === 0 ? (
        <EmptyCard text="No open human handoff requests." />
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          {handoffs.map((req) => (
            <article
              key={req.handoffId}
              style={{
                background: "var(--agy-surface)",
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
                <AlertBanner
                  role="alert"
                  tone="red"
                  bold
                  padding="6px 8px"
                  fontSize="11px"
                  marginBottom="6px"
                  text="Warning: An in-flight operation did not finish draining before the timeout ceiling. The handoff barrier remains active until resolved."
                />
              )}

              <div style={{ marginBottom: "4px" }}>
                <strong>Reason:</strong> {req.reason}
              </div>
              <div style={{ marginBottom: "8px", color: "var(--agy-text-secondary)", whiteSpace: "pre-wrap" }}>
                {req.prompt}
              </div>

              <input
                type="text"
                placeholder="Optional operator note"
                value={handoffNotes[req.handoffId] ?? ""}
                onInput={(ev) =>
                  onNoteChange(req.handoffId, (ev.currentTarget as HTMLInputElement).value)
                }
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: "5px 8px",
                  fontSize: "12px",
                  borderRadius: "4px",
                  border: "1px solid var(--agy-border-strong)",
                  background: "var(--agy-input-bg)",
                  color: "var(--agy-text)",
                  marginBottom: "6px",
                }}
              />

              <div style={{ display: "flex", gap: "6px" }}>
                <HandoffActions
                  req={req}
                  disabled={busyAction !== null || req.state === "handoff_pending"}
                  note={handoffNotes[req.handoffId]}
                  runAction={runAction}
                />
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

export function HandoffSummarySection({ handoffs }: { handoffs: readonly OpenHandoff[] }) {
  return (
    <section style={{ marginBottom: "10px" }}>
      <CountHeading title="Human Requests" count={handoffs.length} activeTone="amber" />
      {handoffs.length === 0 ? (
        <div style={{ fontSize: "11px", color: "var(--agy-text-muted)" }}>No open human requests.</div>
      ) : (
        <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
          {handoffs.slice(0, 3).map((req) => (
            <li
              key={req.handoffId}
              style={{
                fontSize: "11px",
                padding: "5px 6px",
                marginBottom: "4px",
                borderRadius: "4px",
                background: req.drainUnresolved ? "var(--agy-handoff-err-bg)" : "var(--agy-handoff-warn-bg)",
                border: `1px solid ${req.drainUnresolved ? "var(--agy-handoff-err-border)" : "var(--agy-handoff-warn-border)"}`,
              }}
            >
              <div style={{ fontWeight: 600 }}>
                Tab {req.tabId} · {req.drainUnresolved ? "Drain Unresolved" : req.state}
              </div>
              <div style={{ color: "var(--agy-text-subtle)" }}>{truncateText(req.reason, 64)}</div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
