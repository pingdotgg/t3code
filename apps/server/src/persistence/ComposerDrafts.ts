import * as HostProcess from "@t3tools/shared/HostProcess";
import { ComposerDraftDocument, ComposerDraftStorageError } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ServerConfig from "../config.ts";

type Document = typeof ComposerDraftDocument.Type;
export class ComposerDrafts extends Context.Service<
  ComposerDrafts,
  {
    readonly read: Effect.Effect<Document, ComposerDraftStorageError>;
    readonly save: (input: {
      readonly revision: number;
      readonly content: string;
    }) => Effect.Effect<Document, ComposerDraftStorageError>;
  }
>()("t3/persistence/ComposerDrafts") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const file = path.join(config.stateDir, "composer-drafts.json");
  const lock = yield* Semaphore.make(1);
  const codec = Schema.fromJsonString(ComposerDraftDocument);
  const decode = Schema.decodeUnknownEffect(codec);
  const encode = Schema.encodeEffect(codec);
  const read = fs.readFileString(file).pipe(
    Effect.flatMap(decode),
    Effect.catchIf(
      (error) => "reason" in error && error.reason._tag === "NotFound",
      () => Effect.succeed({ revision: 0, content: null } as Document),
    ),
    Effect.mapError(
      (cause) =>
        new ComposerDraftStorageError({ message: "Could not read drafts from the server.", cause }),
    ),
  );
  const save = Effect.fn("ComposerDrafts.save")(function* (input: {
    readonly revision: number;
    readonly content: string;
  }) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* read;
        if (current.revision !== input.revision)
          return yield* new ComposerDraftStorageError({
            message: "Drafts changed on another client. Reload before saving.",
          });
        const document = { revision: current.revision + 1, content: input.content };
        const contents = yield* encode(document).pipe(
          Effect.mapError(
            (cause) =>
              new ComposerDraftStorageError({ message: "Could not encode server drafts.", cause }),
          ),
        );
        yield* writeFileStringAtomically({
          filePath: file,
          contents,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.mapError(
            (cause) =>
              new ComposerDraftStorageError({
                message: "Could not save drafts on the server.",
                cause,
              }),
          ),
        );
        return document;
      }),
    );
  });
  return ComposerDrafts.of({ read, save });
});
export const layer = Layer.effect(ComposerDrafts, make);
