import type { AutonomyMode, ScreenshotFormat, Settings } from "../../shared/generated/protocol.js";
import { parseLines } from "../shared/runtime.js";

export interface SettingsDraft {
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

export function settingsToDraft(settings: Settings): SettingsDraft {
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

export function draftToSettingsPayload(draft: SettingsDraft) {
  const clampedDim = Math.max(
    256,
    Math.min(4096, Math.round(draft.screenshotMaxDimension || 1280)),
  );
  return {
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
  };
}

const INPUT_STYLE = {
  padding: "6px 8px",
  borderRadius: "6px",
  border: "1px solid var(--agy-border-strong)",
  background: "var(--agy-input-bg)",
  color: "var(--agy-text)",
  fontSize: "12px",
};

const TEXTAREA_STYLE = {
  ...INPUT_STYLE,
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
};

function TextAreaField({
  label,
  value,
  placeholder,
  onChange,
}: {
  label: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
}) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
      <span style={{ fontWeight: 600 }}>{label}</span>
      <textarea
        rows={3}
        value={value}
        placeholder={placeholder}
        onInput={(ev) => onChange((ev.currentTarget as HTMLTextAreaElement).value)}
        style={TEXTAREA_STYLE}
      />
    </label>
  );
}

export function SettingsForm({
  draft,
  fileSchemeAccess,
  busyAction,
  hasState,
  onUpdate,
  onSubmit,
  onReset,
}: {
  draft: SettingsDraft | null;
  fileSchemeAccess: boolean | undefined;
  busyAction: string | null;
  hasState: boolean;
  onUpdate: <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) => void;
  onSubmit: (ev: Event) => void;
  onReset: () => void;
}) {
  return (
    <form
      onSubmit={onSubmit}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "12px",
        background: "var(--agy-surface)",
        border: "1px solid var(--agy-border)",
        borderRadius: "8px",
        padding: "12px",
        fontSize: "12px",
      }}
    >
      {!draft ? (
        <div style={{ color: "var(--agy-text-muted)" }}>Loading settings…</div>
      ) : (
        <>
          <label style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
            <span style={{ fontWeight: 600 }}>Profile Label</span>
            <input
              type="text"
              value={draft.profileLabel}
              placeholder="e.g. Work Profile"
              onInput={(ev) => onUpdate("profileLabel", (ev.currentTarget as HTMLInputElement).value)}
              style={INPUT_STYLE}
            />
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
            <span style={{ fontWeight: 600 }}>Autonomy Mode</span>
            <select
              value={draft.autonomyMode}
              onChange={(ev) =>
                onUpdate(
                  "autonomyMode",
                  (ev.currentTarget as HTMLSelectElement).value as AutonomyMode,
                )
              }
              style={INPUT_STYLE}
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
              background: "var(--agy-info-bg)",
              border: "1px solid var(--agy-info-border)",
              fontSize: "11px",
              color: "var(--agy-info-fg)",
            }}
          >
            <strong>Domain rule precedence:</strong> <code>block</code> always overrides{" "}
            <code>allow</code>.
          </div>

          <TextAreaField
            label="Domain Allow List (one pattern per line)"
            value={draft.allowText}
            placeholder="example.com"
            onChange={(val) => onUpdate("allowText", val)}
          />

          <TextAreaField
            label="Domain Block List (one pattern per line)"
            value={draft.blockText}
            placeholder="bank.example.com"
            onChange={(val) => onUpdate("blockText", val)}
          />

          <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
            <TextAreaField
              label="Upload Allowed Roots (one absolute path per line)"
              value={draft.uploadRootsText}
              placeholder="C:\Users\you\Documents\uploads"
              onChange={(val) => onUpdate("uploadRootsText", val)}
            />
            <div
              style={{
                marginTop: "4px",
                padding: "6px 8px",
                borderRadius: "6px",
                background: fileSchemeAccess === false ? "var(--agy-alert-amber-bg)" : "var(--agy-surface-alt)",
                border: `1px solid ${fileSchemeAccess === false ? "var(--agy-alert-amber-border)" : "var(--agy-border)"}`,
                fontSize: "11px",
                color: fileSchemeAccess === false ? "var(--agy-alert-amber-fg)" : "var(--agy-text-subtle)",
              }}
            >
              <strong>File upload setup:</strong> Enable Chrome&apos;s{" "}
              <strong>&ldquo;Allow access to file URLs&rdquo;</strong> toggle on{" "}
              <code>chrome://extensions</code> for this extension before uploading files.
              {fileSchemeAccess !== undefined && (
                <span> Current status: {fileSchemeAccess ? "Enabled" : "Disabled"}.</span>
              )}
            </div>
          </div>

          <label style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <input
              type="checkbox"
              checked={draft.showTakeoverHud}
              onChange={(ev) =>
                onUpdate("showTakeoverHud", (ev.currentTarget as HTMLInputElement).checked)
              }
            />
            <span>Show Takeover HUD</span>
          </label>

          <label style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <input
              type="checkbox"
              checked={draft.showCursorFeedback}
              onChange={(ev) =>
                onUpdate("showCursorFeedback", (ev.currentTarget as HTMLInputElement).checked)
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
                  onUpdate(
                    "screenshotDefaultFormat",
                    (ev.currentTarget as HTMLSelectElement).value as ScreenshotFormat,
                  )
                }
                style={INPUT_STYLE}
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
                  onUpdate(
                    "screenshotMaxDimension",
                    Number((ev.currentTarget as HTMLInputElement).value),
                  )
                }
                style={INPUT_STYLE}
              />
            </label>
          </div>

          <label style={{ display: "flex", alignItems: "flex-start", gap: "8px" }}>
            <input
              type="checkbox"
              checked={draft.captureResponseBodies}
              onChange={(ev) =>
                onUpdate("captureResponseBodies", (ev.currentTarget as HTMLInputElement).checked)
              }
              style={{ marginTop: "2px" }}
            />
            <span>
              <strong>Capture Response Bodies</strong> (default off)
              <div style={{ fontSize: "11px", color: "var(--agy-text-muted)", marginTop: "2px" }}>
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
              disabled={busyAction !== null || !hasState}
              onClick={onReset}
              style={{
                padding: "8px 12px",
                borderRadius: "6px",
                border: "1px solid var(--agy-border-strong)",
                background: "var(--agy-surface)",
                color: "var(--agy-text)",
                fontSize: "12px",
                cursor: busyAction !== null || !hasState ? "not-allowed" : "pointer",
              }}
            >
              Reset
            </button>
          </div>
        </>
      )}
    </form>
  );
}
