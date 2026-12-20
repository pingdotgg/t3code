import type { PreparedVoiceTranscription } from "@t3tools/client-runtime/voice-input";
import {
  VOICE_MODE_ENDPOINTING,
  VoiceModeController,
  type VoiceModeSubmission,
} from "@t3tools/client-runtime/voice-mode";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetVoiceInputGlobalsForTests } from "../../../../../packages/client-runtime/src/voice-input/controller";
import {
  createVoiceInputTarget,
  VoiceInputSession,
  type VoiceRecordingSample,
} from "../voice-input/voiceInputSession";
import { openVoiceModeMicrophone } from "./voiceModeMicrophone";

const THREAD = {
  environmentId: EnvironmentId.make("environment-a"),
  threadId: ThreadId.make("thread-1"),
};
const OWNER = "environment-a:thread-1";
const METERING_MS = 80;
const SILENCE = -100;
const SPEECH = -20;

function createVoiceMode(options: { readonly granted?: boolean } = {}) {
  let draft = "";
  let available = true;
  let sample: VoiceRecordingSample | null = null;
  const transcript = Promise.withResolvers<string>();
  const recorder = {
    uri: "file:///voice.m4a",
    prepareToRecordAsync: vi.fn(async () => {}),
    record: vi.fn(() => {
      sample = { durationMillis: 0, metering: SILENCE };
    }),
    stop: vi.fn(async () => {
      sample = null;
    }),
  };
  const session = new VoiceInputSession({
    recorder,
    canStart: () => true,
    getTranscriber: () => ({
      prepare: async (): Promise<PreparedVoiceTranscription> => ({
        locale: "en-US",
        transcribe: () => transcript.promise,
      }),
    }),
    requestPermission: async () => ({ granted: options.granted !== false, canAskAgain: false }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: () => {},
    sampleRecording: () => sample,
    hasSelectedInput: () => available,
    publishAudioLevels: () => {},
    keepAwake: () => () => {},
  });
  const target = createVoiceInputTarget(
    OWNER,
    () => draft,
    (text) => (draft = text),
    () => ({ start: draft.length, end: draft.length }),
  );
  const sent = Promise.withResolvers<string>();
  const submit = vi.fn(async (_session: unknown, text: string): Promise<VoiceModeSubmission> => {
    sent.resolve(text);
    return { kind: "blocked" };
  });
  const controller = new VoiceModeController({
    readBlocker: () => null,
    openMicrophone: (signal) =>
      openVoiceModeMicrophone(
        session,
        { ownerKey: OWNER, start: () => session.start(target), readDraft: () => draft },
        signal,
      ),
    submit,
    watchThread: () => () => {},
    speak: async () => true,
    onStateChange: () => {},
  });
  /** Reports `metering` at the recorder's pace for `ms`. */
  const hear = (metering: number, ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += METERING_MS) {
      if (sample) sample = { ...sample, metering };
      vi.advanceTimersByTime(METERING_MS);
    }
  };
  const speakAndPause = () => {
    hear(SILENCE, 800);
    hear(SPEECH, 800);
    hear(SILENCE, VOICE_MODE_ENDPOINTING.endOfSpeechMs + METERING_MS);
  };
  /** Settles once dictation reached `phase`. */
  const dictation = (phase: string) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (session.controller.currentState.phase !== phase) return;
        unsubscribe();
        resolve();
      };
      const unsubscribe = session.subscribe(check);
      check();
    });
  return {
    controller,
    session,
    recorder,
    transcript,
    submit,
    sent: sent.promise,
    hear,
    speakAndPause,
    disconnectInput: () => {
      available = false;
    },
    dictation,
    get draft() {
      return draft;
    },
  };
}

