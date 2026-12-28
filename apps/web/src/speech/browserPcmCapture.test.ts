import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createBrowserPcmCapture } from "./browserPcmCapture";
import { requestMicrophone } from "./requestMicrophone";

beforeEach(() => {
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() } });
  vi.stubGlobal("window", {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("records from the chosen microphone, cancels an unanswered prompt, and stops a late stream", async () => {
  let grantPermission!: (media: MediaStream) => void;
  const permission = new Promise<MediaStream>((resolve) => {
    grantPermission = resolve;
  });
  using microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockReturnValue(permission);
  const capture = createBrowserPcmCapture(
    {
      getMicrophoneId: async () => "blue-yeti",
      onLevel: vi.fn(),
      onError: vi.fn(),
    },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  const abort = new AbortController();
  await capture.transcriber.prepare({ signal: abort.signal });
  const rejected = vi.fn();
  const preparing = capture.recorder.prepareToRecordAsync(abort.signal).catch(rejected);
  await vi.waitFor(() =>
    expect(microphone).toHaveBeenCalledExactlyOnceWith({
      audio: { deviceId: { exact: "blue-yeti" } },
    }),
  );
  abort.abort();
  const stop = vi.fn();
  try {
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledWith(abort.signal.reason));
  } finally {
    grantPermission({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await preparing;
  }
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
});

it("falls back to the system default when the saved microphone is gone, and reports other failures", async () => {
  const media = {} as MediaStream;
  using microphone = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockRejectedValueOnce(new DOMException("gone", "OverconstrainedError"))
    .mockResolvedValueOnce(media);
  await expect(requestMicrophone("blue-yeti")).resolves.toBe(media);
  expect(microphone).toHaveBeenLastCalledWith({ audio: true });

  const denied = new DOMException("denied", "NotAllowedError");
  microphone.mockRejectedValueOnce(denied);
  await expect(requestMicrophone("blue-yeti")).rejects.toBe(denied);
  expect(microphone).toHaveBeenCalledTimes(3);
});

async function recordingMicrophone(
  setup: {
    raw?: boolean;
    muted?: boolean;
    onWorkletLoad?: (track: EventTarget & { muted: boolean }) => void;
  } = {},
) {
  const resources = new DisposableStack();
  const track = Object.assign(new EventTarget(), {
    stop: vi.fn(),
    muted: setup.muted ?? false,
    readyState: "live",
  });
  let context: (EventTarget & { state: AudioContextState }) | undefined;
  type Port = {
    onmessage?: (event: { data: Float32Array | "stopped" | "sound" | "silence" }) => void;
    postMessage: (message: string) => void;
    close: () => void;
  };
  let port: Port | undefined;
  let captured: "sound" | "silence" = "silence";
  vi.stubGlobal(
    "AudioContext",
    class extends EventTarget {
      state: AudioContextState = "suspended";
      audioWorklet = { addModule: async () => setup.onWorkletLoad?.(track) };
      constructor() {
        super();
        context = this;
      }
      createMediaStreamSource() {
        return { connect() {} };
      }
      resume = async () => {
        this.state = "running";
        this.dispatchEvent(new Event("statechange"));
      };
      close = async () => {};
    },
  );
  vi.stubGlobal(
    "AudioWorkletNode",
    class {
      port: Port = {
        postMessage: (message) => {
          if (message === "stop") this.port.onmessage?.({ data: "stopped" });
          if (message === "check-sound") this.port.onmessage?.({ data: captured });
        },
        close() {},
      };
      constructor() {
        port = this.port;
      }
      connect() {}
      disconnect() {}
    },
  );
  resources.use(
    vi
      .spyOn(navigator.mediaDevices, "getUserMedia")
      .mockResolvedValue({ getTracks: () => [track] } as unknown as MediaStream),
  );
  const onError = vi.fn();
  const capture = createBrowserPcmCapture(
    { getMicrophoneId: async () => "default", onLevel: vi.fn(), onError },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  const abort = new AbortController();
  vi.useFakeTimers();
  if (!setup.raw) await capture.transcriber.prepare({ signal: abort.signal });
  await capture.recorder.prepareToRecordAsync(abort.signal);
  capture.recorder.record();
  resources.defer(() => capture.cancelRecording());
  resources.defer(() => {
    if (capture.recorder.uri) capture.deleteRecording(capture.recorder.uri);
  });
  return {
    track,
    context: context!,
    onError,
    cancel: capture.cancelRecording,
    recorder: capture.recorder,
    speak: (samples: number, amplitude = 0) => {
      captured = amplitude === 0 ? "silence" : "sound";
      port!.onmessage?.({ data: new Float32Array(samples).fill(amplitude) });
    },
    deliverLate: (samples: number, amplitude: number) =>
      port!.onmessage?.({ data: new Float32Array(samples).fill(amplitude) }),
    deferStop: () => {
      port!.postMessage = () => {};
      return () => port!.onmessage?.({ data: "stopped" });
    },
    [Symbol.dispose]: () => resources.dispose(),
  };
}

it("releases the raw mic on Stop and keeps queued audio delivered just after the timeout", async () => {
  using microphone = await recordingMicrophone({ raw: true });
  const acknowledge = microphone.deferStop();
  const stopping = microphone.recorder.stop();
  expect(microphone.track.stop).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(5_100);
  microphone.deliverLate(1600, 0.25);
  acknowledge();
  await stopping;
  expect(microphone.track.stop).toHaveBeenCalledOnce();
  const saved = await fetch(microphone.recorder.uri!).then((response) => response.arrayBuffer());
  expect(new Float32Array(saved)).toEqual(new Float32Array(1600).fill(0.25));
});

it("still fails a stalled recorder when no audio ever arrives", async () => {
  using microphone = await recordingMicrophone({ raw: true });
  microphone.deferStop();
  const failed = expect(microphone.recorder.stop()).rejects.toThrow(
    "Microphone capture did not stop",
  );
  await vi.advanceTimersByTimeAsync(5_200);
  await failed;
  expect(microphone.recorder.uri).toBeNull();
  expect(microphone.track.stop).toHaveBeenCalledOnce();
});

it("does not turn a partial queue into a successful recording without a stop reply", async () => {
  using microphone = await recordingMicrophone({ raw: true });
  microphone.deferStop();
  const failed = expect(microphone.recorder.stop()).rejects.toThrow(
    "Microphone capture did not stop",
  );
  await vi.advanceTimersByTimeAsync(5_100);
  microphone.deliverLate(1600, 0.25);
  await vi.advanceTimersByTimeAsync(100);
  await failed;
  expect(microphone.recorder.uri).toBeNull();
});

it("keeps the existing timeout for transcription", async () => {
  using microphone = await recordingMicrophone();
  microphone.deferStop();
  const failed = expect(microphone.recorder.stop()).rejects.toThrow(
    "Microphone capture did not stop",
  );
  await vi.advanceTimersByTimeAsync(5_000);
  await failed;
});

it("reports a failure when the microphone track mutes mid-recording", async () => {
  using microphone = await recordingMicrophone();
  microphone.track.dispatchEvent(new Event("mute"));
  vi.advanceTimersByTime(600);
  // A busy page receives sound from before the mute late.
  microphone.deliverLate(1_600, 0.1);
  expect(microphone.onError).not.toHaveBeenCalled();
  vi.advanceTimersByTime(400);
  expect(microphone.onError).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ code: "microphone-disconnected" }),
  );
});

it.each([
  ["is already muted when the stream arrives", { muted: true }],
  [
    "mutes while the worklet module loads",
    {
      onWorkletLoad: (track: EventTarget & { muted: boolean }) => {
        track.muted = true;
        track.dispatchEvent(new Event("mute"));
      },
    },
  ],
])("reports a failure when the microphone track %s", async (_, setup) => {
  using microphone = await recordingMicrophone(setup);
  vi.advanceTimersByTime(1_000);
  expect(microphone.onError).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ code: "microphone-disconnected" }),
  );
});

