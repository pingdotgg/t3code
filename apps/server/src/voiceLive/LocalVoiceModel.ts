import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as RcRef from "effect/RcRef";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";

import * as ServerConfig from "../config.ts";
import * as SpeechModelStore from "../speech/SpeechModelStore.ts";

const MODEL_REPOSITORY = {
  id: "LiquidAI/LFM3-Audio-2B-GGUF",
  revision: "16545e15b5d3a32fb419bc7a35a5874eff7ff830",
};
const MODEL = {
  ...MODEL_REPOSITORY,
  filename: "LFM3-Audio-2B-Q4_K_M.gguf",
  size: 1099626016,
  sha256: "9a773289bd321ed879cd3a76545f6aca506e403851a45fb315420aee45625be2",
};
const AUDIO_PROJECTOR = {
  ...MODEL_REPOSITORY,
  filename: "mmproj-LFM3-Audio-2B-Q4_0.gguf",
  size: 179553536,
  sha256: "d869f00a6b761c437d7c6dd1aeb46c394625fd4458df90d7585f1a070775d595",
};
const HOST = "127.0.0.1";
const LLAMA_CPP_BUILD = "b13269";

type LlamaBuild = { readonly archive: string; readonly size: number; readonly sha256: string };

// Official llama.cpp release builds. GPU backends load at runtime and fall back to the CPU,
// so the Vulkan builds also run on machines without a Vulkan driver.
const LLAMA_BUILDS: Partial<Record<string, LlamaBuild>> = {
  "darwin-arm64": {
    archive: "macos-arm64.tar.gz",
    size: 17542085,
    sha256: "49f83d844a8cdeb0466e40c6abc5cc3c360c890643d8836b3b6c498f55344aaf",
  },
  "linux-x64": {
    archive: "ubuntu-vulkan-x64.tar.gz",
    size: 28712795,
    sha256: "465c994ed7210f3ed7ab4d79e7469e60dca1adb2bb48bbdb3cc7605629699ebc",
  },
  "linux-arm64": {
    archive: "ubuntu-vulkan-arm64.tar.gz",
    size: 24197642,
    sha256: "0620af12c13d4c417b3a73e2175952a166acc5ecc2590b874fec3ab7d07d1a37",
  },
  "win32-x64": {
    archive: "win-vulkan-x64.zip",
    size: 30464111,
    sha256: "54d8616d3d0578d1244d015a2a8c3402da8acff10c6e5be25f439ba4f4ff48d9",
  },
  "win32-arm64": {
    archive: "win-vulkan-arm64.zip",
    size: 18775085,
    sha256: "e8220c99a4b5cfd5cbdb18bddd1d6bd045e80283293ac1a6cbfec8328fd69725",
  },
};

export type VoiceLiveDownload = { readonly downloaded: number; readonly total: number };

export class LocalVoiceModelError extends Schema.TaggedError<LocalVoiceModelError>()(
  "LocalVoiceModelError",
  { message: Schema.String },
) {}

/** The local speech-to-speech model, installed and started on first use, stopped once idle. */
export class LocalVoiceModel extends Context.Service<
  LocalVoiceModel,
  {
    /** The model's realtime WebSocket URL, held for the calling scope. */
    readonly acquire: Effect.Effect<string, LocalVoiceModelError, Scope.Scope>;
    /** Bytes received of what a first start still has to download, while it downloads. */
    readonly progress: Effect.Effect<VoiceLiveDownload | undefined>;
  }
