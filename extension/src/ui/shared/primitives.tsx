import type { ComponentChildren } from "preact";

export const UI_FONT_FAMILY =
  'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

export type BadgeTone = "neutral" | "green" | "amber" | "red" | "blue";

const BADGE_COLORS: Record<BadgeTone, { bg: string; fg: string }> = {
  neutral: { bg: "#e2e8f0", fg: "#334155" },
  green: { bg: "#dcfce7", fg: "#166534" },
  amber: { bg: "#fef3c7", fg: "#92400e" },
  red: { bg: "#fee2e2", fg: "#991b1b" },
  blue: { bg: "#dbeafe", fg: "#1e40af" },
};

export function Badge({ text, tone = "neutral" }: { text: string; tone?: BadgeTone }) {
  const colors = BADGE_COLORS[tone];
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

export type ButtonTone = "primary" | "success" | "danger" | "dangerOutline" | "neutral" | "teal";

const BUTTON_STYLES: Record<ButtonTone, { border: string; bg: string; fg: string }> = {
  primary: { border: "#2563eb", bg: "#2563eb", fg: "#ffffff" },
  success: { border: "#16a34a", bg: "#16a34a", fg: "#ffffff" },
  danger: { border: "#dc2626", bg: "#dc2626", fg: "#ffffff" },
  dangerOutline: { border: "#dc2626", bg: "#ffffff", fg: "#dc2626" },
  neutral: { border: "#cbd5e1", bg: "#ffffff", fg: "#0f172a" },
  teal: { border: "#cbd5e1", bg: "#0f766e", fg: "#ffffff" },
};

export function ActionButton({
  tone = "neutral",
  disabled = false,
  flex,
  padding = "6px 10px",
  fontSize = "12px",
  fontWeight = 600,
  onClick,
  children,
}: {
  tone?: ButtonTone;
  disabled?: boolean;
  flex?: number;
  padding?: string;
  fontSize?: string;
  fontWeight?: number;
  onClick: () => void;
  children: ComponentChildren;
}) {
  const palette = BUTTON_STYLES[tone];
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      style={{
        ...(flex !== undefined ? { flex } : {}),
        padding,
        borderRadius: "6px",
        border: `1px solid ${palette.border}`,
        background: palette.bg,
        color: palette.fg,
        fontSize,
        fontWeight,
        cursor: disabled ? "not-allowed" : "pointer",
      }}
    >
      {children}
    </button>
  );
}

export function AlertBanner({
  role = "alert",
  tone = "red",
  text,
  bold = false,
  padding = "8px 10px",
  fontSize = "12px",
  marginBottom = "10px",
  onDismiss,
}: {
  role?: "alert" | "status";
  tone?: "red" | "green" | "amber";
  text: string;
  bold?: boolean;
  padding?: string;
  fontSize?: string;
  marginBottom?: string;
  onDismiss?: () => void;
}) {
  const palette = {
    red: { bg: "#fee2e2", fg: "#991b1b", border: "#fca5a5" },
    green: { bg: "#dcfce7", fg: "#166534", border: "#86efac" },
    amber: { bg: "#fef3c7", fg: "#92400e", border: "#fcd34d" },
  }[tone];

  return (
    <div
      role={role}
      style={{
        display: onDismiss ? "flex" : "block",
        alignItems: "flex-start",
        justifyContent: "space-between",
        gap: "8px",
        padding,
        borderRadius: "6px",
        marginBottom,
        fontSize,
        fontWeight: bold ? 600 : 400,
        background: palette.bg,
        color: palette.fg,
        border: `1px solid ${palette.border}`,
        wordBreak: "break-word",
      }}
    >
      <span style={onDismiss ? { flex: 1, minWidth: 0 } : undefined}>{text}</span>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          style={{
            padding: "2px 6px",
            borderRadius: "4px",
            border: `1px solid ${palette.border}`,
            background: "#ffffff",
            color: palette.fg,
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
  );
}

export function EmptyCard({ text }: { text: string }) {
  return (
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
      {text}
    </div>
  );
}

export function CountHeading({
  title,
  count,
  activeTone = "neutral",
}: {
  title: string;
  count: number;
  activeTone?: "red" | "amber" | "neutral";
}) {
  const colors = count > 0 ? BADGE_COLORS[activeTone] : BADGE_COLORS.neutral;
  return (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        fontSize: "12px",
        fontWeight: 700,
        marginBottom: "4px",
      }}
    >
      <span>{title}</span>
      <span
        style={{
          padding: "0 6px",
          borderRadius: "9999px",
          background: colors.bg,
          color: colors.fg,
        }}
      >
        {count}
      </span>
    </div>
  );
}

export function PauseStopControls({
  isPaused,
  hasState,
  busyAction,
  compact = false,
  onPauseToggle,
  onStop,
  trailing,
}: {
  isPaused: boolean;
  hasState: boolean;
  busyAction: string | null;
  compact?: boolean;
  onPauseToggle: () => void;
  onStop: () => void;
  trailing?: ComponentChildren;
}) {
  const padding = compact ? "7px 10px" : "6px 10px";
  const pauseLabel = compact && busyAction === "pause-resume" ? "Working…" : isPaused ? "Resume" : "Pause";
  return (
    <div
      style={{
        display: "flex",
        gap: "6px",
        flexWrap: compact ? "nowrap" : "wrap",
        marginBottom: compact ? "10px" : undefined,
      }}
    >
      <ActionButton
        tone={isPaused ? "teal" : "neutral"}
        disabled={busyAction !== null || !hasState}
        flex={compact ? 1 : undefined}
        padding={padding}
        onClick={onPauseToggle}
      >
        {pauseLabel}
      </ActionButton>
      <ActionButton
        tone="danger"
        flex={compact ? 1 : undefined}
        padding={padding}
        onClick={onStop}
      >
        {busyAction === "stop" ? "Stopping…" : "Emergency Stop"}
      </ActionButton>
      {trailing}
    </div>
  );
}
