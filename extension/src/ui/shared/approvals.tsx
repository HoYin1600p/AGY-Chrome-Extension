import type { ExtendedUiMessage, UiStateSnapshot } from "../../background/human-handoff.js";
import { ActionButton, Badge, CountHeading, EmptyCard } from "./primitives.js";
import { formatBytes, formatCountdown, truncateText } from "./runtime.js";

type PendingApproval = UiStateSnapshot["pendingApprovals"][number];
type RunAction = (key: string, message: ExtendedUiMessage, successText?: string) => Promise<boolean>;

function EvalExpressionPreview({
  preview,
  length,
}: {
  preview: string;
  length: number | undefined;
}) {
  const totalLength = typeof length === "number" && Number.isFinite(length) ? length : preview.length;
  const isTruncated =
    (typeof length === "number" && length > preview.length) ||
    preview.endsWith("...") ||
    preview.includes(" [truncated, total ");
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
          background: "var(--agy-code-bg)",
          color: "var(--agy-code-fg)",
          fontSize: "11px",
          overflow: "auto",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          maxHeight: "220px",
        }}
      >
        <code>{preview}</code>
      </pre>
    </div>
  );
}

function ApprovalDetails({ item }: { item: PendingApproval }) {
  const maskedEntries = item.maskedFields ? Object.entries(item.maskedFields) : [];
  const fileNames = item.fileNames ?? [];
  return (
    <>
      <div style={{ color: "var(--agy-text-secondary)", marginBottom: "6px" }}>
        <div>
          <strong>Origin:</strong>{" "}
          <span style={{ wordBreak: "break-all" }}>{item.origin || "(none)"}</span>
        </div>
        {item.targetOrigins.length > 0 && (
          <div>
            <strong>Targets:</strong>{" "}
            <span style={{ wordBreak: "break-all" }}>{item.targetOrigins.join(", ")}</span>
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
            background: "var(--agy-surface-alt)",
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

      {item.expressionPreview !== undefined && (
        <EvalExpressionPreview preview={item.expressionPreview} length={item.expressionLength} />
      )}

      {fileNames.length > 0 && (
        <div
          style={{
            marginBottom: "6px",
            padding: "6px 8px",
            background: "var(--agy-surface-alt)",
            borderRadius: "4px",
            fontSize: "11px",
          }}
        >
          <strong>
            Upload Files ({fileNames.length}
            {typeof item.totalBytes === "number" ? `, ${formatBytes(item.totalBytes)}` : ""}):
          </strong>
          <ul style={{ margin: "4px 0 0 16px", padding: 0 }}>
            {fileNames.map((name, idx) => (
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
    </>
  );
}

export function ApprovalQueueSection({
  approvals,
  nowMs,
  busyAction,
  rejectReasons,
  onRejectReasonChange,
  runAction,
}: {
  approvals: readonly PendingApproval[];
  nowMs: number;
  busyAction: string | null;
  rejectReasons: Record<string, string>;
  onRejectReasonChange: (approvalId: string, value: string) => void;
  runAction: RunAction;
}) {
  return (
    <section>
      <h2 style={{ fontSize: "13px", fontWeight: 700, margin: "0 0 8px" }}>
        Approvals Queue ({approvals.length})
      </h2>
      {approvals.length === 0 ? (
        <EmptyCard text="No approvals awaiting decision." />
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          {approvals.map((item) => (
            <article
              key={item.approvalId}
              style={{
                background: "var(--agy-surface)",
                border: "1px solid var(--agy-border-strong)",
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

              <ApprovalDetails item={item} />

              <div style={{ marginBottom: "6px" }}>
                <input
                  type="text"
                  placeholder="Optional rejection reason"
                  value={rejectReasons[item.approvalId] ?? ""}
                  onInput={(ev) =>
                    onRejectReasonChange(item.approvalId, (ev.currentTarget as HTMLInputElement).value)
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
                  }}
                />
              </div>

              <div style={{ display: "flex", gap: "6px" }}>
                <ActionButton
                  tone="success"
                  flex={1}
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runAction(
                      `approve-${item.approvalId}`,
                      { type: "ui.approve", approvalId: item.approvalId },
                      "Approval granted.",
                    )
                  }
                >
                  Approve
                </ActionButton>
                <ActionButton
                  tone="dangerOutline"
                  flex={1}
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
                >
                  Reject
                </ActionButton>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function formatApprovalSummaryDetail(item: PendingApproval): string {
  const fileNames = item.fileNames ?? [];
  if (fileNames.length > 0) {
    const sizeLabel = typeof item.totalBytes === "number" ? ` (${formatBytes(item.totalBytes)})` : "";
    return truncateText(`${fileNames.join(", ")}${sizeLabel}`, 64);
  }
  return truncateText(item.actionDescription || item.summary, 64);
}

export function ApprovalSummarySection({
  approvals,
  busyAction = null,
  onApprove,
  onReject,
}: {
  approvals: readonly PendingApproval[];
  busyAction?: string | null;
  onApprove?: (approvalId: string) => void;
  onReject?: (approvalId: string) => void;
}) {
  return (
    <section style={{ marginBottom: "10px" }}>
      <CountHeading title="Pending Approvals" count={approvals.length} activeTone="red" />
      {approvals.length === 0 ? (
        <div style={{ fontSize: "11px", color: "var(--agy-text-muted)" }}>No pending approvals.</div>
      ) : (
        <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
          {approvals.slice(0, 3).map((item) => (
            <li
              key={item.approvalId}
              style={{
                fontSize: "11px",
                padding: "6px 7px",
                marginBottom: "6px",
                borderRadius: "6px",
                background: "var(--agy-surface-alt)",
                border: "1px solid var(--agy-border)",
              }}
            >
              <div style={{ fontWeight: 600 }}>
                {item.commandName} · Tab {item.tabId}
              </div>
              <div style={{ color: "var(--agy-text-subtle)", wordBreak: "break-all" }}>
                {truncateText(item.origin || item.summary, 64)}
              </div>
              <div style={{ color: "var(--agy-text-muted)", marginTop: "2px", wordBreak: "break-word" }}>
                {formatApprovalSummaryDetail(item)}
              </div>
              {(onApprove || onReject) && (
                <div style={{ display: "flex", gap: "6px", marginTop: "6px" }}>
                  {onApprove && (
                    <ActionButton
                      tone="success"
                      flex={1}
                      padding="4px 8px"
                      fontSize="11px"
                      disabled={busyAction !== null}
                      onClick={() => onApprove(item.approvalId)}
                    >
                      {busyAction === `approve-${item.approvalId}` ? "…" : "Approve"}
                    </ActionButton>
                  )}
                  {onReject && (
                    <ActionButton
                      tone="dangerOutline"
                      flex={1}
                      padding="4px 8px"
                      fontSize="11px"
                      disabled={busyAction !== null}
                      onClick={() => onReject(item.approvalId)}
                    >
                      {busyAction === `reject-${item.approvalId}` ? "…" : "Reject"}
                    </ActionButton>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
