import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const SemverVersion = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u));
const PersistedLocalProbe = Schema.fromJsonString(
  Schema.Struct({
    executablePath: Schema.String,
    fingerprint: Schema.String,
    version: SemverVersion,
  }),
);
const decodePersistedLocalProbe = Schema.decodeEffect(PersistedLocalProbe);
const encodePersistedLocalProbe = Schema.encodeEffect(PersistedLocalProbe);

export const isLauncherExecutable = Effect.fn("localBinaryProbe.isLauncherExecutable")(
  function* (input: {
    readonly realExecutablePath: string;
    readonly platform: NodeJS.Platform;
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
  }) {
    const { realExecutablePath, platform, fs, path } = input;
    if (/^(?:volta-shim|mise|aqua-proxy)(?:\.exe)?$/iu.test(path.basename(realExecutablePath))) {
      return true;
    }
    if (platform === "win32") {
      if (path.extname(realExecutablePath).toLowerCase() !== ".exe") return true;
      for (const extension of [".bunx", ".shim"]) {
        const marker = yield* fs
          .stat(realExecutablePath.slice(0, -4) + extension)
          .pipe(Effect.option);
        if (
          Option.isSome(marker) &&
          marker.value.type === "File" &&
          Number(marker.value.size) > 0
        ) {
          return true;
        }
      }
      return false;
    }
    const header = yield* fs.open(realExecutablePath, { flag: "r" }).pipe(
      Effect.flatMap((file) => file.readAlloc(2)),
      Effect.orElseSucceed(() => Option.none()),
    );
    return Option.isSome(header) && header.value[0] === 0x23 && header.value[1] === 0x21;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => false),
);

export function localBinaryFingerprint(input: {
  readonly realExecutablePath: string;
  readonly info: FileSystem.File.Info;
  readonly extra?: string | null;
}) {
  return `${input.realExecutablePath}:${input.info.size}:${Option.getOrUndefined(input.info.mtime)?.getTime()}:${Option.getOrUndefined(input.info.ino)}:${input.extra ?? ""}`;
}

export interface LocalBinaryProbeCache<T = string> {
  readonly probe: (input: {
    readonly executablePath: string;
    readonly cacheKey?: string;
    readonly fingerprint: string;
    readonly persists: boolean;
    readonly run: Effect.Effect<T | null>;
  }) => Effect.Effect<T | null>;
  readonly clear: () => void;
}

const DEFAULT_RETRY_AFTER_MS = 60_000;
const DEFAULT_LAUNCHER_TTL_MS = 5 * 60_000;

export function makeLocalBinaryProbeCache<T = string>(input: {
  readonly probePath: string;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly toPersisted?: (value: T) => string | null;
  readonly fromPersisted?: (version: string) => T;
  readonly shouldRetry?: (value: T | null) => boolean;
  readonly retryAfterMs?: number;
  readonly launcherTtlMs?: number;
}): LocalBinaryProbeCache<T> {
  const { probePath, fs, path, shouldRetry } = input;
  const retryAfterMs = input.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS;
  const launcherTtlMs = input.launcherTtlMs ?? DEFAULT_LAUNCHER_TTL_MS;
  const toPersisted =
    input.toPersisted ?? ((value: T) => (typeof value === "string" ? value : null));
  const fromPersisted = input.fromPersisted ?? ((version: string) => version as unknown as T);
  const cache = new Map<
    string,
    { readonly fingerprint: string; readonly value: T | null; readonly expiresAt: number | null }
  >();
  const inFlight = new Map<string, Effect.Effect<T | null>>();
  let generation = 0;

  const readPersisted = (executablePath: string, fingerprint: string) =>
    fs.readFileString(probePath).pipe(
      Effect.flatMap(decodePersistedLocalProbe),
      Effect.map((record) =>
        record.executablePath === executablePath && record.fingerprint === fingerprint
          ? fromPersisted(record.version)
          : null,
      ),
      Effect.orElseSucceed(() => null),
    );

  return {
    probe: Effect.fn("localBinaryProbe.probe")(function* ({
      executablePath,
      cacheKey = executablePath,
      fingerprint,
      persists,
      run,
    }) {
      const startGeneration = generation;
      const now = yield* Clock.currentTimeMillis;
      const cached = cache.get(cacheKey);
      if (
        cached?.fingerprint === fingerprint &&
        (cached.expiresAt === null || now < cached.expiresAt)
      ) {
        return cached.value;
      }
      const inFlightKey = `${startGeneration}\0${cacheKey}\0${fingerprint}`;
      const existing = inFlight.get(inFlightKey);
      if (existing !== undefined) {
        return yield* existing;
      }
      let createdProbe: Effect.Effect<T | null> | undefined;
      const executeProbe = Effect.gen(function* () {
        const persisted = persists ? yield* readPersisted(executablePath, fingerprint) : null;
        if (persisted !== null) {
          if (generation === startGeneration) {
            cache.set(cacheKey, { fingerprint, value: persisted, expiresAt: null });
          }
          return persisted;
        }
        const value = yield* run;
        if (generation !== startGeneration) {
          return value;
        }
        const persistedVersion = value !== null && persists ? toPersisted(value) : null;
        // Only successful probes persist, so a slow or failed one is retried on the next start.
        if (persistedVersion !== null) {
          yield* fs.makeDirectory(path.dirname(probePath), { recursive: true }).pipe(
            Effect.andThen(
              encodePersistedLocalProbe({ executablePath, fingerprint, version: persistedVersion }),
            ),
            Effect.flatMap((record) => fs.writeFileString(probePath, record)),
            Effect.ignore,
          );
        }
        if (generation === startGeneration) {
          const ttlMs = shouldRetry?.(value) ? retryAfterMs : persists ? null : launcherTtlMs;
          const expiresAt = ttlMs === null ? null : (yield* Clock.currentTimeMillis) + ttlMs;
          cache.set(cacheKey, { fingerprint, value, expiresAt });
        }
        return value;
      }).pipe(
        Effect.onExit(() =>
          Effect.sync(() => {
            if (createdProbe !== undefined && inFlight.get(inFlightKey) === createdProbe) {
              inFlight.delete(inFlightKey);
            }
          }),
        ),
      );
      const shared = yield* executeProbe.pipe(
        Effect.cachedWithTTL((exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero)),
        Effect.map((created) => {
          const current = inFlight.get(inFlightKey);
          if (current !== undefined) return current;
          createdProbe = created;
          inFlight.set(inFlightKey, created);
          return created;
        }),
      );
      return yield* shared;
    }),
    clear: () => {
      generation += 1;
      cache.clear();
      inFlight.clear();
    },
  };
}
