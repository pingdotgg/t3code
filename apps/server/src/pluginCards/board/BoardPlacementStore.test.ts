import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { PluginCardError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { boardPlacementPath, makeBoardPlacementStore } from "./BoardPlacementStore.ts";

const MOVED_AT = "2026-03-04T05:06:07.000Z";

const setup = Effect.fn("BoardPlacementStore.test.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-board-" });
  const filePath = boardPlacementPath(stateDir);
  const store = yield* makeBoardPlacementStore(filePath);
  yield* TestClock.setTime(Date.parse(MOVED_AT));
  const write = (contents: string) => fs.writeFileString(filePath, contents);
  const bytes = fs.readFileString(filePath);
  return { fs, path, stateDir, filePath, store, write, bytes };
});

const failureOf = <A>(exit: Exit.Exit<A, PluginCardError>) => {
  if (!Exit.isFailure(exit)) return undefined;
  const error = Exit.findErrorOption(exit);
  return Option.isSome(error) ? error.value : undefined;
};

it.layer(NodeServices.layer)("BoardPlacementStore", (it) => {
  it.effect("keeps the board file at board.json inside the state directory", () =>
    Effect.gen(function* () {
      expect(boardPlacementPath("/state/dir")).toBe("/state/dir/board.json");
    }),
  );

  it.effect("reads revision 0 with no placements when the file does not exist", () =>
    Effect.gen(function* () {
      const { store, fs, filePath } = yield* setup();
      expect(yield* store.read).toEqual({ revision: 0, placements: [], unreadable: null });
      expect(yield* fs.exists(filePath)).toBe(false);
    }),
  );

  it.effect(
    "stores the column and raises the revision by one for a move at the current revision",
    () =>
      Effect.gen(function* () {
        const { store, bytes } = yield* setup();

        expect(yield* store.move({ slug: "alpha", column: "now", expectedRevision: 0 })).toEqual({
          revision: 1,
        });
        expect(yield* store.read).toEqual({
          revision: 1,
          placements: [{ slug: "alpha", column: "now", movedAt: MOVED_AT }],
          unreadable: null,
        });
        expect(JSON.parse(yield* bytes)).toEqual({
          version: 1,
          revision: 1,
          placements: { alpha: { column: "now", movedAt: MOVED_AT } },
        });

        expect(
          yield* store.move({ slug: "beta.2", column: "parked", expectedRevision: 1 }),
        ).toEqual({
          revision: 2,
        });
        expect(yield* store.move({ slug: "alpha", column: "later", expectedRevision: 2 })).toEqual({
          revision: 3,
        });
        const after = yield* store.read;
        expect(after.revision).toBe(3);
        expect([...after.placements].sort((a, b) => a.slug.localeCompare(b.slug))).toEqual([
          { slug: "alpha", column: "later", movedAt: MOVED_AT },
          { slug: "beta.2", column: "parked", movedAt: MOVED_AT },
        ]);
      }),
  );

  it.effect("refuses a stale revision and leaves the file bytes unchanged", () =>
    Effect.gen(function* () {
      const { store, bytes } = yield* setup();
      yield* store.move({ slug: "alpha", column: "now", expectedRevision: 0 });
      yield* store.move({ slug: "alpha", column: "later", expectedRevision: 1 });
      const before = yield* bytes;

      const stale = yield* Effect.exit(
        store.move({ slug: "alpha", column: "parked", expectedRevision: 1 }),
      );
      const ahead = yield* Effect.exit(
        store.move({ slug: "alpha", column: "parked", expectedRevision: 3 }),
      );

      for (const exit of [stale, ahead]) {
        expect(failureOf(exit)).toBeInstanceOf(PluginCardError);
        expect(failureOf(exit)?.reason).toBe("placement-conflict");
        expect(failureOf(exit)?.detail).toContain("2");
      }
      expect(yield* bytes).toBe(before);
      expect((yield* store.read).revision).toBe(2);
    }),
  );

  it.effect("refuses a move on a missing file unless it expects revision 0", () =>
    Effect.gen(function* () {
      const { store, fs, filePath } = yield* setup();
      const exit = yield* Effect.exit(
        store.move({ slug: "alpha", column: "now", expectedRevision: 1 }),
      );
      expect(failureOf(exit)?.reason).toBe("placement-conflict");
      expect(yield* fs.exists(filePath)).toBe(false);
    }),
  );

  it.effect("reports an unreadable file and refuses every move without writing", () =>
    Effect.gen(function* () {
      const { store, write, bytes } = yield* setup();
      const damaged = [
        "{ not json",
        "",
        JSON.stringify({ version: 2, revision: 4, placements: {} }),
        JSON.stringify({ version: 1, revision: -1, placements: {} }),
        JSON.stringify({ version: 1, revision: 1.5, placements: {} }),
        JSON.stringify({
          version: 1,
          revision: 4,
          placements: { alpha: { column: "someday", movedAt: MOVED_AT } },
        }),
        JSON.stringify([]),
      ];

      for (const contents of damaged) {
        yield* write(contents);

        const read = yield* store.read;
        expect(read.revision).toBe(0);
        expect(read.placements).toEqual([]);
        expect(typeof read.unreadable).toBe("string");
        expect(read.unreadable).not.toBe("");

        for (const expectedRevision of [0, 4]) {
          const exit = yield* Effect.exit(
            store.move({ slug: "alpha", column: "now", expectedRevision }),
          );
          expect(failureOf(exit)?.reason).toBe("placement-unreadable");
        }
        expect(yield* bytes).toBe(contents);
      }
    }),
  );

  it.effect("reads a hand-written valid file", () =>
    Effect.gen(function* () {
      const { store, write } = yield* setup();
      yield* write(
        JSON.stringify({
          version: 1,
          revision: 7,
          placements: { gamma: { column: "next", movedAt: MOVED_AT } },
        }),
      );
      expect(yield* store.read).toEqual({
        revision: 7,
        placements: [{ slug: "gamma", column: "next", movedAt: MOVED_AT }],
        unreadable: null,
      });
    }),
  );

  it.effect("accepts exactly one of two moves that arrive together at the same revision", () =>
    Effect.gen(function* () {
      const { store } = yield* setup();
      yield* store.move({ slug: "seed", column: "next", expectedRevision: 0 });

      const exits = yield* Effect.all(
        [
          Effect.exit(store.move({ slug: "alpha", column: "now", expectedRevision: 1 })),
          Effect.exit(store.move({ slug: "beta", column: "later", expectedRevision: 1 })),
        ],
        { concurrency: "unbounded" },
      );

      const winners = exits.filter(Exit.isSuccess);
      const losers = exits.filter(Exit.isFailure);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(failureOf(losers[0]!)?.reason).toBe("placement-conflict");
      expect(failureOf(losers[0]!)?.detail).toContain("2");

      const after = yield* store.read;
      expect(after.revision).toBe(2);
      expect(after.placements.map((placement) => placement.slug).sort()).toHaveLength(2);
    }),
  );

  it.effect("refuses an invalid slug without writing", () =>
    Effect.gen(function* () {
      const { store, fs, filePath } = yield* setup();
      for (const slug of ["../escape", "a/b", ".hidden", "has space", "a".repeat(129)]) {
        const exit = yield* Effect.exit(store.move({ slug, column: "now", expectedRevision: 0 }));
        expect(failureOf(exit)?.reason).toBe("source-failed");
      }
      expect(yield* fs.exists(filePath)).toBe(false);
    }),
  );

  it.effect("leaves no temp file behind after writing", () =>
    Effect.gen(function* () {
      const { store, fs, stateDir } = yield* setup();
      yield* store.move({ slug: "alpha", column: "now", expectedRevision: 0 });
      yield* store.move({ slug: "alpha", column: "parked", expectedRevision: 1 });
      expect(yield* fs.readDirectory(stateDir)).toEqual(["board.json"]);
    }),
  );

  it.effect("publishes a change for an accepted move and none for a refused one", () =>
    Effect.gen(function* () {
      const { store } = yield* setup();
      const count = yield* Ref.make(0);
      yield* store.changes.pipe(
        Stream.runForEach(() => Ref.update(count, (n) => n + 1)),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      yield* Effect.exit(store.move({ slug: "alpha", column: "now", expectedRevision: 5 }));
      yield* store.move({ slug: "alpha", column: "now", expectedRevision: 0 });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      expect(yield* Ref.get(count)).toBe(1);
    }),
  );
});
