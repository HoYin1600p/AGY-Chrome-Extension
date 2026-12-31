import { useCallback, useEffect, useState } from "preact/hooks";

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

const THEME_STORAGE_KEY = "agy_ui_theme_v1";
const THEME_STYLE_ID = "agy-theme-vars";

const THEME_CSS = `
:root {
  color-scheme: light;
  --agy-bg: #f8fafc;
  --agy-surface: #ffffff;
  --agy-surface-alt: #f1f5f9;
  --agy-border: #e2e8f0;
  --agy-border-strong: #cbd5e1;
  --agy-text: #0f172a;
  --agy-text-secondary: #334155;
  --agy-text-muted: #64748b;
  --agy-text-subtle: #475569;
  --agy-input-bg: #ffffff;
  --agy-code-bg: #0f172a;
  --agy-code-fg: #f8fafc;
  --agy-badge-neutral-bg: #e2e8f0;
  --agy-badge-neutral-fg: #334155;
  --agy-badge-green-bg: #dcfce7;
  --agy-badge-green-fg: #166534;
  --agy-badge-amber-bg: #fef3c7;
  --agy-badge-amber-fg: #92400e;
  --agy-badge-red-bg: #fee2e2;
  --agy-badge-red-fg: #991b1b;
  --agy-badge-blue-bg: #dbeafe;
  --agy-badge-blue-fg: #1e40af;
  --agy-alert-red-bg: #fee2e2;
  --agy-alert-red-fg: #991b1b;
  --agy-alert-red-border: #fca5a5;
  --agy-alert-green-bg: #dcfce7;
  --agy-alert-green-fg: #166534;
  --agy-alert-green-border: #86efac;
  --agy-alert-amber-bg: #fef3c7;
  --agy-alert-amber-fg: #92400e;
  --agy-alert-amber-border: #fcd34d;
  --agy-info-bg: #eff6ff;
  --agy-info-fg: #1e40af;
  --agy-info-border: #bfdbfe;
  --agy-tab-active-bg: #eff6ff;
  --agy-tab-active-fg: #1d4ed8;
  --agy-tab-active-border: #2563eb;
  --agy-danger-outline-bg: #ffffff;
  --agy-danger-outline-fg: #dc2626;
  --agy-handoff-warn-bg: #fffbeb;
  --agy-handoff-warn-border: #fde68a;
  --agy-handoff-err-bg: #fef2f2;
  --agy-handoff-err-border: #fca5a5;
}

:root[data-theme="dark"] {
  color-scheme: dark;
  --agy-bg: #0f172a;
  --agy-surface: #1e293b;
  --agy-surface-alt: #263348;
  --agy-border: #334155;
  --agy-border-strong: #475569;
  --agy-text: #f1f5f9;
  --agy-text-secondary: #cbd5e1;
  --agy-text-muted: #94a3b8;
  --agy-text-subtle: #cbd5e1;
  --agy-input-bg: #0f172a;
  --agy-code-bg: #020617;
  --agy-code-fg: #e2e8f0;
  --agy-badge-neutral-bg: #334155;
  --agy-badge-neutral-fg: #e2e8f0;
  --agy-badge-green-bg: #14532d;
  --agy-badge-green-fg: #bbf7d0;
  --agy-badge-amber-bg: #78350f;
  --agy-badge-amber-fg: #fde68a;
  --agy-badge-red-bg: #7f1d1d;
  --agy-badge-red-fg: #fecaca;
  --agy-badge-blue-bg: #1e3a8a;
  --agy-badge-blue-fg: #bfdbfe;
  --agy-alert-red-bg: #450a0a;
  --agy-alert-red-fg: #fecaca;
  --agy-alert-red-border: #991b1b;
  --agy-alert-green-bg: #052e16;
  --agy-alert-green-fg: #bbf7d0;
  --agy-alert-green-border: #166534;
  --agy-alert-amber-bg: #451a03;
  --agy-alert-amber-fg: #fde68a;
  --agy-alert-amber-border: #92400e;
  --agy-info-bg: #172554;
  --agy-info-fg: #bfdbfe;
  --agy-info-border: #1d4ed8;
  --agy-tab-active-bg: #1e3a8a;
  --agy-tab-active-fg: #dbeafe;
  --agy-tab-active-border: #60a5fa;
  --agy-danger-outline-bg: #1e293b;
  --agy-danger-outline-fg: #f87171;
  --agy-handoff-warn-bg: #451a03;
  --agy-handoff-warn-border: #b45309;
  --agy-handoff-err-bg: #450a0a;
  --agy-handoff-err-border: #b91c1c;
}

body {
  margin: 0;
  background: var(--agy-bg);
  color: var(--agy-text);
}
`;

