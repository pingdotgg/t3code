import { expect, vi } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Exit from "effect/Exit";
import * as PlatformError from "effect/PlatformError";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts";
import * as ServerSettings from "../serverSettings.ts";
import { loadBpe } from "./cleanup/bpe.ts";
import * as SpeechCleanupTagger from "./cleanup/CleanupTagger.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";
import * as SpeechService from "./SpeechService.ts";
import type { loadNativeSpeechModel } from "./native.ts";
import { SILERO_VAD } from "./silero.ts";

const PRIMARY_MODEL_ID = "handy-computer/parakeet-unified-en-0.6b-gguf";
const MULTILINGUAL_STREAMING_MODEL_ID = "handy-computer/nemotron-3.5-asr-streaming-0.6b-gguf";
const FALLBACK_MODEL_ID = "handy-computer/canary-180m-flash-gguf";

type LoadedNativeModel = Awaited<ReturnType<typeof loadNativeSpeechModel>>;

const makeHarness = (initialModelId = PRIMARY_MODEL_ID) => {
  const readyModels = new Set([
    PRIMARY_MODEL_ID,
    MULTILINGUAL_STREAMING_MODEL_ID,
    FALLBACK_MODEL_ID,
  ]);
  const native = {
    backend: "Vulkan0",
    supportsStreaming: true,
    supportsLongForm: false,
    supportsTranslation: true,
    supportsVocabulary: false,
    languages: ["en", "fr"] as string[],
    begin: vi.fn<LoadedNativeModel["begin"]>(async () => {}),
    feed: vi.fn<LoadedNativeModel["feed"]>(async () => ({
      revision: 1,
      text: { committed: "", tentative: "hello" },
    })),
    finish: vi.fn<LoadedNativeModel["finish"]>(async () => "hello"),
    reset: vi.fn<LoadedNativeModel["reset"]>(async () => {}),
    dispose: vi.fn<LoadedNativeModel["dispose"]>(async () => {}),
    transcribe: vi.fn<LoadedNativeModel["transcribe"]>(async () => ({ text: "hello" })),
  };
  const loadNative = vi.fn<typeof loadNativeSpeechModel>(
    async (_path, _signal, _moduleUrl, acceleration = "auto") => {
      native.backend = acceleration === "cpu" ? "CPU" : "Vulkan0";
      return native;
    },
  );
  const download = vi.fn<SpeechModelStore.SpeechModelStore["Service"]["download"]>(() =>
    Effect.succeed("test.gguf"),
  );
  const store = Layer.succeed(
    SpeechModelStore.SpeechModelStore,
    SpeechModelStore.SpeechModelStore.of({
      isReady: (model) => Effect.sync(() => readyModels.has(model.id)),
      installedPath: (model) =>
        Effect.sync(() => (readyModels.has(model.id) ? "test.gguf" : undefined)),
      download,
      link: () => Effect.succeed([]),
      linkedFrom: () => Effect.undefined,
      remove: (model) =>
        Effect.sync(() => {
          readyModels.delete(model.id);
        }),
    }),
  );
  // The cleanup tagger downloads a model; these tests cover the word-list fallback.
  const cleanupTagger = Layer.succeed(
    SpeechCleanupTagger.SpeechCleanupTagger,
    SpeechCleanupTagger.SpeechCleanupTagger.of({
      clean: () => Effect.undefined,
      release: Effect.void,
    }),
  );
  const nativeRuntime = Layer.succeed(SpeechService.NativeSpeechRuntime, {
    loadNativeSpeechModel: loadNative,
    listNativeSpeechGpuDevices: async () => [{ id: '["vulkan","gpu-1"]', name: "Test GPU" }],
  });
  const layer = SpeechService.layer.pipe(
    Layer.provide(nativeRuntime),
    Layer.provide(store),
    Layer.provide(cleanupTagger),
    Layer.provideMerge(ServerSettings.layerTest({ speechModelId: initialModelId })),
    Layer.provide(NodeServices.layer),
  );
  return { native, loadNative, download, readyModels, layer };
};

const pcm = () => new Uint8Array(new Float32Array([0.25]).buffer);

it("decodes a pooled Node Buffer without reading adjacent bytes", () => {
  const pool = Buffer.allocUnsafe(64);
  pool.fill(0xff);
  Buffer.from(new Float32Array([0.25]).buffer).copy(pool, 20);
  expect([...SpeechService.decodeSpeechPcm(pool.subarray(20, 24))]).toEqual([0.25]);
});

it("accepts a recording longer than five minutes", () => {
  const sixMinutes = new Float32Array(16_000 * 6 * 60);
  expect(SpeechService.decodeSpeechPcm(new Uint8Array(sixMinutes.buffer))).toHaveLength(
    sixMinutes.length,
  );
});

