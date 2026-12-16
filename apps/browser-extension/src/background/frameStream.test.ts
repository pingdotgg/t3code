import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { BrowserApi } from "../shared/browserApi.ts";
import type { BridgeFrame, ViewerStateMessage } from "../shared/protocol.ts";
import { FrameStream } from "./frameStream.ts";
import { PolicyGate } from "./policyGate.ts";

const JPEG_DATA_URL = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";

const viewerState = (overrides: Partial<ViewerStateMessage> = {}): ViewerStateMessage => ({
  type: "bridge.viewerState",
  threadId: "thread",
  tabId: "tab",
  activeViewers: 1,
  paused: false,
  maxWidth: 800,
  maxHeight: 600,
  quality: 70,
  ...overrides,
});

const setup = (options: {
  readonly capture?: () => Promise<string>;
  readonly warmup?: () => Promise<void>;
  readonly isPaused?: () => boolean;
  readonly canCaptureTab?: (threadId: string, tabId: string) => Promise<boolean> | boolean;
}) => {
  const captureTab = vi.fn(options.capture ?? (async () => JPEG_DATA_URL));
  const warmup = vi.fn(options.warmup ?? (async () => undefined));
  const frames: BridgeFrame[] = [];
  const api = { tabs: { captureTab, warmup } } as unknown as BrowserApi;
  const stream = new FrameStream({
    api,
    resolveBrowserTab: () => 7,
    isPaused: options.isPaused ?? (() => false),
    sendFrame: (frame) => frames.push(frame),
    ...(options.canCaptureTab === undefined ? {} : { canCaptureTab: options.canCaptureTab }),
    throttleMs: 350,
  });
  return { stream, captureTab, warmup, frames };
};

afterEach(() => {
  vi.useRealTimers();
});

