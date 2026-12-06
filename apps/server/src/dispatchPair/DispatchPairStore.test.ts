import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { type DispatchPairNote, MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as DispatchPairStore from "./DispatchPairStore.ts";

const note = (index: number, overrides: Partial<DispatchPairNote> = {}): DispatchPairNote => ({
  intentId: `notes-ux.g1.${index}`,
  to: "driver",
  threadId: ThreadId.make("thread-driver"),
  messageId: MessageId.make(`message-${index}`),
  from: "supervisor",
  kind: "deliver",
  body: `note ${index}`,
  stage: "sending",
  at: `2026-12-03T12:${String(index).padStart(2, "0")}:00Z`,
  ...overrides,
});

const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "dispatch-pair-store-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const openStore = DispatchPairStore.DispatchPairStore.pipe(
  Effect.provide(DispatchPairStore.layer, { local: true }),
);

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const directory = path.join(config.stateDir, "dispatch-pairs");
  const filePath = path.join(directory, "bridge.json");
  yield* fs.remove(directory, { recursive: true, force: true });
  const write = (contents: string) =>
    fs
      .makeDirectory(directory, { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(filePath, contents)));
  return { fs, filePath, write, store: yield* openStore };
});

const empty = { version: 1, pairs: {} };

it.layer(layerTest)("DispatchPairStore", (it) => {
  it.effect("reads a missing bridge file as empty and keeps working", () =>
    Effect.gen(function* () {
      const { store, fs, filePath } = yield* setup;
      expect(yield* store.read).toEqual(empty);
      yield* store.upsertNote("notes-ux", 1, note(1));
      expect(yield* fs.exists(filePath)).toBe(true);
      expect(yield* (yield* openStore).read).toEqual({
        version: 1,
        pairs: { "notes-ux": { generation: 1, notNow: false, notes: [note(1)] } },
      });
    }),
  );

  it.effect("reads an invalid bridge file as empty and replaces it on the next write", () =>
    Effect.gen(function* () {
      for (const contents of ["", "{not json", '{"version":2,"pairs":{}}']) {
        const { store, write } = yield* setup;
        yield* write(contents);
        expect(yield* store.read).toEqual(empty);
        yield* store.setNotNow("notes-ux", 1, true);
        expect(yield* store.read).toEqual({
          version: 1,
          pairs: { "notes-ux": { generation: 1, notNow: true, notes: [] } },
        });
      }
    }),
  );

  it.effect("logs a missing file and a later corrupt one once each", () => {
    const logged: string[] = [];
    const logger = Logger.make(({ logLevel }) => {
      logged.push(logLevel);
    });
    return Effect.gen(function* () {
      const { store, write } = yield* setup;
      yield* store.read;
      yield* store.read;
      yield* write("{not json");
      yield* store.read;
      yield* store.read;
      expect(logged).toEqual(["Info", "Warn"]);
    }).pipe(Effect.provide(Logger.layer([logger])));
  });

  it.effect("keeps both notes when two upserts race", () =>
    Effect.gen(function* () {
      const { store } = yield* setup;
      yield* Effect.all(
        [store.upsertNote("notes-ux", 1, note(1)), store.upsertNote("notes-ux", 1, note(2))],
        { concurrency: "unbounded" },
      );
      expect((yield* store.read).pairs["notes-ux"]?.notes).toEqual([note(1), note(2)]);
    }),
  );

  it.effect("replaces a note's stage by intent and keeps its earliest time", () =>
    Effect.gen(function* () {
      const { store } = yield* setup;
      yield* store.upsertNote("notes-ux", 1, note(5));
      yield* store.upsertNote(
        "notes-ux",
        1,
        note(5, { stage: "queued", at: "2026-12-03T12:30:00Z" }),
      );
      yield* store.upsertNote(
        "notes-ux",
        1,
        note(5, { stage: "accepted", at: "2026-12-03T11:00:00Z" }),
      );
      yield* store.upsertNote(
        "notes-ux",
        1,
        note(5, { stage: "accepted", at: "2026-12-03T13:00:00Z" }),
      );
      expect((yield* store.read).pairs["notes-ux"]?.notes).toEqual([
        note(5, { stage: "accepted", at: "2026-12-03T11:00:00Z" }),
      ]);
    }),
  );

  it.effect("keeps the latest 20 notes of each seat, oldest first", () =>
    Effect.gen(function* () {
      const { store } = yield* setup;
      const supervisor = note(30, { to: "supervisor" });
      yield* store.upsertNote("notes-ux", 1, supervisor);
      for (let index = 24; index >= 0; index--) {
        yield* store.upsertNote("notes-ux", 1, note(index));
      }
      expect((yield* store.read).pairs["notes-ux"]?.notes.map((item) => item.body)).toEqual([
        ...Array.from({ length: 20 }, (_, index) => `note ${index + 5}`),
        "note 30",
      ]);
    }),
  );

  it.effect("cuts a note body to 4000 characters", () =>
    Effect.gen(function* () {
      const { store } = yield* setup;
      yield* store.upsertNote("notes-ux", 1, note(1, { body: "a".repeat(4000) }));
      yield* store.upsertNote("notes-ux", 1, note(2, { body: `${"b".repeat(4000)}c` }));
      expect((yield* store.read).pairs["notes-ux"]?.notes.map((item) => item.body)).toEqual([
        "a".repeat(4000),
        "b".repeat(4000),
      ]);
    }),
  );

  it.effect("starts a slug over when its generation changes", () =>
    Effect.gen(function* () {
      const { store } = yield* setup;
      yield* store.upsertNote("notes-ux", 1, note(1));
      yield* store.setNotNow("notes-ux", 1, true);
      yield* store.setNotNow("other", 4, true);
      yield* store.upsertNote("notes-ux", 2, note(2));
      expect((yield* store.read).pairs).toEqual({
        "notes-ux": { generation: 2, notNow: false, notes: [note(2)] },
        other: { generation: 4, notNow: true, notes: [] },
      });
      yield* store.setNotNow("notes-ux", 3, true);
      expect((yield* store.read).pairs["notes-ux"]).toEqual({
        generation: 3,
        notNow: true,
        notes: [],
      });
    }),
  );

  it.effect("sets and clears not now without dropping notes", () =>
    Effect.gen(function* () {
      const { store } = yield* setup;
      yield* store.upsertNote("notes-ux", 1, note(1));
      yield* store.setNotNow("notes-ux", 1, true);
      expect((yield* store.read).pairs["notes-ux"]).toEqual({
        generation: 1,
        notNow: true,
        notes: [note(1)],
      });
      yield* store.setNotNow("notes-ux", 1, false);
      expect((yield* store.read).pairs["notes-ux"]?.notNow).toBe(false);
    }),
  );

  it.effect("applies the same note rules in memory", () =>
    Effect.gen(function* () {
      const store = yield* DispatchPairStore.DispatchPairStore.pipe(
        Effect.provide(DispatchPairStore.layerMemory, { local: true }),
      );
      expect(yield* store.read).toEqual(empty);
      yield* store.upsertNote("notes-ux", 1, note(1));
      yield* store.upsertNote("notes-ux", 1, note(1, { stage: "accepted" }));
      yield* store.setNotNow("notes-ux", 1, true);
      expect((yield* store.read).pairs["notes-ux"]).toEqual({
        generation: 1,
        notNow: true,
        notes: [note(1, { stage: "accepted" })],
      });
    }),
  );
});
