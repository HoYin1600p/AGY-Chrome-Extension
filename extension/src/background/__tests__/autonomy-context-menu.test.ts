import { describe, expect, it, vi } from "vitest";
import type { AutonomyMode } from "../../shared/generated/protocol.js";
import {
  AUTONOMY_MENU_PARENT_ID,
  type ContextMenusApiLike,
  createAutonomyContextMenu,
} from "../autonomy-context-menu.js";

function makeFakeContextMenus() {
  const create = vi.fn((_props: unknown, cb?: () => void) => cb?.());
  const update = vi.fn((_id: string, _props: unknown, cb?: () => void) => cb?.());
  const removeAll = vi.fn((cb?: () => void) => cb?.());
  const api: ContextMenusApiLike = { create, update, removeAll };
  return { api, create, update, removeAll };
}

describe("AutonomyContextMenu", () => {
  it("creates parent + 3 radio items under action context with active mode checked", () => {
    const fake = makeFakeContextMenus();
    const menu = createAutonomyContextMenu({
      contextMenus: fake.api,
      getMode: () => "confirm_sensitive",
      setMode: async () => undefined,
    });

    menu.setup();
    expect(fake.removeAll).toHaveBeenCalledTimes(1);
    expect(fake.create).toHaveBeenCalledTimes(4);
    expect(fake.create.mock.calls[0]?.[0]).toMatchObject({
      id: AUTONOMY_MENU_PARENT_ID,
      title: "Autonomy Mode",
      contexts: ["action"],
    });
    expect(fake.create.mock.calls[1]?.[0]).toMatchObject({
      id: "agy-autonomy-autonomous",
      parentId: AUTONOMY_MENU_PARENT_ID,
      type: "radio",
      checked: false,
      contexts: ["action"],
    });
    expect(fake.create.mock.calls[2]?.[0]).toMatchObject({
      id: "agy-autonomy-confirm_sensitive",
      parentId: AUTONOMY_MENU_PARENT_ID,
      type: "radio",
      checked: true,
      contexts: ["action"],
    });
    expect(fake.create.mock.calls[3]?.[0]).toMatchObject({
      id: "agy-autonomy-strict",
      parentId: AUTONOMY_MENU_PARENT_ID,
      type: "radio",
      checked: false,
      contexts: ["action"],
    });
  });

  it("sync updates checked radio state across all 3 modes", () => {
    const fake = makeFakeContextMenus();
    const menu = createAutonomyContextMenu({
      contextMenus: fake.api,
      getMode: () => "confirm_sensitive",
      setMode: async () => undefined,
    });

    menu.sync("strict");
    expect(fake.update).toHaveBeenCalledWith(
      "agy-autonomy-autonomous",
      { checked: false },
      expect.any(Function),
    );
    expect(fake.update).toHaveBeenCalledWith(
      "agy-autonomy-confirm_sensitive",
      { checked: false },
      expect.any(Function),
    );
    expect(fake.update).toHaveBeenCalledWith(
      "agy-autonomy-strict",
      { checked: true },
      expect.any(Function),
    );
  });

  it("handleClick routes valid menu items to setMode and ignores unrelated IDs", async () => {
    const fake = makeFakeContextMenus();
    const seen: AutonomyMode[] = [];
    const menu = createAutonomyContextMenu({
      contextMenus: fake.api,
      getMode: () => "confirm_sensitive",
      setMode: async (mode) => {
        seen.push(mode);
      },
    });

    await menu.handleClick({ menuItemId: "agy-autonomy-autonomous" });
    await menu.handleClick({ menuItemId: "agy-autonomy-strict" });
    await menu.handleClick({ menuItemId: "agy-autonomy-confirm_sensitive" });
    await menu.handleClick({ menuItemId: "other-item" });
    await menu.handleClick({ menuItemId: 42 });

    expect(seen).toEqual(["autonomous", "strict", "confirm_sensitive"]);
  });
});