it("keeps recording when a track flagged as muted still delivers audio", async () => {
  using microphone = await recordingMicrophone({ muted: true });
  for (let elapsed = 0; elapsed < 3_000; elapsed += 100) {
    microphone.speak(1_600, 0.1);
    vi.advanceTimersByTime(100);
  }
  expect(microphone.onError).not.toHaveBeenCalled();
});

it("keeps speech from both sides of a brief mute, and reports a track that ends at once", async () => {
  using microphone = await recordingMicrophone();
  microphone.speak(1_600);
  microphone.track.dispatchEvent(new Event("mute"));
  microphone.track.dispatchEvent(new Event("unmute"));
  vi.advanceTimersByTime(5_000);
  microphone.speak(800);
  expect(microphone.onError).not.toHaveBeenCalled();
  await microphone.recorder.stop();
  const saved = await fetch(microphone.recorder.uri!).then((response) => response.arrayBuffer());
  expect(saved.byteLength).toBe(2_400 * Float32Array.BYTES_PER_ELEMENT);

  using ending = await recordingMicrophone();
  ending.track.dispatchEvent(new Event("ended"));
  expect(ending.onError).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ code: "microphone-disconnected" }),
  );
});

it("reports a failure when the audio context stops running mid-recording", async () => {
  using microphone = await recordingMicrophone();
  microphone.context.state = "suspended";
  microphone.context.dispatchEvent(new Event("statechange"));
  await vi.waitFor(() => expect(microphone.onError).toHaveBeenCalled());
});

it("stays quiet when its own cleanup closes the audio context", async () => {
  using microphone = await recordingMicrophone();
  microphone.cancel();
  microphone.context.state = "closed";
  microphone.context.dispatchEvent(new Event("statechange"));
  expect(microphone.onError).not.toHaveBeenCalled();
});
