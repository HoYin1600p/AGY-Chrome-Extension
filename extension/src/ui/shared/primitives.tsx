import type { ComponentChildren } from "preact";

export const UI_FONT_FAMILY =
  'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

export type BadgeTone = "neutral" | "green" | "amber" | "red" | "blue";

const BADGE_COLORS: Record<BadgeTone, { bg: string; fg: string }> = {
  neutral: { bg: "var(--agy-badge-neutral-bg)", fg: "var(--agy-badge-neutral-fg)" },
  green: { bg: "var(--agy-badge-green-bg)", fg: "var(--agy-badge-green-fg)" },
  amber: { bg: "var(--agy-badge-amber-bg)", fg: "var(--agy-badge-amber-fg)" },
  red: { bg: "var(--agy-badge-red-bg)", fg: "var(--agy-badge-red-fg)" },
  blue: { bg: "var(--agy-badge-blue-bg)", fg: "var(--agy-badge-blue-fg)" },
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
  dangerOutline: {
    border: "#dc2626",
    bg: "var(--agy-danger-outline-bg)",
    fg: "var(--agy-danger-outline-fg)",
  },
  neutral: {
    border: "var(--agy-border-strong)",
    bg: "var(--agy-surface)",
    fg: "var(--agy-text)",
  },
  teal: { border: "var(--agy-border-strong)", bg: "#0f766e", fg: "#ffffff" },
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
    red: {
      bg: "var(--agy-alert-red-bg)",
      fg: "var(--agy-alert-red-fg)",
      border: "var(--agy-alert-red-border)",
    },
    green: {
      bg: "var(--agy-alert-green-bg)",
      fg: "var(--agy-alert-green-fg)",
      border: "var(--agy-alert-green-border)",
    },
    amber: {
      bg: "var(--agy-alert-amber-bg)",
      fg: "var(--agy-alert-amber-fg)",
      border: "var(--agy-alert-amber-border)",
    },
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
            background: "var(--agy-surface)",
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
        color: "var(--agy-text-muted)",
        padding: "10px",
        background: "var(--agy-surface)",
        borderRadius: "8px",
        border: "1px solid var(--agy-border)",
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
