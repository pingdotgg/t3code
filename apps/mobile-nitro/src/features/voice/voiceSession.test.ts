import type { VoiceTranscriber } from "@t3tools/client-runtime/voice-input";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

type NativeSample = { readonly durationMillis: number; readonly metering: number } | undefined;

const mocks = vi.hoisted(() => ({
  sampleRecording: vi.fn<() => NativeSample>(),
  setKeepAwake: vi.fn<(enabled: boolean) => void>(),
  deleteRecording: vi.fn<(path: string) => void>(),
  transcribe: vi.fn<() => Promise<string>>(),
}));

vi.mock("nitro-ui-core", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("../../platform/deviceSignals.ts", () => ({
  onAppStateChange: () => () => {},
}));

vi.mock("../../state/preferences.ts", () => ({
  readPreferences: () => ({ microphones: [] }),
  savePreferences: async () => {},
}));

vi.mock("../../state/voice.ts", () => {
  const transcriber: VoiceTranscriber = {
    prepare: async () => ({
      locale: "en",
      transcribe: () => mocks.transcribe(),
    }),
  };
  return {
    getNativeVoice: () => ({
      microphonePermission: () => "granted",
      requestMicrophonePermission: async () => true,
      configureRecordingSession: async () => {},
      availableInputs: () => [],
      setPreferredInput: async () => {},
      setKeepAwake: (enabled: boolean) => mocks.setKeepAwake(enabled),
      prepareRecording: async () => "/tmp/recording.m4a",
      startRecording: () => {},
      stopRecording: async () => {},
      sampleRecording: () => mocks.sampleRecording(),
      releaseRecording: async () => {},
      deleteRecording: (path: string) => mocks.deleteRecording(path),
      isAppleSpeechAvailable: () => false,
      hasOnDeviceSpeech: async () => false,
    }),
    voiceRouteAtom: Atom.make({ transcriber }),
  };
});

import { globalVoiceSession, type VoiceInputTarget } from "./voiceSession.ts";

function waitForSettled(released: Promise<void>): Promise<void> {
  const { phase, error } = globalVoiceSession.getSnapshot().state;
  const settled =
    phase === "error"
      ? Promise.reject(new Error(error ?? "Voice input failed"))
      : phase === "idle"
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            const unsubscribe = globalVoiceSession.subscribe(() => {
              const current = globalVoiceSession.getSnapshot().state;
              if (current.phase === "idle" || current.phase === "error") {
                unsubscribe();
                if (current.phase === "error") {
                  reject(new Error(current.error ?? "Voice input failed"));
                } else {
                  resolve();
                }
              }
            });
          });
  return settled.then(() => released).then(() => undefined);
}

it("does not leak a metering interval when the first sample sees recording already stopped", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const transcript = Promise.withResolvers<string>();
  try {
    vi.clearAllMocks();
    const committed: Array<string> = [];
    const target: VoiceInputTarget = {
      ownerKey: "composer",
      label: "Composer",
      readDraft: () => ({ ownerKey: "composer", text: "", selection: { start: 0, end: 0 } }),
      commitDraft: (text) => {
        committed.push(text);
      },
    };

    let released = Promise.withResolvers<void>();
    mocks.deleteRecording.mockImplementation(() => {
      released.resolve();
    });
    mocks.transcribe.mockReturnValue(transcript.promise);
    mocks.sampleRecording.mockReturnValue(undefined);

    await globalVoiceSession.start(target);

    expect(globalVoiceSession.getSnapshot().state.phase).toBe("transcribing");
    expect(mocks.setKeepAwake.mock.calls).toEqual([[true], [false]]);
    expect(vi.getTimerCount()).toBe(0);

    const firstSettled = waitForSettled(released.promise);
    transcript.resolve("hello");
    await firstSettled;
    expect(committed).toEqual(["hello"]);

    released = Promise.withResolvers<void>();
    mocks.transcribe.mockResolvedValue("world");
    mocks.sampleRecording.mockClear();
    mocks.sampleRecording.mockReturnValue({ durationMillis: 1_500, metering: -20 });

    await globalVoiceSession.start(target);

    expect(globalVoiceSession.getSnapshot().state.phase).toBe("recording");
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(160);
    expect(mocks.sampleRecording).toHaveBeenCalledTimes(3);

    const secondSettled = waitForSettled(released.promise);
    globalVoiceSession.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.setKeepAwake.mock.calls).toEqual([[true], [false], [true], [false]]);

    await secondSettled;
    expect(committed).toEqual(["hello", "world"]);
  } finally {
    transcript.resolve("");
    globalVoiceSession.dispose();
    vi.useRealTimers();
  }
});
