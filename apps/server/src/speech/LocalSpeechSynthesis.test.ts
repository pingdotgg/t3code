import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AUDIO_CPP_ESPEAK_DATA, AUDIO_CPP_VERSION, audioCppRuntime } from "@t3tools/audio-cpp";
import { WORD_TIMING_MODEL_ID } from "@t3tools/contracts/readAloud";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { expect, vi } from "vite-plus/test";
import * as ServerConfig from "../config.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as LocalSynthesisWorker from "./localSynthesisWorker.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";

/** Runs `body` against the service, with an extracted runtime unless `runtime` is false. */
const withService = <A, E>(
  store: Partial<SpeechModelStore.SpeechModelStore["Service"]>,
  body: (
    service: LocalSpeechSynthesis.LocalSpeechSynthesis["Service"],
  ) => Effect.Effect<A, E, never>,
  options: { readonly runtime?: boolean } = {},
) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runtime = path.join(
      config.stateDir,
      "speech",
      "runtime",
      `audio-cpp-${AUDIO_CPP_VERSION}-darwin-arm64`,
    );
    if (options.runtime !== false) {
      yield* fs.makeDirectory(path.join(runtime, "libs"), { recursive: true });
      yield* fs.writeFileString(path.join(runtime, ".t3-complete"), AUDIO_CPP_VERSION);
      yield* fs.writeFileString(path.join(runtime, "libs", "libaudiocpp.0.1.0.dylib"), "");
    }
    return yield* body(yield* LocalSpeechSynthesis.LocalSpeechSynthesis);
  }).pipe(
    Effect.provide(
      LocalSpeechSynthesis.layer.pipe(
        Layer.provide(
          Layer.succeed(
            SpeechModelStore.SpeechModelStore,
            SpeechModelStore.SpeechModelStore.of({
              isReady: () => Effect.succeed(false),
              installedPath: () => Effect.undefined,
              download: () => Effect.succeed("/unused"),
              link: () => Effect.succeed([]),
              linkedFrom: () => Effect.undefined,
              remove: () => Effect.void,
              ...store,
            }),
          ),
        ),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-local-speech-" })),
        Layer.provide(NodeCrypto.layerSecureRandom),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(HostProcess.Architecture, "arm64"),
  );

it.effect(
  "keeps installed weights selectable across runtime updates and counts missing files",
  () =>
    withService(
      {
        isReady: (file) =>
          Effect.succeed(
            file.id !== "pingdotgg/audio.cpp" &&
              !file.filename.startsWith("Piper") &&
              !file.filename.endsWith("-alba.safetensors"),
          ),
      },
      (service) =>
        Effect.gen(function* () {
          const runtime = audioCppRuntime("darwin", "arm64")!.size;
          const { models } = yield* service.catalog;
          expect(
            Object.fromEntries(models.map((model) => [model.id, model.install])),
          ).toMatchObject({
            "kokoro-82m": { state: "installed" },
            "supertonic-3": { state: "installed" },
            "piper-lessac": {
              state: "downloadable",
              size: runtime + 62_662_016 + AUDIO_CPP_ESPEAK_DATA.size,
            },
            "pocket-tts-english": { state: "downloadable", size: runtime + 6_194_424 },
            // Each language has its own voice files.
            "pocket-tts-french": { state: "downloadable", size: runtime + 6_244_152 },
          });
        }),
      { runtime: false },
    ),
);

it.effect(
  "upgrades only on playback of verified weights and retries a failed runtime download",
  () =>
    Effect.gen(function* () {
      const downloads: string[] = [];
      yield* withService(
        {
          installedPath: (file) =>
            Effect.succeed(file.filename.startsWith("Kokoro") ? "/models/kokoro.gguf" : undefined),
          download: (file) =>
            Effect.sync(() => downloads.push(file.filename)).pipe(
              Effect.andThen(
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "writeFile",
                  }),
                ),
              ),
            ),
        },
        (service) =>
          Effect.gen(function* () {
            const play = (model: string) =>
              service
                .stream({ model, text: "Hello", voice: "", speed: 1, language: "en" })
                .pipe(Stream.runDrain, Effect.flip);
            yield* service.prepare("kokoro-82m");
            expect((yield* play("supertonic-3")).reason).toBe("missing-model");
            expect(downloads).toEqual([]);
            expect((yield* play("kokoro-82m")).reason).toBe("unavailable");
            expect((yield* play("kokoro-82m")).reason).toBe("unavailable");
            const runtime = audioCppRuntime("darwin", "arm64")!.filename;
            expect(downloads).toEqual([runtime, runtime]);
          }),
        { runtime: false },
      );
    }),
);