describe("Voice Mode on mobile dictation", () => {
  beforeEach(() => {
    resetVoiceInputGlobalsForTests();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("ends an utterance by its levels and sends the transcript dictation put in the draft", async () => {
    const voice = createVoiceMode();
    await voice.controller.start(THREAD);
    expect(voice.controller.state).toMatchObject({ phase: "listening" });
    expect(voice.recorder.record).toHaveBeenCalledOnce();

    // A pause to think does not end it.
    voice.hear(SPEECH, 600);
    voice.hear(SILENCE, 800);
    voice.hear(SPEECH, 600);
    expect(voice.controller.state).toMatchObject({ phase: "listening" });
    voice.hear(SILENCE, VOICE_MODE_ENDPOINTING.endOfSpeechMs + METERING_MS);
    expect(voice.controller.state).toMatchObject({ phase: "finalizing" });

    voice.transcript.resolve("Rerun the login test");
    expect(await voice.sent).toBe("Rerun the login test");
    expect(voice.submit).toHaveBeenCalledOnce();
    expect(voice.draft).toBe("Rerun the login test");
    expect(voice.recorder.stop).toHaveBeenCalled();
    expect(voice.session.controller.currentState.phase).toBe("idle");
  });

  it("never ends an utterance on silence alone", async () => {
    const voice = createVoiceMode();
    await voice.controller.start(THREAD);
    voice.hear(SILENCE, 10_000);
    expect(voice.controller.state).toMatchObject({ phase: "listening" });
    expect(voice.recorder.stop).not.toHaveBeenCalled();
  });

  it("pauses without sending when nothing was transcribed, leaving no dictation note behind", async () => {
    const voice = createVoiceMode();
    await voice.controller.start(THREAD);
    voice.speakAndPause();
    voice.transcript.resolve("  ");
    await voice.dictation("idle");
    expect(voice.controller.state).toMatchObject({ phase: "paused", reason: "no-speech" });
    expect(voice.submit).not.toHaveBeenCalled();
    expect(voice.draft).toBe("");
  });

  it("drops the utterance when muted while transcribing", async () => {
    const voice = createVoiceMode();
    await voice.controller.start(THREAD);
    voice.speakAndPause();
    await voice.dictation("transcribing");

    voice.controller.mute();
    expect(voice.controller.state).toMatchObject({ phase: "paused", reason: "muted" });
    expect(voice.session.controller.currentState.phase).toBe("idle");
    voice.transcript.resolve("Rerun the login test");
    await voice.transcript.promise;
    expect(voice.draft).toBe("");
    expect(voice.submit).not.toHaveBeenCalled();
  });

  it("pauses and frees the microphone when dictation is interrupted, as by backgrounding", async () => {
    const voice = createVoiceMode();
    await voice.controller.start(THREAD);
    await voice.session.controller.appMovedToBackground();
    expect(voice.controller.state).toMatchObject({
      phase: "paused",
      reason: "microphone-disconnected",
    });
    expect(voice.recorder.stop).toHaveBeenCalled();
    expect(voice.session.controller.currentState.phase).toBe("idle");
    voice.speakAndPause();
    expect(voice.submit).not.toHaveBeenCalled();
  });

  it("stops dictation when the session is suspended mid-utterance", async () => {
    const voice = createVoiceMode();
    await voice.controller.start(THREAD);
    voice.hear(SPEECH, 600);
    voice.controller.suspend("screen-left");
    await voice.dictation("idle");
    expect(voice.recorder.stop).toHaveBeenCalled();
    voice.transcript.resolve("Rerun the login test");
    await voice.transcript.promise;
    expect(voice.draft).toBe("");
    expect(voice.submit).not.toHaveBeenCalled();
  });

  it("pauses on Bluetooth loss before trailing silence can send", async () => {
    const voice = createVoiceMode();
    await voice.controller.start(THREAD);
    voice.hear(SPEECH, 800);
    voice.disconnectInput();
    voice.hear(SILENCE, VOICE_MODE_ENDPOINTING.endOfSpeechMs + METERING_MS);
    expect(voice.controller.state).toMatchObject({
      phase: "paused",
      reason: "microphone-disconnected",
    });
    expect(voice.recorder.stop).toHaveBeenCalledOnce();
    expect(voice.submit).not.toHaveBeenCalled();
  });

  it("drops a partial recording when the native input unexpectedly finishes", async () => {
    const voice = createVoiceMode();
    await voice.controller.start(THREAD);
    voice.hear(SPEECH, 600);
    void voice.session.controller.handleRecorderStatus({
      isFinished: true,
      hasError: false,
      url: voice.recorder.uri,
      error: null,
    });
    voice.transcript.resolve("Partial sentence");
    await voice.dictation("idle");
    expect(voice.controller.state).toMatchObject({
      phase: "paused",
      reason: "microphone-disconnected",
    });
    expect(voice.draft).toBe("");
    expect(voice.submit).not.toHaveBeenCalled();
  });

  it("never starts recording after exit during microphone preparation", async () => {
    const voice = createVoiceMode();
    const starting = voice.controller.start(THREAD);
    voice.controller.end();
    await starting;
    expect(voice.recorder.record).not.toHaveBeenCalled();
    expect(voice.session.controller.currentState.phase).toBe("idle");
  });

  it("pauses as blocked when microphone access is denied", async () => {
    const voice = createVoiceMode({ granted: false });
    await voice.controller.start(THREAD);
    expect(voice.controller.state).toMatchObject({ phase: "paused", reason: "microphone-blocked" });
    expect(voice.recorder.record).not.toHaveBeenCalled();
    expect(voice.session.controller.currentState.phase).toBe("idle");
  });
});