it.effect(
  "prepares a batch model on CPU before audio arrives and reuses it for transcription",
  () => {
    const { native, loadNative, layer } = makeHarness();
    return Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      yield* speech.selectModel(FALLBACK_MODEL_ID);
      loadNative.mockImplementationOnce(async () => {
        native.backend = "CPU";
        return native;
      });
      yield* speech.prepareModel;
      expect(yield* speech.status).toMatchObject({ benchmarkTier: "cpu" });
      expect(loadNative).toHaveBeenCalledTimes(1);
      expect(native.transcribe).not.toHaveBeenCalled();
      native.supportsStreaming = false;
      yield* Effect.gen(function* () {
        const stream = yield* speech.startStream({
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: "fr",
          speechTranslateToEnglish: true,
          speechSilenceFiltering: false,
        });
        expect(native.begin).toHaveBeenLastCalledWith(
          { timestamps: "none", language: "fr", task: "translate", targetLanguage: "en" },
          false,
          "test.gguf",
        );
        expect(yield* stream.finish).toBe("hello");
      }).pipe(Effect.scoped);
      expect(yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)).toBe("hello");
      expect(loadNative).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("sends the chosen language in the spelling the loaded model advertises", () => {
  const { native, loadNative, layer } = makeHarness(MULTILINGUAL_STREAMING_MODEL_ID);
  return Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    // Nemotron Streaming 3.5 advertises regional tags while the catalog lists bare codes.
    native.languages = ["en-US", "en-GB", "fr-FR"];
    yield* Effect.gen(function* () {
      const stream = yield* speech.startStream({
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechLanguage: "fr",
      });
      expect(native.begin).toHaveBeenLastCalledWith(
        { timestamps: "none", language: "fr-FR" },
        true,
        "test.gguf",
      );
      expect(yield* stream.finish).toBe("hello");
    }).pipe(Effect.scoped);
    native.supportsStreaming = false;
    expect(
      yield* speech.transcribe(pcm(), {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechLanguage: "fr",
      }),
    ).toBe("hello");
    expect(native.transcribe).toHaveBeenLastCalledWith(
      expect.any(Float32Array),
      { timestamps: "none", language: "fr-FR" },
      true,
      "test.gguf",
    );
    // A language the model does not advertise reaches it unchanged, so the model reports it.
    yield* speech.updateAcceleration("cpu");
    native.languages = ["en-US"];
    native.transcribe.mockRejectedValueOnce(new Error("transcribe_run: unsupported language"));
    const rejected = yield* Effect.result(
      speech.transcribe(pcm(), { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "fr" }),
    );
    expect(Result.isFailure(rejected) && rejected.failure).toMatchObject({
      _tag: "SpeechOperationError",
      operation: "inference",
    });
    expect(native.transcribe).toHaveBeenLastCalledWith(
      expect.any(Float32Array),
      { timestamps: "none", language: "fr" },
      true,
      "test.gguf",
    );
    expect(loadNative.mock.calls.map(([path, , , acceleration]) => [path, acceleration])).toEqual([
      ["test.gguf", "auto"],
      ["test.gguf", "cpu"],
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect.each(["timeout", "abandoned request timeout", "manual unload"])(
  "discards a late model preparation after %s",
  (reason) => {
    const { native, loadNative, layer } = makeHarness();
    return Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      const started = Promise.withResolvers<AbortSignal>();
      const stalled = Promise.withResolvers<LoadedNativeModel>();
      const disposed = Promise.withResolvers<void>();
      const abandoned = {
        ...native,
        dispose: vi.fn(async () => {
          disposed.resolve();
        }),
      };
      loadNative.mockImplementationOnce((_path, signal) => {
        started.resolve(signal);
        return stalled.promise;
      });
      const request = yield* speech.prepareModel.pipe(Effect.forkChild);
      const signal = yield* Effect.promise(() => started.promise);
      try {
        if (reason === "abandoned request timeout") yield* Fiber.interrupt(request);
        if (reason === "manual unload") yield* speech.unloadModel();
        else yield* TestClock.adjust("2 minutes");
        expect(signal.aborted).toBe(true);
        if (reason === "timeout") {
          const exit = yield* Fiber.await(request);
          expect(Exit.findErrorOption(exit)).toMatchObject({
            value: { _tag: "SpeechOperationError", operation: "model preparation" },
          });
        }
        yield* speech.selectModel(FALLBACK_MODEL_ID);
        const transcribe = speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
        expect(yield* transcribe).toBe("hello");
        stalled.resolve(abandoned);
        yield* Effect.promise(() => disposed.promise);
        if (reason === "manual unload") yield* Fiber.join(request);
        expect(yield* transcribe).toBe("hello");
        expect(loadNative).toHaveBeenCalledTimes(2);
      } finally {
        stalled.resolve(abandoned);
      }
    }).pipe(Effect.provide(layer));
  },
);

it.effect("a recording joins a prewarm in flight, even after its request is abandoned", () => {
  const { native, loadNative, layer } = makeHarness();
  return Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const started = Promise.withResolvers<AbortSignal>();
    const loaded = Promise.withResolvers<LoadedNativeModel>();
    loadNative.mockImplementationOnce((_path, signal) => {
      started.resolve(signal);
      return loaded.promise;
    });
    const request = yield* speech.prepareModel.pipe(Effect.forkChild);
    const signal = yield* Effect.promise(() => started.promise);
    yield* Fiber.interrupt(request);
    expect(signal.aborted).toBe(false);
    const cancelled = yield* speech
      .startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
      .pipe(Effect.scoped, Effect.forkChild({ startImmediately: true }));
    expect(yield* speech.status).toMatchObject({ modelLoadState: "busy" });
    yield* Fiber.interrupt(cancelled);
    yield* Effect.gen(function* () {
      const stream = yield* speech
        .startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
        .pipe(Effect.forkChild({ startImmediately: true }));
      loaded.resolve(native);
      yield* (yield* Fiber.join(stream)).feed(pcm());
    }).pipe(Effect.scoped);
    yield* speech.prepareModel;
    expect(loadNative).toHaveBeenCalledTimes(1);
  }).pipe(Effect.provide(layer));
});

it.effect("keeps a detached download exclusive until the transfer finishes", () => {
  const { download, readyModels, layer } = makeHarness();
  return Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const helperStarted = yield* Deferred.make<void>();
    let helperStartedDuringInstall = false;
    let helperInterrupted = false;
    download
      .mockImplementationOnce(() =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.as("test.gguf"),
        ),
      )
      .mockImplementationOnce(() =>
        Deferred.isDone(finish).pipe(
          Effect.tap((done) =>
            Effect.sync(() => {
              helperStartedDuringInstall = !done;
            }),
          ),
          Effect.andThen(Deferred.succeed(helperStarted, undefined)),
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              helperInterrupted = true;
            }),
          ),
        ),
      );
    const request = yield* speech.downloadModel(PRIMARY_MODEL_ID).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Deferred.await(helperStarted);
    yield* Fiber.interrupt(request);
    yield* Deferred.succeed(finish, undefined);
    yield* TestClock.adjust("16 seconds");
    expect(helperInterrupted).toBe(false);
    const removed = yield* Effect.result(speech.removeModel(PRIMARY_MODEL_ID));
    expect(Result.isFailure(removed) && removed.failure).toMatchObject({ _tag: "SpeechBusyError" });
    const streamWhileDownloadingSelected = yield* Effect.result(
      speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS).pipe(Effect.scoped),
    );
    expect(
      Result.isFailure(streamWhileDownloadingSelected) && streamWhileDownloadingSelected.failure,
    ).toMatchObject({ _tag: "SpeechBusyError" });
    expect(yield* speech.status).toMatchObject({ state: "ready", modelLoadState: "unloaded" });
    const join = yield* speech
      .downloadModel(PRIMARY_MODEL_ID)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("2 minutes");
    expect(helperInterrupted).toBe(true);
    yield* Fiber.join(join);
    expect(download.mock.calls.map(([model]) => model.id)).toEqual([
      PRIMARY_MODEL_ID,
      SILERO_VAD.id,
    ]);
    expect(helperStartedDuringInstall).toBe(true);
    yield* speech.removeModel(PRIMARY_MODEL_ID);
    expect(readyModels.has(PRIMARY_MODEL_ID)).toBe(false);
  }).pipe(Effect.provide(layer));
});

