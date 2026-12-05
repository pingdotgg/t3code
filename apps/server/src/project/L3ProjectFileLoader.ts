import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { L3_PROJECT_FILE_NAME, type L3ProjectFile } from "@l3tools/contracts";
import { L3ProjectFileFromJson } from "@l3tools/shared/l3ProjectFile";
import { LEGACY_PROJECT_FILE_NAME } from "@l3tools/shared/legacyT3";

const decodeL3ProjectFileJson = Schema.decodeEffect(L3ProjectFileFromJson);

export class L3ProjectFileLoadError extends Schema.TaggedError<L3ProjectFileLoadError>()(
  "L3ProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} project file at ${this.filePath}.`;
  }
}

export class L3ProjectFileLoader extends Context.Service<
  L3ProjectFileLoader,
  {
    /** Never fails; missing/unreadable/invalid files return none, with warnings for invalid files. */
    readonly load: (workspaceRoot: string) => Effect.Effect<Option.Option<L3ProjectFile>>;
  }
>()("l3/project/L3ProjectFileLoader") {}

const logL3ProjectFileLoadError = (error: L3ProjectFileLoadError) =>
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

  const load: L3ProjectFileLoader["Service"]["load"] = Effect.fn("L3ProjectFileLoader.load")(
    function* (workspaceRoot) {
      for (const fileName of [L3_PROJECT_FILE_NAME, LEGACY_PROJECT_FILE_NAME]) {
        const filePath = path.join(workspaceRoot, fileName);
        const raw = yield* Effect.result(fileSystem.readFileString(filePath));
        if (raw._tag === "Failure") {
          if (raw.failure.reason._tag === "NotFound") continue;
          yield* logL3ProjectFileLoadError(
            new L3ProjectFileLoadError({
              operation: "read",
              workspaceRoot,
              filePath,
              cause: raw.failure,
            }),
          );
          return Option.none<L3ProjectFile>();
        }
        return yield* decodeL3ProjectFileJson(raw.success).pipe(
          Effect.asSome,
          Effect.catchTags({
            SchemaError: (error) =>
              logL3ProjectFileLoadError(
                new L3ProjectFileLoadError({
                  operation: "decode",
                  workspaceRoot,
                  filePath,
                  cause: error,
                }),
              ).pipe(Effect.as(Option.none<L3ProjectFile>())),
          }),
        );
      }
      return Option.none<L3ProjectFile>();
    },
  );

  return L3ProjectFileLoader.of({ load });
});

export const layer = Layer.effect(L3ProjectFileLoader, make);
