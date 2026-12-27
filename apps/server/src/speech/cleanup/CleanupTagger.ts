// oxlint-disable effecttsgo/node-builtin-import -- Effect has no incremental digest.
import * as NodeCrypto from "node:crypto";
import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { openZipArchive } from "../../zipArchive.ts";
import type { Asr } from "./config.ts";
import { parseConfig } from "./config.ts";
import {
  type CleanupTagger,
  LOADING_BUDGET_MS,
  loadCleanupTagger,
  MODEL,
  RUNTIME,
  TOKENIZER,
} from "./runtime.ts";

// Hex's cleanup tagger 3 (MIT code; weights fine-tuned from ModernBERT-base, Apache-2.0).
const ARCHIVE = {
  url: "https://github.com/anomalyco/hex/releases/download/model-cleanup-tagger-3/HexCleanupTagger-3-onnx.zip",
  bytes: 26_975_342,
  sha256: "e8e468e3e36b45a0c62f6aab136a49ecb0de451e43690f02bffe5303140c42ce",
};
// The bundle's files with upper bounds on their unpacked size.
const ENTRY_LIMITS: ReadonlyMap<string, number> = new Map([
  [TOKENIZER, 16 * 1024 * 1024],
  [RUNTIME, 1024 * 1024],
  [MODEL, 64 * 1024 * 1024],
]);
const MAX_ENTRIES = 16;
const RETRY_AFTER_MS = 10 * 60_000;
const PIN = ".pin";

