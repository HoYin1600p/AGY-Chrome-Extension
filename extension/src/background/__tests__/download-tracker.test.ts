import { describe, expect, it, vi } from "vitest";
import type { NetworkEntry, UntrustedPageContent } from "../../shared/generated/protocol.js";
import { createDownloadTracker, type DownloadsApiLike } from "../download-tracker.js";
import type { RedactorPort } from "../m4-ports.js";

function makeRedactor(): RedactorPort {
  const mask = (s: string) => s.replace(/secret/g, "[REDACTED]");
  return {
    redactText: vi.fn(mask),
    redactUrl: vi.fn((u: string) => u.replace(/token=[^&]+/g, "token=[REDACTED]")),
    redactHeaders: vi.fn((h) => ({ ...h })),
    redactErrorText: vi.fn(mask),
    redactUntrusted: vi.fn((c: UntrustedPageContent) => ({ ...c, content: mask(c.content) })),
    redactNetworkEntry: vi.fn((e: NetworkEntry) => e),
  };
}

function makeDownloadsApi() {
  const created = new Set<(item: chrome.downloads.DownloadItem) => void>();
  const changed = new Set<(delta: chrome.downloads.DownloadDelta) => void>();
  const api: DownloadsApiLike = {
    onCreated: {
      addListener: (cb) => void created.add(cb),
      removeListener: (cb) => void created.delete(cb),
    },
    onChanged: {
      addListener: (cb) => void changed.add(cb),
      removeListener: (cb) => void changed.delete(cb),
    },
  };
  return {
    api,
    emitCreated: (item: Partial<chrome.downloads.DownloadItem> & { id: number; url: string }) => {
      const full = {
        filename: "",
        referrer: "",
        state: "in_progress",
        bytesReceived: 0,
        totalBytes: 100,
        startTime: new Date().toISOString(),
        ...item,
      } as chrome.downloads.DownloadItem;
      for (const cb of created) cb(full);
    },
    emitChanged: (delta: chrome.downloads.DownloadDelta) => {
      for (const cb of changed) cb(delta);
    },
  };
}