it.effect("links a model file already on this machine instead of downloading it", () =>
  Effect.gen(function* () {
    let linked = false;
    const download = vi.fn(() => Effect.succeed("/unused"));
    yield* withService(
      {
        download,
        link: (models, source) =>
          Effect.sync(() => {
            linked = source === "~/models";
            return linked ? models : [];
          }),
        isReady: () => Effect.sync(() => linked),
        linkedFrom: () => Effect.sync(() => (linked ? "/Users/me/models/model.gguf" : undefined)),
      },
      (service) =>
        Effect.gen(function* () {
          expect(yield* Effect.flip(service.link("~/elsewhere"))).toMatchObject({
            _tag: "LocalSynthesisModelNotFound",
          });
          const { models } = yield* service.link("~/models");
          expect(models[0]?.install).toMatchObject({
            state: "installed",
            linkedFrom: "/Users/me/models/model.gguf",
          });
          expect(download).not.toHaveBeenCalled();
        }),
    );
  }),
);

it.effect("completes the model a linked file belongs to, not another installed model", () =>
  Effect.gen(function* () {
    let linked: ReadonlyArray<SpeechModelStore.ModelFile> = [];
    const downloaded: Array<string> = [];
    yield* withService(
      {
        download: (file) => Effect.sync(() => (downloaded.push(file.filename), "/unused")),
        link: (files) =>
          Effect.sync(
            () => (linked = files.filter((file) => file.filename.endsWith("-alba.safetensors"))),
          ),
        isReady: (file) =>
          Effect.sync(() => file.filename.startsWith("supertonic") || linked.includes(file)),
      },
      (service) =>
        Effect.gen(function* () {
          yield* service.link("~/voices");
          expect(downloaded).toContain("PocketTTS-GGUF/english/pocket-tts-english-q8_0.gguf");
        }),
    );
  }),
);

it.effect("joins a second download of the same model instead of starting another install", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const download = vi.fn(() =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.as("/unused"),
      ),
    );
    yield* withService({ download }, (service) =>
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(service.download("supertonic-3"));
        const second = yield* Effect.forkChild(service.download("supertonic-3"));
        yield* Deferred.await(started);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        expect(download).toHaveBeenCalledTimes(1);
      }),
    );
  }),
);

it.effect("refuses a download or link while a removal deletes the shared runtime", () =>
  Effect.gen(function* () {
    const removing = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const download = vi.fn(() => Effect.succeed("/unused"));
    const linked = vi.fn();
    const link = () => Effect.sync(() => (linked(), []));
    yield* withService(
      {
        download,
        link,
        remove: () =>
          Deferred.succeed(removing, undefined).pipe(Effect.andThen(Deferred.await(release))),
      },
      (service) =>
        Effect.gen(function* () {
          const removal = yield* Effect.forkChild(service.remove("supertonic-3"));
          yield* Deferred.await(removing);
          expect(yield* Effect.flip(service.download("supertonic-3"))).toMatchObject({
            _tag: "LocalSynthesisBusy",
          });
          expect(yield* Effect.flip(service.link("~/models"))).toMatchObject({
            _tag: "LocalSynthesisBusy",
          });
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(removal);
          expect(download).not.toHaveBeenCalled();
          expect(linked).not.toHaveBeenCalled();
        }),
    );
  }),
);

