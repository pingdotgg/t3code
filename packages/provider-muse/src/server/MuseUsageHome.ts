import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { createMuseSdkHostEffect, MuseSdkError } from "./sdk.ts";

const MUSE_HOME_CACHE_FILE_NAME = "usage-muse-home-cache-v1.json";
const MuseHomeCacheSchema = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Record(Schema.String, Schema.String),
});
const decodeMuseHomeCache = Schema.decodeUnknownOption(Schema.fromJsonString(MuseHomeCacheSchema));
const encodeMuseHomeCache = Schema.encodeEffect(Schema.fromJsonString(MuseHomeCacheSchema));
const textEncoder = new TextEncoder();

export class MuseUsageHome extends Context.Service<
  MuseUsageHome,
  {
    /** None while discovery is still running and `awaitRefresh` is false. */
    readonly resolve: (input: {
      readonly binaryPath: string;
      readonly environment: NodeJS.ProcessEnv;
      readonly awaitRefresh: boolean;
    }) => Effect.Effect<Option.Option<string | undefined>>;
  }
>()("@t3tools/provider-muse/server/MuseUsageHome") {}

const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const hostOption = yield* Effect.serviceOption(ProviderHost.ProviderHost);
  const fileSystemOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const digestOption = yield* Effect.serviceOption(Digest.Digest);

  const persistence =
    Option.isSome(hostOption) &&
    Option.isSome(fileSystemOption) &&
    Option.isSome(pathOption) &&
    Option.isSome(digestOption)
      ? {
          cachePath: pathOption.value.join(
            hostOption.value.paths.stateDir,
            MUSE_HOME_CACHE_FILE_NAME,
          ),
          fileSystem: fileSystemOption.value,
          path: pathOption.value,
          digest: digestOption.value,
        }
      : undefined;

  const savedHomes = new Map<string, string>();
  const persistLock = yield* Semaphore.make(1);

  const ensureLoaded = yield* Effect.cached(
    persistence === undefined
      ? Effect.void
      : persistence.fileSystem.readFileString(persistence.cachePath).pipe(
          Effect.map((raw) => {
            const decoded = decodeMuseHomeCache(raw);
            if (Option.isNone(decoded)) return;
            for (const [hash, dir] of Object.entries(decoded.value.entries)) {
              savedHomes.set(hash, dir);
            }
          }),
          Effect.ignoreCause,
        ),
  );

  const keyHash = (key: {
    readonly binaryPath: string;
    readonly environment: Record<string, string>;
  }) => {
    if (persistence === undefined) return Effect.succeed<string | undefined>(undefined);
    const canonical = JSON.stringify([
      key.binaryPath,
      Object.entries(key.environment).sort(([a], [b]) => a.localeCompare(b)),
    ]);
    return persistence.digest
      .digestHex(Digest.sha256, textEncoder.encode(canonical))
      .pipe(Effect.orElseSucceed(() => undefined));
  };

  const persistSavedHomes =
    persistence === undefined
      ? Effect.void
      : Effect.suspend(() =>
          encodeMuseHomeCache({ version: 1, entries: Object.fromEntries(savedHomes) }).pipe(
            Effect.flatMap((contents) =>
              writeFileStringAtomically({ filePath: persistence.cachePath, contents }),
            ),
            Effect.provideService(FileSystem.FileSystem, persistence.fileSystem),
            Effect.provideService(Path.Path, persistence.path),
            Effect.ignoreCause,
          ),
        ).pipe(persistLock.withPermit);

  const cache = yield* Cache.makeWith(
    Effect.fn("MuseUsageHome.initialize")(function* (input: {
      readonly binaryPath: string;
      readonly environment: NodeJS.ProcessEnv;
    }) {
      const museHome = yield* Effect.scoped(
        Effect.gen(function* () {
          const host = yield* Effect.acquireRelease(
            createMuseSdkHostEffect({ ...input, readOnly: true, startupTimeoutMs: 5_000 }),
            (host) =>
              Effect.tryPromise({
                try: () => host.close(),
                catch: (cause) => new MuseSdkError({ operation: "close", cause }),
              }).pipe(Effect.ignore),
            { interruptible: true },
          );
          return host.initializeResult.museHome;
        }),
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (museHome && persistence !== undefined) {
        const cleanEnv = Object.fromEntries(
          Object.entries(input.environment).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        );
        const hash = yield* keyHash({ binaryPath: input.binaryPath, environment: cleanEnv });
        if (hash !== undefined && savedHomes.get(hash) !== museHome) {
          savedHomes.set(hash, museHome);
          yield* persistSavedHomes;
        }
      }
      return museHome;
    }),
    {
      capacity: 32,
      // Retry unavailable installations, but keep resolved homes across scans.
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value ? Duration.infinity : Duration.seconds(30),
    },
  );
  const resolve: MuseUsageHome["Service"]["resolve"] = Effect.fn("MuseUsageHome.resolve")(
    function* ({ binaryPath, environment, awaitRefresh }) {
      // Cache keys compare structurally. Omitted and undefined variables both
      // disappear from the child process environment and must share an entry.
      const key = {
        binaryPath,
        environment: Object.fromEntries(
          Object.entries(environment).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
      };
      const settled = yield* Cache.getSuccess(cache, key);
      if (Option.isSome(settled)) return settled;
      if (persistence !== undefined) {
        yield* ensureLoaded;
        const hash = yield* keyHash(key);
        const saved = hash === undefined ? undefined : savedHomes.get(hash);
        if (saved !== undefined) {
          const exists = yield* persistence.fileSystem
            .exists(saved)
            .pipe(Effect.catchCause(() => Effect.succeed(false)));
          if (exists) {
            yield* Cache.set(cache, key, saved);
            return Option.some(saved);
          }
        }
      }
      // Spawn failures surface asynchronously; without this a missing CLI would report as pending.
      const resolveExecutable = yield* SpawnExecutableResolution;
      const platform = yield* HostProcess.Platform;
      const resolved = yield* Effect.promise(async () =>
        resolveExecutable(binaryPath, platform, environment),
      );
      if (resolved === undefined) {
        return Option.some(undefined);
      }
      if (awaitRefresh) return Option.some(yield* Cache.get(cache, key));
      // Awaited in the layer scope so a departing caller cannot cancel discovery.
      yield* Effect.forkIn(Cache.get(cache, key), scope, { startImmediately: true });
      // A lookup that settled synchronously needs no refresh.
      return yield* Cache.getSuccess(cache, key);
    },
  );
  return MuseUsageHome.of({ resolve });
});

export const layer = Layer.effect(MuseUsageHome, make);