export class SpeechCleanupInstallError extends Schema.TaggedError<SpeechCleanupInstallError>()(
  "SpeechCleanupInstallError",
  {
    stage: Schema.Literals(["download", "verification", "unpack"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Speech cleanup model install failed during ${this.stage}.`;
  }
}

export class SpeechCleanupTagger extends Context.Service<
  SpeechCleanupTagger,
  {
    /**
     * Removes fillers, false starts and spoken corrections and fixes punctuation, casing and
     * numbers without rewriting words. Undefined when the model is not installed yet (this
     * starts its download), fails to load, or misses its deadline.
     */
    readonly clean: (input: {
      readonly text: string;
      readonly asr: Asr;
      readonly terms: ReadonlyArray<string>;
      /** When a final text is due. A live update has none and only a loaded model answers it. */
      readonly deadline?: number;
    }) => Effect.Effect<string | undefined>;
    /** Begin warming an installed model without waiting for inference or starting a download. */
    readonly prepare: Effect.Effect<void>;
    /** Frees the loaded model; the next clean loads it again. */
    readonly release: Effect.Effect<void>;
  }
>()("t3/speech/cleanup/CleanupTagger/SpeechCleanupTagger") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const config = yield* ServerConfig.ServerConfig;
  const clock = yield* Clock.Clock;
  const scope = yield* Effect.scope;
  const now = () => clock.currentTimeMillisUnsafe();
  const directory = path.join(config.stateDir, "speech", "cleanup");
  const folder = path.join(directory, "tagger-3");

  let installed = false;
  let installing = false;
  let retryAt = 0;
  let generation = 0;
  let loading: Promise<CleanupTagger> | undefined;
  let loaded: CleanupTagger | undefined;
  let stopLoad: AbortController | undefined;

  const isInstalled = Effect.gen(function* () {
    if (installed) return true;
    const pin = yield* fs
      .readFileString(path.join(folder, PIN))
      .pipe(Effect.orElseSucceed(() => undefined));
    if (pin !== ARCHIVE.sha256) return false;
    for (const name of ENTRY_LIMITS.keys())
      if (!(yield* fs.exists(path.join(folder, name)).pipe(Effect.orElseSucceed(() => false))))
        return false;
    installed = true;
    return true;
  });

  const download = Effect.fn("SpeechCleanupTagger.download")(
    function* (archivePath: string) {
      const response = yield* http
        .execute(HttpClientRequest.get(ARCHIVE.url))
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      const hash = NodeCrypto.createHash("sha256");
      let received = 0;
      yield* response.stream.pipe(
        Stream.tap((chunk) =>
          Effect.suspend(() => {
            received += chunk.byteLength;
            if (received > ARCHIVE.bytes)
              return Effect.fail(new SpeechCleanupInstallError({ stage: "verification" }));
            hash.update(chunk);
            return Effect.void;
          }),
        ),
        Stream.run(fs.sink(archivePath, { flag: "wx", mode: 0o600 })),
      );
      if (received !== ARCHIVE.bytes || hash.digest("hex") !== ARCHIVE.sha256)
        return yield* new SpeechCleanupInstallError({ stage: "verification" });
    },
    Effect.timeout("10 minutes"),
    Effect.mapError((cause) =>
      cause._tag === "SpeechCleanupInstallError"
        ? cause
        : new SpeechCleanupInstallError({ stage: "download", cause }),
    ),
  );

  // Takes only the bundle's known files, flat or under one folder, within their size limits.
  const unpack = Effect.fn("SpeechCleanupTagger.unpack")(
    function* (archivePath: string, destination: string) {
      const unsafe = new SpeechCleanupInstallError({ stage: "unpack" });
      const archive = yield* openZipArchive(
        archivePath,
        (_detail, cause) => new SpeechCleanupInstallError({ stage: "unpack", cause }),
      );
      if (archive.entryCount > MAX_ENTRIES) return yield* unsafe;
      yield* fs.makeDirectory(destination);
      const found = new Set<string>();
      for (;;) {
        const entry = yield* archive.next;
        if (!entry) break;
        if (entry.fileName.endsWith("/")) continue;
        const parts = entry.fileName.split("/");
        const name = parts.at(-1) ?? "";
        const limit = ENTRY_LIMITS.get(name);
        if (
          parts.length > 2 ||
          limit === undefined ||
          found.has(name) ||
          entry.uncompressedSize > limit ||
          (entry.generalPurposeBitFlag & 1) !== 0 ||
          ![0, 8].includes(entry.compressionMethod)
        )
          return yield* unsafe;
        found.add(name);
        yield* Effect.gen(function* () {
          const readable = yield* archive.streamEntry(entry);
          yield* EffectNodeStream.fromReadable<Uint8Array, SpeechCleanupInstallError>({
            evaluate: () => readable,
            onError: (cause) => new SpeechCleanupInstallError({ stage: "unpack", cause }),
          }).pipe(Stream.run(fs.sink(path.join(destination, name), { flag: "wx", mode: 0o600 })));
        }).pipe(Effect.scoped);
      }
      if (found.size !== ENTRY_LIMITS.size) return yield* unsafe;
      const runtime = yield* fs.readFileString(path.join(destination, RUNTIME));
      yield* Effect.try({
        try: () => parseConfig(runtime),
        catch: (cause) => new SpeechCleanupInstallError({ stage: "unpack", cause }),
      });
    },
    Effect.scoped,
    Effect.mapError((cause) =>
      cause._tag === "SpeechCleanupInstallError"
        ? cause
        : new SpeechCleanupInstallError({ stage: "unpack", cause }),
    ),
  );

  // Staging shares the install directory's filesystem so publishing is one rename.
  const install = Effect.fn("SpeechCleanupTagger.install")(function* () {
    yield* fs.makeDirectory(directory, { recursive: true });
    const staging = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".install-" });
    const archivePath = path.join(staging, "bundle.zip");
    const unpacked = path.join(staging, "bundle");
    yield* download(archivePath);
    yield* unpack(archivePath, unpacked);
    yield* fs.writeFileString(path.join(unpacked, PIN), ARCHIVE.sha256, { mode: 0o600 });
    yield* fs.remove(folder, { recursive: true, force: true });
    yield* fs.rename(unpacked, folder);
  }, Effect.scoped);

  const startInstall = Effect.suspend(() => {
    if (installing || now() < retryAt) return Effect.void;
    installing = true;
    return install().pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          retryAt = now() + RETRY_AFTER_MS;
        }).pipe(Effect.andThen(Effect.logWarning("Speech cleanup model install failed.", error))),
      ),
      Effect.ignore,
      Effect.ensuring(
        Effect.sync(() => {
          installing = false;
        }),
      ),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  });

  const acquire = () => {
    if (loading) return loading;
    const current = generation;
    const controller = new AbortController();
    stopLoad = controller;
    const pending: Promise<CleanupTagger> = loadCleanupTagger(folder, import.meta.url, {
      signal: controller.signal,
      // A worker that dies after loading is dropped so the next dictation loads a new one.
      onExit: () => {
        if (loading !== pending || loaded === undefined) return;
        loading = undefined;
        loaded = undefined;
      },
    }).then(async (tagger) => {
      if (current !== generation) {
        await tagger.dispose();
        throw new Error("Speech cleanup model was released while loading.");
      }
      loaded = tagger;
      return tagger;
    });
    pending.catch(() => {
      if (loading !== pending) return;
      loading = undefined;
      installed = false;
      retryAt = now() + RETRY_AFTER_MS;
    });
    loading = pending;
    return pending;
  };

  const release = Effect.promise(async () => {
    generation += 1;
    stopLoad?.abort();
    stopLoad = undefined;
    const tagger = loaded;
    loading = undefined;
    loaded = undefined;
    await tagger?.dispose().catch(() => undefined);
  });

  yield* Effect.addFinalizer(() => release);

  const clean: SpeechCleanupTagger["Service"]["clean"] = Effect.fn("SpeechCleanupTagger.clean")(
    function* ({ text, asr, terms, deadline }) {
      const live = deadline === undefined;
      if (live && !loaded) {
        yield* prepare;
        return undefined;
      }
      if (!(yield* isInstalled)) {
        yield* startInstall;
        return undefined;
      }
      if (!loaded && now() < retryAt) return undefined;
      // A model still loading gets the load and its answer within one second. The load keeps going
      // for the next dictation.
      const until = live || loaded ? deadline : Math.min(deadline, now() + LOADING_BUDGET_MS);
      const remaining = until === undefined ? LOADING_BUDGET_MS : until - now();
      if (remaining <= 0) return undefined;
      return yield* Effect.promise(() =>
        acquire()
          .then((tagger) =>
            tagger.clean(text, {
              asr,
              terms,
              live,
              ...(until === undefined ? {} : { deadline: until }),
            }),
          )
          .catch(() => undefined),
      ).pipe(
        Effect.timeoutOption(remaining),
        Effect.map((result) => (result._tag === "Some" ? result.value : undefined)),
      );
    },
  );

  const prepare = Effect.gen(function* () {
    // A final clean joins this same promise. acquire handles rejection and release owns cancellation.
    if (!loading && now() >= retryAt && (yield* isInstalled)) void acquire();
  });

  return SpeechCleanupTagger.of({ prepare, clean, release });
});

export const layer = Layer.effect(SpeechCleanupTagger, make);
