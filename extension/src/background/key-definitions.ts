import type { KeyModifier } from "../shared/generated/protocol.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";

/** CDP modifier bitmask values matching the Chrome DevTools Protocol spec. */
export const MODIFIER_ALT = 1;
export const MODIFIER_CONTROL = 2;
export const MODIFIER_META = 4;
export const MODIFIER_SHIFT = 8;

const MODIFIER_ORDER: readonly KeyModifier[] = ["control", "alt", "meta", "shift"];

export interface KeyDefinition {
  readonly key: string;
  readonly code: string;
  readonly windowsVirtualKeyCode: number;
  readonly nativeVirtualKeyCode: number;
  readonly text?: string;
  readonly unmodifiedText?: string;
  readonly location?: number;
  readonly isKeypad?: boolean;
}

export interface CdpKeyEventParams {
  type: "keyDown" | "rawKeyDown" | "keyUp" | "char";
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  nativeVirtualKeyCode: number;
  modifiers: number;
  text?: string;
  unmodifiedText?: string;
  location?: number;
  isKeypad?: boolean;
  commands?: string[];
}

export interface KeyChordStep {
  readonly type: "keyDown" | "rawKeyDown" | "keyUp";
  readonly payload: CdpKeyEventParams;
  readonly isModifier: boolean;
  readonly isMainKey: boolean;
  readonly releaseKey: string;
  readonly modifiersMask: number;
}

export interface BuildKeyChordOptions {
  readonly isMac?: boolean;
}

const MODIFIER_KEY_NAME: Record<KeyModifier, string> = {
  alt: "Alt",
  control: "Control",
  meta: "Meta",
  shift: "Shift",
};

const MODIFIER_BIT_BY_NAME: Record<string, number> = {
  Alt: MODIFIER_ALT,
  Control: MODIFIER_CONTROL,
  Meta: MODIFIER_META,
  Shift: MODIFIER_SHIFT,
};

const MODIFIER_BIT_BY_ENUM: Record<KeyModifier, number> = {
  alt: MODIFIER_ALT,
  control: MODIFIER_CONTROL,
  meta: MODIFIER_META,
  shift: MODIFIER_SHIFT,
};

