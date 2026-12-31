import type {
  ClickInput,
  FillFormInput,
  MouseButton,
  PointerInput,
  PressKeyInput,
  RefTarget,
  ScrollInput,
  TypeInput,
} from "../shared/generated/protocol.js";
import {
  CANONICAL_U64_PATTERN,
  DEADLINE_RESERVE_MS,
  ELEMENT_REF_PATTERN,
  MAX_CLICK_COUNT,
  MAX_DELAY_MS,
  MAX_FORM_FIELDS,
  MAX_KEY_BYTES,
  MAX_POINTER_STEPS,
  MAX_TYPING_TEXT_BYTES,
  MIN_CLICK_COUNT,
  MIN_DELAY_MS,
  MIN_FORM_FIELDS,
  MIN_POINTER_STEPS,
  U64_MAX,
  byteLength,
  invalidParams,
} from "./action-dispatch-types.js";
import { normalizeModifiers, resolveKeyDefinition } from "./key-definitions.js";
import { validateOptionalBoolean } from "./post-action-snapshot-validate.js";

const VALID_BUTTONS = new Set<MouseButton>(["left", "middle", "right"]);
const VALID_FORM_KINDS = new Set(["text", "select", "checkbox", "radio"]);
const VALID_POINTER_ACTIONS = new Set(["hover", "move", "drag"]);
const VALID_SCROLL_BEHAVIORS = new Set(["auto", "smooth", "instant"]);

/** Validates a canonical decimal `u64` string (no leading zeros, <= u64::MAX). */
export function validateCanonicalU64(value: string, fieldName: string): string {
  if (typeof value !== "string" || !CANONICAL_U64_PATTERN.test(value)) {
    throw invalidParams(`${fieldName} must be a canonical decimal u64 string.`);
  }
  if (BigInt(value) > U64_MAX) {
    throw invalidParams(`${fieldName} exceeds u64::MAX.`);
  }
  return value;
}

export function validateDialogGeneration(dialogGeneration: string): string {
  return validateCanonicalU64(dialogGeneration, "dialogGeneration");
}

export function validateRefTarget(
  target: RefTarget | null | undefined,
  fieldName = "target",
): void {
  if (!target || typeof target !== "object") {
    throw invalidParams(`${fieldName} is required.`);
  }
  if (target.type === "ref") {
    if (typeof target.ref !== "string" || !ELEMENT_REF_PATTERN.test(target.ref)) {
      throw invalidParams(`${fieldName}.ref must match @e<N> (N >= 1).`);
    }
    validateCanonicalU64(
      target.expectedAttachmentGeneration,
      `${fieldName}.expectedAttachmentGeneration`,
    );
    if (
      target.expectedDocumentGeneration !== undefined &&
      target.expectedDocumentGeneration !== null
    ) {
      validateCanonicalU64(
        target.expectedDocumentGeneration,
        `${fieldName}.expectedDocumentGeneration`,
      );
    }
    return;
  }
  if (target.type === "coords") {
    if (typeof target.x !== "number" || !Number.isFinite(target.x)) {
      throw invalidParams(`${fieldName}.x must be a finite number.`);
    }
    if (typeof target.y !== "number" || !Number.isFinite(target.y)) {
      throw invalidParams(`${fieldName}.y must be a finite number.`);
    }
    validateCanonicalU64(
      target.expectedDocumentGeneration,
      `${fieldName}.expectedDocumentGeneration`,
    );
    return;
  }
  throw invalidParams(`${fieldName}.type must be "ref" or "coords".`);
}

export function validateClickInput(params: ClickInput): void {
  validateOptionalBoolean(params.includeSnapshot, "includeSnapshot");
  validateRefTarget(params.target, "target");
  if (params.button !== undefined && params.button !== null) {
    if (!VALID_BUTTONS.has(params.button)) {
      throw invalidParams(`Invalid mouse button "${String(params.button)}".`);
    }
  }
  if (params.clickCount !== undefined && params.clickCount !== null) {
    if (
      !Number.isInteger(params.clickCount) ||
      params.clickCount < MIN_CLICK_COUNT ||
      params.clickCount > MAX_CLICK_COUNT
    ) {
      throw invalidParams(
        `clickCount must be an integer between ${MIN_CLICK_COUNT} and ${MAX_CLICK_COUNT}.`,
      );
    }
  }
  normalizeModifiers(params.modifiers);
}

export function validateTypeDelayBudget(
  text: string,
  delayMs: number,
  remainingBudgetMs: number,
): void {
  if (delayMs <= 0) {
    return;
  }
  const charCount = Array.from(text).length;
  const requiredMs = delayMs * charCount;
  const usableBudgetMs = remainingBudgetMs - DEADLINE_RESERVE_MS;
  if (requiredMs > usableBudgetMs) {
    throw invalidParams(
      `Typing delay budget exceeded: ${charCount} chars * ${delayMs}ms = ${requiredMs}ms exceeds available budget (${Math.max(0, usableBudgetMs)}ms after ${DEADLINE_RESERVE_MS}ms reserve).`,
    );
  }
}

