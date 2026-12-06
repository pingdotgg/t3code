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
const EARLIER = "2026-03-01T00:00:00.000Z";

const setup = Effect.fn("BoardPlacementStore.test.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-board-" });
  const filePath = boardPlacementPath(stateDir);
  const store = yield* makeBoardPlacementStore(filePath);
  yield* TestClock.setTime(Date.parse(MOVED_AT));
  const write = (contents: string) => fs.writeFileString(filePath, contents);
  const writeJson = (value: unknown) => write(JSON.stringify(value));
  const bytes = fs.readFileString(filePath);
  const json = Effect.map(bytes, (contents) => JSON.parse(contents) as unknown);
  return { fs, path, stateDir, filePath, store, write, writeJson, bytes, json };
});

const failureOf = <A>(exit: Exit.Exit<A, PluginCardError>) => {
  if (!Exit.isFailure(exit)) return undefined;
  const error = Exit.findErrorOption(exit);
  return Option.isSome(error) ? error.value : undefined;
};

const fileCard = (fields: Record<string, unknown> = {}) => ({
  movedAt: EARLIER,
  movedItselfFrom: null,
  returnTo: null,
  closedAt: null,
  outcome: null,
  pairOpen: null,
  ...fields,
});

const emptyLanes = { parked: [], later: [], next: [], now: [], done: [] };

const v2 = (fields: Record<string, unknown> = {}) => ({
  version: 2,
  revision: 5,
  seeded: true,
  lanes: emptyLanes,
  cards: {},
  known: {},
  expect: {},
  ...fields,
});

/** alpha and beta in Now, gamma at the top of Next, omega closed in Done. */
const populated = v2({
  lanes: { ...emptyLanes, now: ["alpha", "beta"], next: ["gamma"], done: ["omega"] },
  cards: {
    alpha: fileCard({ movedItselfFrom: "next" }),
    beta: fileCard(),
    gamma: fileCard(),
    omega: fileCard({ returnTo: "later", closedAt: EARLIER, outcome: "verified" }),
  },
});

