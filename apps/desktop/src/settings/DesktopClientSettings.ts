import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
  type ClientSettingsPatch,
  type ClientSettingsPatchResult,
} from "@t3tools/contracts";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

const ClientSettingsJson = fromLenientJson(ClientSettingsSchema);
const decodeClientSettingsDocument = Schema.decodeEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeClientSettingsValue = Schema.decodeUnknownEffect(ClientSettingsSchema);
const decodeClientSettingsJson = Effect.fnUntraced(function* (raw: string) {
  const document = yield* decodeClientSettingsDocument(raw);
  // Select the shape before validation so invalid legacy settings cannot become defaults.
  return yield* decodeClientSettingsValue(
    Object.hasOwn(document, "settings") ? document.settings : document,
  );
});
const encodeClientSettingsJson = Schema.encodeEffect(ClientSettingsJson);

export class DesktopClientSettingsReadError extends Schema.TaggedError<DesktopClientSettingsReadError>()(
  "DesktopClientSettingsReadError",
  {
    operation: Schema.Literals(["read-file", "decode-document"]),
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop client settings read failed during ${this.operation} at ${this.path}.`;
  }
}

const DesktopClientSettingsWriteOperation = Schema.Literals([
  "create-temporary-file-name",
  "resolve-symlink",
  "encode-document",
  "create-directory",
  "write-temporary-file",
  "replace-settings-file",
]);

export class DesktopClientSettingsWriteError extends Schema.TaggedError<DesktopClientSettingsWriteError>()(
  "DesktopClientSettingsWriteError",
  {
    operation: DesktopClientSettingsWriteOperation,
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop client settings write failed during ${this.operation} at ${this.path}.`;
  }
}

function deepJsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((value, index) => deepJsonEqual(value, right[index]));
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj);
  if (leftKeys.length !== Object.keys(rightObj).length) return false;
  return leftKeys.every(
    (key) => Object.hasOwn(rightObj, key) && deepJsonEqual(leftObj[key], rightObj[key]),
  );
}

function expectedMatchesSettings(
  current: ClientSettings,
  expected: ClientSettingsPatch | undefined,
): boolean {
  if (expected === undefined) return true;
  return Object.entries(expected).every(([key, value]) =>
    deepJsonEqual(current[key as keyof ClientSettings], value),
  );
}

export class DesktopClientSettings extends Context.Service<
  DesktopClientSettings,
  {
    readonly get: Effect.Effect<Option.Option<ClientSettings>, DesktopClientSettingsReadError>;
    readonly set: <E2 = never, R2 = never>(
      settings: ClientSettings,
      onCommitted?: (committed: ClientSettings) => Effect.Effect<void, E2, R2>,
    ) => Effect.Effect<void, DesktopClientSettingsWriteError | E2, R2>;
    readonly patch: <E2 = never, R2 = never>(
      patch: ClientSettingsPatch,
      options?: {
        readonly expected?: ClientSettingsPatch | undefined;
        readonly onCommitted?:
          | ((committed: ClientSettings) => Effect.Effect<void, E2, R2>)
          | undefined;
      },
    ) => Effect.Effect<
      ClientSettingsPatchResult,
      DesktopClientSettingsReadError | DesktopClientSettingsWriteError | E2,
      R2
    >;
  }
>()("@t3tools/desktop/settings/DesktopClientSettings") {}

const readClientSettings = (
  fileSystem: FileSystem.FileSystem,
  settingsPath: string,
): Effect.Effect<Option.Option<ClientSettings>, DesktopClientSettingsReadError> =>
  fileSystem.readFileString(settingsPath).pipe(
    Effect.asSome,
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed(Option.none<string>())
          : Effect.logWarning("Could not read desktop client settings.", cause).pipe(
              Effect.annotateLogs({ settingsPath }),
              Effect.andThen(
                Effect.fail(
                  new DesktopClientSettingsReadError({
                    operation: "read-file",
                    path: settingsPath,
                    cause,
                  }),
                ),
              ),
            ),
    }),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(Option.none<ClientSettings>()),
        onSome: (raw) =>
          decodeClientSettingsJson(raw).pipe(
            Effect.asSome,
            Effect.catchTags({
              SchemaError: (cause) =>
                Effect.logWarning("Could not decode desktop client settings.", cause).pipe(
                  Effect.annotateLogs({ settingsPath }),
                  Effect.andThen(
                    Effect.fail(
                      new DesktopClientSettingsReadError({
                        operation: "decode-document",
                        path: settingsPath,
                        cause,
                      }),
                    ),
                  ),
                ),
            }),
          ),
      }),
    ),
  );