it.effect("keeps eSpeak data and voice clips while another installed model reads them", () =>
  Effect.gen(function* () {
    const removed: Array<string> = [];
    const installed = ["kokoro-82m", "Qwen3-TTS-12Hz-1.7B-Base", "CosyVoice3"];
    yield* withService(
      {
        isReady: (file) =>
          Effect.succeed(
            !file.filename.startsWith("Piper") &&
              !file.filename.startsWith("Qwen3-TTS-12Hz-0.6B") &&
              (installed.some((name) => file.filename.toLowerCase().includes(name.toLowerCase())) ||
                file.id === "pingdotgg/audio.cpp"),
          ),
        remove: (file) => Effect.sync(() => void removed.push(file.filename)),
      },
      (service) =>
        Effect.gen(function* () {
          yield* service.remove("piper-lessac");
          yield* service.remove("qwen3-tts-0.6b");
          expect(removed).toEqual([
            "Piper-TTS-GGUF/piper-en-us-lessac-medium-orig.gguf",
            "Qwen3-TTS-12Hz-0.6B-Base-GGUF/qwen3-tts-12hz-0.6b-base-q8_0.gguf",
          ]);
        }),
    );
  }),
);

it.effect(
  "installs and removes the word timing model like a model, with the runtime it needs",
  () =>
    Effect.gen(function* () {
      const ready = new Set<string>();
      const removed: Array<string> = [];
      yield* withService(
        {
          isReady: (file) => Effect.sync(() => ready.has(file.filename)),
          installedPath: (file) =>
            Effect.sync(() => (ready.has(file.filename) ? `/models/${file.filename}` : undefined)),
          download: (file) => Effect.sync(() => (ready.add(file.filename), "/unused")),
          remove: (file) =>
            Effect.sync(() => {
              ready.delete(file.filename);
              removed.push(file.filename);
            }),
        },
        (service) =>
          Effect.gen(function* () {
            expect(yield* service.wordTiming).toEqual({ state: "downloadable", size: 205_171_744 });
            yield* service.download(WORD_TIMING_MODEL_ID);
            expect(yield* service.wordTiming).toEqual({ state: "installed", size: 205_171_744 });
            // No installed voice uses the runtime, so removing the model removes it too.
            yield* service.remove(WORD_TIMING_MODEL_ID);
            expect(removed).toEqual(["mms-forced-aligner-q4_k.gguf"]);
            expect(yield* service.wordTiming).toEqual({
              state: "downloadable",
              size: 205_171_744 + audioCppRuntime("darwin", "arm64")!.size,
            });
          }),
      );
    }),
);

it.effect.each([
  { wordTiming: false, passes: ["First sentence. Second sentence."] },
  { wordTiming: true, passes: ["First sentence.", "Second sentence."] },
])(
  "speaks Qwen3-TTS 1.7B sentences together unless word timing needs them apart: $wordTiming",
  ({ wordTiming, passes }) =>
    Effect.gen(function* () {
      const spoken: string[] = [];
      const load = vi.spyOn(LocalSynthesisWorker, "loadLocalSynthesisModel").mockResolvedValue({
        backend: "cpu",
        languages: ["english"],
        alive: true,
        stream: async (request) => {
          spoken.push(...request.lines.map((line) => line.text));
        },
        cancel: () => {},
        dispose: async () => {},
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => load.mockRestore()));
      const installed = (file: SpeechModelStore.ModelFile) =>
        wordTiming || !file.filename.startsWith("mms-");
      yield* withService(
        {
          isReady: (file) => Effect.succeed(installed(file)),
          installedPath: (file) =>
            Effect.succeed(installed(file) ? `/models/${file.filename}` : undefined),
        },
        (service) =>
          service
            .stream({
              model: "qwen3-tts-1.7b",
              text: "First sentence.\nSecond sentence.",
              voice: "Serena",
              speed: 1,
              language: "en",
            })
            .pipe(Stream.runDrain, Effect.orDie),
      );
      expect(spoken).toEqual(passes);
    }),
);
