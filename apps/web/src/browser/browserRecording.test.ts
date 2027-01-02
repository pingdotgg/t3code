import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DESKTOP_PREVIEW_RECORDING_CAPTURE_TRIGGER,
  type DesktopPreviewBridge,
} from "@t3tools/contracts/ipc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const {
  appendFile,
  captureScreenshot,
  clientSettings,
  createFile,
  createRecordingCompositor,
  discardFile,
  events,
  finishFile,
  getDisplayMedia,
  registrySet,
  requestDisplayMediaCapture,
  startScreencast,
  stopScreencast,
} = vi.hoisted(() => {
  const events: string[] = [];
  return {
    appendFile: vi.fn<DesktopPreviewBridge["recording"]["appendFile"]>(),
    captureScreenshot: vi.fn<DesktopPreviewBridge["captureScreenshot"]>(),
    clientSettings: { browserRecordingFrameRate: 30 as 30 | 60 },
    createRecordingCompositor: vi.fn((stream: MediaStream) => ({
      stream,
      ready: Promise.resolve(),
      dispose: vi.fn(),
    })),
    createFile: vi.fn(async (_tabId: string, _mimeType: string) => "recording-test"),
    discardFile: vi.fn(async (_id: string) => undefined),
    events,
    finishFile: vi.fn(async (id: string) => ({
      id,
      tabId: "tab",
      path: "/tmp/recording-test.webm",
      mimeType: "video/webm" as const,
      sizeBytes: 0,
      createdAt: "2026-06-26T00:00:00.000Z",
    })),
    getDisplayMedia: vi.fn(),
    requestDisplayMediaCapture: vi.fn((_tabId: string) => undefined),
    registrySet: vi.fn((_atom: unknown, value: { readonly tabIds: ReadonlySet<string> }) => {
      events.push(
        value.tabIds.size === 0 ? "clear" : `publish:${Array.from(value.tabIds).join(",")}`,
      );
    }),
    startScreencast: vi.fn<DesktopPreviewBridge["recording"]["startScreencast"]>(async (_tabId) => {
      events.push("start-screencast");
    }),
    stopScreencast: vi.fn(async () => undefined),
  };
});

vi.mock(import("~/components/preview/previewBridge"), async (original) => {
  vi.stubGlobal("window", {
    desktopBridge: {
      preview: {
        captureScreenshot,
        recording: {
          appendFile,
          createFile,
          discardFile,
          finishFile,
          onFrame: vi.fn(),
          startScreencast: async (tabId: string) => {
            const result = await startScreencast(tabId);
            if (result === undefined) requestDisplayMediaCapture(tabId);
            return result;
          },
          stopScreencast,
        },
      },
    },
  });
  try {
    return await original();
  } finally {
    vi.unstubAllGlobals();
  }
});

vi.mock("./recordingCompositor", () => ({
  createRecordingCompositor,
}));

vi.mock("~/rpc/atomRegistry", () => ({
  appAtomRegistry: { set: registrySet },
}));

vi.mock("~/hooks/useSettings", () => ({
  ensureClientSettingsHydrated: vi.fn(async () => undefined),
  getClientSettings: () => clientSettings,
}));

import {
  isBrowserRecordingStartCancelledError,
  readActiveBrowserRecordingTabIds,
  startBrowserRecording,
  stopBrowserRecording,
} from "./browserRecording";
import { useBrowserSurfaceStore } from "./browserSurfaceStore";

class FakeMediaRecorder {
  static readonly instances: FakeMediaRecorder[] = [];
  static supportedTypes = new Set(["video/webm;codecs=vp9"]);
  static outputMimeType: string | undefined;
  static stopError: unknown;
  static isTypeSupported(type: string): boolean {
    return this.supportedTypes.has(type);
  }

  state: RecordingState = "inactive";
  readonly mimeType: string;
  readonly stream: MediaStream;
  readonly options: MediaRecorderOptions | undefined;
  private readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

