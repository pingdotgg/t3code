import { expect, it, vi } from "vite-plus/test";
import { stubGlobal } from "../../test/render";
import { createBrowserPcmCapture } from "./browserPcmCapture";
import { requestMicrophone } from "./requestMicrophone";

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

async function startCapture({ muted = false } = {}) {
  const track = Object.assign(new EventTarget(), { stop: vi.fn(), muted });
  let port: { onmessage: ((event: { data: unknown }) => void) | null } | undefined;
  const context = Object.assign(new EventTarget(), {
    state: "running" as AudioContextState,
    audioWorklet: { addModule: async () => {} },
    createMediaStreamSource: () => ({ connect() {} }),
    resume: async () => {},
    close: async () => {},
  });
  const resources = new DisposableStack();
  resources.use(
    stubGlobal(
      "AudioContext",
      vi.fn(function () {
        return context;
      }),
    ),
  );
  resources.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        port = {
          onmessage: null as ((event: { data: unknown }) => void) | null,
          postMessage(message: string) {
            if (message === "stop") this.onmessage?.({ data: "stopped" });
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
    { getMicrophoneId: async () => "headset", onLevel: vi.fn(), onError },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  const abort = new AbortController();
  await capture.transcriber.prepare({ signal: abort.signal });
  await capture.recorder.prepareToRecordAsync(abort.signal);
  capture.recorder.record();
  resources.defer(() => capture.cancelRecording());
  return {
    capture,
    track,
    context,
    onError,
    send: (data: unknown) => port?.onmessage?.({ data }),
    [Symbol.dispose]: () => resources.dispose(),
  };
}

it("reports a failure when the microphone track is muted while recording", async () => {
  using capture = await startCapture();
  capture.track.dispatchEvent(new Event("mute"));
  await vi.waitFor(() => expect(capture.onError).toHaveBeenCalled(), { timeout: 5_000 });
});

it("reports a failure when the audio context stops running while recording", async () => {
  using capture = await startCapture();
  capture.context.state = "suspended";
  capture.context.dispatchEvent(new Event("statechange"));
  await vi.waitFor(() => expect(capture.onError).toHaveBeenCalled(), { timeout: 5_000 });
});

it("reports a failure when the microphone track is already muted when capture starts", async () => {
  using capture = await startCapture({ muted: true });
  await vi.waitFor(() => expect(capture.onError).toHaveBeenCalled(), { timeout: 5_000 });
});

it("reports a failure when the microphone delivers only digital silence", async () => {
  using capture = await startCapture();
  for (let i = 0; i < 49; i++) capture.send(new Float32Array(1_600));
  expect(capture.onError).not.toHaveBeenCalled();
  capture.send(new Float32Array(1_600));
  expect(capture.onError).toHaveBeenCalledOnce();
});

it("keeps a recording whose source goes digitally silent after real audio", async () => {
  using capture = await startCapture();
  capture.send(new Float32Array(1_600).fill(0.1));
  for (let i = 0; i < 100; i++) capture.send(new Float32Array(1_600));
  capture.send(new Float32Array(1_600).fill(0.2));
  await capture.capture.recorder.stop();
  expect(capture.onError).not.toHaveBeenCalled();
  const uri = capture.capture.recorder.uri;
  expect(uri).not.toBeNull();
  const pcm = new Float32Array(await (await fetch(uri!)).arrayBuffer());
  expect(pcm).toHaveLength(102 * 1_600);
  expect(pcm[0]).toBeCloseTo(0.1);
  expect(pcm.at(-1)).toBeCloseTo(0.2);
});
