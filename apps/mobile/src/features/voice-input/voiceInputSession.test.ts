import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { VoiceTranscriber } from "@t3tools/client-runtime/voice-input";
import { resetVoiceInputGlobalsForTests } from "../../../../../packages/client-runtime/src/voice-input/controller";
import {
  acquireAudioSession,
  activateAudioSession,
  isAudioSessionOwner,
  releaseAudioSession,
} from "../../lib/audioSession";

const audio = vi.hoisted(() => ({
  setMode: vi.fn(async (_mode: unknown) => {}),
  setActive: vi.fn(async (_active: boolean) => {}),
}));
vi.mock("expo-audio", () => ({
  AudioModule: {},
  setAudioModeAsync: audio.setMode,
  setIsAudioActiveAsync: audio.setActive,
}));

import {
  createVoiceInputTarget,
  VoiceInputSession,
  type VoiceInputSessionDependencies,
  type VoiceInputTarget,
  type VoiceRecordingSample,
} from "./voiceInputSession";

function createSession(
  overrides?: Partial<
    Pick<
      VoiceInputSessionDependencies,
      "prepareCleanup" | "canStart" | "configureRecording" | "releaseRecording" | "sampleRecording"
    >
  >,
) {
  const releaseKeepAwake = vi.fn();
  const keepAwake = vi.fn(() => releaseKeepAwake);
  const onCaptureConfirmed = vi.fn();
  const recorder = {
    uri: "file:///voice.m4a",
    prepareToRecordAsync: vi.fn(async () => {}),
    record: vi.fn(),
    stop: vi.fn(async () => {}),
  };
  const prepare = vi.fn<VoiceTranscriber["prepare"]>(async () => ({
    locale: "en-US",
    transcribe: async () => "spoken text",
  }));
  const session = new VoiceInputSession({
    recorder,
    canStart: () => true,
    getTranscriber: () => ({ prepare }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: vi.fn(async () => {}),
    deleteRecording: vi.fn(),
    sampleRecording: () => null,
    onCaptureConfirmed,
    keepAwake,
    ...overrides,
  });
  return { session, recorder, prepare, keepAwake, releaseKeepAwake, onCaptureConfirmed };
}

describe("global voice input", () => {
  beforeEach(() => resetVoiceInputGlobalsForTests());

  it.each(["complete"])(
    "protects recording from inline playback and releases its session after %s",
    async (outcome) => {
      const pause = vi.fn();
      const playback = acquireAudioSession("playback", pause);
      await activateAudioSession(playback);
      let recording!: ReturnType<typeof acquireAudioSession>;
      const { session, recorder } = createSession({
        configureRecording: async () => {
          recording = acquireAudioSession("recording");
          try {
            await activateAudioSession(recording, { allowBluetoothRecording: false });
          } catch (error) {
            await releaseAudioSession(recording);
            throw error;
          }
        },
        releaseRecording: () => releaseAudioSession(recording),
      });
      if (outcome === "activation failure") {
        audio.setActive.mockRejectedValueOnce(new Error("Audio activation failed"));
      }
      await session.start(createVoiceInputTarget("first", () => "", vi.fn(), { start: 0, end: 0 }));
      expect(audio.setMode).toHaveBeenCalledWith(
        expect.objectContaining({ allowsRecording: true, allowBluetoothRecording: false }),
      );
      expect(pause).toHaveBeenCalledOnce();
      expect(isAudioSessionOwner(playback)).toBe(false);
      if (outcome === "complete") {
        expect(recorder.record).toHaveBeenCalledOnce();
        expect(session.controller.currentState.phase).toBe("recording");
        audio.setMode.mockClear();
        audio.setActive.mockClear();
        await releaseAudioSession(playback);
        const blockedPlayback = acquireAudioSession("playback");
        expect(await activateAudioSession(blockedPlayback)).toBe(false);
        await releaseAudioSession(blockedPlayback);
        expect(audio.setMode).not.toHaveBeenCalled();
        expect(audio.setActive).not.toHaveBeenCalled();
        expect(isAudioSessionOwner(recording)).toBe(true);
        await session.controller.stop();
      } else {
        expect(recorder.record).not.toHaveBeenCalled();
        expect(session.controller.currentState.phase).toBe("error");
      }
      expect(audio.setActive).toHaveBeenLastCalledWith(false);
      expect(isAudioSessionOwner(recording)).toBe(false);
      const replay = acquireAudioSession("playback");
      expect(await activateAudioSession(replay)).toBe(true);
      expect(audio.setMode).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ allowBluetoothRecording: false }),
      );
      expect(audio.setActive).toHaveBeenLastCalledWith(true);
      await releaseAudioSession(replay);
      vi.clearAllMocks();
    },
  );

  it.each([{ selection: { start: 6, end: 6 }, expected: "hello spoken text world", cursor: 18 }])(
    "keeps the starting selection $selection after navigation",
    async ({ selection, expected, cursor }) => {
      const { session } = createSession();
      const commit = vi.fn();
      await session.start(createVoiceInputTarget("first", () => "hello world", commit, selection));
      await session.start(
        createVoiceInputTarget("second", () => "other prompt", vi.fn(), { start: 12, end: 12 }),
      );
      await session.controller.stop();
      expect(commit).toHaveBeenCalledWith(
        expected,
        {
          start: cursor,
          end: cursor,
        },
        expect.any(Function),
      );
    },
  );

  it("appends to the starting draft after its screen leaves and another draft opens", async () => {
    const { session, recorder } = createSession();
    const drafts = new Map([
      ["first", "original prompt"],
      ["second", "other prompt"],
    ]);
    let visibleDraft = "first";
    const targetKey = visibleDraft;
    await session.start(
      createVoiceInputTarget(
        targetKey,
        () => drafts.get(targetKey) ?? null,
        (text) => drafts.set(targetKey, text),
        { start: 15, end: 15 },
      ),
    );
    visibleDraft = "second";
    expect(session.controller.currentState.phase).toBe("recording");
    expect(session.getSnapshot().draftHadText).toBe(true);
    expect(recorder.stop).not.toHaveBeenCalled();
    await session.controller.stop();

    expect(drafts.get("first")).toBe("original prompt spoken text");
    expect(session.getSnapshot().draftHadText).toBe(true);
    expect(drafts.get(visibleDraft)).toBe("other prompt");
    expect(session.controller.currentState.phase).toBe("idle");

    await session.start(createVoiceInputTarget("second", () => " ", vi.fn(), { start: 1, end: 1 }));
    expect(session.getSnapshot().draftHadText).toBe(false);
    session.cancel("second");
  });

  it.each(["changed", "removed"] as const)(
    "does not overwrite a %s starting draft",
    async (change) => {
      const { session } = createSession();
      let text: string | null = "first";
      const commit = vi.fn();
      await session.start(
        createVoiceInputTarget("first", () => text, commit, { start: 5, end: 5 }),
      );
      text = change === "removed" ? null : "edited prompt";
      await session.controller.stop();
      expect(commit).not.toHaveBeenCalled();
      expect(session.controller.currentState.error).toContain("draft changed");
    },
  );

  it.each([false, true])("keeps edits made during dictation (draft reset: %s)", async (reset) => {
    const { session } = createSession();
    let text = "";
    let generation = 0;
    const commit = vi.fn<VoiceInputTarget["commitDraft"]>();
    await session.start({
      ...createVoiceInputTarget(
        "first",
        () => text,
        commit,
        () => ({
          start: text.length,
          end: text.length,
        }),
      ),
      readResetGeneration: () => generation,
    });
    text = "typed";
    if (reset) generation++;
    await session.controller.stop();
    if (reset) expect(commit).not.toHaveBeenCalled();
    else {
      expect(commit).toHaveBeenCalledWith(
        "typed spoken text",
        { start: 17, end: 17 },
        expect.any(Function),
      );
      const rebase = commit.mock.calls[0]![2]!;
      expect(
        rebase({ ownerKey: "first", text: "typed!", selection: { start: 1, end: 6 } }),
      ).toEqual({
        kind: "commit",
        text: "typed! spoken text",
        selection: { start: 1, end: 6 },
      });
    }
  });

  it("reconciles a native edit from the reopened draft until native acknowledges the transcript", async () => {
    const { session } = createSession();
    let text = "";
    session.setOwnerFocused("first", true);
    await session.start({
      ...createVoiceInputTarget(
        "first",
        () => text,
        (next) => {
          text = next;
        },
        { start: 0, end: 0 },
      ),
      readResetGeneration: () => 4,
    });
    session.setOwnerFocused("first", false);
    session.setOwnerFocused("first", true);
    const editor = session.dictationEditFor("first");
    text = "typed";
    await session.controller.stop();
    expect(text).toBe("typed spoken text");
    const id = editor.idFor(text);
    expect(id).toBeDefined();
    const edit = { value: "typed!", selection: { start: 6, end: 6 }, dictationId: 0 };
    expect(session.dictationEditFor("other").rebase(edit)).toBeUndefined();
    const merged = editor.rebase(edit);
    expect(merged?.value).toBe("typed! spoken text");
    text = merged!.value;
    expect(editor.idFor(text)).toBe(id);
    expect(editor.rebase({ ...edit, value: text + "!", dictationId: id! })).toBeUndefined();
    expect(editor.idFor(text)).toBeUndefined();
  });

  it("abandons a prepared recorder when dictation was disabled during startup", async () => {
    let enabled = true;
    const releaseRecording = vi.fn(async () => {});
    const { session, recorder } = createSession({ canStart: () => enabled, releaseRecording });
    const preparing = Promise.withResolvers<void>();
    const prepared = Promise.withResolvers<void>();
    recorder.prepareToRecordAsync.mockImplementationOnce(() => {
      preparing.resolve();
      return prepared.promise;
    });
    const target = createVoiceInputTarget("first", () => "", vi.fn(), { start: 0, end: 0 });
    const starting = session.start(target);
    await preparing.promise;
    enabled = false;
    prepared.resolve();
    await starting;
    expect(recorder.record).not.toHaveBeenCalled();
    expect(releaseRecording).toHaveBeenCalledOnce();
    expect(session.getSnapshot().state.phase).toBe("idle");

    enabled = true;
    await session.start(target);
    expect(recorder.record).toHaveBeenCalledOnce();
    await session.controller.stop();
  });

  it.each([false, true])(
    "can stop while disabled but only records again after re-enabling dictation (raw audio %s)",
    async (rawAudio) => {
      let enabled = true;
      const { session, recorder, prepare } = createSession({ canStart: () => enabled });
      prepare.mockResolvedValueOnce({
        locale: "en-US",
        transcribe: async () => {
          throw new Error("Transcription failed");
        },
      });
      const target = {
        ...createVoiceInputTarget("first", () => "", vi.fn(), { start: 0, end: 0 }),
        recordingHandler: rawAudio
          ? async () => {
              throw new Error("Recording failed");
            }
          : null,
      };
      await session.start(target);
      enabled = false;
      await session.controller.stop();
      expect(recorder.stop).toHaveBeenCalledOnce();
      expect(session.getSnapshot().state.phase).toBe("error");

      await session.retry();
      await session.start(target);
      expect(recorder.record).toHaveBeenCalledOnce();
      expect(session.getSnapshot().state.phase).toBe("error");

      enabled = true;
      await session.retry();
      if (rawAudio) {
        expect(recorder.record).toHaveBeenCalledOnce();
        await session.start(target);
      }
      expect(recorder.record).toHaveBeenCalledTimes(2);
      session.cancel("first");
    },
  );

  it("finishes the original draft at the recording limit while it is off screen", async () => {
    const { session, recorder } = createSession();
    const commit = vi.fn();
    await session.start(
      createVoiceInputTarget("first", () => "first", commit, { start: 5, end: 5 }),
    );
    await session.controller.handleRecorderStatus({
      isFinished: true,
      hasError: false,
      error: null,
      url: recorder.uri,
    });
    expect(commit).toHaveBeenCalledWith(
      "first spoken text",
      { start: 17, end: 17 },
      expect.any(Function),
    );
    expect(session.controller.currentState.phase).toBe("idle");
  });

  it("finishes a timed walkthrough at its cap and never stops a later composer recording", async () => {
    vi.useFakeTimers();
    try {
      let paused = false;
      const { session, recorder, prepare } = createSession({
        sampleRecording: () => (paused ? null : { durationMillis: 12_540, metering: undefined }),
      });
      const commit = vi.fn();
      const onSegments = vi.fn();
      const target = {
        ...createVoiceInputTarget("scrawl", () => "", commit, { start: 0, end: 0 }),
        timeline: { maxDurationMs: 300_000, onSegments },
      };
      const segments = [{ startMs: 400, endMs: 12_540, text: "Here." }];
      prepare.mockImplementationOnce(async (options) => ({
        locale: "en",
        transcribe: async () => {
          options.onSegments?.(segments);
          return "Here.";
        },
      }));
      await session.start(target);
      expect(session.elapsedMs).toBe(12_540);
      expect(session.queueSend("scrawl", vi.fn())).toBe(false);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(onSegments).toHaveBeenCalledWith(segments);
      expect(commit).toHaveBeenCalledOnce();
      expect(recorder.stop).toHaveBeenCalledOnce();
      expect(session.ownerKey).toBeNull();
      await session.start(target);
      paused = true;
      await vi.advanceTimersByTimeAsync(80);
      expect(session.controller.currentState.errorCode).toBe("interrupted");
      await session.retry();
      expect(session.controller.currentState.errorCode).toBe("interrupted");
      session.cancel("scrawl");
      paused = false;
      await session.start(
        createVoiceInputTarget("composer", () => "", vi.fn(), { start: 0, end: 0 }),
      );
      await vi.advanceTimersByTimeAsync(300_000);
      expect(session.controller.currentState.phase).toBe("recording");
      expect(commit).toHaveBeenCalledOnce();
      await session.controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["pause", "background"])(
    "releases the microphone if a walkthrough is interrupted before its first sample (%s)",
    async (reason) => {
      vi.useFakeTimers();
      try {
        const { session, recorder, releaseKeepAwake } = createSession();
        const commit = vi.fn();
        await session.start({
          ...createVoiceInputTarget("scrawl", () => "", commit, { start: 0, end: 0 }),
          timeline: { maxDurationMs: 300_000, onSegments: vi.fn() },
        });
        if (reason === "background") await session.controller.appMovedToBackground();
        else await vi.advanceTimersByTimeAsync(1_000);
        expect(session.controller.currentState.errorCode).toBe("interrupted");
        expect(commit).not.toHaveBeenCalled();
        expect(recorder.stop).toHaveBeenCalledOnce();
        expect(releaseKeepAwake).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("does not start a walkthrough timer after its owner leaves during recorder startup", async () => {
    vi.useFakeTimers();
    try {
      const { session, keepAwake, releaseKeepAwake } = createSession();
      const unsubscribe = session.subscribe(() => {
        if (session.controller.currentState.phase === "recording") session.cancel("scrawl");
      });
      await session.start({
        ...createVoiceInputTarget("scrawl", () => "", vi.fn(), { start: 0, end: 0 }),
        timeline: { maxDurationMs: 300_000, onSegments: vi.fn() },
      });
      unsubscribe();
      await session.start(
        createVoiceInputTarget("composer", () => "", vi.fn(), { start: 0, end: 0 }),
      );
      await session.controller.stop();
      expect(releaseKeepAwake.mock.calls.length).toBe(keepAwake.mock.calls.length);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["spoken", "silent", "cancelled", "left"] as const)(
    "sends a dictated draft only once the transcript lands (%s)",
    async (outcome) => {
      const { session, prepare } = createSession();
      let finishTranscript!: (text: string) => void;
      const transcribing = new Promise<void>((started) =>
        prepare.mockResolvedValueOnce({
          locale: "en-US",
          transcribe: () =>
            new Promise<string>((resolve) => {
              finishTranscript = resolve;
              started();
            }),
        }),
      );
      let draft = "hello";
      const sentDrafts: string[] = [];
      await session.start(
        createVoiceInputTarget(
          "first",
          () => draft,
          (text) => (draft = text),
          {
            start: 5,
            end: 5,
          },
        ),
      );
      expect(session.queueSend("other", () => sentDrafts.push(draft))).toBe(false);
      expect(session.queueSend("first", () => sentDrafts.push(draft))).toBe(true);
      expect(session.getSnapshot().pendingSendOwnerKey).toBe("first");
      await transcribing;
      const settled = new Promise<void>((resolve) =>
        session.subscribe(() => {
          if (!["transcribing", "post-processing"].includes(session.getSnapshot().state.phase)) {
            resolve();
          }
        }),
      );
      if (outcome === "cancelled") session.cancel("first");
      // Leaving the draft's screen drops the queued send but keeps the transcript.
      if (outcome === "left") session.setOwnerFocused("first", false);
      finishTranscript(outcome === "silent" ? "" : "spoken text");
      await settled;

      const transcribed = outcome === "spoken" || outcome === "left";
      expect(sentDrafts).toEqual(outcome === "spoken" ? ["hello spoken text"] : []);
      expect(draft).toBe(transcribed ? "hello spoken text" : "hello");
      expect(session.getSnapshot().pendingSendOwnerKey).toBeNull();
    },
  );

  it.each(["attached", "cancelled", "failed", "left"] as const)(
    "sends only the draft that received the recording (%s)",
    async (outcome) => {
      const { session, recorder } = createSession();
      const send = vi.fn();
      const saving = Promise.withResolvers<void>();
      const saved = Promise.withResolvers<void>();
      await session.start({
        ...createVoiceInputTarget("first", () => "caption", vi.fn(), { start: 7, end: 7 }),
        recordingHandler: async () => {
          saving.resolve();
          await saved.promise;
          if (outcome === "failed") throw new Error("Recording failed");
          if (outcome === "cancelled") return "cancelled" as const;
        },
      });
      expect(session.queueSend("first", send)).toBe(true);
      expect(session.queueSend("first", send)).toBe(false);
      await saving.promise;
      expect(send).not.toHaveBeenCalled();
      if (outcome === "left") session.setOwnerFocused("first", false);
      const settled = new Promise<void>((resolve) =>
        session.subscribe(() => {
          if (session.getSnapshot().state.phase !== "transcribing") resolve();
        }),
      );
      saved.resolve();
      await settled;
      expect(recorder.stop).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledTimes(outcome === "attached" ? 1 : 0);
      expect(session.getSnapshot().pendingSendOwnerKey).toBeNull();
    },
  );

  it("holds the screen awake and meters only while recording", async () => {
    vi.useFakeTimers();
    try {
      let sample: VoiceRecordingSample = { durationMillis: 0, metering: -100 };
      const { session, keepAwake, releaseKeepAwake, onCaptureConfirmed } = createSession({
        sampleRecording: () => sample,
      });
      const { audioLevels } = session;
      const levelChanged = vi.fn();
      const sessionChanged = vi.fn();
      audioLevels.subscribe(levelChanged);
      session.subscribe(sessionChanged);

      await session.start(
        createVoiceInputTarget("first", () => "first", vi.fn(), { start: 5, end: 5 }),
      );
      expect(session.getSnapshot().state.phase).toBe("recording");
      expect(keepAwake).toHaveBeenCalledTimes(1);
      // Silence on a silent history publishes nothing.
      expect(levelChanged).not.toHaveBeenCalled();
      expect(onCaptureConfirmed).not.toHaveBeenCalled();
      sample = { durationMillis: 80, metering: undefined };
      vi.advanceTimersByTime(80);
      expect(onCaptureConfirmed).toHaveBeenCalledOnce();
      expect(session.getSnapshot().captureConfirmed).toBe(true);
      sessionChanged.mockClear();

      sample = { durationMillis: 2_400, metering: 0 };
      vi.advanceTimersByTime(80);
      expect(audioLevels.getSeconds()).toBe(2);
      expect(audioLevels.getSnapshot().at(-1)).toBe(1);
      expect(sessionChanged).not.toHaveBeenCalled();
      expect(onCaptureConfirmed).toHaveBeenCalledOnce();

      await session.controller.stop();
      expect(releaseKeepAwake).toHaveBeenCalledTimes(1);
      levelChanged.mockClear();
      sessionChanged.mockClear();
      vi.advanceTimersByTime(800);
      expect(levelChanged).not.toHaveBeenCalled();
      expect(sessionChanged).not.toHaveBeenCalled();
      // The finished recording's time stays readable until the next one starts.
      expect(audioLevels.getSeconds()).toBe(2);

      sample = { durationMillis: 0, metering: -100 };
      await session.start(
        createVoiceInputTarget("first", () => "first", vi.fn(), { start: 5, end: 5 }),
      );
      expect(audioLevels.getSeconds()).toBe(0);
      expect(audioLevels.getSnapshot().every((level) => level === 0)).toBe(true);
      expect(session.getSnapshot().captureConfirmed).toBe(false);
      expect(keepAwake).toHaveBeenCalledTimes(2);
      session.cancel("first");
      sample = { durationMillis: 160, metering: 0 };
      levelChanged.mockClear();
      vi.advanceTimersByTime(160);
      expect(levelChanged).not.toHaveBeenCalled();
      expect(onCaptureConfirmed).toHaveBeenCalledOnce();
      session.dispose();
      expect(releaseKeepAwake).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards target onSegments and finalizeTranscript without altering stock dictation when null", async () => {
    const { session, prepare } = createSession();
    const segments = [{ startMs: 200, endMs: 1_400, text: "spoken text" }];
    prepare.mockImplementationOnce(async (options) => ({
      locale: "en-US",
      transcribe: async () => {
        options.onSegments?.(segments);
        return "spoken text";
      },
    }));
    let draft = "";
    const onSegments = vi.fn();
    const finalizeTranscript = vi.fn(async () => null);
    const sent = vi.fn();
    await session.start({
      ...createVoiceInputTarget(
        "thread-1",
        () => draft,
        (text) => {
          draft = text;
        },
        { start: 0, end: 0 },
      ),
      onSegments,
      finalizeTranscript,
    });
    expect(session.queueSend("thread-1", sent)).toBe(true);
    await new Promise<void>((resolve) =>
      session.subscribe(() => {
        if (session.getSnapshot().state.phase === "idle") resolve();
      }),
    );
    expect(onSegments).toHaveBeenCalledWith(segments);
    expect(finalizeTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ transcript: "spoken text", segments }),
    );
    expect(draft).toBe("spoken text");
    expect(sent).toHaveBeenCalledOnce();
  });

  it("runs optional cleanup before formatting markup and keeps local narration on failure", async () => {
    const local = [{ startMs: 120, endMs: 520, text: "check this" }];
    const postProcess = vi.fn(async (text: string) => ({
      text: text + "!",
      segments: [{ ...local[0]!, text: text + "!" }],
    }));
    const { session, prepare } = createSession({
      prepareCleanup: () => ({ style: "casual", postProcess }),
    });
    prepare.mockImplementation(async (options) => ({
      locale: "en-US",
      transcribe: async () => {
        options.onSegments?.(local);
        return "check this";
      },
    }));
    for (const failed of [false, true]) {
      if (failed) postProcess.mockRejectedValueOnce(new Error("unavailable"));
      const commit = vi.fn();
      await session.start({
        ...createVoiceInputTarget("draft", () => "", commit, { start: 0, end: 0 }),
        finalizeTranscript: async ({ segments }) => "Markup: " + segments[0]?.text,
      });
      await session.controller.stop();
      expect(prepare.mock.lastCall?.[0].cleanupStyle).toBe("casual");
      expect(postProcess.mock.lastCall?.[0]).toBe("check this");
      expect(commit.mock.lastCall?.[0]).toBe(failed ? "Markup: check this" : "Markup: check this!");
    }
  });

  it.each(["success", "reset", "cancel", "capture failed", "attachment rejected"])(
    "commits the mosaic with its transcript only after the last draft check (%s)",
    async (outcome) => {
      const { session } = createSession();
      const discard = vi.fn();
      const sent = vi.fn();
      const commit = vi.fn(() => {
        if (outcome === "attachment rejected") throw new Error("Draft full");
      });
      const attachment = {
        type: "image",
        id: "mosaic",
        name: "markup-mosaic.jpg",
        mimeType: "image/jpeg",
        sizeBytes: 123,
        previewUri: "file:///mosaic.jpg",
      } as const;
      let generation = 0;
      await session.start({
        ...createVoiceInputTarget("thread", () => "", commit, { start: 0, end: 0 }),
        readResetGeneration: () => generation,
        finalizeTranscript: async () => {
          if (outcome === "capture failed") throw new Error("Missing capture");
          return { text: "Screen Markup", attachment, discard };
        },
        waitForDraft: async () => {
          expect(commit).not.toHaveBeenCalled();
          if (outcome === "reset") generation++;
          if (outcome === "cancel") session.cancel("thread");
        },
      });
      const stopped = session.controller.stop();
      expect(session.queueSend("thread", sent)).toBe(true);
      await stopped;
      expect(session.getSnapshot().pendingSendOwnerKey).toBeNull();
      if (outcome === "success") {
        expect(commit).toHaveBeenCalledWith(
          "Screen Markup",
          expect.anything(),
          expect.any(Function),
          attachment,
        );
        expect(sent).toHaveBeenCalledOnce();
        expect(discard).not.toHaveBeenCalled();
      } else {
        expect(sent).not.toHaveBeenCalled();
        if (outcome !== "attachment rejected") expect(commit).not.toHaveBeenCalled();
        if (outcome !== "capture failed") expect(discard).toHaveBeenCalledOnce();
        if (outcome !== "cancel") expect(session.getSnapshot().state.phase).toBe("error");
      }
    },
  );

  it("commits markup text via finalizeTranscript even when 0 words were spoken or native reports no-speech", async () => {
    const { session, prepare } = createSession();
    prepare.mockImplementationOnce(async () => ({
      locale: "en-US",
      transcribe: async () => "",
    }));
    let draft = "";
    await session.start({
      ...createVoiceInputTarget(
        "thread-1",
        () => draft,
        (text) => {
          draft = text;
        },
        { start: 0, end: 0 },
      ),
      finalizeTranscript: async () => "Screen Markup (markup-mosaic.jpg · 1 tile · 00:01.0)",
    });
    await session.controller.stop();
    expect(session.controller.currentState.phase).toBe("idle");
    expect(draft).toBe("Screen Markup (markup-mosaic.jpg · 1 tile · 00:01.0)");

    prepare.mockImplementationOnce(async () => ({
      locale: "en-US",
      transcribe: async () => {
        const error = new Error("No speech");
        (error as { cause?: unknown }).cause = { code: "no-speech" };
        throw error;
      },
    }));
    draft = "";
    await session.start({
      ...createVoiceInputTarget(
        "thread-1",
        () => draft,
        (text) => {
          draft = text;
        },
        { start: 0, end: 0 },
      ),
      finalizeTranscript: async () => "Screen Markup (markup-mosaic.jpg · 1 tile · 00:02.0)",
    });
    await session.controller.stop();
    expect(session.controller.currentState.phase).toBe("idle");
    expect(draft).toBe("Screen Markup (markup-mosaic.jpg · 1 tile · 00:02.0)");
  });
});
