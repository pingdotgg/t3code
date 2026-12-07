import {
  IsoDateTime,
  NonNegativeInt,
  PLUGIN_BOARD_LANES,
  PluginBoardColumn,
  PluginCardError,
  TrimmedNonEmptyString,
  type PluginBoardCard,
  type PluginBoardEdit,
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
import {
  BoardFileV2,
  type BoardFileCard,
  type BoardObservation,
  bySlug,
  emptyBoardFile,
  laneOf,
  reconcileBoard,
} from "./boardReconcile.ts";

export interface BoardPlacements {
  readonly revision: number;
  /** Every lane's cards, in lane order and then top to bottom. */
  readonly cards: ReadonlyArray<PluginBoardCard>;
  /** The open lanes' cards. */
  readonly placements: ReadonlyArray<PluginBoardPlacement>;
  /** Why the file could not be read; edits are refused while it is set. */
  readonly unreadable: string | null;
}

type BoardExpectationKind = BoardFileV2["expect"][string]["kind"];

const BoardFileV1 = Schema.Struct({
  version: Schema.Literal(1),
  revision: NonNegativeInt,
  placements: Schema.Record(
    TrimmedNonEmptyString,
    Schema.Struct({ column: PluginBoardColumn, movedAt: IsoDateTime }),
  ),
});
type BoardFileV1 = typeof BoardFileV1.Type;

const decodeBoardFile = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Union([BoardFileV1, BoardFileV2])),
);
const encodeBoardFile = Schema.encodeEffect(Schema.fromJsonString(BoardFileV2));

type FileState =
  | { readonly kind: "ok"; readonly file: BoardFileV2 }
  | { readonly kind: "unreadable"; readonly reason: string };

export const boardPlacementPath = (stateDir: string) => `${stateDir}/board.json`;

const compareStrings = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const migrateV1 = (file: BoardFileV1): BoardFileV2 => {
  const lanes = { parked: [], later: [], next: [], now: [], done: [] } as {
    [Lane in keyof BoardFileV2["lanes"]]: Array<string>;
  };
  const newestFirst = Object.entries(file.placements).toSorted(
    ([leftSlug, left], [rightSlug, right]) =>
      Date.parse(right.movedAt) - Date.parse(left.movedAt) || compareStrings(leftSlug, rightSlug),
  );
  const cards: Record<string, BoardFileCard> = {};
  for (const [slug, placement] of newestFirst) {
    lanes[placement.column].push(slug);
    cards[slug] = {
      movedAt: placement.movedAt,
      movedItselfFrom: null,
      returnTo: null,
      closedAt: null,
      outcome: null,
      pairOpen: null,
    };
  }
  return { ...emptyBoardFile, revision: file.revision, lanes, cards };
};

const invariantBreak = (file: BoardFileV2): string | null => {
  const placed = PLUGIN_BOARD_LANES.flatMap((lane) => file.lanes[lane]);
  if (new Set(placed).size !== placed.length) return "A card is listed in more than one place.";
  const cards = Object.keys(file.cards);
  if (placed.length !== cards.length || !cards.every((slug) => placed.includes(slug))) {
    return "The lanes and the cards do not list the same initiatives.";
  }
  return null;
};

const asPlacements = (state: FileState): BoardPlacements => {
  if (state.kind === "unreadable") {
    return { revision: 0, cards: [], placements: [], unreadable: state.reason };
  }
  const { file } = state;
  const cards = PLUGIN_BOARD_LANES.flatMap((lane) =>
    file.lanes[lane].map((slug, index): PluginBoardCard => {
      const { movedAt, movedItselfFrom, returnTo, closedAt, outcome } = file.cards[slug]!;
      return { slug, lane, index, movedAt, movedItselfFrom, returnTo, closedAt, outcome };
    }),
  );
  return {
    revision: file.revision,
    cards,
    placements: cards.flatMap(({ slug, lane, movedAt }) =>
      lane === "done" ? [] : [{ slug, column: lane, movedAt }],
    ),
    unreadable: null,
  };
};

const asEdit = (input: PluginBoardMoveInput): PluginBoardEdit =>
  "edit" in input
    ? input.edit
    : {
        kind: "move",
        slug: input.slug,
        lane: input.column,
        index: Number.MAX_SAFE_INTEGER,
      };

const freshCard = (movedAt: string): BoardFileCard => ({
  movedAt,
  movedItselfFrom: null,
  returnTo: null,
  closedAt: null,
  outcome: null,
  pairOpen: null,
});

