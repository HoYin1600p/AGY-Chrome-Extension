import type {
  ActionDelta,
  AttachmentGeneration,
  DialogInfo,
  DocumentGeneration,
  ElementRef,
  KeyModifier,
  PointerAction,
  SnapshotOutput,
  SnapshotSkipReason,
  TabRuntimeState,
  UntrustedPageContent,
} from "../shared/generated/protocol.js";
import { MAX_TAB_METADATA_LEN, sanitizeOutgoingString, truncateMetadata } from "../shared/metadata.js";
import type { RedactorPort } from "./m4-ports.js";
import { normalizeContentOrigin, wrapUntrustedContent, type WrapUntrustedContentOptions } from "./provenance.js";

export type ActionDeltaRedactor = Pick<RedactorPort, "redactUrl" | "redactText">;

export interface BuildActionDeltaInput {
  readonly attachmentGeneration?: AttachmentGeneration | null;
  readonly documentGeneration: DocumentGeneration;
  readonly url: string;
  readonly urlTruncated?: boolean;
  readonly title: string;
  readonly titleTruncated?: boolean;
  readonly focusedRef?: ElementRef | null;
  readonly runtimeState: TabRuntimeState;
  readonly dialog?: DialogInfo | null;
  readonly summary: string;
  readonly scriptedSelectFallback?: boolean;
  readonly zeroDeltaScroll?: boolean;
  readonly maxMetadataLen?: number;
  readonly redactor?: ActionDeltaRedactor;
  readonly snapshot?: SnapshotOutput | null;
  readonly snapshotSettled?: boolean | null;
  readonly snapshotSkippedReason?: SnapshotSkipReason | null;
}

/**
 * Formats an `UntrustedPageContent` envelope guaranteed to carry strictly
 * the 3 canonical fields (`origin`, `boundary`, `content`).
 */
export function formatStrictUntrustedContent(
  origin: string,
  content: string,
  options: WrapUntrustedContentOptions = {},
): UntrustedPageContent {
  const wrapped = wrapUntrustedContent(origin, content, options).content;
  return {
    origin: wrapped.origin,
    boundary: wrapped.boundary,
    content: wrapped.content,
  };
}

function normalizeStrictUntrustedContent(
  input: UntrustedPageContent,
  redactor?: ActionDeltaRedactor,
): UntrustedPageContent {
  const sanitized = sanitizeOutgoingString(input.content);
  return {
    origin: normalizeContentOrigin(input.origin),
    boundary: sanitizeOutgoingString(input.boundary),
    content: redactor ? redactor.redactText(sanitized) : sanitized,
  };
}

function sanitizeDialogInfo(
  dialog: DialogInfo,
  maxMetadataLen: number,
  redactor?: ActionDeltaRedactor,
): DialogInfo {
  const rawUrl = redactor ? redactor.redactUrl(dialog.url) : dialog.url;
  const sanitized: DialogInfo = {
    dialogGeneration: sanitizeOutgoingString(dialog.dialogGeneration),
    dialogType: dialog.dialogType,
    hasBrowserHandler: Boolean(dialog.hasBrowserHandler),
    message: normalizeStrictUntrustedContent(dialog.message, redactor),
    url: truncateMetadata(rawUrl, maxMetadataLen).value,
  };
  if (dialog.defaultPrompt !== undefined && dialog.defaultPrompt !== null) {
    sanitized.defaultPrompt = normalizeStrictUntrustedContent(dialog.defaultPrompt, redactor);
  }
  return sanitized;
}

/**
 * Builds a bounded, metadata-truncated, secret-free `ActionDelta`.
 *
 * Callers must NEVER pass typed text, form field values, or `promptText` into
 * `summary`. Explicit annotations are appended when `scriptedSelectFallback`
 * or `zeroDeltaScroll` is set.
 */