>()("t3/voiceLive/LocalVoiceModel") {}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const net = yield* NetService.NetService;
  const http = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const store = yield* SpeechModelStore.SpeechModelStore;
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;

  const build = LLAMA_BUILDS[`${platform}-${architecture}`];
  const archiveName = build && `llama-${LLAMA_CPP_BUILD}-bin-${build.archive}`;
  const archive = build &&
    archiveName && {
      id: "ggml-org/llama.cpp",
      revision: LLAMA_CPP_BUILD,
      filename: archiveName,
      url: `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_CPP_BUILD}/${archiveName}`,
      size: build.size,
      sha256: build.sha256,
    };
  const runtimesDirectory = path.join(config.stateDir, "voice-live");
  const runtimeDirectory = path.join(runtimesDirectory, `llama-${LLAMA_CPP_BUILD}`);
  // Written last, so a directory without it is an interrupted extraction.
  const completeMarker = path.join(runtimeDirectory, ".t3-complete");
  // The macOS and Linux archives hold one top-level folder; the Windows zip is flat.
  const binaryPath =
    platform === "win32"
      ? path.join(runtimeDirectory, "llama.exe")
      : path.join(runtimeDirectory, `llama-${LLAMA_CPP_BUILD}`, "llama");

  const fail = (message: string) => new LocalVoiceModelError({ message });

  const unpack = Effect.fn("LocalVoiceModel.unpack")(function* (archivePath: string) {
    const staging = `${runtimeDirectory}.${yield* random.uuidV4()}.part`;
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(staging, { recursive: true });
      // System tar reads .tar.gz on macOS and Linux and .zip on Windows 10 and later.
      const child = yield* spawner.spawn(
        ChildProcess.make("tar", ["-xf", archivePath, "-C", staging], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      );
      if ((yield* child.exitCode) !== 0) return yield* fail("tar failed");
      yield* fs.writeFileString(path.join(staging, ".t3-complete"), LLAMA_CPP_BUILD);
      yield* fs.remove(runtimeDirectory, { recursive: true, force: true });
      yield* fs.rename(staging, runtimeDirectory);
      // Builds from earlier releases; nothing starts them again.
      for (const name of yield* fs.readDirectory(runtimesDirectory)) {
        if (name !== path.basename(runtimeDirectory))
          yield* fs
            .remove(path.join(runtimesDirectory, name), { recursive: true, force: true })
            .pipe(Effect.ignore);
      }
    }).pipe(
      Effect.scoped,
      Effect.onError(() =>
        fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  });

  let progress: VoiceLiveDownload | undefined;

  const install = Effect.gen(function* () {
    if (!archive) return yield* fail(`Live voice is not available on ${platform}-${architecture}.`);
    const engineReady = yield* fs.exists(completeMarker).pipe(Effect.orElseSucceed(() => false));
    const pending = new Map<SpeechModelStore.ModelFile, number>();
    for (const file of [...(engineReady ? [] : [archive]), MODEL, AUDIO_PROJECTOR])
      if (!(yield* store.isReady(file))) pending.set(file, file.size);
    const total = [...pending.values()].reduce((sum, size) => sum + size, 0);
    let done = 0;
    if (total > 0) progress = { downloaded: 0, total };
    const fetch = Effect.fn("LocalVoiceModel.fetch")(function* (file: SpeechModelStore.ModelFile) {
      const filePath = yield* store
        .download(file, {
          onProgress: (received) => {
            if (pending.has(file)) progress = { downloaded: done + received, total };
          },
        })
        .pipe(
          Effect.mapError(() =>
            fail(
              "Live voice could not download its voice model. Check your connection and try again.",
            ),
          ),
        );
      done += pending.get(file) ?? 0;
      return filePath;
    });
    if (!engineReady) {
      yield* unpack(yield* fetch(archive)).pipe(
        Effect.mapError(() => fail("Live voice could not unpack its voice engine. Try again.")),
      );
      yield* store.remove(archive).pipe(Effect.ignore);
    }
    return { model: yield* fetch(MODEL), audioProjector: yield* fetch(AUDIO_PROJECTOR) };
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        progress = undefined;
      }),
    ),
  );

  const serve = Effect.fn("LocalVoiceModel.serve")(
    function* (files: { readonly model: string; readonly audioProjector: string }) {
      const port = yield* net.reserveLoopbackPort(HOST);
      const child = yield* spawner.spawn(
        ChildProcess.make(
          binaryPath,
          [
            "serve",
            "--model",
            files.model,
            "--mmproj",
            files.audioProjector,
            "--host",
            HOST,
            "--port",
            String(port),
          ],
          {
            detached: false,
            shell: false,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          },
        ),
      );
      // Nobody reads the server's logs, but an unread pipe would eventually block it.
      yield* Stream.merge(child.stdout, child.stderr).pipe(Stream.runDrain, Effect.forkScoped);
      yield* Effect.logInfo("local voice model starting", { pid: Number(child.pid), port });
      const healthy = http
        .get(`http://${HOST}:${port}/health`)
        .pipe(
          Effect.flatMap((response) =>
            response.status === 200 ? Effect.void : Effect.fail("not ready"),
          ),
        );
      yield* healthy.pipe(
        Effect.retry(Schedule.spaced("500 millis")),
        Effect.raceFirst(
          child.exitCode.pipe(
            Effect.flatMap((code) =>
              Effect.fail(`the voice model stopped with code ${Number(code)}`),
            ),
          ),
        ),
        Effect.timeoutOrElse({
          duration: "2 minutes",
          orElse: () => Effect.fail("the voice model did not start in time"),
        }),
      );
      return `ws://${HOST}:${port}/v1/realtime`;
    },
    Effect.mapError((cause) =>
      fail(`Live voice could not start: ${typeof cause === "string" ? cause : cause.message}.`),
    ),
  );

  // RcRef runs one acquisition at a time, so concurrent sessions never install twice.
  const server = yield* RcRef.make({
    acquire: Effect.flatMap(install, serve),
    idleTimeToLive: "2 minutes",
  });
  return LocalVoiceModel.of({
    acquire: RcRef.get(server),
    progress: Effect.sync(() => progress),
  });
});

export const layer = Layer.effect(LocalVoiceModel, make);
