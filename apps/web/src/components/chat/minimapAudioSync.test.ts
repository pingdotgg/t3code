import { afterEach, describe, expect, it, vi } from "vite-plus/test";

interface FakeTrack {
  label: string;
  readyState: MediaStreamTrackState;
  stop: ReturnType<typeof vi.fn<() => void>>;
  addEventListener: ReturnType<typeof vi.fn>;
}

function createFakeTrack(label: string, readyState: MediaStreamTrackState = "live"): FakeTrack {
  const track: FakeTrack = {
    label,
    readyState,
    stop: vi.fn(() => {
      track.readyState = "ended";
    }),
    addEventListener: vi.fn(),
  };
  return track;
}

function createFakeStream(audioTracks: FakeTrack[], videoTracks: FakeTrack[] = []) {
  return {
    getAudioTracks: () => audioTracks,
    getVideoTracks: () => videoTracks,
  } as unknown as MediaStream;
}

function createFakeDocument(visibilityState: DocumentVisibilityState = "visible") {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState,
    addEventListener: vi.fn((_event: string, listener: () => void) => {
      listeners.add(listener);
    }),
    removeEventListener: vi.fn((_event: string, listener: () => void) => {
      listeners.delete(listener);
    }),
    setVisibility(next: DocumentVisibilityState) {
      doc.visibilityState = next;
      for (const listener of listeners) listener();
    },
  };
  return doc;
}

function createFakeRail(ownerDocument = createFakeDocument()) {
  return {
    ownerDocument,
    matches: () => false,
    removeAttribute: vi.fn(),
    toggleAttribute: vi.fn(),
    style: {
      removeProperty: vi.fn(),
      setProperty: vi.fn(),
    },
  } as unknown as HTMLElement;
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    get length() {
      return map.size;
    },
    removeItem: (k) => {
      map.delete(k);
    },
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

class FakeAudioContext {
  sampleRate = 48_000;
  close = vi.fn(() => Promise.resolve());
  resume = vi.fn(() => Promise.resolve());
  createAnalyser() {
    return {
      fftSize: 2048,
      frequencyBinCount: 1024,
      smoothingTimeConstant: 0,
      getFloatFrequencyData: vi.fn(),
    };
  }
  createMediaStreamSource() {
    return { connect: vi.fn() };
  }
}

async function setupMinimapAudioSync(
  getUserMedia: ReturnType<typeof vi.fn<() => Promise<MediaStream>>>,
) {
  vi.resetModules();
  const storage = createMemoryStorage();
  vi.stubGlobal("window", {
    desktopBridge: {},
    localStorage: storage,
    dispatchEvent: vi.fn(),
  });
  vi.stubGlobal("navigator", {
    userAgent: "",
    platform: "",
    mediaDevices: { getUserMedia },
  });
  vi.stubGlobal("AudioContext", FakeAudioContext);
  const { toastManager } = await import("../ui/toast");
  const toastSpy = vi.spyOn(toastManager, "add").mockImplementation(() => "");
  const mod = await import("./minimapAudioSync");
  return { ...mod, storage, toastSpy };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("setMinimapAudioActive", () => {
  it("reuses a granted stream across slow pop-out dialog refocus and brief remounts, but releases quickly on unmount", async () => {
    vi.useFakeTimers();
    const { promise, resolve } = Promise.withResolvers<MediaStream>();
    const getUserMedia = vi.fn(() => promise);
    const { setMinimapAudioActive } = await setupMinimapAudioSync(getUserMedia);
    // Main window is hidden while a visible pop-out requests system audio.
    vi.stubGlobal("document", createFakeDocument("hidden"));
    const popoutDoc = createFakeDocument("visible");
    const railA = createFakeRail(popoutDoc);
    const railB = createFakeRail(popoutDoc);
    const audioTrack = createFakeTrack("System Audio");
    const videoTrack = createFakeTrack("Screen");

    setMinimapAudioActive(railA, true);
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    // Permission dialog / portal picker blurs the pop-out while it remains mounted and visible.
    setMinimapAudioActive(railA, false, true);

    // Request resolves while pop-out is blurred and main window is hidden.
    resolve(createFakeStream([audioTrack], [videoTrack]));
    await vi.advanceTimersByTimeAsync(0);
    expect(videoTrack.stop).toHaveBeenCalledTimes(1);
    expect(audioTrack.stop).not.toHaveBeenCalled();

    // User lingers on the dialog for several seconds before pop-out regains focus.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(audioTrack.stop).not.toHaveBeenCalled();

    // Pop-out regains focus after the picker closes.
    setMinimapAudioActive(railA, true);
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    // Switching threads unmounts railA before railB reports intersection on the next frame.
    setMinimapAudioActive(railA, false);
    await vi.advanceTimersByTimeAsync(50);
    setMinimapAudioActive(railB, true);
    expect(audioTrack.stop).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    // Truly leaving the window releases the stream after the 1s grace window.
    setMinimapAudioActive(railB, false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(audioTrack.stop).toHaveBeenCalledTimes(1);

    // If the rail unmounts (awaitingFocus=false) while a request is pending, don't hold for 60s.
    const second = Promise.withResolvers<MediaStream>();
    getUserMedia.mockReturnValueOnce(second.promise);
    const unmountedAudio = createFakeTrack("System Audio");
    setMinimapAudioActive(railB, true);
    setMinimapAudioActive(railB, false);
    second.resolve(createFakeStream([unmountedAudio]));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(unmountedAudio.stop).toHaveBeenCalledTimes(1);
  });

  it("disables sync when an unavailable stream resolves while the window is blurred", async () => {
    vi.useFakeTimers();
    const { promise, resolve } = Promise.withResolvers<MediaStream>();
    const getUserMedia = vi.fn(() => promise);
    const { setMinimapAudioActive, storage, toastSpy } = await setupMinimapAudioSync(getUserMedia);
    const rail = createFakeRail();
    const audioTrack = createFakeTrack("Built-in Microphone");
    const videoTrack = createFakeTrack("Screen");

    setMinimapAudioActive(rail, true);
    // Dialog blurs the window before getUserMedia settles with a non-system-audio track.
    setMinimapAudioActive(rail, false, true);

    resolve(createFakeStream([audioTrack], [videoTrack]));
    await vi.advanceTimersByTimeAsync(0);

    expect(audioTrack.stop).toHaveBeenCalledTimes(1);
    expect(storage.getItem("t3code.minimapSystemAudio")).toBe("false");
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });
});
