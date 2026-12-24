import { DesktopClientStorageModeSchema } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

const Preference = Schema.fromJsonString(Schema.Struct({ mode: DesktopClientStorageModeSchema }));
const encodePreference = Schema.encodeEffect(Preference);

export class DesktopClientStorageConfigurationError extends Schema.TaggedError<DesktopClientStorageConfigurationError>()(
  "DesktopClientStorageConfigurationError",
  { message: Schema.String },
) {}

export class DesktopClientStorageError extends Schema.TaggedError<DesktopClientStorageError>()(
  "DesktopClientStorageError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not write the desktop client storage preference.";
  }
}

// Never fails, so a damaged file or a mode from a newer release cannot stop the app from starting.
// A preference that exists but can't be read keeps storage in memory rather than writing to disk.
export const readPreference = Effect.fn("desktop.clientStorage.readPreference")(function* (
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Preference)),
    Effect.map((preference) => preference.mode),
    Effect.catchIf(
      (error) => "reason" in error && error.reason._tag === "NotFound",
      () => Effect.succeed("persistent" as const),
    ),
    Effect.catch((cause) =>
      Effect.logWarning("Unreadable client storage preference; using memory-only storage", {
        file,
        cause,
      }).pipe(Effect.as("memory" as const)),
    ),
  );
});

export const writePreference = Effect.fn("desktop.clientStorage.writePreference")(function* (
  file: string,
  mode: typeof DesktopClientStorageModeSchema.Type,
) {
  const contents = yield* encodePreference({ mode });
  yield* writeFileStringAtomically({ filePath: file, contents }).pipe(
    Effect.mapError((cause) => new DesktopClientStorageError({ cause })),
  );
});