it.effect("transcribes with an installed model while another model downloads", () => {
  const { native, download, readyModels, layer } = makeHarness();
  return Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    readyModels.delete(FALLBACK_MODEL_ID);
    readyModels.add(SILERO_VAD.id);
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const helperStarted = yield* Deferred.make<void>();
    download
      .mockImplementationOnce(() =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.tap(() => Effect.sync(() => readyModels.add(FALLBACK_MODEL_ID))),
          Effect.as("fallback.gguf"),
        ),
      )
      .mockImplementationOnce(() =>
        Deferred.succeed(helperStarted, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.as("silero.gguf"),
        ),
      );

    const pendingDownload = yield* speech.downloadModel(FALLBACK_MODEL_ID).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Deferred.await(helperStarted);

    yield* Effect.gen(function* () {
      const stream = yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
      yield* stream.feed(pcm());
      expect(yield* stream.finish).toBe("hello");
    }).pipe(Effect.scoped);

    expect(yield* speech.status).toMatchObject({
      state: "ready",
      modelId: PRIMARY_MODEL_ID,
      modelLoadState: "loaded",
    });
    yield* speech.unloadModel();
    yield* speech.prepareModel;
    expect(yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)).toBe("hello");

    const selectingDownloading = yield* Effect.result(speech.selectModel(FALLBACK_MODEL_ID));
    expect(Result.isFailure(selectingDownloading) && selectingDownloading.failure).toMatchObject({
      _tag: "SpeechBusyError",
    });
    const removingDuringDownload = yield* Effect.result(speech.removeModel(PRIMARY_MODEL_ID));
    expect(
      Result.isFailure(removingDuringDownload) && removingDuringDownload.failure,
    ).toMatchObject({ _tag: "SpeechBusyError" });

    // Recording during a download must not start a competing Silero download.
    expect(download.mock.calls.map(([model]) => model.id)).toEqual([
      FALLBACK_MODEL_ID,
      SILERO_VAD.id,
    ]);
    expect(native.begin).toHaveBeenLastCalledWith(expect.anything(), true, "test.gguf");

    yield* Deferred.succeed(finish, undefined);
    expect(yield* Fiber.join(pendingDownload)).toMatchObject({
      cancelled: false,
      models: expect.arrayContaining([
        expect.objectContaining({ id: FALLBACK_MODEL_ID, state: "installed", active: false }),
        expect.objectContaining({ id: PRIMARY_MODEL_ID, state: "installed", active: true }),
      ]),
    });
  }).pipe(Effect.provide(layer));
});