const NAMED_KEYS: Record<string, KeyDefinition> = {
  Enter: {
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    text: "\r",
    unmodifiedText: "\r",
  },
  Tab: {
    key: "Tab",
    code: "Tab",
    windowsVirtualKeyCode: 9,
    nativeVirtualKeyCode: 9,
  },
  Space: {
    key: " ",
    code: "Space",
    windowsVirtualKeyCode: 32,
    nativeVirtualKeyCode: 32,
    text: " ",
    unmodifiedText: " ",
  },
  " ": {
    key: " ",
    code: "Space",
    windowsVirtualKeyCode: 32,
    nativeVirtualKeyCode: 32,
    text: " ",
    unmodifiedText: " ",
  },
  Backspace: {
    key: "Backspace",
    code: "Backspace",
    windowsVirtualKeyCode: 8,
    nativeVirtualKeyCode: 8,
  },
  Delete: {
    key: "Delete",
    code: "Delete",
    windowsVirtualKeyCode: 46,
    nativeVirtualKeyCode: 46,
  },
  Escape: {
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  },
  Insert: {
    key: "Insert",
    code: "Insert",
    windowsVirtualKeyCode: 45,
    nativeVirtualKeyCode: 45,
  },
  ArrowUp: {
    key: "ArrowUp",
    code: "ArrowUp",
    windowsVirtualKeyCode: 38,
    nativeVirtualKeyCode: 38,
  },
  ArrowDown: {
    key: "ArrowDown",
    code: "ArrowDown",
    windowsVirtualKeyCode: 40,
    nativeVirtualKeyCode: 40,
  },
  ArrowLeft: {
    key: "ArrowLeft",
    code: "ArrowLeft",
    windowsVirtualKeyCode: 37,
    nativeVirtualKeyCode: 37,
  },
  ArrowRight: {
    key: "ArrowRight",
    code: "ArrowRight",
    windowsVirtualKeyCode: 39,
    nativeVirtualKeyCode: 39,
  },
  Home: {
    key: "Home",
    code: "Home",
    windowsVirtualKeyCode: 36,
    nativeVirtualKeyCode: 36,
  },
  End: {
    key: "End",
    code: "End",
    windowsVirtualKeyCode: 35,
    nativeVirtualKeyCode: 35,
  },
  PageUp: {
    key: "PageUp",
    code: "PageUp",
    windowsVirtualKeyCode: 33,
    nativeVirtualKeyCode: 33,
  },
  PageDown: {
    key: "PageDown",
    code: "PageDown",
    windowsVirtualKeyCode: 34,
    nativeVirtualKeyCode: 34,
  },
  CapsLock: {
    key: "CapsLock",
    code: "CapsLock",
    windowsVirtualKeyCode: 20,
    nativeVirtualKeyCode: 20,
  },
  NumLock: {
    key: "NumLock",
    code: "NumLock",
    windowsVirtualKeyCode: 144,
    nativeVirtualKeyCode: 144,
  },
  ScrollLock: {
    key: "ScrollLock",
    code: "ScrollLock",
    windowsVirtualKeyCode: 145,
    nativeVirtualKeyCode: 145,
  },
  Pause: {
    key: "Pause",
    code: "Pause",
    windowsVirtualKeyCode: 19,
    nativeVirtualKeyCode: 19,
  },
  PrintScreen: {
    key: "PrintScreen",
    code: "PrintScreen",
    windowsVirtualKeyCode: 44,
    nativeVirtualKeyCode: 44,
  },
  ContextMenu: {
    key: "ContextMenu",
    code: "ContextMenu",
    windowsVirtualKeyCode: 93,
    nativeVirtualKeyCode: 93,
  },
  Clear: {
    key: "Clear",
    code: "Clear",
    windowsVirtualKeyCode: 12,
    nativeVirtualKeyCode: 12,
  },
  Alt: {
    key: "Alt",
    code: "AltLeft",
    windowsVirtualKeyCode: 18,
    nativeVirtualKeyCode: 18,
    location: 1,
  },
  Control: {
    key: "Control",
    code: "ControlLeft",
    windowsVirtualKeyCode: 17,
    nativeVirtualKeyCode: 17,
    location: 1,
  },
  Meta: {
    key: "Meta",
    code: "MetaLeft",
    windowsVirtualKeyCode: 91,
    nativeVirtualKeyCode: 91,
    location: 1,
  },
  Shift: {
    key: "Shift",
    code: "ShiftLeft",
    windowsVirtualKeyCode: 16,
    nativeVirtualKeyCode: 16,
    location: 1,
  },
  AltGraph: {
    key: "AltGraph",
    code: "AltRight",
    windowsVirtualKeyCode: 225,
    nativeVirtualKeyCode: 225,
    location: 2,
  },
};

for (let n = 1; n <= 24; n++) {
  const name = `F${n}`;
  const vk = 111 + n;
  NAMED_KEYS[name] = {
    key: name,
    code: name,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
  };
}

interface AsciiPunctuationSpec {
  readonly code: string;
  readonly vk: number;
  readonly shifted?: string;
}

