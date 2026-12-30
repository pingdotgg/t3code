import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { DUME_PROJECT_FILE_NAME, type DumeProjectFile } from "@dume/contracts/dumeProjectFile";
import { DumeProjectFileFromJson } from "@dume/shared/dumeProjectFile";

import { projectFileProbe } from "../workspace/WorkspacePaths.ts";

const decodeDumeProjectFileJson = Schema.decodeEffect(DumeProjectFileFromJson);

export class DumeProjectFileLoadError extends Schema.TaggedError<DumeProjectFileLoadError>()(
  "DumeProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} ${DUME_PROJECT_FILE_NAME} at ${this.filePath}.`;
  }
}

export class DumeProjectFileLoader extends Context.Service<
  DumeProjectFileLoader,
  {
    /**
     * Missing/unreadable/invalid files return none, with warnings for invalid files. Fails only when
     * the read timed out, because then the file may exist and callers must not cache its absence.
     */
    readonly load: (
      workspaceRoot: string,
    ) => Effect.Effect<Option.Option<DumeProjectFile>, DumeProjectFileLoadError>;
  }
>()("dume/project/DumeProjectFileLoader") {}

const logDumeProjectFileLoadError = (error: DumeProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: DumeProjectFileLoader["Service"]["load"] = Effect.fn("DumeProjectFileLoader.load")(
    function* (workspaceRoot) {
      const filePath = path.join(workspaceRoot, DUME_PROJECT_FILE_NAME);
      const raw = yield* projectFileProbe(fileSystem.readFileString(filePath)).pipe(
        Effect.asSome,
        Effect.catchTags({
          PlatformError: (error) => {
            if (error.reason._tag === "NotFound") return Effect.succeed(Option.none<string>());
            const failure = new DumeProjectFileLoadError({
              operation: "read",
              workspaceRoot,
              filePath,
              cause: error,
            });
            return error.reason._tag === "TimedOut"
              ? Effect.fail(failure)
              : logDumeProjectFileLoadError(failure).pipe(Effect.as(Option.none<string>()));
          },
        }),
      );
      if (Option.isNone(raw)) {
        return Option.none<DumeProjectFile>();
      }
      return yield* decodeDumeProjectFileJson(raw.value).pipe(
        Effect.asSome,
        Effect.catchTags({
          SchemaError: (error) =>
            logDumeProjectFileLoadError(
              new DumeProjectFileLoadError({
                operation: "decode",
                workspaceRoot,
                filePath,
                cause: error,
              }),
            ).pipe(Effect.as(Option.none<DumeProjectFile>())),
        }),
      );
    },
  );

  return DumeProjectFileLoader.of({ load });
});

export const layer = Layer.effect(DumeProjectFileLoader, make);