it.effect("keeps the installed speech model usable when optional Silero acquisition fails", () => {
  const { download, layer } = makeHarness();
  return Effect.gen(function* () {
    download
      .mockImplementationOnce(() => Effect.succeed("test.gguf"))
      .mockImplementationOnce(() =>
        Effect.fail(
          new PlatformError.PlatformError(
            new PlatformError.SystemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "open",
            }),
          ),
        ),
      );
    const speech = yield* SpeechService.SpeechService;
    const installed = yield* speech.downloadModel(PRIMARY_MODEL_ID);
    expect(installed).toHaveProperty("cancelled", false);
    expect(installed.models.find((model) => model.id === PRIMARY_MODEL_ID)?.state).toBe(
      "installed",
    );
    expect(yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)).toBe("hello");
    yield* Effect.scoped(
      Effect.gen(function* () {
        const stream = yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
        expect(yield* stream.finish).toBe("hello");
      }),
    );
    expect(download).toHaveBeenCalledTimes(2);
    yield* TestClock.adjust("10 minutes");
    expect(yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)).toBe("hello");
    expect(download).toHaveBeenCalledTimes(3);
  }).pipe(Effect.provide(layer));
});

it.effect("honors exact aliases and phrase boundaries in batch and streamed text", () => {
  const { native, layer } = makeHarness();
  return Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    const options = {
      ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      speechCustomWords: [
        { term: "AI", aliases: ["ay eye"] },
        { term: "Bob", aliases: ["Robert"] },
        { term: "Roberts", aliases: [] },
        { term: "O'Reilly", aliases: ['"the publisher"'] },
        { term: "GitHub", aliases: [] },
        { term: "McDonald’s", aliases: [] },
        { term: "King’s Cross", aliases: [] },
        { term: "C#", aliases: [] },
        { term: "React", aliases: ["瑞安特"] },
        { term: "Kubernetes", aliases: [] },
        { term: "T3 Code", aliases: [] },
        { term: "VSCode", aliases: [] },
        { term: "iOS", aliases: [] },
      ],
    };
    const spoken =
      'a test with a i and ay eye. Robert, Roberts. "the publisher" and the publisher. (git hub), git (hub). ' +
      "git hub's API, git hub’s API, git’s hub, mac donald's menu, king's cross. vitamin c and plan c. " +
      "我用github和瑞安特，部署到kubernetis上。Robert用git hub。githubで管理する。" +
      "Open T 3 code and VS code. I use I os, not VS CODE or VS CODE's.";
    const expected =
      "a test with AI and AI. Bob, Roberts. O'Reilly and the publisher. (GitHub), git (hub). " +
      "GitHub's API, GitHub’s API, git’s hub, McDonald’s menu, King’s Cross. vitamin c and plan c. " +
      "我用GitHub和React，部署到Kubernetes上。Bob用GitHub。GitHubで管理する。" +
      "Open T3 Code and VSCode. I use iOS, not VSCODE or VSCODE's.";
    native.transcribe.mockResolvedValueOnce({ text: spoken });
    native.finish.mockResolvedValueOnce(spoken);
    expect(yield* speech.transcribe(pcm(), options)).toBe(expected);
    const stream = yield* speech.startStream(options);
    expect(yield* stream.finish).toBe(expected);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("decodes negotiated PCM16 and leaves out partial text the client declined", () => {
  const { native, layer } = makeHarness();
  return Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    expect(yield* speech.status).toMatchObject({ supportsStreamPcm16: true });
    const stream = yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, {
      audioEncoding: "pcm16",
      partialText: false,
    });
    const update = yield* stream.feed(new Uint8Array(new Int16Array([16384, -32768]).buffer));
    expect(update).toEqual({ revision: 1, text: null });
    expect([...native.feed.mock.lastCall![0]]).toEqual([0.5, -1]);
    expect(yield* stream.finish).toBe("hello");
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a streamed dictation honors dictionary terms the streaming decoder ignored", () => {
  const { native, layer } = makeHarness();
  return Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    native.supportsVocabulary = true;
    // What Parakeet produced for one recording with these terms as vocabulary: streaming
    // decoding ignored them, a full-recording pass applied them.
    native.finish.mockResolvedValueOnce(
      "Use OPIS for planning, DeepSeq for implementation and Fable for review.",
    );
    native.transcribe.mockResolvedValueOnce({
      text: "Use Opus for planning, DeepSeek for implementation and Fable for review.",
    });
    const stream = yield* speech.startStream({
      ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      speechCustomWords: [
        { term: "Opus", aliases: [] },
        { term: "DeepSeek", aliases: [] },
        { term: "Fable", aliases: [] },
      ],
    });
    yield* stream.feed(pcm());
    expect(yield* stream.finish).toContain("DeepSeek for implementation");
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a streamed dictation keeps its text when the dictionary pass fails", () => {
  const { native, layer } = makeHarness();
  return Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    native.supportsVocabulary = true;
    native.finish.mockResolvedValueOnce("Use DeepSeq for implementation.");
    native.transcribe.mockRejectedValueOnce(new Error("transcribe_run: failed"));
    const stream = yield* speech.startStream({
      ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      speechCustomWords: [{ term: "DeepSeek", aliases: [] }],
    });
    yield* stream.feed(pcm());
    yield* stream.feed(pcm());
    expect(yield* stream.finish).toBe("Use DeepSeq for implementation.");
    expect(native.transcribe.mock.calls[0]?.[0]).toHaveLength(2);
    expect(native.dispose).toHaveBeenCalledTimes(1);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a streamed dictation without dictionary terms is decoded once", () => {
  const { native, layer } = makeHarness();
  return Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    native.supportsVocabulary = true;
    const stream = yield* speech.startStream({
      ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      speechHints: ["t3code"],
    });
    yield* stream.feed(pcm());
    expect(yield* stream.finish).toBe("hello");
    expect(native.transcribe).not.toHaveBeenCalled();
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("matches straight and curly apostrophes in exact dictionary entries", () => {
  const { native, layer } = makeHarness();
  return Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    native.supportsVocabulary = true;
    native.transcribe.mockResolvedValueOnce({
      text: "Read o’reilly at mac donald's near king's cross.",
    });
    expect(
      yield* speech.transcribe(pcm(), {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechCustomWords: [
          { term: "O'Reilly", aliases: [] },
          { term: "McDonald’s", aliases: ["mac donald’s"] },
          { term: "King’s Cross", aliases: [] },
        ],
      }),
    ).toBe("Read O'Reilly at McDonald’s near King’s Cross.");
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("unloads after the chosen idle period and reloads on the next recording", () => {
  const { native, loadNative, layer } = makeHarness();
  return Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    yield* speech.updateModelUnloadTimeout("min_2");
    yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
    yield* TestClock.adjust(2 * 60_000 - 1);
    expect(native.dispose).not.toHaveBeenCalled();
    yield* TestClock.adjust(1);
    expect(native.dispose).toHaveBeenCalledOnce();
    expect(yield* speech.status).toMatchObject({ modelLoadState: "unloaded" });
    yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
    expect(loadNative).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  {
    cue: undefined,
    remove: true,
    language: "de",
    text: "Hm, Dr. " + "Böhm".normalize("NFD"),
    expected: "Dr. " + "Böhm".normalize("NFD"),
  },
  { cue: "um", remove: true, text: "Make it red, um, blue.", expected: "Make it red, um, blue." },
  {
    cue: undefined,
    remove: true,
    text: "Uh, Make it red, um, blue.",
    expected: "Make it red, blue.",
  },
  {
    cue: "um",
    remove: false,
    text: "Uh, Make it red, um, blue.",
    expected: "Uh, Make it red, um, blue.",
  },
])(
  "batch and stream filler removal: $text (cue: $cue, remove: $remove)",
  ({ cue, remove, language = "en", text, expected }) => {
    const { native, layer } = makeHarness(MULTILINGUAL_STREAMING_MODEL_ID);
    return Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      const options = {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechLanguage: language,
        speechRemoveFillerWords: remove,
        speechCustomWords: [{ term: "um", aliases: [] }],
        ...(cue === undefined ? {} : { speechCorrectionWord: cue }),
      };
      native.transcribe.mockResolvedValueOnce({ text });
      native.finish.mockResolvedValueOnce(text);
      expect(yield* speech.transcribe(pcm(), options)).toBe(expected);
      const stream = yield* speech.startStream(options);
      expect(yield* stream.finish).toBe(expected);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect("holds model ownership until the stream scope closes and preserves silence", () => {
  const { native, layer } = makeHarness();
  return Effect.gen(function* () {
    const speech = yield* SpeechService.SpeechService;
    yield* Effect.gen(function* () {
      const stream = yield* speech.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
      const busy = yield* Effect.result(speech.selectModel(FALLBACK_MODEL_ID));
      expect(Result.isFailure(busy) && busy.failure).toMatchObject({ _tag: "SpeechBusyError" });
      expect(yield* speech.status).toMatchObject({ modelLoadState: "busy" });
      const unload = yield* Effect.result(speech.unloadModel());
      expect(Result.isFailure(unload) && unload.failure).toMatchObject({ _tag: "SpeechBusyError" });
      yield* speech.updateAcceleration("cpu");
      const prewarm = yield* Effect.result(speech.prepareModel);
      expect(Result.isFailure(prewarm) && prewarm.failure).toMatchObject({
        _tag: "SpeechBusyError",
      });
      yield* stream.feed(new Uint8Array(new Float32Array(160).buffer));
      expect(native.feed.mock.calls[0]?.[0]).toHaveLength(160);
      expect(yield* stream.finish).toBe("hello");
    }).pipe(Effect.scoped);
    expect(native.dispose).not.toHaveBeenCalled();
    yield* speech.selectModel(FALLBACK_MODEL_ID);
    expect(native.dispose).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(layer));
});

it.effect(
  "retries Auto-placed inference with the dictionary and the CPU's vocabulary capability",
  () =>
    Effect.gen(function* () {
      for (const cpuSupportsVocabulary of [true, false]) {
        const { native, loadNative, layer } = makeHarness();
        yield* Effect.gen(function* () {
          native.supportsVocabulary = true;
          loadNative.mockImplementationOnce(async () => native);
          loadNative.mockImplementationOnce(async () => ({
            ...native,
            backend: "CPU",
            supportsVocabulary: cpuSupportsVocabulary,
          }));
          native.transcribe
            .mockRejectedValueOnce(new Error("worker stopped"))
            .mockResolvedValueOnce({ text: "git hub Robert" });
          const options = {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechCustomWords: [
              { term: "GitHub", aliases: [] },
              { term: "Bob", aliases: ["Robert"] },
            ],
          };
          const speech = yield* SpeechService.SpeechService;
          expect(yield* speech.status).toMatchObject({ benchmarkTier: "accelerated" });
          expect(yield* speech.transcribe(pcm(), options)).toBe(
            cpuSupportsVocabulary ? "git hub Bob" : "GitHub Bob",
          );
          expect(yield* speech.status).toMatchObject({ benchmarkTier: "cpu" });
          expect(yield* speech.transcribe(pcm(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)).toBe(
            "hello",
          );
          expect(loadNative.mock.calls.slice(-2).map((call) => call[3])).toEqual(["auto", "cpu"]);
          expect(native.transcribe.mock.calls.slice(-3, -1).map((call) => call[1])).toEqual([
            { timestamps: "none", language: "en", vocabulary: ["GitHub", "Bob"] },
            {
              timestamps: "none",
              language: "en",
              ...(cpuSupportsVocabulary ? { vocabulary: ["GitHub", "Bob"] } : {}),
            },
          ]);
        }).pipe(Effect.provide(layer));
      }
    }),
);

it.effect("replays streamed audio on CPU after an Auto-placed feed crashes, once", () =>
  Effect.gen(function* () {
    for (const cpuSupportsVocabulary of [true, false]) {
      const { native, loadNative, layer } = makeHarness();
      yield* Effect.gen(function* () {
        native.supportsVocabulary = true;
        const text = { committed: "", tentative: "git hub Robert" };
        const corrected = { committed: "", tentative: "git hub Bob" };
        const options = {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechCustomWords: [
            { term: "GitHub", aliases: [] },
            { term: "Bob", aliases: ["Robert"] },
          ],
        };
        native.feed
          .mockResolvedValueOnce({ revision: 3, text })
          .mockRejectedValueOnce(new Error("worker stopped"))
          .mockResolvedValueOnce({ revision: 1, text })
          .mockResolvedValueOnce({ revision: 2, text })
          .mockResolvedValueOnce({ revision: 3, text });
        loadNative.mockImplementationOnce(async () => native);
        loadNative.mockImplementationOnce(async () => ({
          ...native,
          backend: "CPU",
          supportsVocabulary: cpuSupportsVocabulary,
        }));
        const speech = yield* SpeechService.SpeechService;
        const stream = yield* speech.startStream(options);
        expect(yield* stream.feed(pcm())).toEqual({ revision: 3, text: corrected });
        const recovered = {
          committed: "",
          tentative: cpuSupportsVocabulary ? "git hub Bob" : "GitHub Bob",
        };
        expect(yield* stream.feed(pcm())).toEqual({ revision: 5, text: recovered });
        expect(loadNative.mock.calls.slice(-2).map((call) => call[3])).toEqual(["auto", "cpu"]);
        expect(native.begin.mock.calls.slice(-2).map(([options]) => options)).toEqual([
          { timestamps: "none", language: "en", vocabulary: ["GitHub", "Bob"] },
          {
            timestamps: "none",
            language: "en",
            ...(cpuSupportsVocabulary ? { vocabulary: ["GitHub", "Bob"] } : {}),
          },
        ]);
        expect(native.feed).toHaveBeenCalledTimes(4);
        expect(yield* stream.feed(pcm())).toEqual({ revision: 6, text: recovered });
        const loads = loadNative.mock.calls.length;
        native.finish.mockRejectedValueOnce(new Error("CPU finish failed"));
        expect(Result.isFailure(yield* Effect.result(stream.finish))).toBe(true);
        expect(Result.isFailure(yield* Effect.result(stream.feed(pcm())))).toBe(true);
        expect(loadNative).toHaveBeenCalledTimes(loads);
      }).pipe(Effect.scoped, Effect.provide(layer));
    }
  }),
);

it.effect("recovers Auto stream finalization on a fresh CPU worker with retained audio", () => {
  const { native, loadNative, layer } = makeHarness(MULTILINGUAL_STREAMING_MODEL_ID);
  return Effect.gen(function* () {
    const cpu = {
      ...native,
      backend: "CPU",
      begin: vi.fn<LoadedNativeModel["begin"]>(async () => {}),
      feed: vi.fn<LoadedNativeModel["feed"]>(async () => ({
        revision: 1,
        text: { committed: "", tentative: "" },
      })),
      finish: vi.fn<LoadedNativeModel["finish"]>(async () => "Robert"),
      dispose: vi.fn<LoadedNativeModel["dispose"]>(async () => {}),
    };
    const gpu = {
      ...native,
      finish: vi.fn<LoadedNativeModel["finish"]>(async () => {
        throw new Error("GPU finish failed");
      }),
    };
    loadNative.mockResolvedValueOnce(gpu).mockResolvedValueOnce(cpu);
    const speech = yield* SpeechService.SpeechService;
    const chunks = [new Float32Array([0.25, 0]), new Float32Array([-0.5])];
    yield* Effect.gen(function* () {
      const stream = yield* speech.startStream({
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechLanguage: "fr",
        speechCustomWords: [{ term: "Bob", aliases: ["Robert"] }],
      });
      for (const chunk of chunks) yield* stream.feed(new Uint8Array(chunk.buffer));
      expect(yield* stream.finish).toBe("Bob");
      expect(cpu.feed.mock.calls.map(([chunk]) => [...chunk])).toEqual(
        chunks.map((chunk) => [...chunk]),
      );
      expect(cpu.begin).toHaveBeenCalledWith(
        { timestamps: "none", language: "fr" },
        true,
        "test.gguf",
      );
      expect(gpu.dispose).toHaveBeenCalledOnce();
      expect(cpu.dispose).not.toHaveBeenCalled();
      const busy = yield* Effect.result(speech.selectModel(FALLBACK_MODEL_ID));
      expect(Result.isFailure(busy) && busy.failure).toMatchObject({ _tag: "SpeechBusyError" });
    }).pipe(Effect.scoped);
    expect(loadNative.mock.calls.map(([path, , , acceleration]) => [path, acceleration])).toEqual([
      ["test.gguf", "auto"],
      ["test.gguf", "cpu"],
    ]);
    yield* speech.selectModel(FALLBACK_MODEL_ID);
    expect(cpu.dispose).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(layer));
});

const byteVocab = () => {
  const vocab: Record<string, number> = {};
  let id = 0;
  let next = 256;
  for (let byte = 0; byte < 256; byte += 1) {
    const printable =
      (byte >= 0x21 && byte <= 0x7e) || (byte >= 0xa1 && byte <= 0xac) || byte >= 0xae;
    const ch = String.fromCodePoint(printable ? byte : next++);
    if (byte === 0xc0 || byte === 0xc1 || byte >= 0xf5) continue;
    vocab[ch] = id++;
  }
  return vocab;
};

const makeTokenizer = (overrides: Record<string, unknown> = {}) => {
  const vocab = byteVocab();
  const base = {
    added_tokens: [
      { id: 900, content: "[CLS]" },
      { id: 901, content: "[SEP]" },
      { id: 902, content: "<asr:qwen3>" },
    ],
    normalizer: { type: "NFC" },
    pre_tokenizer: { type: "ByteLevel", add_prefix_space: false, use_regex: true },
    model: { type: "BPE", vocab, merges: [] },
  };
  return JSON.stringify({ ...base, ...overrides });
};

it("loads string and tuple merges, added tokens, and omits invalid high UTF-8 bytes", () => {
  const vocab = byteVocab();
  vocab.ab = 243;
  vocab.abc = 244;
  const bpe = loadBpe(
    makeTokenizer({
      model: {
        type: "BPE",
        vocab,
        merges: ["a b", ["ab", "c"], ["a", "b"], "nospace"],
      },
    }),
  );
  expect(bpe.word("abc")).toEqual([244]);
  expect(bpe.prefixId("<asr:qwen3>")).toBe(902);
  expect(bpe.word("x[CLS]")).toEqual([vocab.x!, 900]);
  expect(bpe.word("caf\u00e9")).toEqual(bpe.word("cafe\u0301"));
});

it("skips dense merges missing from vocab while applying lower-ranked valid merges", () => {
  const vocab = byteVocab();
  vocab.bc = 243;
  const bpe = loadBpe(
    makeTokenizer({
      model: {
        type: "BPE",
        vocab,
        merges: [
          ["a", "b"],
          ["b", "c"],
        ],
      },
    }),
  );
  expect(bpe.word("abc")).toEqual([vocab.a!, 243]);
  expect(bpe.word("abc")).toEqual([vocab.a!, 243]);
});

it("falls back to eager merge lookup for duplicate, negative, and prototype vocab keys", () => {
  const vocab = byteVocab();
  vocab.ab = -1;
  vocab.cd = -2;
  vocab.dup = vocab.a!;
  Object.assign(vocab, { constructor: 243, toString: 244 });
  const bpe = loadBpe(
    makeTokenizer({
      model: {
        type: "BPE",
        vocab,
        merges: [
          ["a", "b"],
          ["c", "d"],
          ["x", "missing"],
          ["constructor", "toString"],
        ],
      },
    }),
  );
  expect(bpe.word("ab")).toEqual([-1]);
  expect(bpe.word("cd")).toEqual([-2]);
  expect(bpe.word("a")).toEqual([vocab.a!]);
  expect(bpe.prefixId("__proto__")).toBeUndefined();
});

it("handles empty merges and overlapping windows with prefix tokens", () => {
  const bpe = loadBpe(makeTokenizer());
  const prefix = [bpe.prefixId("<asr:qwen3>")!];
  const windows = bpe.overlapping(["aa", "bb", "cc"], 6, prefix, 1);
  expect(windows).toEqual([
    { start: 0, end: 1, inputIds: [900, 902, ...bpe.word("aa"), 901], first: [2] },
    { start: 1, end: 2, inputIds: [900, 902, ...bpe.word("bb"), 901], first: [2] },
    { start: 2, end: 3, inputIds: [900, 902, ...bpe.word("cc"), 901], first: [2] },
  ]);
});

it("rejects malformed tokenizer JSON, fields, vocab IDs, merges, and missing ASCII bytes", () => {
  const vocab = byteVocab();
  const missingAscii = { ...vocab };
  delete missingAscii.a;
  const badCases = [
    "{",
    "null",
    "[]",
    makeTokenizer({ normalizer: { type: "NFD" } }),
    makeTokenizer({ normalizer: "NFC" }),
    makeTokenizer({ pre_tokenizer: { type: "ByteLevel", add_prefix_space: true } }),
    makeTokenizer({ pre_tokenizer: { type: "ByteLevel", use_regex: false } }),
    makeTokenizer({ pre_tokenizer: { type: "ByteLevel", add_prefix_space: "no" } }),
    makeTokenizer({ model: { type: "BPE", vocab: { ...vocab, a: 1.5 }, merges: [] } }),
    makeTokenizer({ model: { type: "BPE", vocab: { ...vocab, a: 1e21 }, merges: [] } }),
    makeTokenizer({ model: { type: "BPE", vocab, merges: [123] } }),
    makeTokenizer({ model: { type: "BPE", vocab, merges: [["a"]] } }),
    makeTokenizer({ model: { type: "BPE", vocab, merges: [["a", 1]] } }),
    makeTokenizer({ model: { type: "BPE", vocab: missingAscii, merges: [] } }),
    makeTokenizer({ added_tokens: "bad" }),
    makeTokenizer({ added_tokens: [{ id: 1.5, content: "[CLS]" }] }),
    makeTokenizer({ added_tokens: null }),
  ];
  for (const input of badCases) expect(() => loadBpe(input)).toThrow();
});