const CYCLE_ORDER: ReadonlyArray<ThemePreference> = ["system", "light", "dark"];

const PREFERENCE_LABEL: Record<ThemePreference, string> = {
  system: "Auto",
  light: "Light",
  dark: "Dark",
};

function readThemePreference(): ThemePreference {
  try {
    const raw = globalThis.localStorage?.getItem(THEME_STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") {
      return raw;
    }
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  return "system";
}

function saveThemePreference(pref: ThemePreference): void {
  try {
    globalThis.localStorage?.setItem(THEME_STORAGE_KEY, pref);
  } catch {
    // Ignore storage access errors.
  }
}

function getSystemDark(): boolean {
  try {
    return Boolean(globalThis.window?.matchMedia?.("(prefers-color-scheme: dark)").matches);
  } catch {
    return false;
  }
}

function resolveTheme(pref: ThemePreference, systemDark: boolean): ResolvedTheme {
  if (pref === "system") {
    return systemDark ? "dark" : "light";
  }
  return pref;
}

function ensureThemeStylesheet(): void {
  if (typeof document === "undefined") return;
  if (document.getElementById(THEME_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = THEME_STYLE_ID;
  style.textContent = THEME_CSS;
  (document.head ?? document.documentElement).appendChild(style);
}

export function useUiTheme(): {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  cyclePreference: () => void;
} {
  const [preference, setPreference] = useState<ThemePreference>(() => readThemePreference());
  const [systemDark, setSystemDark] = useState<boolean>(() => getSystemDark());
  const resolved = resolveTheme(preference, systemDark);

  useEffect(() => {
    ensureThemeStylesheet();
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = resolved;
    }
  }, [resolved]);

  useEffect(() => {
    const mq = globalThis.window?.matchMedia?.("(prefers-color-scheme: dark)");
    const onSchemeChange = (ev: MediaQueryListEvent) => setSystemDark(ev.matches);
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === THEME_STORAGE_KEY) {
        setPreference(readThemePreference());
      }
    };
    mq?.addEventListener?.("change", onSchemeChange);
    globalThis.window?.addEventListener?.("storage", onStorage);
    return () => {
      mq?.removeEventListener?.("change", onSchemeChange);
      globalThis.window?.removeEventListener?.("storage", onStorage);
    };
  }, []);

  const cyclePreference = useCallback(() => {
    setPreference((prev) => {
      const next = CYCLE_ORDER[(CYCLE_ORDER.indexOf(prev) + 1) % CYCLE_ORDER.length]!;
      saveThemePreference(next);
      return next;
    });
  }, []);

  return { preference, resolved, cyclePreference };
}

export function ThemeToggle({
  preference,
  onCycle,
}: {
  preference: ThemePreference;
  onCycle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onCycle}
      title="Cycle theme: Auto (system) / Light / Dark"
      aria-label={`Theme: ${PREFERENCE_LABEL[preference]}. Click to switch.`}
      style={{
        padding: "3px 8px",
        borderRadius: "6px",
        border: "1px solid var(--agy-border-strong)",
        background: "var(--agy-surface-alt)",
        color: "var(--agy-text)",
        fontSize: "11px",
        fontWeight: 600,
        cursor: "pointer",
        flexShrink: 0,
      }}
    >
      {PREFERENCE_LABEL[preference]}
    </button>
  );
}