const ASCII_PUNCTUATION: Record<string, AsciiPunctuationSpec> = {
  "`": { code: "Backquote", vk: 192, shifted: "~" },
  "~": { code: "Backquote", vk: 192 },
  "-": { code: "Minus", vk: 189, shifted: "_" },
  "_": { code: "Minus", vk: 189 },
  "=": { code: "Equal", vk: 187, shifted: "+" },
  "+": { code: "Equal", vk: 187 },
  "[": { code: "BracketLeft", vk: 219, shifted: "{" },
  "{": { code: "BracketLeft", vk: 219 },
  "]": { code: "BracketRight", vk: 221, shifted: "}" },
  "}": { code: "BracketRight", vk: 221 },
  "\\": { code: "Backslash", vk: 220, shifted: "|" },
  "|": { code: "Backslash", vk: 220 },
  ";": { code: "Semicolon", vk: 186, shifted: ":" },
  ":": { code: "Semicolon", vk: 186 },
  "'": { code: "Quote", vk: 222, shifted: '"' },
  '"': { code: "Quote", vk: 222 },
  ",": { code: "Comma", vk: 188, shifted: "<" },
  "<": { code: "Comma", vk: 188 },
  ".": { code: "Period", vk: 190, shifted: ">" },
  ">": { code: "Period", vk: 190 },
  "/": { code: "Slash", vk: 191, shifted: "?" },
  "?": { code: "Slash", vk: 191 },
  "!": { code: "Digit1", vk: 49 },
  "@": { code: "Digit2", vk: 50 },
  "#": { code: "Digit3", vk: 51 },
  "$": { code: "Digit4", vk: 52 },
  "%": { code: "Digit5", vk: 53 },
  "^": { code: "Digit6", vk: 54 },
  "&": { code: "Digit7", vk: 55 },
  "*": { code: "Digit8", vk: 56 },
  "(": { code: "Digit9", vk: 57 },
  ")": { code: "Digit0", vk: 48 },
};

const SHIFTED_DIGITS: Record<string, string> = {
  "0": ")",
  "1": "!",
  "2": "@",
  "3": "#",
  "4": "$",
  "5": "%",
  "6": "^",
  "7": "&",
  "8": "*",
  "9": "(",
};

/** Best-effort detection of macOS in both browser and service-worker contexts. */
export function detectPlatformIsMac(): boolean {
  const nav = (globalThis as { navigator?: { platform?: string; userAgent?: string; userAgentData?: { platform?: string } } }).navigator;
  if (!nav) {
    return false;
  }
  const platform = nav.userAgentData?.platform ?? nav.platform ?? "";
  if (platform !== "") {
    return /mac/i.test(platform);
  }
  return /macintosh|mac os x/i.test(nav.userAgent ?? "");
}

export function getPrimaryShortcutModifier(isMac: boolean = detectPlatformIsMac()): KeyModifier {
  return isMac ? "meta" : "control";
}

export function modifierToKeyName(modifier: KeyModifier): string {
  return MODIFIER_KEY_NAME[modifier];
}

export function isModifierKey(key: string): boolean {
  return Object.hasOwn(MODIFIER_BIT_BY_NAME, key);
}

export function normalizeModifiers(modifiers?: readonly KeyModifier[] | null): KeyModifier[] {
  if (!modifiers || modifiers.length === 0) {
    return [];
  }
  const seen = new Set<KeyModifier>();
  for (const mod of modifiers) {
    if (!Object.hasOwn(MODIFIER_BIT_BY_ENUM, mod)) {
      throw new PolicyError(
        makeProtocolError(
          "INVALID_PARAMS",
          `Invalid keyboard modifier "${String(mod)}".`,
          "not_started",
          false,
        ),
      );
    }
    seen.add(mod);
  }
  return MODIFIER_ORDER.filter((mod) => seen.has(mod));
}

export function modifiersToBitmask(modifiers?: readonly KeyModifier[] | null): number {
  if (!modifiers || modifiers.length === 0) {
    return 0;
  }
  let mask = 0;
  for (const mod of modifiers) {
    if (!Object.hasOwn(MODIFIER_BIT_BY_ENUM, mod)) {
      throw new PolicyError(
        makeProtocolError(
          "INVALID_PARAMS",
          `Invalid keyboard modifier "${String(mod)}".`,
          "not_started",
          false,
        ),
      );
    }
    mask |= MODIFIER_BIT_BY_ENUM[mod];
  }
  return mask;
}

/**
 * Resolves a W3C `KeyboardEvent.key` string into a CDP key payload definition.
 * Rejects empty strings and unknown multi-character key names with `INVALID_PARAMS`.
 */