describe("DownloadTracker", () => {
  it("strips directory prefixes to basename, uses suggestedFilename fallback, and caps heuristic attribution at high", async () => {
    const dl = makeDownloadsApi();
    const tracker = createDownloadTracker({
      redactor: makeRedactor(),
      downloadsApi: dl.api,
      ambiguitySettleMs: 10,
    });
    await tracker.ensureInit();

    tracker.onCdpEvent({
      source: { tabId: 5 },
      method: "Page.downloadWillBegin",
      params: {
        guid: "cdp-guid-1",
        url: "https://example.com/report.pdf?token=abc",
        suggestedFilename: "secret-report.pdf",
      },
    });

    dl.emitCreated({
      id: 101,
      url: "https://example.com/report.pdf?token=abc",
      filename: "",
      referrer: "https://example.com/page",
      state: "in_progress",
    });

    let listed = await tracker.list({ tabId: 5 }, {});
    expect(listed.downloads).toHaveLength(1);
    const entry = listed.downloads[0]!;
    // Spike C: NEVER claim "exact" without a shared join key
    expect(entry.attributionConfidence).toBe("high");
    expect(entry.tabId).toBe(5);
    expect(entry.filename.content).toBe("[REDACTED]-report.pdf");
    expect(entry.url).toBe("https://example.com/report.pdf?token=[REDACTED]");

    // Windows directory prefix stripped on onChanged
    dl.emitChanged({
      id: 101,
      filename: { previous: "", current: "C:\\Users\\alice\\Downloads\\final.pdf" },
      state: { previous: "in_progress", current: "complete" },
    });
    listed = await tracker.list({ tabId: 5 }, {});
    expect(listed.downloads[0]?.filename.content).toBe("final.pdf");
    expect(listed.downloads[0]?.state).toBe("complete");

    // Another tab must NOT see tab 5's high-confidence download
    const otherTab = await tracker.list({ tabId: 99 }, {});
    expect(otherTab.downloads).toHaveLength(0);
  });

  it("marks simultaneous identical-URL/no-referrer downloads as ambiguous and unmatched as profile_wide", async () => {
    const dl = makeDownloadsApi();
    const tracker = createDownloadTracker({
      redactor: makeRedactor(),
      downloadsApi: dl.api,
      ambiguitySettleMs: 30,
    });
    await tracker.ensureInit();

    // Unmatched download -> profile_wide
    dl.emitCreated({
      id: 1,
      url: "https://example.com/solo.bin",
      filename: "/home/u/Downloads/solo.bin",
    });
    const solo = await tracker.list({}, {});
    expect(solo.downloads[0]?.attributionConfidence).toBe("profile_wide");
    expect(solo.downloads[0]?.tabId).toBeNull();
    expect(solo.downloads[0]?.filename.content).toBe("solo.bin");

    // Two simultaneous identical-URL/no-referrer downloads -> ambiguous
    tracker.onCdpEvent({
      source: { tabId: 7 },
      method: "Page.downloadWillBegin",
      params: { url: "https://example.com/same.zip", suggestedFilename: "same.zip" },
    });
    const waitPromise = tracker.waitForDownload({
      tabId: 7,
      state: "complete",
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 250,
    });

    dl.emitCreated({
      id: 2,
      url: "https://example.com/same.zip",
      referrer: "",
      state: "complete",
    });
    // Competing download arrives within the settle window!
    setTimeout(() => {
      dl.emitCreated({
        id: 3,
        url: "https://example.com/same.zip",
        referrer: "",
        state: "complete",
      });
    }, 10);

    const waitRes = await waitPromise;
    // Must NOT have returned a premature positive match for tab 7!
    expect(waitRes.satisfied).toBe(false);

    const after = await tracker.list({}, {});
    const d2 = after.downloads.find((d) => d.id === "2");
    const d3 = after.downloads.find((d) => d.id === "3");
    expect(d2?.attributionConfidence).toBe("ambiguous");
    expect(d3?.attributionConfidence).toBe("ambiguous");
  });

  it("matches waitForDownload via subscribe-before-check and honors abort & filenameContains", async () => {
    const dl = makeDownloadsApi();
    const tracker = createDownloadTracker({
      redactor: makeRedactor(),
      downloadsApi: dl.api,
      ambiguitySettleMs: 10,
    });
    await tracker.ensureInit();

    tracker.onCdpEvent({
      source: { tabId: 3 },
      method: "Page.downloadWillBegin",
      params: { url: "https://example.com/invoice.csv", suggestedFilename: "invoice.csv" },
    });

    const p = tracker.waitForDownload({
      tabId: 3,
      state: "complete",
      filenameContains: "INVOICE",
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 2000,
    });
    setTimeout(() => {
      dl.emitCreated({
        id: 50,
        url: "https://example.com/invoice.csv",
        filename: "/tmp/invoice.csv",
        state: "complete",
      });
    }, 5);

    const res = await p;
    expect(res.satisfied).toBe(true);
    expect(res.matchedValue?.content).toBe("invoice.csv");

    // Abort rejects with CANCELLED
    const ac = new AbortController();
    const cancelledP = tracker.waitForDownload({
      tabId: 3,
      state: "complete",
      filenameContains: "never",
      signal: ac.signal,
      deadlineAtMs: Date.now() + 5000,
    });
    ac.abort();
    await expect(cancelledP).rejects.toMatchObject({
      protocolError: { code: "CANCELLED", outcome: "not_started" },
    });
  });

  it("reports real bytesReceived and totalBytes for completed downloads", async () => {
    const dl = makeDownloadsApi();
    const tracker = createDownloadTracker({
      redactor: makeRedactor(),
      downloadsApi: dl.api,
      ambiguitySettleMs: 10,
    });
    await tracker.ensureInit();

    // Case 1: totalBytes unknown at onCreated, fileSize arrives on completion delta
    dl.emitCreated({
      id: 201,
      url: "https://example.com/archive.zip",
      filename: "/tmp/archive.zip",
      state: "in_progress",
      bytesReceived: 0,
      totalBytes: -1,
    });
    dl.emitChanged({
      id: 201,
      state: { previous: "in_progress", current: "complete" },
      fileSize: { previous: -1, current: 5000 },
    });

    // Case 2: onCreated fires already complete with bytesReceived=0 and fileSize=4096
    dl.emitCreated({
      id: 202,
      url: "https://example.com/doc.pdf",
      filename: "/tmp/doc.pdf",
      state: "complete",
      bytesReceived: 0,
      totalBytes: -1,
      fileSize: 4096,
    });

    // Case 3: totalBytes set via delta before state transitions to complete
    dl.emitCreated({
      id: 203,
      url: "https://example.com/data.json",
      filename: "/tmp/data.json",
      state: "in_progress",
      bytesReceived: 0,
      totalBytes: -1,
    });
    dl.emitChanged({
      id: 203,
      totalBytes: { previous: -1, current: 1234 },
    });
    dl.emitChanged({
      id: 203,
      state: { previous: "in_progress", current: "complete" },
    });

    const listed = await tracker.list({}, {});
    const d201 = listed.downloads.find((d) => d.id === "201");
    const d202 = listed.downloads.find((d) => d.id === "202");
    const d203 = listed.downloads.find((d) => d.id === "203");

    expect(d201?.bytesReceived).toBe(5000);
    expect(d201?.totalBytes).toBe(5000);
    expect(d202?.bytesReceived).toBe(4096);
    expect(d202?.totalBytes).toBe(4096);
    expect(d203?.bytesReceived).toBe(1234);
    expect(d203?.totalBytes).toBe(1234);
  });

  it("registers zero listeners when autoRegisterListeners is false", async () => {
    const onCreatedAdd = vi.fn();
    const onChangedAdd = vi.fn();
    const api: DownloadsApiLike = {
      onCreated: { addListener: onCreatedAdd, removeListener: vi.fn() },
      onChanged: { addListener: onChangedAdd, removeListener: vi.fn() },
    };

    const tracker = createDownloadTracker({
      redactor: makeRedactor(),
      downloadsApi: api,
      autoRegisterListeners: false,
    });
    await tracker.ensureInit();

    expect(onCreatedAdd).not.toHaveBeenCalled();
    expect(onChangedAdd).not.toHaveBeenCalled();
  });

  it("M4-R3: reconciles nonzero partial bytesReceived to authoritative fileSize on completion", async () => {
    const dl = makeDownloadsApi();
    const tracker = createDownloadTracker({
      redactor: makeRedactor(),
      downloadsApi: dl.api,
      ambiguitySettleMs: 10,
    });
    await tracker.ensureInit();

    // Case 1: onCreated reports partial bytesReceived=512, completion delta reports authoritative fileSize=2048.
    dl.emitCreated({
      id: 301,
      url: "https://example.com/part.bin",
      filename: "/tmp/part.bin",
      state: "in_progress",
      bytesReceived: 512,
      totalBytes: 2048,
    });
    dl.emitChanged({
      id: 301,
      state: { previous: "in_progress", current: "complete" },
      fileSize: { previous: -1, current: 2048 },
    });

    // Case 2: onCreated fires already complete with partial bytesReceived=100 and fileSize=1500.
    dl.emitCreated({
      id: 302,
      url: "https://example.com/part2.bin",
      filename: "/tmp/part2.bin",
      state: "complete",
      bytesReceived: 100,
      totalBytes: -1,
      fileSize: 1500,
    });

    // Case 3: state completes without fileSize delta; reconciles against known totalBytes=3072.
    dl.emitCreated({
      id: 303,
      url: "https://example.com/part3.bin",
      filename: "/tmp/part3.bin",
      state: "in_progress",
      bytesReceived: 1024,
      totalBytes: 3072,
    });
    dl.emitChanged({
      id: 303,
      state: { previous: "in_progress", current: "complete" },
    });

    const listed = await tracker.list({}, {});
    expect(listed.downloads.find((d) => d.id === "301")?.bytesReceived).toBe(2048);
    expect(listed.downloads.find((d) => d.id === "302")?.bytesReceived).toBe(1500);
    expect(listed.downloads.find((d) => d.id === "303")?.bytesReceived).toBe(3072);
  });

  it("M4-R4: reconciles completion fileSize=0 against positive totalBytes while preserving genuine 0-byte downloads", async () => {
    const dl = makeDownloadsApi();
    const tracker = createDownloadTracker({
      redactor: makeRedactor(),
      downloadsApi: dl.api,
      ambiguitySettleMs: 10,
    });
    await tracker.ensureInit();

    // Positive known totalBytes/bytesReceived + completion delta with fileSize=0 -> reconciles to 2048.
    dl.emitCreated({
      id: 401,
      url: "https://example.com/nonzero.bin",
      filename: "/tmp/nonzero.bin",
      state: "in_progress",
      bytesReceived: 512,
      totalBytes: 2048,
    });
    dl.emitChanged({
      id: 401,
      state: { previous: "in_progress", current: "complete" },
      fileSize: { previous: -1, current: 0 },
    });

    // Genuine 0-byte download stays 0.
    dl.emitCreated({
      id: 402,
      url: "https://example.com/empty.bin",
      filename: "/tmp/empty.bin",
      state: "in_progress",
      bytesReceived: 0,
      totalBytes: 0,
    });
    dl.emitChanged({
      id: 402,
      state: { previous: "in_progress", current: "complete" },
      fileSize: { previous: -1, current: 0 },
    });

    const listed = await tracker.list({}, {});
    expect(listed.downloads.find((d) => d.id === "401")?.bytesReceived).toBe(2048);
    expect(listed.downloads.find((d) => d.id === "402")?.bytesReceived).toBe(0);
  });
});
