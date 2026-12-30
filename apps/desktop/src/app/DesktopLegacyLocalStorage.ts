import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import { readChromiumLocalStorage } from "./chromiumLocalStorage.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import {
  PACKAGED_DEFAULT_PROFILE_NAME,
  V1_LOCAL_STORAGE_MARKER,
  V2_LOCAL_STORAGE_MIGRATION_MARKER,
} from "./DesktopUserData.ts";

/** Reads the V1 profile without opening it in Chromium, even while V1 runs. */
export class DesktopLegacyLocalStorage extends Context.Service<
  DesktopLegacyLocalStorage,
  {
    readonly load: (userDataPath: string) => Effect.Effect<void>;
    readonly take: Effect.Effect<Option.Option<Readonly<Record<string, string>>>>;
    readonly complete: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopLegacyLocalStorage") {}

const V1_PROFILE_NAMES = ["T3 Code (Alpha)", "t3code"];

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const items = yield* Ref.make(Option.none<Readonly<Record<string, string>>>());
  const markerPath = yield* Ref.make(Option.none<string>());
  const v2MigrationMarkerPath = yield* Ref.make(Option.none<string>());

  /** Newest file mtime in a directory; appending to a log leaves the directory's own mtime alone. */
  const newestFileMtime = Effect.fn("DesktopLegacyLocalStorage.newestFileMtime")(
    function* (directory: string) {
      let newest = 0;
      for (const name of yield* fs.readDirectory(directory)) {
        const info = yield* fs.stat(path.join(directory, name)).pipe(Effect.option);
        if (Option.isNone(info)) continue;
        const mtime = Option.match(info.value.mtime, {
          onNone: () => 0,
          onSome: (date) => date.getTime(),
        });
        newest = Math.max(newest, mtime);
      }
      return newest;
    },
    (effect, _directory) => effect.pipe(Effect.option),
  );

  const findV1LocalStorage = Effect.gen(function* () {
    let newest: { readonly directory: string; readonly mtime: number } | null = null;
    for (const name of V1_PROFILE_NAMES) {
      const directory = path.join(environment.appDataDirectory, name, "Local Storage", "leveldb");
      const mtime = yield* newestFileMtime(directory);
      if (Option.isNone(mtime)) continue;
      if (newest === null || mtime.value > newest.mtime) newest = { directory, mtime: mtime.value };
    }
    return newest?.directory ?? null;
  });

  const writeMarker = Effect.gen(function* () {
    const marker = yield* Ref.get(markerPath);
    if (Option.isNone(marker)) return;
    yield* fs
      .writeFileString(marker.value, "")
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not record the V1 Local Storage import", error),
        ),
      );
    const pendingV2Marker = yield* Ref.get(v2MigrationMarkerPath);
    if (Option.isSome(pendingV2Marker)) {
      yield* fs.remove(pendingV2Marker.value, { force: true }).pipe(Effect.ignore);
    }
  });

  const load = Effect.fn("desktop.legacyLocalStorage.load")(function* (userDataPath: string) {
    if (environment.isDevelopment) return;
    const marker = path.join(userDataPath, V1_LOCAL_STORAGE_MARKER);
    if (yield* fs.exists(marker).pipe(Effect.orElseSucceed(() => true))) return;
    yield* Ref.set(markerPath, Option.some(marker));

    const defaultV2Path = path.join(environment.appDataDirectory, PACKAGED_DEFAULT_PROFILE_NAME);
    const normalize = (value: string) =>
      environment.platform === "win32" ? value.toLowerCase() : value;
    const isCustomProfile =
      normalize(path.resolve(userDataPath)) !== normalize(path.resolve(defaultV2Path));
    const v2MigrationMarker = path.join(userDataPath, V2_LOCAL_STORAGE_MIGRATION_MARKER);
    let directory: string | null = null;
    if (isCustomProfile) {
      if (yield* fs.exists(v2MigrationMarker).pipe(Effect.orElseSucceed(() => false))) {
        yield* Ref.set(v2MigrationMarkerPath, Option.some(v2MigrationMarker));
        const v2LocalStorage = path.join(defaultV2Path, "Local Storage", "leveldb");
        if (yield* fs.exists(v2LocalStorage).pipe(Effect.orElseSucceed(() => false))) {
          directory = v2LocalStorage;
        }
      } else {
        // Once V2 has already been initialized, a new custom profile must not resurrect stale V1 drafts.
        const v2AlreadyExists =
          (yield* fs
            .exists(path.join(defaultV2Path, V1_LOCAL_STORAGE_MARKER))
            .pipe(Effect.orElseSucceed(() => false))) ||
          (yield* fs
            .exists(path.join(defaultV2Path, "Local Storage", "leveldb"))
            .pipe(Effect.orElseSucceed(() => false)));
        if (v2AlreadyExists) return yield* writeMarker;
        directory = yield* findV1LocalStorage;
      }
    } else {
      directory = yield* findV1LocalStorage;
    }
    if (directory === null) return yield* writeMarker;
    const origin = ElectronProtocol.getDesktopUrl(false).replace(/\/$/, "");
    const read = yield* readChromiumLocalStorage(directory, origin).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.tapError((error) =>
        Effect.logWarning("Could not read V1 Local Storage; will retry next launch", error),
      ),
      Effect.option,
    );
    if (Option.isNone(read)) return;
    yield* Effect.logInfo("V1 Local Storage ready to import", {
      directory,
      keys: read.value.size,
    });
    yield* Ref.set(items, Option.some(Object.fromEntries(read.value)));
  });

  return DesktopLegacyLocalStorage.of({
    load,
    take: Ref.getAndSet(items, Option.none()),
    complete: writeMarker,
  });
});

export const layer = Layer.effect(DesktopLegacyLocalStorage, make);
