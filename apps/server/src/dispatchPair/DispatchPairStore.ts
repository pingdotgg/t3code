import { DispatchPairNote, NonNegativeInt } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import { latestNotesPerSeat } from "./pairView.ts";

const MAX_NOTE_BODY = 4000;

const StoredPair = Schema.Struct({
  generation: NonNegativeInt,
  notNow: Schema.Boolean,
  notes: Schema.Array(DispatchPairNote),
});
type StoredPair = typeof StoredPair.Type;

const Document = Schema.Struct({
  version: Schema.Literal(1),
  pairs: Schema.Record(Schema.String, StoredPair),
});
export type DispatchPairStoreDocument = typeof Document.Type;

const DocumentJson = Schema.fromJsonString(Document);
const decodeDocument = Schema.decodeEffect(DocumentJson);
const encodeDocument = Schema.encodeEffect(DocumentJson);

const EMPTY: DispatchPairStoreDocument = { version: 1, pairs: {} };

export class DispatchPairStore extends Context.Service<
  DispatchPairStore,
  {
    readonly read: Effect.Effect<DispatchPairStoreDocument>;
    readonly upsertNote: (
      slug: string,
      generation: number,
      note: DispatchPairNote,
    ) => Effect.Effect<void>;
    readonly setNotNow: (slug: string, generation: number, notNow: boolean) => Effect.Effect<void>;
  }
>()("t3/dispatchPair/DispatchPairStore") {}

type Change = (document: DispatchPairStoreDocument) => DispatchPairStoreDocument;

/** What is stored for another generation of the slug is dropped, not merged. */
const changePair =
  (slug: string, generation: number, change: (pair: StoredPair) => StoredPair): Change =>
  (document) => {
    const stored = document.pairs[slug];
    const pair =
      stored?.generation === generation ? stored : { generation, notNow: false, notes: [] };
    return { ...document, pairs: { ...document.pairs, [slug]: change(pair) } };
  };

const withNote = (pair: StoredPair, note: DispatchPairNote): StoredPair => {
  const next = { ...note, body: note.body.slice(0, MAX_NOTE_BODY) };
  const previous = pair.notes.find((candidate) => candidate.intentId === note.intentId);
  const notes =
    previous === undefined
      ? [...pair.notes, next]
      : pair.notes.map((candidate) =>
          candidate === previous
            ? { ...next, at: previous.at < next.at ? previous.at : next.at }
            : candidate,
        );
  return { ...pair, notes: latestNotesPerSeat(notes) };
};

const makeService = (
  read: Effect.Effect<DispatchPairStoreDocument>,
  update: (change: Change) => Effect.Effect<void>,
): DispatchPairStore["Service"] => ({
  read,
  upsertNote: (slug, generation, note) =>
    update(changePair(slug, generation, (pair) => withNote(pair, note))),
  setNotNow: (slug, generation, notNow) =>
    update(changePair(slug, generation, (pair) => ({ ...pair, notNow }))),
});

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const filePath = path.join(stateDir, "dispatch-pairs", "bridge.json");
  const permit = yield* Semaphore.make(1);
  // Counted apart so the ordinary missing file does not use up the warning for a corrupt one.
  const logged = new Set<"missing" | "unreadable">();

  const readAsEmpty = (kind: "missing" | "unreadable", reason: string) =>
    Effect.suspend(() => {
      if (logged.has(kind)) return Effect.succeed(EMPTY);
      logged.add(kind);
      const log = kind === "missing" ? Effect.logInfo : Effect.logWarning;
      return log("dispatch pair bridge file reads as empty", { path: filePath, reason }).pipe(
        Effect.as(EMPTY),
      );
    });

  // A file that exists but cannot be opened stays an error, so a write never replaces it.
  const load = fs.readFileString(filePath).pipe(
    Effect.flatMap((contents) => decodeDocument(contents)),
    Effect.catchTags({
      SchemaError: (error) => readAsEmpty("unreadable", error.message),
      PlatformError: (error) =>
        // Every server without a pair yet has no file, so that is not worth a warning.
        error.reason._tag === "NotFound"
          ? readAsEmpty("missing", error.message)
          : Effect.fail(error),
    }),
  );

  const update = (change: Change) =>
    permit.withPermits(1)(
      load.pipe(
        Effect.flatMap((document) => encodeDocument(change(document))),
        Effect.flatMap((contents) =>
          writeFileStringAtomically({ filePath, contents: `${contents}\n` }),
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.catch((cause) =>
          Effect.logWarning("dispatch pair bridge file was not saved", { path: filePath, cause }),
        ),
      ),
    );

  return makeService(
    load.pipe(Effect.catch((error) => readAsEmpty("unreadable", error.message))),
    update,
  );
});

export const layer = Layer.effect(DispatchPairStore, make);

export const layerMemory = Layer.effect(
  DispatchPairStore,
  Effect.map(Ref.make(EMPTY), (document) =>
    makeService(Ref.get(document), (change) => Ref.update(document, change)),
  ),
);