describe("FrameStream", () => {
  it("captures nothing and schedules nothing with zero active viewers", async () => {
    vi.useFakeTimers();
    const { stream, captureTab } = setup({});
    stream.setViewerState(viewerState({ activeViewers: 0, paused: true }));
    stream.requestCapture("thread", "tab");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(captureTab).not.toHaveBeenCalled();
  });

  it("captures nothing while the viewer is paused", async () => {
    vi.useFakeTimers();
    const { stream, captureTab } = setup({});
    stream.setViewerState(viewerState({ paused: true }));
    stream.requestCapture("thread", "tab");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(captureTab).not.toHaveBeenCalled();
  });

  it("captures nothing while the kill switch is on", async () => {
    vi.useFakeTimers();
    let paused = true;
    const { stream, captureTab } = setup({ isPaused: () => paused });
    stream.setViewerState(viewerState());
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(captureTab).not.toHaveBeenCalled();

    paused = false;
    stream.requestCapture("thread", "tab");
    await vi.advanceTimersByTimeAsync(350);
    expect(captureTab).toHaveBeenCalledTimes(1);
  });

  it("throttles event-driven captures and sends the JPEG frame", async () => {
    vi.useFakeTimers();
    const { stream, captureTab, frames } = setup({});
    stream.setViewerState(viewerState());
    stream.requestCapture("thread", "tab");
    stream.requestCapture("thread", "tab");
    expect(captureTab).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(349);
    expect(captureTab).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(captureTab).toHaveBeenCalledTimes(1);
    expect(captureTab).toHaveBeenCalledWith(7, { format: "jpeg", quality: 70 });
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      type: "bridge.frame",
      threadId: "thread",
      tabId: "tab",
      mimeType: "image/jpeg",
      data: "/9j/4AAQSkZJRg==",
      width: 800,
      height: 600,
    });

    // Capture only follows events; there is no interval behind it.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(captureTab).toHaveBeenCalledTimes(1);
  });

  it("warms the tab and retries once when capture fails", async () => {
    vi.useFakeTimers();
    const captureTab = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("tab not ready"))
      .mockResolvedValue(JPEG_DATA_URL);
    const { stream, warmup, frames } = setup({
      capture: captureTab,
    });
    stream.setViewerState(viewerState());
    await vi.advanceTimersByTimeAsync(350);
    expect(warmup).toHaveBeenCalledWith(7);
    expect(captureTab).toHaveBeenCalledTimes(2);
    expect(frames).toHaveLength(1);
  });

  it("stops capturing after the viewer state drops to zero", async () => {
    vi.useFakeTimers();
    const { stream, captureTab } = setup({});
    stream.setViewerState(viewerState());
    stream.setViewerState(viewerState({ activeViewers: 0, paused: true }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(captureTab).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps capturing after a viewer state update lands mid-capture", async () => {
    vi.useFakeTimers();
    let releaseFirst: (() => void) | undefined;
    const captureTab = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            releaseFirst = () => resolve(JPEG_DATA_URL);
          }),
      )
      .mockResolvedValue(JPEG_DATA_URL);
    const { stream, frames } = setup({ capture: captureTab });
    stream.setViewerState(viewerState());
    await vi.advanceTimersByTimeAsync(350);
    expect(captureTab).toHaveBeenCalledTimes(1);

    stream.setViewerState(viewerState({ quality: 50, maxWidth: 1024 }));
    releaseFirst?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(frames).toHaveLength(1);

    stream.requestCapture("thread", "tab");
    await vi.advanceTimersByTimeAsync(350);
    expect(captureTab).toHaveBeenCalledTimes(2);
    expect(captureTab).toHaveBeenLastCalledWith(7, { format: "jpeg", quality: 50 });
    expect(frames).toHaveLength(2);
  });

  it("skips capture and delivery when the tab is no longer allowed to stream", async () => {
    vi.useFakeTimers();
    let allowed = true;
    const { stream, captureTab, frames } = setup({ canCaptureTab: () => allowed });
    stream.setViewerState(viewerState());
    allowed = false;
    await vi.advanceTimersByTimeAsync(350);
    expect(captureTab).not.toHaveBeenCalled();
    expect(frames).toEqual([]);

    allowed = true;
    stream.requestCapture("thread", "tab");
    await vi.advanceTimersByTimeAsync(350);
    expect(captureTab).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(1);
  });

  it("drops a captured frame when permission is revoked before delivery", async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    let allowed = true;
    const captureTab = vi.fn<() => Promise<string>>(
      () =>
        new Promise<string>((resolve) => {
          release = () => resolve(JPEG_DATA_URL);
        }),
    );
    const { stream, frames } = setup({ capture: captureTab, canCaptureTab: () => allowed });
    stream.setViewerState(viewerState());
    await vi.advanceTimersByTimeAsync(350);
    expect(captureTab).toHaveBeenCalledTimes(1);
    allowed = false;
    release?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(frames).toEqual([]);
  });

  it("stops streaming when the container is revoked or the page is blocked", async () => {
    vi.useFakeTimers();
    const policy = new PolicyGate({ authorizedContainerIds: ["work"] });
    let currentUrl = "https://example.com";
    const { stream, captureTab, frames } = setup({
      canCaptureTab: () => policy.isContainerAuthorized("work") && policy.isUrlAllowed(currentUrl),
    });
    stream.setViewerState(viewerState());
    await vi.advanceTimersByTimeAsync(350);
    expect(captureTab).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(1);

    currentUrl = "https://vault.bitwarden.com/login";
    stream.requestCapture("thread", "tab");
    await vi.advanceTimersByTimeAsync(350);
    expect(captureTab).toHaveBeenCalledTimes(1);

    currentUrl = "https://example.com";
    policy.revokeContainer("work");
    stream.requestCapture("thread", "tab");
    await vi.advanceTimersByTimeAsync(350);
    expect(captureTab).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(1);
  });

  it("drops an in-flight capture and schedules nothing after release, stop, or pause", async () => {
    vi.useFakeTimers();
    for (const interrupt of ["release", "stop", "pause"] as const) {
      let releaseCapture: (() => void) | undefined;
      const captureTab = vi.fn<() => Promise<string>>(
        () =>
          new Promise<string>((resolve) => {
            releaseCapture = () => resolve(JPEG_DATA_URL);
          }),
      );
      const { stream, frames } = setup({ capture: captureTab });
      stream.setViewerState(viewerState());
      await vi.advanceTimersByTimeAsync(350);
      expect(captureTab).toHaveBeenCalledTimes(1);
      stream.requestCapture("thread", "tab");
      if (interrupt === "release") stream.release("thread", "tab");
      else if (interrupt === "stop") stream.stop();
      else stream.setViewerState(viewerState({ paused: true }));
      releaseCapture?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(frames).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(captureTab).toHaveBeenCalledTimes(1);
      expect(frames).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("does not re-enter capture while the permission check is pending", async () => {
    vi.useFakeTimers();
    let releaseCheck: ((allowed: boolean) => void) | undefined;
    let pending = true;
    const { stream, captureTab, frames } = setup({
      canCaptureTab: () => {
        if (!pending) return true;
        pending = false;
        return new Promise<boolean>((resolve) => {
          releaseCheck = resolve;
        });
      },
    });
    stream.setViewerState(viewerState());
    await vi.advanceTimersByTimeAsync(350);
    expect(captureTab).not.toHaveBeenCalled();
    stream.requestCapture("thread", "tab");
    await vi.advanceTimersByTimeAsync(350);
    expect(captureTab).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    releaseCheck?.(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(captureTab).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(350);
    expect(captureTab).toHaveBeenCalledTimes(2);
    expect(frames).toHaveLength(2);
  });

  it("skips capture when state changes while the first permission check is pending", async () => {
    vi.useFakeTimers();
    for (const interrupt of ["killSwitch", "viewerPause", "release", "stop"] as const) {
      let paused = false;
      let resolveCheck: ((allowed: boolean) => void) | undefined;
      const canCaptureTab = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            resolveCheck = resolve;
          }),
      );
      const captureTab = vi.fn(async () => JPEG_DATA_URL);
      const { stream, frames } = setup({
        capture: captureTab,
        canCaptureTab,
        isPaused: () => paused,
      });
      stream.setViewerState(viewerState());
      await vi.advanceTimersByTimeAsync(350);
      expect(canCaptureTab).toHaveBeenCalledTimes(1);
      if (interrupt === "killSwitch") paused = true;
      else if (interrupt === "viewerPause") stream.setViewerState(viewerState({ paused: true }));
      else if (interrupt === "release") stream.release("thread", "tab");
      else stream.stop();
      resolveCheck?.(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(captureTab, interrupt).not.toHaveBeenCalled();
      expect(frames, interrupt).toEqual([]);
      expect(vi.getTimerCount(), interrupt).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(captureTab, interrupt).not.toHaveBeenCalled();
      expect(frames, interrupt).toEqual([]);
      expect(vi.getTimerCount(), interrupt).toBe(0);
    }
  });

  it("skips the warmup retry when state changes while the retry permission check is pending", async () => {
    vi.useFakeTimers();
    for (const interrupt of ["killSwitch", "release", "stop"] as const) {
      let paused = false;
      let resolveCheck: ((allowed: boolean) => void) | undefined;
      let checks = 0;
      const canCaptureTab = vi.fn(() => {
        checks += 1;
        if (checks === 1) return true;
        return new Promise<boolean>((resolve) => {
          resolveCheck = resolve;
        });
      });
      const captureTab = vi
        .fn<() => Promise<string>>()
        .mockRejectedValueOnce(new Error("tab not ready"))
        .mockResolvedValue(JPEG_DATA_URL);
      const { stream, frames, warmup } = setup({
        capture: captureTab,
        canCaptureTab,
        isPaused: () => paused,
      });
      stream.setViewerState(viewerState());
      await vi.advanceTimersByTimeAsync(350);
      expect(checks, interrupt).toBe(2);
      expect(warmup, interrupt).toHaveBeenCalledTimes(1);
      if (interrupt === "killSwitch") paused = true;
      else if (interrupt === "release") stream.release("thread", "tab");
      else stream.stop();
      resolveCheck?.(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(captureTab, interrupt).toHaveBeenCalledTimes(1);
      expect(frames, interrupt).toEqual([]);
      expect(vi.getTimerCount(), interrupt).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(captureTab, interrupt).toHaveBeenCalledTimes(1);
      expect(frames, interrupt).toEqual([]);
    }
  });

  it("drops a captured frame when state changes while the delivery permission check is pending", async () => {
    vi.useFakeTimers();
    for (const interrupt of ["killSwitch", "viewerPause", "release", "stop"] as const) {
      let paused = false;
      let resolveCheck: ((allowed: boolean) => void) | undefined;
      let checks = 0;
      const canCaptureTab = vi.fn(() => {
        checks += 1;
        if (checks === 1) return true;
        return new Promise<boolean>((resolve) => {
          resolveCheck = resolve;
        });
      });
      const captureTab = vi.fn(async () => JPEG_DATA_URL);
      const { stream, frames } = setup({
        capture: captureTab,
        canCaptureTab,
        isPaused: () => paused,
      });
      stream.setViewerState(viewerState());
      await vi.advanceTimersByTimeAsync(350);
      expect(captureTab, interrupt).toHaveBeenCalledTimes(1);
      expect(checks, interrupt).toBe(2);
      if (interrupt === "killSwitch") paused = true;
      else if (interrupt === "viewerPause") stream.setViewerState(viewerState({ paused: true }));
      else if (interrupt === "release") stream.release("thread", "tab");
      else stream.stop();
      resolveCheck?.(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(frames, interrupt).toEqual([]);
      expect(vi.getTimerCount(), interrupt).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(frames, interrupt).toEqual([]);
      expect(vi.getTimerCount(), interrupt).toBe(0);
    }
  });
});