export const makeBoardPlacementStore = Effect.fn("BoardPlacementStore.make")(function* (
  filePath: string,
): Effect.fn.Return<
  {
    readonly read: Effect.Effect<BoardPlacements>;
    /** Applies the live read's evidence; it publishes nothing, since its caller is publishing. */
    readonly reconcile: (observed: BoardObservation) => Effect.Effect<BoardPlacements>;
    readonly edit: (
      input: PluginBoardMoveInput,
    ) => Effect.Effect<PluginBoardMoveResult, PluginCardError>;
    /** Marks a close or reopen as the Board's own until reconcile sees it or it expires. */
    readonly expect: (slug: string, kind: BoardExpectationKind) => Effect.Effect<void>;
    readonly clearExpectation: (slug: string, kind: BoardExpectationKind) => Effect.Effect<void>;
    readonly changes: Stream.Stream<void>;
  },
  never,
  FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const permit = yield* Semaphore.make(1);
  const changes = yield* Effect.acquireRelease(PubSub.unbounded<void>(), PubSub.shutdown);

  // An unreadable file must never be treated as empty: the next write would overwrite it.
  const load = fs.readFileString(filePath).pipe(
    Effect.flatMap((contents) => decodeBoardFile(contents)),
    Effect.map((decoded): FileState => {
      const file = decoded.version === 1 ? migrateV1(decoded) : decoded;
      const broken = invariantBreak(file);
      return broken === null ? { kind: "ok", file } : { kind: "unreadable", reason: broken };
    }),
    Effect.catchTags({
      PlatformError: (error) =>
        Effect.succeed<FileState>(
          error.reason._tag === "NotFound"
            ? { kind: "ok", file: emptyBoardFile }
            : { kind: "unreadable", reason: error.message },
        ),
      SchemaError: (error) =>
        Effect.succeed<FileState>({ kind: "unreadable", reason: error.message.trim() }),
    }),
  );

  const writeFile = (file: BoardFileV2) =>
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

  const read = Effect.fn("BoardPlacementStore.read")(function* () {
    return asPlacements(yield* load);
  });

  const reconcile = Effect.fn("BoardPlacementStore.reconcile")(function* (
    observed: BoardObservation,
  ) {
    return yield* permit.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* load;
        if (state.kind === "unreadable") return asPlacements(state);
        const reconciled = reconcileBoard(state.file, observed);
        if (reconciled === null) return asPlacements(state);
        const next = { ...reconciled, revision: state.file.revision + 1 };
        return yield* writeFile(next).pipe(
          Effect.as(asPlacements({ kind: "ok", file: next })),
          Effect.catch((cause) =>
            Effect.logWarning("The board could not save what the live read showed", {
              cause,
            }).pipe(Effect.as(asPlacements(state))),
          ),
        );
      }),
    );
  });

  const writeExpectations = (
    slug: string,
    update: (expect: BoardFileV2["expect"]) => BoardFileV2["expect"] | null,
  ) =>
    permit.withPermits(1)(
      Effect.gen(function* () {
        if (!isInitiativeSlug(slug)) return;
        const state = yield* load;
        if (state.kind === "unreadable") return;
        const expect = update(state.file.expect);
        if (expect === null) return;
        yield* writeFile({ ...state.file, expect });
      }),
    );

  const expect = Effect.fn("BoardPlacementStore.expect")(function* (
    slug: string,
    kind: BoardExpectationKind,
  ) {
    const at = DateTime.formatIso(yield* DateTime.now);
    yield* writeExpectations(slug, (current) => ({ ...current, [slug]: { kind, at } })).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("The board could not record a close or reopen it started", {
          slug,
          cause,
        }),
      ),
    );
  });

  const clearExpectation = Effect.fn("BoardPlacementStore.clearExpectation")(function* (
    slug: string,
    kind: BoardExpectationKind,
  ) {
    yield* writeExpectations(slug, (current) => {
      if (current[slug]?.kind !== kind) return null;
      const { [slug]: _cleared, ...rest } = current;
      return rest;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("The board could not clear a close or reopen it started", {
          slug,
          cause,
        }),
      ),
    );
  });

  const edit = Effect.fn("BoardPlacementStore.edit")(function* (input: PluginBoardMoveInput) {
    const change = asEdit(input);
    const { slug } = change;
    if (!isInitiativeSlug(slug)) {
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
        const unchanged = { revision: file.revision } satisfies PluginBoardMoveResult;
        if (change.kind !== "seen" && file.revision !== input.expectedRevision) {
          return yield* new PluginCardError({
            reason: "placement-conflict",
            detail: `Current revision is ${file.revision}.`,
          });
        }
        const now = DateTime.formatIso(yield* DateTime.now);
        const current = bySlug(file.cards, slug);
        const lane = laneOf(file.lanes, slug);
        const lanes = Object.fromEntries(
          PLUGIN_BOARD_LANES.map((entry) => [
            entry,
            file.lanes[entry].filter((listed) => listed !== slug),
          ]),
        ) as { [Lane in keyof BoardFileV2["lanes"]]: Array<string> };
        const { [slug]: _removed, ...otherCards } = file.cards;
        const offered = {
          ...file.known,
          [slug]: { firstSeenAt: bySlug(file.known, slug)?.firstSeenAt ?? now, offered: true },
        };

        let next: BoardFileV2;
        switch (change.kind) {
          case "seen": {
            if (current === undefined || current.movedItselfFrom === null) return unchanged;
            next = {
              ...file,
              cards: { ...file.cards, [slug]: { ...current, movedItselfFrom: null } },
            };
            break;
          }
          case "add": {
            if (current !== undefined) return unchanged;
            lanes.next.unshift(slug);
            next = {
              ...file,
              lanes,
              cards: { ...file.cards, [slug]: freshCard(now) },
              known: offered,
            };
            break;
          }
          case "remove": {
            next = { ...file, lanes, cards: otherCards, known: offered };
            break;
          }
          case "move": {
            if (lane === "done") {
              return yield* new PluginCardError({ reason: "board-card-closed" });
            }
            const target = lanes[change.lane];
            target.splice(Math.min(change.index, target.length), 0, slug);
            const card =
              current === undefined
                ? freshCard(now)
                : { ...current, movedAt: now, movedItselfFrom: null };
            next = { ...file, lanes, cards: { ...file.cards, [slug]: card }, known: offered };
            break;
          }
        }
        next = { ...next, revision: file.revision + 1 };
        yield* writeFile(next);
        yield* PubSub.publish(changes, undefined);
        return { revision: next.revision } satisfies PluginBoardMoveResult;
      }),
    );
  });

  return {
    read: read(),
    reconcile,
    edit,
    expect,
    clearExpectation,
    changes: Stream.fromPubSub(changes),
  };
});