export function resolveKeyDefinition(key: string): KeyDefinition {
  if (typeof key !== "string" || key.length === 0) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        "Key must be a non-empty W3C KeyboardEvent.key string.",
        "not_started",
        false,
      ),
    );
  }

  const named = Object.hasOwn(NAMED_KEYS, key) ? NAMED_KEYS[key] : undefined;
  if (named) {
    return named;
  }

  const codePoints = Array.from(key);
  if (codePoints.length !== 1) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        `Unknown key name "${key}". Provide a valid W3C KeyboardEvent.key value.`,
        "not_started",
        false,
      ),
    );
  }

  const ch = codePoints[0]!;
  if (ch >= "a" && ch <= "z") {
    const upper = ch.toUpperCase();
    const vk = upper.charCodeAt(0);
    return {
      key: ch,
      code: `Key${upper}`,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      text: ch,
      unmodifiedText: ch,
    };
  }
  if (ch >= "A" && ch <= "Z") {
    const vk = ch.charCodeAt(0);
    return {
      key: ch,
      code: `Key${ch}`,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      text: ch,
      unmodifiedText: ch.toLowerCase(),
    };
  }
  if (ch >= "0" && ch <= "9") {
    const vk = ch.charCodeAt(0);
    return {
      key: ch,
      code: `Digit${ch}`,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      text: ch,
      unmodifiedText: ch,
    };
  }

  const punct = Object.hasOwn(ASCII_PUNCTUATION, ch) ? ASCII_PUNCTUATION[ch] : undefined;
  if (punct) {
    return {
      key: ch,
      code: punct.code,
      windowsVirtualKeyCode: punct.vk,
      nativeVirtualKeyCode: punct.vk,
      text: ch,
      unmodifiedText: ch,
    };
  }

  return {
    key: ch,
    code: "",
    windowsVirtualKeyCode: 0,
    nativeVirtualKeyCode: 0,
    text: ch,
    unmodifiedText: ch,
  };
}

function applyShiftToSingleKey(def: KeyDefinition): KeyDefinition {
  if (def.key.length !== 1) {
    return def;
  }
  const ch = def.key;
  if (ch >= "a" && ch <= "z") {
    const upper = ch.toUpperCase();
    return { ...def, key: upper, text: upper, unmodifiedText: ch };
  }
  const shiftedDigit = Object.hasOwn(SHIFTED_DIGITS, ch) ? SHIFTED_DIGITS[ch] : undefined;
  if (shiftedDigit) {
    return { ...def, key: shiftedDigit, text: shiftedDigit, unmodifiedText: ch };
  }
  const punct = Object.hasOwn(ASCII_PUNCTUATION, ch) ? ASCII_PUNCTUATION[ch] : undefined;
  if (punct?.shifted) {
    return { ...def, key: punct.shifted, text: punct.shifted, unmodifiedText: ch };
  }
  return def;
}

function makeKeyPayload(
  type: "keyDown" | "rawKeyDown" | "keyUp",
  def: KeyDefinition,
  modifiers: number,
  options: { includeText: boolean; commands?: string[] },
): CdpKeyEventParams {
  const payload: CdpKeyEventParams = {
    type,
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.windowsVirtualKeyCode,
    nativeVirtualKeyCode: def.nativeVirtualKeyCode,
    modifiers,
  };
  if (def.location !== undefined) {
    payload.location = def.location;
  }
  if (def.isKeypad !== undefined) {
    payload.isKeypad = def.isKeypad;
  }
  if (type !== "keyUp" && options.includeText) {
    if (def.text !== undefined) {
      payload.text = def.text;
    }
    if (def.unmodifiedText !== undefined) {
      payload.unmodifiedText = def.unmodifiedText;
    }
  }
  if (type !== "keyUp" && options.commands && options.commands.length > 0) {
    payload.commands = [...options.commands];
  }
  return payload;
}

/**
 * Builds the ordered CDP key sequence for a chord:
 * modifier `keyDown`s -> main key `keyDown`/`rawKeyDown` -> main key `keyUp` -> modifier `keyUp`s (reversed).
 */
