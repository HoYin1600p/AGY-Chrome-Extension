import { describe, expect, it } from "vitest";
import {
  MODIFIER_ALT,
  MODIFIER_CONTROL,
  MODIFIER_META,
  MODIFIER_SHIFT,
  buildKeyChordSequence,
  buildSelectAllKeyEvents,
  getPrimaryShortcutModifier,
  isModifierKey,
  modifierToKeyName,
  modifiersToBitmask,
  normalizeModifiers,
  resolveKeyDefinition,
} from "../key-definitions.js";
import { PolicyError } from "../min-policy.js";

describe("key-definitions", () => {
  it("computes CDP modifier bitmasks accurately", () => {
    expect(modifiersToBitmask(undefined)).toBe(0);
    expect(modifiersToBitmask([])).toBe(0);
    expect(modifiersToBitmask(["alt"])).toBe(MODIFIER_ALT);
    expect(modifiersToBitmask(["control"])).toBe(MODIFIER_CONTROL);
    expect(modifiersToBitmask(["meta"])).toBe(MODIFIER_META);
    expect(modifiersToBitmask(["shift"])).toBe(MODIFIER_SHIFT);
    expect(modifiersToBitmask(["alt", "control", "meta", "shift"])).toBe(15);
    expect(modifierToKeyName("control")).toBe("Control");
    expect(isModifierKey("Shift")).toBe(true);
    expect(isModifierKey("Enter")).toBe(false);
  });

  it("normalizes and deduplicates modifiers in canonical order", () => {
    expect(normalizeModifiers(["shift", "control", "shift", "alt"])).toEqual([
      "control",
      "alt",
      "shift",
    ]);
  });

  it("maps W3C KeyboardEvent.key values to CDP payloads", () => {
    expect(resolveKeyDefinition("Enter")).toMatchObject({
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      text: "\r",
      unmodifiedText: "\r",
    });
    expect(resolveKeyDefinition("ArrowDown")).toMatchObject({
      key: "ArrowDown",
      code: "ArrowDown",
      windowsVirtualKeyCode: 40,
      nativeVirtualKeyCode: 40,
    });
    expect(resolveKeyDefinition("Space")).toMatchObject({
      key: " ",
      code: "Space",
      windowsVirtualKeyCode: 32,
      text: " ",
    });
    expect(resolveKeyDefinition(" ")).toMatchObject({
      key: " ",
      code: "Space",
      windowsVirtualKeyCode: 32,
    });
    expect(resolveKeyDefinition("a")).toMatchObject({
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      text: "a",
      unmodifiedText: "a",
    });
    expect(resolveKeyDefinition("A")).toMatchObject({
      key: "A",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      text: "A",
      unmodifiedText: "a",
    });
    expect(resolveKeyDefinition("5")).toMatchObject({
      key: "5",
      code: "Digit5",
      windowsVirtualKeyCode: 53,
    });
    expect(resolveKeyDefinition("F12")).toMatchObject({
      key: "F12",
      code: "F12",
      windowsVirtualKeyCode: 123,
    });
    expect(resolveKeyDefinition("é")).toMatchObject({
      key: "é",
      text: "é",
      unmodifiedText: "é",
    });
    expect(resolveKeyDefinition("🚀")).toMatchObject({
      key: "🚀",
      text: "🚀",
      unmodifiedText: "🚀",
    });
  });

  it("rejects empty and unknown multi-char keys with INVALID_PARAMS", () => {
    for (const bad of ["", "UnknownKey", "Ctrl", "FooBar", "ab"]) {
      let caught: unknown;
      try {
        resolveKeyDefinition(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PolicyError);
      expect((caught as PolicyError).protocolError).toMatchObject({
        code: "INVALID_PARAMS",
        outcome: "not_started",
        retryable: false,
      });
    }
  });

  it("sequences chord press: modifiers down -> main key -> main key up -> modifiers up reversed", () => {
    const seq = buildKeyChordSequence("k", ["shift", "control"]);
    expect(seq.map((s) => `${s.type}:${s.payload.key}:${s.payload.modifiers}`)).toEqual([
      "keyDown:Control:2",
      "keyDown:Shift:10",
      "rawKeyDown:k:10",
      "keyUp:k:10",
      "keyUp:Shift:2",
      "keyUp:Control:0",
    ]);
    // Control modifier suppresses text on main keyDown and keyUp never carries text/commands.
    expect(seq[2]!.payload.text).toBeUndefined();
    expect(seq[3]!.payload.text).toBeUndefined();
    expect(seq[3]!.payload.commands).toBeUndefined();
  });

  it("applies Shift to printable single letters when no command modifier is held", () => {
    const seq = buildKeyChordSequence("a", ["shift"]);
    expect(seq[1]!.payload).toMatchObject({
      type: "keyDown",
      key: "A",
      code: "KeyA",
      text: "A",
      unmodifiedText: "a",
      modifiers: MODIFIER_SHIFT,
    });
    expect(seq[2]!.payload).toMatchObject({
      type: "keyUp",
      key: "A",
      code: "KeyA",
      modifiers: MODIFIER_SHIFT,
    });
    expect(seq[2]!.payload.text).toBeUndefined();
  });

  it("does not duplicate modifier if main key itself is that modifier", () => {
    const seq = buildKeyChordSequence("Shift", ["shift", "control"]);
    expect(seq.map((s) => `${s.type}:${s.payload.key}`)).toEqual([
      "keyDown:Control",
      "rawKeyDown:Shift",
      "keyUp:Shift",
      "keyUp:Control",
    ]);
  });

  it("builds platform-aware selectAll key events without text or commands on keyUp", () => {
    expect(getPrimaryShortcutModifier(true)).toBe("meta");
    expect(getPrimaryShortcutModifier(false)).toBe("control");

    const win = buildSelectAllKeyEvents(false);
    expect(win.modifier).toBe("control");
    expect(win.keyDown).toMatchObject({
      type: "rawKeyDown",
      code: "KeyA",
      modifiers: MODIFIER_CONTROL,
      commands: ["selectAll"],
    });
    expect(win.keyDown.text).toBeUndefined();
    expect(win.keyUp.type).toBe("keyUp");
    expect(win.keyUp.text).toBeUndefined();
    expect(win.keyUp.commands).toBeUndefined();

    const mac = buildSelectAllKeyEvents(true);
    expect(mac.modifier).toBe("meta");
    expect(mac.keyDown.modifiers).toBe(MODIFIER_META);
    expect(mac.keyDown.commands).toEqual(["selectAll"]);
    expect(mac.keyDown.text).toBeUndefined();
    expect(mac.keyUp.commands).toBeUndefined();
  });

  it("rejects inherited Object prototype names like constructor and toString with INVALID_PARAMS", () => {
    for (const bad of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
      let caught: unknown;
      try {
        resolveKeyDefinition(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PolicyError);
      expect((caught as PolicyError).protocolError.code).toBe("INVALID_PARAMS");
    }
    expect(isModifierKey("constructor")).toBe(false);
    expect(isModifierKey("toString")).toBe(false);
  });
});