it.layer(NodeServices.layer)("BoardPlacementStore", (it) => {
  it.effect("keeps the board file at board.json inside the state directory", () =>
    Effect.sync(() => {
      expect(boardPlacementPath("/state/dir")).toBe("/state/dir/board.json");
    }),
  );

  it.effect("adds a slug that names an inherited object property", () =>
    Effect.gen(function* () {
      const { store } = yield* setup();
      yield* store.edit({ edit: { kind: "add", slug: "constructor" }, expectedRevision: 0 });
      expect((yield* store.read).cards.map(({ slug, lane }) => [slug, lane])).toStrictEqual([
        ["constructor", "next"],
      ]);
    }),
  );

  it.effect("reads revision 0 with no cards when the file does not exist", () =>
    Effect.gen(function* () {
      const { store, fs, filePath } = yield* setup();
      expect(yield* store.read).toEqual({
        revision: 0,
        cards: [],
        placements: [],
        unreadable: null,
      });
      expect(yield* fs.exists(filePath)).toBe(false);
    }),
  );

  it.effect("applies the old move shape at the end of its column and writes version 2", () =>
    Effect.gen(function* () {
      const { store, json } = yield* setup();

      expect(yield* store.edit({ slug: "alpha", column: "now", expectedRevision: 0 })).toEqual({
        revision: 1,
      });
      expect(yield* json).toEqual({
        version: 2,
        revision: 1,
        seeded: false,
        lanes: { ...emptyLanes, now: ["alpha"] },
        cards: { alpha: fileCard({ movedAt: MOVED_AT }) },
        known: { alpha: { firstSeenAt: MOVED_AT, offered: true } },
        expect: {},
      });

      yield* store.edit({ slug: "beta", column: "now", expectedRevision: 1 });
      yield* store.edit({ slug: "alpha", column: "now", expectedRevision: 2 });
      yield* store.edit({ slug: "gamma", column: "parked", expectedRevision: 3 });
      expect(yield* store.read).toEqual({
        revision: 4,
        cards: [
          {
            slug: "gamma",
            lane: "parked",
            index: 0,
            movedAt: MOVED_AT,
            movedItselfFrom: null,
            returnTo: null,
            closedAt: null,
            outcome: null,
          },
          {
            slug: "beta",
            lane: "now",
            index: 0,
            movedAt: MOVED_AT,
            movedItselfFrom: null,
            returnTo: null,
            closedAt: null,
            outcome: null,
          },
          {
            slug: "alpha",
            lane: "now",
            index: 1,
            movedAt: MOVED_AT,
            movedItselfFrom: null,
            returnTo: null,
            closedAt: null,
            outcome: null,
          },
        ],
        placements: [
          { slug: "gamma", column: "parked", movedAt: MOVED_AT },
          { slug: "beta", column: "now", movedAt: MOVED_AT },
          { slug: "alpha", column: "now", movedAt: MOVED_AT },
        ],
        unreadable: null,
      });
    }),
  );

  it.effect("migrates a version 1 file in memory, newest first, and writes it as version 2", () =>
    Effect.gen(function* () {
      const { store, writeJson, bytes, json } = yield* setup();
      yield* writeJson({
        version: 1,
        revision: 7,
        placements: {
          alpha: { column: "next", movedAt: "2026-03-01T00:00:00.000Z" },
          beta: { column: "next", movedAt: "2026-03-02T00:00:00.000Z" },
          gamma: { column: "later", movedAt: "2026-03-03T00:00:00.000Z" },
        },
      });
      const original = yield* bytes;

      const read = yield* store.read;
      expect(read.revision).toBe(7);
      expect(read.cards.map(({ slug, lane, index }) => [slug, lane, index])).toEqual([
        ["gamma", "later", 0],
        ["beta", "next", 0],
        ["alpha", "next", 1],
      ]);
      expect(yield* bytes).toBe(original);

      expect(
        yield* store.edit({ edit: { kind: "add", slug: "delta" }, expectedRevision: 7 }),
      ).toEqual({ revision: 8 });
      expect(yield* json).toEqual({
        version: 2,
        revision: 8,
        seeded: false,
        lanes: { ...emptyLanes, next: ["delta", "beta", "alpha"], later: ["gamma"] },
        cards: {
          beta: fileCard({ movedAt: "2026-03-02T00:00:00.000Z" }),
          alpha: fileCard({ movedAt: "2026-03-01T00:00:00.000Z" }),
          gamma: fileCard({ movedAt: "2026-03-03T00:00:00.000Z" }),
          delta: fileCard({ movedAt: MOVED_AT }),
        },
        known: { delta: { firstSeenAt: MOVED_AT, offered: true } },
        expect: {},
      });
    }),
  );

  it.effect(
    "moves a card to an index, puts it last for an index past the end, and clears its mark",
    () =>
      Effect.gen(function* () {
        const { store, writeJson, json } = yield* setup();
        yield* writeJson(populated);

        yield* store.edit({
          edit: { kind: "move", slug: "gamma", lane: "now", index: 1 },
          expectedRevision: 5,
        });
        yield* store.edit({
          edit: { kind: "move", slug: "alpha", lane: "now", index: 3 },
          expectedRevision: 6,
        });
        yield* store.edit({
          edit: { kind: "move", slug: "new", lane: "later", index: 0 },
          expectedRevision: 7,
        });

        const file = (yield* json) as ReturnType<typeof v2> & {
          cards: Record<string, Record<string, unknown>>;
          known: Record<string, unknown>;
        };
        expect(file.revision).toBe(8);
        expect(file.lanes).toEqual({
          ...emptyLanes,
          now: ["gamma", "beta", "alpha"],
          later: ["new"],
          done: ["omega"],
        });
        expect(file.cards.alpha).toEqual(fileCard({ movedAt: MOVED_AT }));
        expect(file.cards.new).toEqual(fileCard({ movedAt: MOVED_AT }));
        expect(file.known.new).toEqual({ firstSeenAt: MOVED_AT, offered: true });
      }),
  );

  it.effect("refuses to move a Done card and leaves the file unchanged", () =>
    Effect.gen(function* () {
      const { store, writeJson, bytes } = yield* setup();
      yield* writeJson(populated);
      const before = yield* bytes;

      for (const input of [
        { edit: { kind: "move", slug: "omega", lane: "next", index: 0 }, expectedRevision: 5 },
        { slug: "omega", column: "now", expectedRevision: 5 },
      ] as const) {
        const exit = yield* Effect.exit(store.edit(input));
        expect(failureOf(exit)?.reason).toBe("board-card-closed");
      }
      expect(yield* bytes).toBe(before);
    }),
  );

  it.effect("adds a card to the top of Next, and does nothing for one already on the board", () =>
    Effect.gen(function* () {
      const { store, writeJson, json, bytes } = yield* setup();
      yield* writeJson(populated);

      expect(
        yield* store.edit({ edit: { kind: "add", slug: "new" }, expectedRevision: 5 }),
      ).toEqual({ revision: 6 });
      const file = (yield* json) as { lanes: unknown; known: Record<string, unknown> };
      expect(file.lanes).toEqual({ ...populated.lanes, next: ["new", "gamma"] });
      expect(file.known.new).toEqual({ firstSeenAt: MOVED_AT, offered: true });

      const before = yield* bytes;
      for (const slug of ["new", "alpha", "omega"]) {
        expect(yield* store.edit({ edit: { kind: "add", slug }, expectedRevision: 6 })).toEqual({
          revision: 6,
        });
      }
      expect(yield* bytes).toBe(before);
    }),
  );

  it.effect("removes a card from any lane, including Done, and keeps it offered", () =>
    Effect.gen(function* () {
      const { store, writeJson, json } = yield* setup();
      yield* writeJson(populated);

      yield* store.edit({ edit: { kind: "remove", slug: "beta" }, expectedRevision: 5 });
      yield* store.edit({ edit: { kind: "remove", slug: "omega" }, expectedRevision: 6 });

      const file = (yield* json) as {
        revision: number;
        lanes: unknown;
        cards: Record<string, unknown>;
        known: Record<string, unknown>;
      };
      expect(file.revision).toBe(7);
      expect(file.lanes).toEqual({ ...emptyLanes, now: ["alpha"], next: ["gamma"] });
      expect(Object.keys(file.cards).toSorted()).toEqual(["alpha", "gamma"]);
      expect(file.known).toEqual({
        beta: { firstSeenAt: MOVED_AT, offered: true },
        omega: { firstSeenAt: MOVED_AT, offered: true },
      });
    }),
  );

  it.effect(
    "clears a moved-itself mark whatever the revision, and writes nothing without one",
    () =>
      Effect.gen(function* () {
        const { store, writeJson, json, bytes } = yield* setup();
        yield* writeJson(populated);

        expect(
          yield* store.edit({ edit: { kind: "seen", slug: "alpha" }, expectedRevision: 0 }),
        ).toEqual({ revision: 6 });
        const file = (yield* json) as { cards: Record<string, unknown>; lanes: unknown };
        expect(file.cards.alpha).toEqual(fileCard());
        expect(file.lanes).toEqual(populated.lanes);

        const before = yield* bytes;
        for (const slug of ["alpha", "beta", "absent"]) {
          expect(yield* store.edit({ edit: { kind: "seen", slug }, expectedRevision: 99 })).toEqual(
            {
              revision: 6,
            },
          );
        }
        expect(yield* bytes).toBe(before);
      }),
  );

  it.effect(
    "refuses a stale revision for move, add and remove and leaves the bytes unchanged",
    () =>
      Effect.gen(function* () {
        const { store, writeJson, bytes } = yield* setup();
        yield* writeJson(populated);
        const before = yield* bytes;

        for (const expectedRevision of [4, 6]) {
          for (const edit of [
            { kind: "move", slug: "alpha", lane: "later", index: 0 },
            { kind: "add", slug: "new" },
            { kind: "remove", slug: "alpha" },
          ] as const) {
            const exit = yield* Effect.exit(store.edit({ edit, expectedRevision }));
            expect(failureOf(exit)?.reason).toBe("placement-conflict");
            expect(failureOf(exit)?.detail).toContain("5");
          }
          const exit = yield* Effect.exit(
            store.edit({ slug: "alpha", column: "parked", expectedRevision }),
          );
          expect(failureOf(exit)?.reason).toBe("placement-conflict");
        }
        expect(yield* bytes).toBe(before);
      }),
  );

  it.effect("refuses an edit on a missing file unless it expects revision 0", () =>
    Effect.gen(function* () {
      const { store, fs, filePath } = yield* setup();
      const exit = yield* Effect.exit(
        store.edit({ slug: "alpha", column: "now", expectedRevision: 1 }),
      );
      expect(failureOf(exit)?.reason).toBe("placement-conflict");
      expect(yield* fs.exists(filePath)).toBe(false);
    }),
  );

  it.effect("reports an unreadable file and never writes it, whatever touches it", () =>
    Effect.gen(function* () {
      const { store, write, bytes } = yield* setup();
      const damaged = [
        "{ not json",
        "",
        JSON.stringify({ version: 3, revision: 4 }),
        JSON.stringify({ version: 2, revision: 4, placements: {} }),
        JSON.stringify({ version: 1, revision: -1, placements: {} }),
        JSON.stringify({ version: 1, revision: 1.5, placements: {} }),
        JSON.stringify({
          version: 1,
          revision: 4,
          placements: { alpha: { column: "someday", movedAt: MOVED_AT } },
        }),
        JSON.stringify(
          v2({
            lanes: { ...emptyLanes, now: ["alpha"], next: ["alpha"] },
            cards: { alpha: fileCard() },
          }),
        ),
        JSON.stringify(v2({ cards: { alpha: fileCard() } })),
        JSON.stringify(v2({ lanes: { ...emptyLanes, now: ["alpha"] } })),
        JSON.stringify(
          v2({
            lanes: { ...emptyLanes, done: ["alpha"] },
            cards: { alpha: fileCard({ returnTo: "done" }) },
          }),
        ),
        JSON.stringify([]),
      ];

      for (const contents of damaged) {
        yield* write(contents);

        const read = yield* store.read;
        expect(read.revision).toBe(0);
        expect(read.cards).toEqual([]);
        expect(read.placements).toEqual([]);
        expect(typeof read.unreadable).toBe("string");
        expect(read.unreadable).not.toBe("");

        for (const expectedRevision of [0, 4]) {
          for (const input of [
            { slug: "alpha", column: "now", expectedRevision },
            { edit: { kind: "seen", slug: "alpha" }, expectedRevision },
            { edit: { kind: "add", slug: "alpha" }, expectedRevision },
          ] as const) {
            const exit = yield* Effect.exit(store.edit(input));
            expect(failureOf(exit)?.reason).toBe("placement-unreadable");
          }
        }
        const reconciled = yield* store.reconcile({
          now: MOVED_AT,
          open: [{ slug: "alpha", startedFromChat: true, pairOpen: true }],
          closed: [],
        });
        expect(reconciled.unreadable).toBe(read.unreadable);
        yield* store.expect("alpha", "close");
        yield* store.clearExpectation("alpha", "close");
        expect(yield* bytes).toBe(contents);
      }
    }),
  );

  it.effect("accepts exactly one of two edits that arrive together at the same revision", () =>
    Effect.gen(function* () {
      const { store } = yield* setup();
      yield* store.edit({ slug: "seed", column: "next", expectedRevision: 0 });

      const exits = yield* Effect.all(
        [
          Effect.exit(store.edit({ slug: "alpha", column: "now", expectedRevision: 1 })),
          Effect.exit(store.edit({ edit: { kind: "add", slug: "beta" }, expectedRevision: 1 })),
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
      expect(after.cards).toHaveLength(2);
    }),
  );

  it.effect("refuses an invalid slug without writing", () =>
    Effect.gen(function* () {
      const { store, fs, filePath } = yield* setup();
      for (const slug of ["../escape", "a/b", ".hidden", "has space", "a".repeat(129)]) {
        const moved = yield* Effect.exit(store.edit({ slug, column: "now", expectedRevision: 0 }));
        expect(failureOf(moved)?.reason).toBe("source-failed");
        const added = yield* Effect.exit(
          store.edit({ edit: { kind: "add", slug }, expectedRevision: 0 }),
        );
        expect(failureOf(added)?.reason).toBe("source-failed");
        yield* store.expect(slug, "close");
      }
      expect(yield* fs.exists(filePath)).toBe(false);
    }),
  );

  it.effect("leaves no temp file behind after writing", () =>
    Effect.gen(function* () {
      const { store, fs, stateDir } = yield* setup();
      yield* store.edit({ slug: "alpha", column: "now", expectedRevision: 0 });
      yield* store.edit({ slug: "alpha", column: "parked", expectedRevision: 1 });
      expect(yield* fs.readDirectory(stateDir)).toEqual(["board.json"]);
    }),
  );

  it.effect(
    "publishes a change for an accepted edit and none for a refused one or a reconcile",
    () =>
      Effect.gen(function* () {
        const { store } = yield* setup();
        const count = yield* Ref.make(0);
        yield* store.changes.pipe(
          Stream.runForEach(() => Ref.update(count, (n) => n + 1)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        yield* Effect.exit(store.edit({ slug: "alpha", column: "now", expectedRevision: 5 }));
        yield* store.edit({ slug: "alpha", column: "now", expectedRevision: 0 });
        yield* store.edit({ edit: { kind: "add", slug: "alpha" }, expectedRevision: 1 });
        yield* store.reconcile({
          now: MOVED_AT,
          open: [{ slug: "beta", startedFromChat: true, pairOpen: false }],
          closed: [{ slug: "alpha", outcome: "verified", closedAt: MOVED_AT }],
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        expect(yield* Ref.get(count)).toBe(1);
      }),
  );

  it.effect(
    "writes what reconcile changes at the next revision, and nothing when it changes nothing",
    () =>
      Effect.gen(function* () {
        const { store, writeJson, json, bytes } = yield* setup();
        yield* writeJson(populated);
        const observed = {
          now: MOVED_AT,
          open: [
            { slug: "alpha", startedFromChat: false, pairOpen: false },
            { slug: "beta", startedFromChat: false, pairOpen: false },
          ],
          closed: [{ slug: "gamma", outcome: "dropped" as const, closedAt: MOVED_AT }],
        };

        const first = yield* store.reconcile(observed);
        expect(first.revision).toBe(6);
        expect(
          first.cards.map(({ slug, lane, index, movedItselfFrom }) => [
            slug,
            lane,
            index,
            movedItselfFrom,
          ]),
        ).toEqual([
          ["alpha", "now", 0, "next"],
          ["beta", "now", 1, null],
          ["gamma", "done", 0, "next"],
          ["omega", "done", 1, null],
        ]);
        expect(((yield* json) as { revision: number }).revision).toBe(6);

        const before = yield* bytes;
        expect((yield* store.reconcile(observed)).revision).toBe(6);
        expect(yield* bytes).toBe(before);
      }),
  );

  it.effect("moves a close the Board expected into Done with no mark, until it is cleared", () =>
    Effect.gen(function* () {
      const { store, writeJson } = yield* setup();
      yield* writeJson(populated);
      const closing = (slug: string) => ({
        now: MOVED_AT,
        open: [],
        closed: [{ slug, outcome: "verified" as const, closedAt: MOVED_AT }],
      });

      yield* store.expect("beta", "close");
      const expected = yield* store.reconcile(closing("beta"));
      expect(expected.cards.find((card) => card.slug === "beta")).toMatchObject({
        lane: "done",
        index: 0,
        movedItselfFrom: null,
        returnTo: "now",
      });

      yield* store.expect("gamma", "close");
      yield* store.clearExpectation("gamma", "reopen");
      yield* store.clearExpectation("gamma", "close");
      const cleared = yield* store.reconcile(closing("gamma"));
      expect(cleared.cards.find((card) => card.slug === "gamma")).toMatchObject({
        lane: "done",
        movedItselfFrom: "next",
      });
    }),
  );
});