export function buildActionDelta(input: BuildActionDeltaInput): ActionDelta {
  const maxLen = input.maxMetadataLen ?? MAX_TAB_METADATA_LEN;
  const redactor = input.redactor;
  const rawTitle = redactor ? redactor.redactText(input.title) : input.title;
  const rawUrl = redactor ? redactor.redactUrl(input.url) : input.url;
  const titleTrunc = truncateMetadata(rawTitle, maxLen);
  const urlTrunc = truncateMetadata(rawUrl, maxLen);

  let rawSummary = sanitizeOutgoingString(input.summary).trim();
  if (redactor) {
    rawSummary = redactor.redactText(rawSummary);
  }
  const tags: string[] = [];
  if (input.scriptedSelectFallback) {
    tags.push("scripted select fallback");
  }
  if (input.zeroDeltaScroll) {
    tags.push("zero-delta scroll: offset unchanged");
  }
  if (tags.length > 0) {
    const suffix = `[${tags.join("; ")}]`;
    rawSummary = rawSummary === "" ? suffix : `${rawSummary} ${suffix}`;
  }
  const summaryTrunc = truncateMetadata(rawSummary, maxLen);

  const delta: ActionDelta = {
    documentGeneration: input.documentGeneration,
    runtimeState: {
      attachment: input.runtimeState.attachment,
      execution: input.runtimeState.execution,
      humanAuthority: input.runtimeState.humanAuthority,
      activeDialogGeneration: input.runtimeState.activeDialogGeneration ?? null,
    },
    summary: summaryTrunc.value,
    title: titleTrunc.value,
    titleTruncated: Boolean(input.titleTruncated || titleTrunc.truncated),
    url: urlTrunc.value,
    urlTruncated: Boolean(input.urlTruncated || urlTrunc.truncated),
  };

  if (input.attachmentGeneration !== undefined && input.attachmentGeneration !== null) {
    delta.attachmentGeneration = input.attachmentGeneration;
  }
  if (input.focusedRef !== undefined && input.focusedRef !== null) {
    delta.focusedRef = input.focusedRef;
  }
  if (input.dialog !== undefined && input.dialog !== null) {
    delta.dialog = sanitizeDialogInfo(input.dialog, maxLen, redactor);
  }
  // Exact 3-state producer contract:
  // - Captured: `snapshot` + `snapshotSettled` (boolean), omit `snapshotSkippedReason`.
  // - Skipped: `snapshotSkippedReason` only, omit `snapshot` and `snapshotSettled`.
  // - Unrequested: omit all 3 fields.
  if (input.snapshot !== undefined && input.snapshot !== null) {
    delta.snapshot = input.snapshot;
    delta.snapshotSettled = input.snapshotSettled ?? false;
  } else if (input.snapshotSkippedReason !== undefined && input.snapshotSkippedReason !== null) {
    delta.snapshotSkippedReason = input.snapshotSkippedReason;
  }

  return delta;
}

/** Secret-free summary helper for `browser_click`. */
export function summarizeClick(
  button: string,
  clickCount: number,
  dialogOpened: boolean,
): string {
  const base = clickCount > 1 ? `Clicked (${button} x${clickCount})` : `Clicked (${button})`;
  return dialogOpened ? `${base}; dialog opened` : base;
}

/** Secret-free summary helper for `browser_type` (never includes typed text). */
export function summarizeType(
  charCount: number,
  options: { clearFirst?: boolean; submit?: boolean; dialogOpened?: boolean } = {},
): string {
  const parts = [`Typed ${charCount} character${charCount === 1 ? "" : "s"}`];
  if (options.clearFirst) {
    parts.push("cleared");
  }
  if (options.submit) {
    parts.push("submitted");
  }
  if (options.dialogOpened) {
    parts.push("dialog opened");
  }
  return parts.join("; ");
}

/** Secret-free summary helper for `browser_press_key`. */
export function summarizePressKey(
  key: string,
  modifiers: readonly KeyModifier[] | undefined,
  dialogOpened: boolean,
): string {
  const modPrefix = modifiers && modifiers.length > 0 ? `${modifiers.join("+")}+` : "";
  const safeKey = key === " " ? "Space" : key;
  const base = `Pressed ${modPrefix}${safeKey}`;
  return dialogOpened ? `${base}; dialog opened` : base;
}

/** Secret-free summary helper for `browser_fill_form` (never includes field values). */
export function summarizeFillForm(
  filledCount: number,
  options: { submitted?: boolean; dialogOpened?: boolean } = {},
): string {
  const parts = [`Filled ${filledCount} field${filledCount === 1 ? "" : "s"}`];
  if (options.submitted) {
    parts.push("submitted");
  }
  if (options.dialogOpened) {
    parts.push("dialog opened");
  }
  return parts.join("; ");
}

/** Secret-free summary helper for `browser_pointer`. */
export function summarizePointer(
  action: PointerAction,
  options: { steps?: number; dialogOpened?: boolean } = {},
): string {
  const label =
    action === "drag"
      ? `Dragged pointer (${options.steps ?? 1} step${(options.steps ?? 1) === 1 ? "" : "s"})`
      : action === "hover"
        ? "Hovered pointer"
        : "Moved pointer";
  return options.dialogOpened ? `${label}; dialog opened` : label;
}

/** Secret-free summary helper for `browser_scroll`. */
export function summarizeScroll(
  deltaX: number,
  deltaY: number,
  dialogOpened: boolean,
): string {
  const base = `Scrolled (${deltaX}, ${deltaY})`;
  return dialogOpened ? `${base}; dialog opened` : base;
}