const writeClientSettings = Effect.fnUntraced(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly settingsPath: string;
  readonly settings: ClientSettings;
  readonly suffix: string;
}): Effect.fn.Return<void, DesktopClientSettingsWriteError> {
  const targetPath = yield* resolveSymlinkTarget(input.settingsPath).pipe(
    Effect.provideService(FileSystem.FileSystem, input.fileSystem),
    Effect.provideService(Path.Path, input.path),
    Effect.mapError(
      (cause) =>
        new DesktopClientSettingsWriteError({
          operation: "resolve-symlink",
          path: input.settingsPath,
          cause,
        }),
    ),
  );
  const directory = input.path.dirname(targetPath);
  const tempPath = `${targetPath}.${process.pid}.${input.suffix}.tmp`;
  const encoded = yield* encodeClientSettingsJson(input.settings).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopClientSettingsWriteError({
          operation: "encode-document",
          path: input.settingsPath,
          cause,
        }),
    ),
  );
  yield* input.fileSystem.makeDirectory(directory, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopClientSettingsWriteError({
          operation: "create-directory",
          path: directory,
          cause,
        }),
    ),
  );
  yield* Effect.gen(function* () {
    yield* input.fileSystem.writeFileString(tempPath, `${encoded}\n`).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopClientSettingsWriteError({
            operation: "write-temporary-file",
            path: tempPath,
            cause,
          }),
      ),
    );
    yield* input.fileSystem.rename(tempPath, targetPath).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopClientSettingsWriteError({
            operation: "replace-settings-file",
            path: input.settingsPath,
            cause,
          }),
      ),
    );
  }).pipe(Effect.ensuring(input.fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)));
});

export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const writeMutex = yield* Semaphore.make(1);

  // Untraced because callers `set`/`patch` already provide the settings-write tracing boundary.
  const writeUnlocked = Effect.fnUntraced(function* (settings: ClientSettings) {
    const suffix = (yield* random.uuidV4()).replace(/-/g, "");
    yield* writeClientSettings({
      fileSystem,
      path,
      settingsPath: environment.clientSettingsPath,
      settings,
      suffix,
    });
  });

  return DesktopClientSettings.of({
    get: readClientSettings(fileSystem, environment.clientSettingsPath).pipe(
      Effect.withSpan("desktop.clientSettings.get"),
    ),
    set: Effect.fn("desktop.clientSettings.set")(function* <E2 = never, R2 = never>(
      settings: ClientSettings,
      onCommitted?: (committed: ClientSettings) => Effect.Effect<void, E2, R2>,
    ) {
      yield* writeMutex.withPermits(1)(
        Effect.gen(function* () {
          yield* writeUnlocked(settings);
          if (onCommitted !== undefined) {
            yield* onCommitted(settings);
          }
        }),
      );
    }),
    patch: Effect.fn("desktop.clientSettings.patch")(function* <E2 = never, R2 = never>(
      patch: ClientSettingsPatch,
      options?: {
        readonly expected?: ClientSettingsPatch | undefined;
        readonly onCommitted?:
          | ((committed: ClientSettings) => Effect.Effect<void, E2, R2>)
          | undefined;
      },
    ) {
      return yield* writeMutex.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* readClientSettings(fileSystem, environment.clientSettingsPath);
          const latest: ClientSettings = {
            ...DEFAULT_CLIENT_SETTINGS,
            ...(Option.isSome(current) ? current.value : {}),
          };
          if (!expectedMatchesSettings(latest, options?.expected)) {
            return { applied: false, settings: latest };
          }
          const merged: ClientSettings = { ...latest, ...patch };
          yield* writeUnlocked(merged);
          if (options?.onCommitted !== undefined) {
            yield* options.onCommitted(merged);
          }
          return { applied: true, settings: merged };
        }),
      );
    }),
  });
});

export const layer = Layer.effect(DesktopClientSettings, make);

export const layerTest = (initialSettings: Option.Option<ClientSettings> = Option.none()) =>
  Layer.effect(
    DesktopClientSettings,
    Effect.gen(function* () {
      const settingsRef = yield* Ref.make(initialSettings);
      const writeMutex = yield* Semaphore.make(1);
      return DesktopClientSettings.of({
        get: Ref.get(settingsRef),
        set: Effect.fn("DesktopClientSettings.set")(function* <E2 = never, R2 = never>(
          settings: ClientSettings,
          onCommitted?: (committed: ClientSettings) => Effect.Effect<void, E2, R2>,
        ) {
          yield* writeMutex.withPermits(1)(
            Effect.gen(function* () {
              yield* Ref.set(settingsRef, Option.some(settings));
              if (onCommitted !== undefined) {
                yield* onCommitted(settings);
              }
            }),
          );
        }),
        patch: Effect.fn("DesktopClientSettings.patch")(function* <E2 = never, R2 = never>(
          patch: ClientSettingsPatch,
          options?: {
            readonly expected?: ClientSettingsPatch | undefined;
            readonly onCommitted?:
              | ((committed: ClientSettings) => Effect.Effect<void, E2, R2>)
              | undefined;
          },
        ) {
          return yield* writeMutex.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* Ref.get(settingsRef);
              const latest: ClientSettings = {
                ...DEFAULT_CLIENT_SETTINGS,
                ...(Option.isSome(current) ? current.value : {}),
              };
              if (!expectedMatchesSettings(latest, options?.expected)) {
                return { applied: false, settings: latest };
              }
              const merged: ClientSettings = { ...latest, ...patch };
              yield* Ref.set(settingsRef, Option.some(merged));
              if (options?.onCommitted !== undefined) {
                yield* options.onCommitted(merged);
              }
              return { applied: true, settings: merged };
            }),
          );
        }),
      });
    }),
  );
