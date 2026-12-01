import {
  IsoDateTime,
  NonNegativeInt,
  PluginBoardColumn,
  PluginCardError,
  TrimmedNonEmptyString,
  type PluginBoardMoveInput,
  type PluginBoardMoveResult,
  type PluginBoardPlacement,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { isInitiativeSlug } from "../live/dispatchLiveSummary.ts";

export interface BoardPlacements {
  readonly revision: number;
  readonly placements: ReadonlyArray<PluginBoardPlacement>;
  /** Why the file could not be read; moves are refused while it is set. */
  readonly unreadable: string | null;
}

const BoardFile = Schema.Struct({
  version: Schema.Literal(1),
  revision: NonNegativeInt,
  placements: Schema.Record(
    TrimmedNonEmptyString,
    Schema.Struct({ column: PluginBoardColumn, movedAt: IsoDateTime }),
  ),
});
type BoardFile = typeof BoardFile.Type;

const BoardFileJson = Schema.fromJsonString(BoardFile);
const decodeBoardFile = Schema.decodeEffect(BoardFileJson);
const encodeBoardFile = Schema.encodeEffect(BoardFileJson);

type FileState =
  | { readonly kind: "ok"; readonly file: BoardFile }
  | { readonly kind: "unreadable"; readonly reason: string };

const EMPTY_FILE: BoardFile = { version: 1, revision: 0, placements: {} };

export const boardPlacementPath = (stateDir: string) => `${stateDir}/board.json`;

const asPlacements = (state: FileState): BoardPlacements =>
  state.kind === "ok"
    ? {
        revision: state.file.revision,
        placements: Object.entries(state.file.placements).map(([slug, placement]) => ({
          slug,
          ...placement,
        })),
        unreadable: null,
      }
    : { revision: 0, placements: [], unreadable: state.reason };

export const makeBoardPlacementStore = Effect.fn("BoardPlacementStore.make")(function* (
  filePath: string,
): Effect.fn.Return<
  {
    readonly read: Effect.Effect<BoardPlacements>;
    readonly move: (
      input: PluginBoardMoveInput,
    ) => Effect.Effect<PluginBoardMoveResult, PluginCardError>;
    readonly changes: Stream.Stream<void>;
  },
  never,
  FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const permit = yield* Semaphore.make(1);
  const changes = yield* Effect.acquireRelease(PubSub.unbounded<void>(), PubSub.shutdown);

  // An unreadable file must never be treated as empty: the next move would overwrite it.
  const load = fs.readFileString(filePath).pipe(
    Effect.flatMap((contents) => decodeBoardFile(contents)),
    Effect.map((file): FileState => ({ kind: "ok", file })),
    Effect.catchTags({
      PlatformError: (error) =>
        Effect.succeed<FileState>(
          error.reason._tag === "NotFound"
            ? { kind: "ok", file: EMPTY_FILE }
            : { kind: "unreadable", reason: error.message },
        ),
      SchemaError: (error) =>
        Effect.succeed<FileState>({ kind: "unreadable", reason: error.message.trim() }),
    }),
  );

  const read = Effect.fn("BoardPlacementStore.read")(function* () {
    return asPlacements(yield* load);
  });

  const writeFile = (file: BoardFile) =>
    encodeBoardFile(file).pipe(
      Effect.flatMap((contents) =>
        writeFileStringAtomically({ filePath, contents: `${contents}\n` }),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new PluginCardError({
            reason: "source-failed",
            detail: "The board's placements could not be saved.",
            cause,
          }),
      ),
    );

  const move = Effect.fn("BoardPlacementStore.move")(function* (input: PluginBoardMoveInput) {
    if (!isInitiativeSlug(input.slug)) {
      return yield* new PluginCardError({
        reason: "source-failed",
        detail: "That is not a valid initiative name.",
      });
    }
    return yield* permit.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* load;
        if (state.kind === "unreadable") {
          return yield* new PluginCardError({
            reason: "placement-unreadable",
            detail: state.reason,
          });
        }
        const { file } = state;
        if (file.revision !== input.expectedRevision) {
          return yield* new PluginCardError({
            reason: "placement-conflict",
            detail: `Current revision is ${file.revision}.`,
          });
        }
        const movedAt = DateTime.formatIso(yield* DateTime.now);
        const next: BoardFile = {
          version: 1,
          revision: file.revision + 1,
          placements: { ...file.placements, [input.slug]: { column: input.column, movedAt } },
        };
        yield* writeFile(next);
        yield* PubSub.publish(changes, undefined);
        return { revision: next.revision } satisfies PluginBoardMoveResult;
      }),
    );
  });

  return {
    read: read(),
    move,
    changes: Stream.fromPubSub(changes),
  };
});
