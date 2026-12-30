import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdleDetachController } from "../idle-detach-controller.js";

describe("IdleDetachController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("detaches programmatically after idleMs when attached and idle", async () => {
    let attached = true;
    const detachTab = vi.fn(async () => {
      attached = false;
      return true;
    });
    const onDetached = vi.fn();
    const ctrl = createIdleDetachController({
      idleMs: 1_000,
      isAttached: () => attached,
      getAttachmentGeneration: () => (attached ? "7" : undefined),
      isBusy: () => false,
      hasActiveTelemetryCapture: () => false,
      detachTab,
      onDetached,
    });

    ctrl.markBusy(10);
    ctrl.markIdle(10);

    await vi.advanceTimersByTimeAsync(999);
    expect(detachTab).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(detachTab).toHaveBeenCalledTimes(1);
    expect(detachTab).toHaveBeenCalledWith(10, "idle_auto_detach", "7");
    expect(onDetached).toHaveBeenCalledWith(10);
  });

  it("resets timer on overlapping markBusy/markIdle calls", async () => {
    const detachTab = vi.fn(async () => true);
    const ctrl = createIdleDetachController({
      idleMs: 1_000,
      isAttached: () => true,
      getAttachmentGeneration: () => "3",
      isBusy: () => false,
      hasActiveTelemetryCapture: () => false,
      detachTab,
    });

    ctrl.markBusy(1);
    ctrl.markBusy(1);
    ctrl.markIdle(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(detachTab).not.toHaveBeenCalled();

    ctrl.markIdle(1);
    await vi.advanceTimersByTimeAsync(500);
    ctrl.markBusy(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(detachTab).not.toHaveBeenCalled();

    ctrl.markIdle(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(detachTab).toHaveBeenCalledTimes(1);
  });

  it("skips automatic detach when busy or telemetry capture is active", async () => {
    const detachBusy = vi.fn(async () => true);
    const busyCtrl = createIdleDetachController({
      idleMs: 500,
      isAttached: () => true,
      getAttachmentGeneration: () => "1",
      isBusy: () => true,
      hasActiveTelemetryCapture: () => false,
      detachTab: detachBusy,
    });
    busyCtrl.markBusy(2);
    busyCtrl.markIdle(2);
    await vi.advanceTimersByTimeAsync(600);
    expect(detachBusy).not.toHaveBeenCalled();

    const detachTel = vi.fn(async () => true);
    const telCtrl = createIdleDetachController({
      idleMs: 500,
      isAttached: () => true,
      getAttachmentGeneration: () => "1",
      isBusy: () => false,
      hasActiveTelemetryCapture: () => true,
      detachTab: detachTel,
    });
    telCtrl.markBusy(3);
    telCtrl.markIdle(3);
    await vi.advanceTimersByTimeAsync(600);
    expect(detachTel).not.toHaveBeenCalled();
  });

  it("cancels pending timer on clear(tabId)", async () => {
    const detachTab = vi.fn(async () => true);
    const ctrl = createIdleDetachController({
      idleMs: 500,
      isAttached: () => true,
      getAttachmentGeneration: () => "1",
      isBusy: () => false,
      hasActiveTelemetryCapture: () => false,
      detachTab,
    });
    ctrl.markBusy(4);
    ctrl.markIdle(4);
    ctrl.clear(4);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(detachTab).not.toHaveBeenCalled();
  });

  it("detachNow detaches immediately even with telemetry enabled, and rejects when busy", async () => {
    let busy = true;
    let attached = true;
    const detachTab = vi.fn(async () => {
      attached = false;
      return true;
    });
    const onDetached = vi.fn();
    const ctrl = createIdleDetachController({
      idleMs: 60_000,
      isAttached: () => attached,
      getAttachmentGeneration: () => (attached ? "9" : undefined),
      isBusy: () => busy,
      hasActiveTelemetryCapture: () => true,
      detachTab,
      onDetached,
    });

    const busyRes = await ctrl.detachNow(5);
    expect(busyRes.ok).toBe(false);
    expect(detachTab).not.toHaveBeenCalled();

    busy = false;
    const okRes = await ctrl.detachNow(5);
    expect(okRes).toEqual({ ok: true, detached: true });
    expect(detachTab).toHaveBeenCalledWith(5, "ui_hide_banner", "9");
    expect(onDetached).toHaveBeenCalledWith(5);

    const noopRes = await ctrl.detachNow(5);
    expect(noopRes).toEqual({ ok: true, detached: false });
  });

  it("re-arms the idle timer when busy at first firing and detaches once idle", async () => {
    let busy = true;
    let attached = true;
    const detachTab = vi.fn(async () => {
      attached = false;
      return true;
    });
    const ctrl = createIdleDetachController({
      idleMs: 500,
      isAttached: () => attached,
      getAttachmentGeneration: () => (attached ? "4" : undefined),
      isBusy: () => busy,
      hasActiveTelemetryCapture: () => false,
      detachTab,
    });

    ctrl.markBusy(11);
    ctrl.markIdle(11);

    await vi.advanceTimersByTimeAsync(500);
    expect(detachTab).not.toHaveBeenCalled();

    busy = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(detachTab).toHaveBeenCalledTimes(1);
    expect(detachTab).toHaveBeenCalledWith(11, "idle_auto_detach", "4");
  });
});
