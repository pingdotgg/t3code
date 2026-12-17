import type { SparseClientSettings } from "@t3tools/contracts";
import {
  CLIENT_SETTINGS_FILE_NAME,
  decodeDeclaredClientSettingsJson,
} from "@t3tools/shared/clientSettingsFile";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "./config.ts";
import { watchDirectoryReplacements } from "./watchDirectoryReplacements.ts";

const NO_CLIENT_SETTINGS: SparseClientSettings = {};
const WATCH_RETRY = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(1))),
  ),
);

/** Client settings that `client-settings.json` declares for the web clients this server serves. */
export class ClientSettingsFile extends Context.Service<
  ClientSettingsFile,
  {
    readonly current: Effect.Effect<SparseClientSettings>;
    /** The current settings, then each reread, changed or not. */
    readonly changes: Stream.Stream<SparseClientSettings>;
  }
>()("t3/clientSettingsFile") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ref = yield* SubscriptionRef.make(NO_CLIENT_SETTINGS);
  const service = ClientSettingsFile.of({
    current: SubscriptionRef.get(ref),
    changes: SubscriptionRef.changes(ref),
  });
  // The desktop app's server shares its state directory, where the file holds the app's own settings.
  if (config.mode === "desktop") return service;

  const filePath = path.join(config.stateDir, CLIENT_SETTINGS_FILE_NAME);
  const ownPath = path.resolve(filePath);
  const resolveTarget = resolveSymlinkTarget(filePath).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.orElseSucceed(() => ownPath),
  );
  const target = yield* SubscriptionRef.make(yield* resolveTarget);
  // Serialized so a slow startup read can't overwrite a newer one.
  const refreshSemaphore = yield* Semaphore.make(1);
  const refresh = fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeDeclaredClientSettingsJson),
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed(NO_CLIENT_SETTINGS)
          : Effect.logWarning("Could not read client settings.", cause).pipe(
              Effect.as(NO_CLIENT_SETTINGS),
            ),
      SchemaError: (cause) =>
        Effect.logWarning("Could not decode client settings.", cause).pipe(
          Effect.as(NO_CLIENT_SETTINGS),
        ),
    }),
    Effect.annotateLogs({ filePath }),
    Effect.flatMap((next) => SubscriptionRef.set(ref, next)),
    Effect.andThen(resolveTarget),
    Effect.flatMap((next) => SubscriptionRef.set(target, next)),
    refreshSemaphore.withPermits(1),
  );

  // Emits once per registration so the file is reread, and retries, so a link into a directory
  // created later is still followed. `ready` completes after the first attempt.
  const watchFile = (file: string, ready: Deferred.Deferred<void>) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const registered = yield* Deferred.make<void>();
        return Stream.merge(
          fs
            .watch(path.dirname(file), {
              onReady: () => Deferred.doneUnsafe(registered, Exit.void),
            })
            .pipe(Stream.filter((event) => path.basename(event.path) === path.basename(file))),
          Stream.fromEffect(Deferred.await(registered)),
        );
      }),
    ).pipe(
      Stream.ensuring(Deferred.succeed(ready, undefined)),
      Stream.tap(() => Deferred.succeed(ready, undefined)),
      Stream.retry(WATCH_RETRY),
      Stream.as(undefined),
      Stream.ignoreCause({ log: true }),
    );
  const fileReady = yield* Deferred.make<void>();
  const targetReady = yield* Deferred.make<void>();
  // A linked file (dotfiles) is edited in its target's directory, which the watch above never sees.
  // That watch follows the directory's inode, so the parent watch re-registers it whenever it is
  // replaced, or whenever the parent watch itself registers, since a replacement may precede it.
  const targetEvents = SubscriptionRef.changes(target).pipe(
    Stream.changes,
    Stream.switchMap((linked) =>
      linked === ownPath
        ? Stream.fromEffect(Deferred.succeed(targetReady, undefined)).pipe(Stream.drain)
        : watchDirectoryReplacements(
            (parentReady) => watchFile(path.dirname(linked), parentReady),
            watchFile(linked, targetReady),
          ),
    ),
  );
  yield* Stream.merge(watchFile(filePath, fileReady), targetEvents).pipe(
    // A save emits several events, and fs.watch can fire before content is flushed.
    Stream.debounce(Duration.millis(100)),
    Stream.runForEach(() => refresh),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );
  // Read once the watches are registered, so an edit in between is not missed.
  yield* Deferred.await(fileReady);
  yield* Deferred.await(targetReady);
  yield* refresh;
  return service;
});

export const layer = Layer.effect(ClientSettingsFile, make);