export function buildKeyChordSequence(
  key: string,
  modifiers?: readonly KeyModifier[] | null,
  _options: BuildKeyChordOptions = {},
): KeyChordStep[] {
  const rawMainDef = resolveKeyDefinition(key);
  const normalizedMods = normalizeModifiers(modifiers);

  const mainModBit = Object.hasOwn(MODIFIER_BIT_BY_NAME, rawMainDef.key)
    ? MODIFIER_BIT_BY_NAME[rawMainDef.key]!
    : 0;
  const activeMods = normalizedMods.filter((mod) => MODIFIER_BIT_BY_ENUM[mod] !== mainModBit);

  const steps: KeyChordStep[] = [];
  let currentMask = 0;

  // 1. Modifier keyDowns.
  for (const mod of activeMods) {
    const modKeyName = modifierToKeyName(mod);
    const modDef = NAMED_KEYS[modKeyName]!;
    currentMask |= MODIFIER_BIT_BY_ENUM[mod];
    steps.push({
      type: "keyDown",
      payload: makeKeyPayload("keyDown", modDef, currentMask, { includeText: false }),
      isModifier: true,
      isMainKey: false,
      releaseKey: modDef.key,
      modifiersMask: currentMask,
    });
  }

  // 2. Main key down.
  const hasCommandModifier =
    (currentMask & (MODIFIER_CONTROL | MODIFIER_ALT | MODIFIER_META)) !== 0;
  const hasShift = (currentMask & MODIFIER_SHIFT) !== 0;
  const mainDef =
    hasShift && !hasCommandModifier ? applyShiftToSingleKey(rawMainDef) : rawMainDef;
  const mainDownMask = currentMask | mainModBit;
  const includeText = !hasCommandModifier && mainDef.text !== undefined;
  const downType: "keyDown" | "rawKeyDown" =
    hasCommandModifier || !includeText ? "rawKeyDown" : "keyDown";

  steps.push({
    type: downType,
    payload: makeKeyPayload(downType, mainDef, mainDownMask, { includeText }),
    isModifier: mainModBit !== 0,
    isMainKey: true,
    releaseKey: mainDef.key,
    modifiersMask: mainDownMask,
  });

  // 3. Main key up (never carries text or commands).
  steps.push({
    type: "keyUp",
    payload: makeKeyPayload("keyUp", mainDef, currentMask, { includeText: false }),
    isModifier: mainModBit !== 0,
    isMainKey: true,
    releaseKey: mainDef.key,
    modifiersMask: currentMask,
  });

  // 4. Modifier keyUps in reverse order.
  for (let i = activeMods.length - 1; i >= 0; i--) {
    const mod = activeMods[i]!;
    const modKeyName = modifierToKeyName(mod);
    const modDef = NAMED_KEYS[modKeyName]!;
    currentMask &= ~MODIFIER_BIT_BY_ENUM[mod];
    steps.push({
      type: "keyUp",
      payload: makeKeyPayload("keyUp", modDef, currentMask, { includeText: false }),
      isModifier: true,
      isMainKey: false,
      releaseKey: modDef.key,
      modifiersMask: currentMask,
    });
  }

  return steps;
}

/**
 * Builds the `rawKeyDown`/`keyUp` pair for platform Select-All (`KeyA` +
 * `commands: ["selectAll"]`). Never sets `text` on `rawKeyDown` and never sets
 * `text` or `commands` on `keyUp`.
 */
export function buildSelectAllKeyEvents(isMac: boolean = detectPlatformIsMac()): {
  modifier: KeyModifier;
  modifierBit: number;
  keyDown: CdpKeyEventParams;
  keyUp: CdpKeyEventParams;
} {
  const modifier = getPrimaryShortcutModifier(isMac);
  const modifierBit = MODIFIER_BIT_BY_ENUM[modifier];
  const keyADef = resolveKeyDefinition("a");
  return {
    modifier,
    modifierBit,
    keyDown: makeKeyPayload("rawKeyDown", keyADef, modifierBit, {
      includeText: false,
      commands: ["selectAll"],
    }),
    keyUp: makeKeyPayload("keyUp", keyADef, 0, {
      includeText: false,
    }),
  };
}
