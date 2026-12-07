import { describe, expect, it, vi } from "vite-plus/test";

import { captureGuestPage, captureNativePage, hasPendingGuestCapture } from "./GuestCapture.ts";

const nativePage = () =>
  ({
    capturePage: async () => ({
      toPNG: () => Buffer.from("native png"),
      toJPEG: (quality: number) => Buffer.from(`native jpeg ${quality}`),
    }),
  }) as unknown as Electron.WebContents;

const unavailableDebugger = {
  sendCommand: async (method: string) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
    if (method === "Runtime.evaluate") return { result: { value: true } };
    throw new Error("CDP capture is blocked");
  },
} as unknown as Electron.Debugger;

describe("captureGuestPage", () => {
  it("returns a viewport frame when CDP capture is unavailable", async () => {
    let painted = "previous frame";
    const page = {
      capturePage: async () => {
        const pixels = painted;
        return { toPNG: () => Buffer.from(pixels) };
      },
    } as unknown as Electron.WebContents;
    const debuggee = {
      sendCommand: async (method: string) => {
        if (method === "Runtime.evaluate") painted = "current frame";
        return unavailableDebugger.sendCommand(method);
      },
    } as unknown as Electron.Debugger;
    const result = await captureGuestPage(page, debuggee, {});
    expect(result).toEqual({ data: Buffer.from("current frame").toString("base64") });
  });

  it.each(["resolve", "reject"] as const)(
    "blocks screenshots until an earlier nudge settles (%s)",
    async (settlement) => {
      const page = nativePage();
      const pending = Promise.withResolvers<Electron.NativeImage>();
      const original = page.capturePage;
      page.capturePage = vi.fn(() => pending.promise);
      const nudge = captureNativePage(page, false);
      const screenshot = captureGuestPage(page, unavailableDebugger, {});
      const result = expect(screenshot).resolves.toBeDefined();
      expect(page.capturePage).toHaveBeenCalledTimes(1);
      page.capturePage = original;
      if (settlement === "resolve") pending.resolve(await original());
      else pending.reject(new Error("nudge failed"));
      await nudge.catch(() => {});
      await result;
    },
  );

  it("allows a native nudge to complete a CDP-only screenshot", async () => {
    const page = nativePage();
    const captured = Promise.withResolvers<unknown>();
    const sent = Promise.withResolvers<void>();
    const params = { clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } };
    const debuggee = {
      sendCommand: () => {
        sent.resolve();
        return captured.promise;
      },
    } as unknown as Electron.Debugger;
    const screenshot = captureGuestPage(page, debuggee, params);
    await sent.promise;
    try {
      expect(hasPendingGuestCapture(page)).toBe(false);
      await captureNativePage(page, false);
    } finally {
      captured.resolve({ data: "cdp pixels" });
    }
    await expect(screenshot).resolves.toEqual({ data: "cdp pixels" });
  });

  it("bounds waiting for a stuck nudge without allowing overlapping native copies", async () => {
    vi.useFakeTimers();
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    const page = nativePage();
    const pending = Promise.withResolvers<Electron.NativeImage>();
    const original = page.capturePage;
    page.capturePage = vi.fn(() => pending.promise);
    const nudge = captureNativePage(page, false);
    const failed = expect(captureGuestPage(page, unavailableDebugger, {})).rejects.toThrow(
      "native paint nudge timed out",
    );
    await vi.advanceTimersByTimeAsync(2500);
    await failed;
    expect(hasPendingGuestCapture(page)).toBe(true);
    expect(page.capturePage).toHaveBeenCalledTimes(1);
    expect(() => captureNativePage(page, false)).toThrow("native capture is still in progress");
    page.capturePage = original;
    pending.resolve(await original());
    await nudge;
    await expect(captureGuestPage(page, unavailableDebugger, {})).resolves.toBeDefined();
  });

  it("retains admission between warmup settlement and paint confirmation", async () => {
    const page = nativePage();
    const paint = Promise.withResolvers<unknown>();
    const evaluating = Promise.withResolvers<void>();
    const debuggee = {
      sendCommand: (method: string) => {
        if (method === "Runtime.evaluate") {
          evaluating.resolve();
          return paint.promise;
        }
        return unavailableDebugger.sendCommand(method);
      },
    } as unknown as Electron.Debugger;
    const screenshot = captureGuestPage(page, debuggee, {});
    try {
      await evaluating.promise;
      expect(hasPendingGuestCapture(page)).toBe(true);
      expect(() => captureNativePage(page, false)).toThrow("native capture is still in progress");
    } finally {
      paint.resolve({ result: { value: true } });
      await expect(screenshot).resolves.toBeDefined();
    }
    expect(hasPendingGuestCapture(page)).toBe(false);
  });

  it("retains JPEG quality for remote viewer still frames", async () => {
    const result = await captureGuestPage(nativePage(), unavailableDebugger, {
      format: "jpeg",
      quality: 65,
    });
    expect(result).toEqual({ data: Buffer.from("native jpeg 65").toString("base64") });
  });

  it.each([false, undefined])("refuses unconfirmed paint (%s)", async (value) => {
    const debuggee = {
      sendCommand: async (method: string) =>
        method === "Runtime.evaluate"
          ? { result: { value } }
          : unavailableDebugger.sendCommand(method),
    } as unknown as Electron.Debugger;
    await expect(captureGuestPage(nativePage(), debuggee, {})).rejects.toThrow(
      "paint boundary was not confirmed",
    );
  });

  it("bounds a suspended renderer without returning stale pixels", async () => {
    vi.useFakeTimers();
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    const debuggee = {
      sendCommand: () => new Promise(() => {}),
    } as unknown as Electron.Debugger;
    const result = expect(captureGuestPage(nativePage(), debuggee, {})).rejects.toThrow(
      "paint boundary timed out",
    );
    await vi.advanceTimersByTimeAsync(2500);
    await result;
  });

  it.each([
    { settlement: "resolve", failure: "timeout" },
    { settlement: "reject", failure: "timeout" },
    { settlement: "resolve", failure: "paint" },
    { settlement: "reject", failure: "paint" },
  ] as const)(
    "blocks native work after $failure until the warmup can $settlement",
    async ({ settlement, failure }) => {
      vi.useFakeTimers();
      using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
      const stalled = Promise.withResolvers<Electron.NativeImage>();
      let captures = 0;
      const image = {
        toPNG: () => Buffer.from("fresh pixels"),
      } as Electron.NativeImage;
      const page = {
        capturePage: () => {
          captures += 1;
          return captures === 1 ? stalled.promise : Promise.resolve(image);
        },
      } as unknown as Electron.WebContents;
      const debuggee = {
        sendCommand: async (method: string) =>
          method === "Runtime.evaluate" && failure === "paint"
            ? { result: { value: false } }
            : unavailableDebugger.sendCommand(method),
      } as unknown as Electron.Debugger;
      const first = expect(captureGuestPage(page, debuggee, {})).rejects.toThrow(
        failure === "timeout" ? "paint boundary timed out" : "paint boundary was not confirmed",
      );
      if (failure === "timeout") await vi.advanceTimersByTimeAsync(2500);
      await first;

      await expect(captureGuestPage(page, unavailableDebugger, {})).rejects.toThrow(
        "native capture is still in progress",
      );
      await expect(captureGuestPage(page, unavailableDebugger, { format: "webp" })).rejects.toThrow(
        "native capture is still in progress",
      );
      expect(captures).toBe(1);
      // A stalled guest must not block another guest.
      await expect(captureGuestPage(nativePage(), unavailableDebugger, {})).resolves.toBeDefined();

      if (settlement === "resolve") stalled.resolve(image);
      else stalled.reject(new Error("Renderer exited"));
      await stalled.promise.catch(() => undefined);
      await expect(captureGuestPage(page, unavailableDebugger, {})).resolves.toEqual({
        data: Buffer.from("fresh pixels").toString("base64"),
      });
    },
  );

  it("preserves CDP capture options that native viewport capture cannot represent", async () => {
    const params = { format: "png", clip: { x: 10, y: 20, width: 30, height: 40, scale: 2 } };
    const debuggee = {
      sendCommand: async (method: string, received: unknown) => ({ method, received }),
    } as unknown as Electron.Debugger;
    expect(await captureGuestPage(nativePage(), debuggee, params)).toEqual({
      method: "Page.captureScreenshot",
      received: params,
    });
  });
});