export function validateTypeInput(params: TypeInput, remainingBudgetMs?: number): void {
  validateOptionalBoolean(params.includeSnapshot, "includeSnapshot");
  if (params.target !== undefined && params.target !== null) {
    validateRefTarget(params.target, "target");
  }
  if (typeof params.text !== "string") {
    throw invalidParams("text must be a string.");
  }
  if (byteLength(params.text) > MAX_TYPING_TEXT_BYTES) {
    throw invalidParams(`text exceeds maximum size of ${MAX_TYPING_TEXT_BYTES} UTF-8 bytes.`);
  }
  const delayMs = params.delayMs ?? 0;
  if (!Number.isInteger(delayMs) || delayMs < MIN_DELAY_MS || delayMs > MAX_DELAY_MS) {
    throw invalidParams(`delayMs must be an integer between ${MIN_DELAY_MS} and ${MAX_DELAY_MS}.`);
  }
  if (remainingBudgetMs !== undefined) {
    validateTypeDelayBudget(params.text, delayMs, remainingBudgetMs);
  }
}

export function validatePressKeyInput(params: PressKeyInput): void {
  validateOptionalBoolean(params.includeSnapshot, "includeSnapshot");
  if (params.target !== undefined && params.target !== null) {
    validateRefTarget(params.target, "target");
  }
  if (typeof params.key !== "string" || params.key.length === 0) {
    throw invalidParams("key must be a non-empty string.");
  }
  if (byteLength(params.key) > MAX_KEY_BYTES) {
    throw invalidParams(`key exceeds maximum size of ${MAX_KEY_BYTES} UTF-8 bytes.`);
  }
  normalizeModifiers(params.modifiers);
  // Reject unknown multi-character keys before any side effect.
  resolveKeyDefinition(params.key);
}

export function validateFillFormInput(params: FillFormInput): void {
  validateOptionalBoolean(params.includeSnapshot, "includeSnapshot");
  if (!Array.isArray(params.fields)) {
    throw invalidParams("fields must be an array.");
  }
  if (params.fields.length < MIN_FORM_FIELDS || params.fields.length > MAX_FORM_FIELDS) {
    throw invalidParams(
      `fields must contain between ${MIN_FORM_FIELDS} and ${MAX_FORM_FIELDS} entries.`,
    );
  }
  for (let i = 0; i < params.fields.length; i++) {
    const field = params.fields[i]!;
    validateRefTarget(field.target, `fields[${i}].target`);
    if (!VALID_FORM_KINDS.has(field.kind)) {
      throw invalidParams(`fields[${i}].kind "${String(field.kind)}" is invalid.`);
    }
    if (typeof field.value !== "string") {
      throw invalidParams(`fields[${i}].value must be a string.`);
    }
    if (byteLength(field.value) > MAX_TYPING_TEXT_BYTES) {
      throw invalidParams(
        `fields[${i}].value exceeds maximum size of ${MAX_TYPING_TEXT_BYTES} UTF-8 bytes.`,
      );
    }
    if (field.kind === "radio" && field.value === "false") {
      throw invalidParams(
        `fields[${i}]: radio value "false" is not supported because a checked radio button cannot be unchecked by clicking.`,
      );
    }
    if (field.kind === "radio" && field.value !== "true") {
      throw invalidParams(`fields[${i}]: radio value must be "true".`);
    }
    if (field.kind === "checkbox" && field.value !== "true" && field.value !== "false") {
      throw invalidParams(`fields[${i}]: checkbox value must be "true" or "false".`);
    }
  }
  if (params.submitTarget !== undefined && params.submitTarget !== null) {
    validateRefTarget(params.submitTarget, "submitTarget");
  }
}

export function validatePointerInput(params: PointerInput): void {
  validateOptionalBoolean(params.includeSnapshot, "includeSnapshot");
  if (!VALID_POINTER_ACTIONS.has(params.action)) {
    throw invalidParams(`Invalid pointer action "${String(params.action)}".`);
  }
  validateRefTarget(params.target, "target");
  if (params.action === "drag") {
    if (!params.endTarget) {
      throw invalidParams('pointer action "drag" requires endTarget.');
    }
    validateRefTarget(params.endTarget, "endTarget");
  } else if (params.endTarget !== undefined && params.endTarget !== null) {
    throw invalidParams(`pointer action "${params.action}" does not accept endTarget.`);
  }
  if (params.steps !== undefined && params.steps !== null) {
    if (
      !Number.isInteger(params.steps) ||
      params.steps < MIN_POINTER_STEPS ||
      params.steps > MAX_POINTER_STEPS
    ) {
      throw invalidParams(
        `steps must be an integer between ${MIN_POINTER_STEPS} and ${MAX_POINTER_STEPS}.`,
      );
    }
  }
  normalizeModifiers(params.modifiers);
}

export function validateScrollInput(params: ScrollInput): void {
  validateOptionalBoolean(params.includeSnapshot, "includeSnapshot");
  if (typeof params.deltaX !== "number" || !Number.isFinite(params.deltaX)) {
    throw invalidParams("deltaX must be a finite number.");
  }
  if (typeof params.deltaY !== "number" || !Number.isFinite(params.deltaY)) {
    throw invalidParams("deltaY must be a finite number.");
  }
  if (params.behavior !== undefined && params.behavior !== null) {
    if (!VALID_SCROLL_BEHAVIORS.has(params.behavior)) {
      throw invalidParams(`Invalid scroll behavior "${String(params.behavior)}".`);
    }
  }
  if (params.target !== undefined && params.target !== null) {
    validateRefTarget(params.target, "target");
  }
}