  constructor(stream: MediaStream, options?: MediaRecorderOptions) {
    this.stream = stream;
    this.options = options;
    this.mimeType =
      FakeMediaRecorder.outputMimeType ?? options?.mimeType ?? "video/browser-default";
    FakeMediaRecorder.instances.push(this);
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  start(): void {
    this.state = "recording";
  }

  emit(data: Blob): void {
    for (const listener of this.listeners.get("dataavailable") ?? []) {
      const event = Object.assign(new Event("dataavailable"), { data });
      if (typeof listener === "function") listener(event);
      else listener.handleEvent(event);
    }
  }

  stop(): void {
    if (FakeMediaRecorder.stopError !== undefined) throw FakeMediaRecorder.stopError;
    this.state = "inactive";
    for (const listener of this.listeners.get("stop") ?? []) {
      if (typeof listener === "function") listener(new Event("stop"));
      else listener.handleEvent(new Event("stop"));
    }
  }
}

describe("browser recording", () => {
  let animationFrameCount = 0;

  beforeEach(() => {
    events.length = 0;
    vi.clearAllMocks();
    appendFile.mockReset().mockResolvedValue(undefined);
    FakeMediaRecorder.instances.length = 0;
    FakeMediaRecorder.supportedTypes = new Set(["video/webm;codecs=vp9"]);
    FakeMediaRecorder.outputMimeType = undefined;
    FakeMediaRecorder.stopError = undefined;
    clientSettings.browserRecordingFrameRate = 30;
    createRecordingCompositor.mockImplementation((stream: MediaStream) => ({
      stream,
      ready: Promise.resolve(),
      dispose: vi.fn(),
    }));
    animationFrameCount = 0;
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      animationFrameCount += 1;
      callback(animationFrameCount);
      return animationFrameCount;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder as unknown as typeof MediaRecorder);
    getDisplayMedia.mockResolvedValue({
      getVideoTracks: () => [],
      getTracks: () => [{ stop: vi.fn() }],
    });
    requestDisplayMediaCapture.mockImplementation((tabId: string) => {
      const trigger = Reflect.get(globalThis, DESKTOP_PREVIEW_RECORDING_CAPTURE_TRIGGER);
      if (typeof trigger !== "function" || trigger(tabId) !== true) {
        throw new Error(`No pending display-media capture for ${tabId}.`);
      }
    });
    vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia } });
    useBrowserSurfaceStore.setState({ activityByTabId: {}, byTabId: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("records separate tabs concurrently", async () => {
    const firstThreadRef = {
      environmentId: EnvironmentId.make("environment-recording"),
      threadId: ThreadId.make("thread-recording-first"),
    };
    const secondThreadRef = {
      environmentId: EnvironmentId.make("environment-recording"),
      threadId: ThreadId.make("thread-recording-second"),
    };
    await Promise.all([
      startBrowserRecording("recording-tab", firstThreadRef),
      startBrowserRecording("recording-tab-2", secondThreadRef),
    ]);

    expect(startScreencast).toHaveBeenCalledTimes(2);
    expect(events).toContain("publish:recording-tab,recording-tab-2");
    expect(readActiveBrowserRecordingTabIds()).toEqual(
      new Set(["recording-tab", "recording-tab-2"]),
    );
    expect(readActiveBrowserRecordingTabIds(firstThreadRef)).toEqual(new Set(["recording-tab"]));
    expect(readActiveBrowserRecordingTabIds(secondThreadRef)).toEqual(new Set(["recording-tab-2"]));

    await stopBrowserRecording("recording-tab");
    expect(readActiveBrowserRecordingTabIds()).toEqual(new Set(["recording-tab-2"]));
    await stopBrowserRecording("recording-tab-2");
    expect(readActiveBrowserRecordingTabIds()).toEqual(new Set());
    expect(finishFile).toHaveBeenCalledTimes(2);
  });

  it("cancels a recording stopped before display capture starts", async () => {
    const starting = startBrowserRecording("early-stop-tab");
    const stopping = stopBrowserRecording("early-stop-tab");

    await expect(stopping).resolves.toBeNull();
    await expect(starting).rejects.toThrow();
    expect(startScreencast).not.toHaveBeenCalled();
    expect(getDisplayMedia).not.toHaveBeenCalled();
    expect(finishFile).not.toHaveBeenCalled();
    expect(readActiveBrowserRecordingTabIds()).toEqual(new Set());
  });

  it("stops a display stream that arrives after startup cancellation", async () => {
    const lateCapture = Promise.withResolvers<MediaStream>();
    const trackStop = vi.fn();
    getDisplayMedia.mockReturnValueOnce(lateCapture.promise);

    const starting = startBrowserRecording("late-capture-tab");
    const startingRejected = starting.then(
      () => false,
      () => true,
    );
    await vi.waitFor(() => expect(startScreencast).toHaveBeenCalledOnce());
    const stopping = stopBrowserRecording("late-capture-tab");
    let stopSettled = false;
    void stopping.then(() => {
      stopSettled = true;
    });
    await vi.waitFor(() => expect(stopSettled).toBe(true), { timeout: 100 });
    await expect(stopping).resolves.toBeNull();
    await expect(startingRejected).resolves.toBe(true);
    lateCapture.resolve({
      getVideoTracks: () => [],
      getTracks: () => [{ stop: trackStop }],
    } as unknown as MediaStream);

    await vi.waitFor(() => expect(trackStop).toHaveBeenCalledOnce());
    expect(stopScreencast).toHaveBeenCalledOnce();
    expect(finishFile).not.toHaveBeenCalled();
  });

  it("waits for an in-flight grant before stopping exactly once", async () => {
    const startGrant = Promise.withResolvers<void>();
    startScreencast.mockImplementationOnce(async () => {
      events.push("start-screencast");
      await startGrant.promise;
    });

    const starting = startBrowserRecording("in-flight-grant-tab");
    const startingError = starting.then(
      () => null,
      (error) => error,
    );
    await vi.waitFor(() => expect(startScreencast).toHaveBeenCalledOnce());

    const stopping = stopBrowserRecording("in-flight-grant-tab");
    let stopSettled = false;
    void stopping.then(() => {
      stopSettled = true;
    });
    await Promise.resolve();
    expect(stopSettled).toBe(false);
    expect(stopScreencast).not.toHaveBeenCalled();

    startGrant.resolve();
    expect(isBrowserRecordingStartCancelledError(await startingError)).toBe(true);
    await expect(stopping).resolves.toBeNull();
    expect(stopScreencast).toHaveBeenCalledOnce();
    expect(readActiveBrowserRecordingTabIds()).toEqual(new Set());
  });

  it("cleans up a failed capture so the next recording can start", async () => {
    getDisplayMedia.mockRejectedValueOnce(new Error("capture failed"));

    await expect(startBrowserRecording("failed-capture-tab")).rejects.toMatchObject({
      operation: "capture-media-stream",
    });
    expect(readActiveBrowserRecordingTabIds()).toEqual(new Set());
    expect(stopScreencast).toHaveBeenCalledOnce();

    await expect(startBrowserRecording("failed-capture-tab")).resolves.toEqual(expect.any(String));
    await expect(stopBrowserRecording("failed-capture-tab")).resolves.not.toBeNull();
    expect(startScreencast).toHaveBeenCalledTimes(2);
  });

  it("allows a later recording after cancelling a grant", async () => {
    const startGrant = Promise.withResolvers<void>();
    startScreencast.mockImplementationOnce(async () => {
      events.push("start-screencast");
      await startGrant.promise;
    });

    const starting = startBrowserRecording("later-recording-tab");
    const startingError = starting.then(
      () => null,
      (error) => error,
    );
    await vi.waitFor(() => expect(startScreencast).toHaveBeenCalledOnce());
    const stopping = stopBrowserRecording("later-recording-tab");
    startGrant.resolve();
    expect(isBrowserRecordingStartCancelledError(await startingError)).toBe(true);
    await expect(stopping).resolves.toBeNull();

    await expect(startBrowserRecording("later-recording-tab")).resolves.toEqual(expect.any(String));
    await expect(stopBrowserRecording("later-recording-tab")).resolves.not.toBeNull();
    expect(finishFile).toHaveBeenCalledOnce();
  });

  it("cancels a queued tab without waiting for the active grant", async () => {
    const startGrant = Promise.withResolvers<void>();
    startScreencast.mockImplementationOnce(async () => {
      events.push("start-screencast");
      await startGrant.promise;
    });

    const firstStarting = startBrowserRecording("grant-holder-tab");
    await vi.waitFor(() => expect(startScreencast).toHaveBeenCalledOnce());

    const queuedStarting = startBrowserRecording("queued-stop-tab");
    await vi.waitFor(() =>
      expect(readActiveBrowserRecordingTabIds()).toEqual(
        new Set(["grant-holder-tab", "queued-stop-tab"]),
      ),
    );
    await Promise.resolve();
    const stopping = stopBrowserRecording("queued-stop-tab");
    await expect(stopping).resolves.toBeNull();
    expect(startScreencast).toHaveBeenCalledOnce();
    expect(readActiveBrowserRecordingTabIds()).toEqual(new Set(["grant-holder-tab"]));

    let queuedStartSettled = false;
    void queuedStarting.then(
      () => {
        queuedStartSettled = true;
      },
      () => {
        queuedStartSettled = true;
      },
    );
    await vi.waitFor(() => expect(queuedStartSettled).toBe(true), { timeout: 100 });
    expect(startScreencast).toHaveBeenCalledOnce();

    startGrant.resolve();
    await expect(firstStarting).resolves.toEqual(expect.any(String));
    await expect(queuedStarting).rejects.toSatisfy(isBrowserRecordingStartCancelledError);
    expect(startScreencast).toHaveBeenCalledOnce();
    await expect(stopBrowserRecording("grant-holder-tab")).resolves.not.toBeNull();
  });

  it.each(["delayed", "stalled"] as const)(
    "releases the tab after Stop during %s compositor setup",
    async (setup) => {
      const ready = Promise.withResolvers<void>();
      const dispose = vi.fn();
      const trackStop = vi.fn();
      const track = { stop: trackStop };
      const stream = {
        getVideoTracks: () => [],
        getTracks: () => [track],
      } as unknown as MediaStream;
      getDisplayMedia.mockResolvedValueOnce(stream);
      createRecordingCompositor.mockReturnValueOnce({ stream, ready: ready.promise, dispose });

      const tabId = "compositor-stop-tab";
      const starting = startBrowserRecording(tabId);
      await vi.waitFor(() => expect(createRecordingCompositor).toHaveBeenCalledOnce());
      vi.useFakeTimers();
      const cancelled = expect(starting).rejects.toSatisfy(isBrowserRecordingStartCancelledError);
      const stopping = stopBrowserRecording(tabId);
      await vi.advanceTimersByTimeAsync(0);
      expect(stopScreencast).not.toHaveBeenCalled();
      expect(trackStop).not.toHaveBeenCalled();
      expect(dispose).not.toHaveBeenCalled();

      if (setup === "delayed") ready.resolve();
      else await vi.advanceTimersByTimeAsync(5_000);
      await cancelled;
      await expect(stopping).resolves.toBeNull();
      expect(stopScreencast).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
      expect(trackStop).toHaveBeenCalledOnce();
      expect(readActiveBrowserRecordingTabIds()).toEqual(new Set());
      expect(finishFile).not.toHaveBeenCalled();

      vi.useRealTimers();
      await startBrowserRecording(tabId);
      ready.resolve();
      await expect(stopBrowserRecording(tabId)).resolves.not.toBeNull();
      expect(dispose).toHaveBeenCalledOnce();
      expect(finishFile).toHaveBeenCalledOnce();
    },
  );

  it("writes the video in order while it records, in small messages", async () => {
    const video = new Uint8Array(9 * 1024 * 1024 + 20).map((_, index) => index % 251);
    await startBrowserRecording("streamed-tab");
    const recorder = FakeMediaRecorder.instances[0]!;
    recorder.emit(new Blob([video.slice(0, 10)]));
    recorder.emit(new Blob([video.slice(10, 20)]));
    recorder.emit(new Blob([video.slice(20)]));
    await stopBrowserRecording("streamed-tab");

    const sent = appendFile.mock.calls.map(([, data]) => data);
    expect(Math.max(...sent.map((data) => data.byteLength))).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(Buffer.concat(sent).equals(video)).toBe(true);
    expect(createFile.mock.calls).toEqual([["streamed-tab", "video/webm;codecs=vp9"]]);
    expect(finishFile).toHaveBeenCalledOnce();
  });

  it("repeats a failed write before the next one", async () => {
    await startBrowserRecording("retry-tab");
    const recorder = FakeMediaRecorder.instances[0]!;
    appendFile.mockRejectedValueOnce(new Error("disk full"));
    recorder.emit(new Blob(["first"]));
    await vi.waitFor(() => expect(appendFile).toHaveBeenCalledOnce());
    recorder.emit(new Blob(["second"]));
    await expect(stopBrowserRecording("retry-tab")).resolves.not.toBeNull();

    const written = appendFile.mock.calls.slice(1).map(([, data]) => data);
    expect(Buffer.concat(written).toString()).toBe("firstsecond");
  });

  it("keeps the part already written when the disk stays full", async () => {
    await startBrowserRecording("full-disk-tab");
    const recorder = FakeMediaRecorder.instances[0]!;
    recorder.emit(new Blob(["first"]));
    await vi.waitFor(() => expect(appendFile).toHaveBeenCalledOnce());
    appendFile.mockRejectedValue(new Error("disk full"));
    recorder.emit(new Blob(["second"]));

    await expect(stopBrowserRecording("full-disk-tab")).rejects.toThrow("/tmp/recording-test.webm");
    expect(finishFile.mock.calls).toEqual([["recording-test"]]);
    expect(readActiveBrowserRecordingTabIds()).toEqual(new Set());
  });

  it("keeps no empty file when nothing could be written", async () => {
    await startBrowserRecording("nothing-written-tab");
    const cause = new Error("disk full");
    appendFile.mockRejectedValue(cause);
    FakeMediaRecorder.instances[0]!.emit(new Blob(["first"]));

    await expect(stopBrowserRecording("nothing-written-tab")).rejects.toMatchObject({ cause });
    expect(discardFile.mock.calls).toEqual([["recording-test"]]);
    expect(finishFile).not.toHaveBeenCalled();
  });

  it("ignores a chunk that arrives once the file is being finished", async () => {
    await startBrowserRecording("late-chunk-tab");
    const recorder = FakeMediaRecorder.instances[0]!;
    recorder.emit(new Blob(["first"]));
    const finished = Promise.withResolvers<Awaited<ReturnType<typeof finishFile>>>();
    finishFile.mockReturnValueOnce(finished.promise);
    const stopping = stopBrowserRecording("late-chunk-tab");
    await vi.waitFor(() => expect(finishFile).toHaveBeenCalledOnce());
    recorder.emit(new Blob(["late"]));
    finished.resolve(await finishFile("recording-test"));
    await stopping;

    expect(createFile).toHaveBeenCalledOnce();
    expect(appendFile).toHaveBeenCalledOnce();
  });

  it("keeps the part already written when stopping fails", async () => {
    await startBrowserRecording("failed-stop-tab");
    FakeMediaRecorder.instances[0]!.emit(new Blob(["first"]));
    await vi.waitFor(() => expect(appendFile).toHaveBeenCalledOnce());
    stopScreencast.mockRejectedValueOnce(new Error("ipc failed"));

    await expect(stopBrowserRecording("failed-stop-tab")).rejects.toMatchObject({
      operation: "stop-screencast",
    });
    expect(finishFile.mock.calls).toEqual([["recording-test"]]);
  });
});
