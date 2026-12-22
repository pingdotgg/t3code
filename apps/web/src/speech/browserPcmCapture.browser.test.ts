import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { createBrowserPcmCapture } from "./browserPcmCapture";
import { requestMicrophone } from "./requestMicrophone";
import { fakeTimers, stubGlobal } from "../../test/render";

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
    onmessage?: (event: { data: Float32Array | "stopped" }) => void;
    postMessage: (message: string) => void;
    close: () => void;
  };
  let port: Port | undefined;
  resources.use(
    stubGlobal(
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
    ),
  );
  resources.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        port: Port = {
          postMessage: (message) => {
            if (message === "stop") this.port.onmessage?.({ data: "stopped" });
          },
          close() {},
        };
        constructor() {
          port = this.port;
        }
        connect() {}
        disconnect() {}
      },
    ),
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
  resources.use(fakeTimers());
  await capture.transcriber.prepare({ signal: abort.signal });
  await capture.recorder.prepareToRecordAsync(abort.signal);
  capture.recorder.record();
  resources.defer(() => capture.cancelRecording());
  return {
    track,
    context: context!,
    onError,
    cancel: capture.cancelRecording,
    recorder: capture.recorder,
    speak: (samples: number) => port!.onmessage?.({ data: new Float32Array(samples) }),
    [Symbol.dispose]: () => resources.dispose(),
  };
}

it("reports a failure when the microphone track mutes mid-recording", async () => {
  using microphone = await recordingMicrophone();
  microphone.track.dispatchEvent(new Event("mute"));
  expect(microphone.onError).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1_000);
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

it.each([
  { recording: "dictation keeps", transcribes: true, heardSeconds: 0.1 },
  { recording: "an attached recording leaves out", transcribes: false, heardSeconds: 0 },
])("$recording sound the microphone delivers after stop", async ({ transcribes, heardSeconds }) => {
  await using room = new AsyncDisposableStack();
  // Chromium keeps an AudioContext suspended until the page has had a user gesture.
  await userEvent.click(document.body);
  const air = new AudioContext();
  room.defer(() => air.close());
  await air.resume();
  const voice = new ConstantSourceNode(air, { offset: 0 });
  const inputLatency = new DelayNode(air, { delayTime: 0.2 });
  const microphone = new MediaStreamAudioDestinationNode(air);
  voice.connect(inputLatency).connect(microphone);
  voice.start();
  room.use(vi.spyOn(navigator.mediaDevices, "getUserMedia").mockResolvedValue(microphone.stream));
  const { recorder, transcriber, cancelRecording } = createBrowserPcmCapture(
    { getMicrophoneId: async () => "", onLevel: vi.fn(), onError: vi.fn() },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  room.defer(cancelRecording);
  const { signal } = new AbortController();
  if (transcribes) await transcriber.prepare({ signal });
  await recorder.prepareToRecordAsync(signal);
  recorder.record();

  const wordStart = air.currentTime + 0.1;
  voice.offset.setValueAtTime(0.5, wordStart);
  voice.offset.setValueAtTime(0, wordStart + 0.1);
  const wordSpoken = new ConstantSourceNode(air, { offset: 0 });
  const spoken = new Promise((resolve) => wordSpoken.addEventListener("ended", resolve));
  wordSpoken.connect(air.destination);
  wordSpoken.start();
  wordSpoken.stop(wordStart + 0.1);
  await spoken;
  await recorder.stop();

  const saved = await fetch(recorder.uri!).then((response) => response.arrayBuffer());
  const heard = new Float32Array(saved).filter((sample) => sample > 0.25).length;
  expect(heard / 16_000).toBeCloseTo(heardSeconds, 1);
});
