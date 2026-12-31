import { describe, expect, it } from "vitest";
import type { DialogInfo, TabRuntimeState, UntrustedPageContent } from "../../shared/generated/protocol.js";
import {
  buildActionDelta,
  formatStrictUntrustedContent,
  summarizeClick,
  summarizeFillForm,
  summarizePointer,
  summarizePressKey,
  summarizeScroll,
  summarizeType,
} from "../action-delta.js";

const BASE_STATE: TabRuntimeState = {
  attachment: "attached",
  execution: "idle",
  humanAuthority: "active",
  activeDialogGeneration: null,
};

describe("action-delta", () => {
  it("truncates url and title at 2048 code points with explicit flags", () => {
    const longTitle = "😀".repeat(2050);
    const longUrl = `https://example.com/${"a".repeat(2060)}`;
    const delta = buildActionDelta({
      attachmentGeneration: "5",
      documentGeneration: "12",
      url: longUrl,
      title: longTitle,
      runtimeState: BASE_STATE,
      summary: "Clicked (left)",
    });

    expect(delta.titleTruncated).toBe(true);
    expect(Array.from(delta.title).length).toBe(2048);
    expect(delta.urlTruncated).toBe(true);
    expect(Array.from(delta.url).length).toBe(2048);
    expect(delta.attachmentGeneration).toBe("5");
    expect(delta.documentGeneration).toBe("12");
  });

  it("does not set truncation flags when metadata fits within 2048 code points", () => {
    const delta = buildActionDelta({
      documentGeneration: "1",
      url: "https://example.com/page",
      title: "Example Page",
      runtimeState: BASE_STATE,
      summary: "ok",
    });

    expect(delta.titleTruncated).toBe(false);
    expect(delta.urlTruncated).toBe(false);
    expect(delta.summary).toBe("ok");
  });

  it("formats strict 3-field UntrustedPageContent and strips extra dialog content fields", () => {
    const strict = formatStrictUntrustedContent("https://example.com/path", "hello", {
      boundary: "agy-untrusted-0123456789abcdef",
    });
    expect(Object.keys(strict).sort()).toEqual(["boundary", "content", "origin"]);
    expect(strict.origin).toBe("https://example.com");

    const dirtyMessage = {
      origin: "https://example.com/a",
      boundary: "agy-untrusted-aaaaaaaaaaaaaaaa",
      content: "Confirm?",
      extraLeakedField: "nope",
    } as unknown as UntrustedPageContent;

    const dialog: DialogInfo = {
      dialogGeneration: "9",
      dialogType: "confirm",
      hasBrowserHandler: false,
      message: dirtyMessage,
      url: "https://example.com/a",
    };

    const delta = buildActionDelta({
      documentGeneration: "2",
      url: "https://example.com/a",
      title: "A",
      runtimeState: BASE_STATE,
      dialog,
      summary: "Clicked (left); dialog opened",
    });

    expect(Object.keys(delta.dialog!.message).sort()).toEqual([
      "boundary",
      "content",
      "origin",
    ]);
  });

  it("annotates scripted select fallback and zero-delta scroll explicitly", () => {
    const d1 = buildActionDelta({
      documentGeneration: "1",
      url: "https://example.com",
      title: "T",
      runtimeState: BASE_STATE,
      summary: summarizeFillForm(2),
      scriptedSelectFallback: true,
    });
    expect(d1.summary).toContain("scripted select fallback");

    const d2 = buildActionDelta({
      documentGeneration: "1",
      url: "https://example.com",
      title: "T",
      runtimeState: BASE_STATE,
      summary: summarizeScroll(0, 0, false),
      zeroDeltaScroll: true,
    });
    expect(d2.summary).toContain("zero-delta scroll: offset unchanged");
  });

  it("enforces the exact 3-state inline snapshot producer contract", () => {
    const snap = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      url: "https://example.com/",
      urlTruncated: false,
      title: "Example",
      titleTruncated: false,
      nodeCount: 1,
      truncated: false,
      content: {
        origin: "https://example.com",
        boundary: "b",
        content: '[@e1] button "Go"',
      },
      refs: [],
    };

    const unrequested = buildActionDelta({
      documentGeneration: "1",
      url: "https://example.com/",
      title: "Example",
      runtimeState: BASE_STATE,
      summary: "ok",
    });
    expect("snapshot" in unrequested).toBe(false);
    expect("snapshotSettled" in unrequested).toBe(false);
    expect("snapshotSkippedReason" in unrequested).toBe(false);

    const captured = buildActionDelta({
      documentGeneration: "1",
      url: "https://example.com/",
      title: "Example",
      runtimeState: BASE_STATE,
      summary: "ok",
      snapshot: snap,
      snapshotSettled: true,
      snapshotSkippedReason: "tab_busy",
    });
    expect(captured.snapshot).toEqual(snap);
    expect(captured.snapshotSettled).toBe(true);
    expect("snapshotSkippedReason" in captured).toBe(false);

    const capturedDefaultSettled = buildActionDelta({
      documentGeneration: "1",
      url: "https://example.com/",
      title: "Example",
      runtimeState: BASE_STATE,
      summary: "ok",
      snapshot: snap,
    });
    expect(capturedDefaultSettled.snapshotSettled).toBe(false);

    const skipped = buildActionDelta({
      documentGeneration: "1",
      url: "https://example.com/",
      title: "Example",
      runtimeState: BASE_STATE,
      summary: "ok",
      snapshotSkippedReason: "dialog_active",
    });
    expect("snapshot" in skipped).toBe(false);
    expect("snapshotSettled" in skipped).toBe(false);
    expect(skipped.snapshotSkippedReason).toBe("dialog_active");
  });

  it("produces secret-free summaries for every action family", () => {
    expect(summarizeClick("left", 1, false)).toBe("Clicked (left)");
    expect(summarizeClick("right", 2, true)).toBe("Clicked (right x2); dialog opened");
    expect(summarizeType(14, { clearFirst: true, submit: true, dialogOpened: false })).toBe(
      "Typed 14 characters; cleared; submitted",
    );
    expect(summarizePressKey("Enter", ["control"], true)).toBe(
      "Pressed control+Enter; dialog opened",
    );
    expect(summarizePressKey(" ", undefined, false)).toBe("Pressed Space");
    expect(summarizeFillForm(3, { submitted: true })).toBe("Filled 3 fields; submitted");
    expect(summarizePointer("drag", { steps: 5 })).toBe("Dragged pointer (5 steps)");
    expect(summarizePointer("hover")).toBe("Hovered pointer");
    expect(summarizeScroll(0, 400, false)).toBe("Scrolled (0, 400)");
  });

  it("M4: redacts URL, title, summary, and dialog fields when redactor is provided", () => {
    const redactor = {
      redactUrl: (u: string) => u.replace(/token=[^&]+/, "token=[redacted]"),
      redactText: (t: string) => t.replace(/secret-\w+/g, "[REDACTED]"),
    };
    const delta = buildActionDelta({
      documentGeneration: "3",
      url: "https://example.com/callback?token=abc123",
      title: "Page secret-title",
      runtimeState: BASE_STATE,
      summary: "Note secret-value",
      dialog: {
        dialogGeneration: "4",
        dialogType: "alert",
        hasBrowserHandler: false,
        message: {
          origin: "https://example.com",
          boundary: "agy-untrusted-bbbbbbbbbbbbbbbb",
          content: "Leak secret-msg",
        },
        url: "https://example.com/d?token=xyz789",
      },
      redactor,
    });

    expect(delta.url).toBe("https://example.com/callback?token=[redacted]");
    expect(delta.title).toBe("Page [REDACTED]");
    expect(delta.summary).toBe("Note [REDACTED]");
    expect(delta.dialog?.url).toBe("https://example.com/d?token=[redacted]");
    expect(delta.dialog?.message.content).toBe("Leak [REDACTED]");
  });
});
