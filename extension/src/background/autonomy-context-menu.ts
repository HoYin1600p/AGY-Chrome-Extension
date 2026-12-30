import type { AutonomyMode } from "../shared/generated/protocol.js";

export const AUTONOMY_MENU_PARENT_ID = "agy-autonomy-mode";

const MODE_ITEMS: ReadonlyArray<{
  readonly id: string;
  readonly mode: AutonomyMode;
  readonly title: string;
}> = [
  { id: "agy-autonomy-autonomous", mode: "autonomous", title: "Autonomous (hands-free)" },
  {
    id: "agy-autonomy-confirm_sensitive",
    mode: "confirm_sensitive",
    title: "Confirm Sensitive (default)",
  },
  { id: "agy-autonomy-strict", mode: "strict", title: "Strict (approve every action)" },
];

export interface ContextMenusApiLike {
  removeAll(callback?: () => void): void;
  create(
    createProperties: {
      id: string;
      parentId?: string;
      title: string;
      type?: "normal" | "radio";
      checked?: boolean;
      contexts: ["action"];
    },
    callback?: () => void,
  ): void;
  update(
    id: string,
    updateProperties: { checked?: boolean },
    callback?: () => void,
  ): void;
}

export interface AutonomyContextMenuDeps {
  readonly contextMenus?: ContextMenusApiLike;
  readonly getMode: () => AutonomyMode;
  readonly setMode: (mode: AutonomyMode) => Promise<void>;
}

export interface AutonomyContextMenuController {
  setup(): void;
  sync(mode: AutonomyMode): void;
  handleClick(info: { menuItemId?: string | number }): Promise<void>;
}

function ignoreRuntimeLastError(): void {
  // Touching chrome.runtime.lastError prevents unchecked runtime warnings.
  void (globalThis as { chrome?: { runtime?: { lastError?: unknown } } }).chrome?.runtime
    ?.lastError;
}

export function createAutonomyContextMenu(
  deps: AutonomyContextMenuDeps,
): AutonomyContextMenuController {
  const api =
    deps.contextMenus ??
    (globalThis as { chrome?: { contextMenus?: ContextMenusApiLike } }).chrome?.contextMenus;

  function setup(): void {
    if (!api) return;
    api.removeAll(() => {
      ignoreRuntimeLastError();
      const currentMode = deps.getMode();
      api.create(
        {
          id: AUTONOMY_MENU_PARENT_ID,
          title: "Autonomy Mode",
          contexts: ["action"],
        },
        ignoreRuntimeLastError,
      );
      for (const item of MODE_ITEMS) {
        api.create(
          {
            id: item.id,
            parentId: AUTONOMY_MENU_PARENT_ID,
            title: item.title,
            type: "radio",
            checked: item.mode === currentMode,
            contexts: ["action"],
          },
          ignoreRuntimeLastError,
        );
      }
    });
  }

  function sync(mode: AutonomyMode): void {
    if (!api) return;
    for (const item of MODE_ITEMS) {
      api.update(item.id, { checked: item.mode === mode }, ignoreRuntimeLastError);
    }
  }

  async function handleClick(info: { menuItemId?: string | number }): Promise<void> {
    if (typeof info.menuItemId !== "string") return;
    const match = MODE_ITEMS.find((item) => item.id === info.menuItemId);
    if (!match) return;
    await deps.setMode(match.mode);
  }

  return { setup, sync, handleClick };
}
