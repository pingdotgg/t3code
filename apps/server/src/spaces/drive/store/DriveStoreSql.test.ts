import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { boot, env, fixture, recoveryIntent, rootPage } from "../../service/Spaces.testkit.ts";
import * as Sqlite from "../../Sqlite.ts";
import { DriveStore, type DriveBaseEntry, type DriveStoredLink } from "../types.ts";
import * as DriveStoreSql from "./DriveStoreSql.ts";

const paragraph = (text: string) => ({ kind: "paragraph" as const, runs: [{ text }] });
const entry = (blockId: string, text: string): DriveBaseEntry => ({
  blockId: C.SpaceBlockId.make(blockId),
  element: paragraph(text),
  hash: text,
});
const link = (pageId: C.SpacePageId, fileId = "file"): DriveStoredLink => ({
  pageId,
  accountId: C.SpaceDriveAccountId.make("account"),
  fileId: C.SpaceDriveFileId.make(fileId),
  webViewUrl: "https://docs.google.com/document/d/file/edit",
  revisionId: "r1",
  pauseReason: null,
  guard: null,
  lastSyncedAt: null,
});
const conflict = (conflictId: string) => ({
  conflictId: C.SpaceDriveConflictId.make(conflictId),
  blockId: C.SpaceBlockId.make("a"),
  spaces: paragraph("mine"),
  google: null,
  canKeepSpaces: true,
});

const withStore = <A, E>(dbPath: string, use: Effect.Effect<A, E, DriveStore>) =>
  use.pipe(
    Effect.provide(
      DriveStoreSql.layer.pipe(
        Layer.provide(Sqlite.layerFromPath(dbPath)),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );

it.layer(NodeServices.layer)("Google Drive store", (it) => {
  it.effect("advances base and conflicts together and refuses a stale resolution", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const { service, common, page, library } = yield* boot();
        const other = yield* rootPage(service, common, library.defaultSpaceId, "other");
        yield* withStore(
          dbPath,
          Effect.gen(function* () {
            const store = yield* DriveStore;
            yield* store.createLink(link(page.id), [entry("a", "one"), entry("b", "two")]);
            yield* Effect.flip(store.createLink(link(other.id), []));
            assert.isNull(yield* store.getLink(other.id));

            const commit = (base: ReadonlyArray<DriveBaseEntry>, revisionId: string) =>
              store.commitCycle({
                pageId: page.id,
                base,
                conflicts: [conflict("first")],
                revisionId,
                syncedAt: "2026-01-01T00:00:00.000Z",
              });
            yield* commit([entry("a", "one"), { ...entry("b", "two"), opaque: true }], "r2");
            // A duplicate block fails the insert after the old base was deleted.
            yield* Effect.flip(commit([entry("c", "x"), entry("c", "y")], "r3"));
            const committed = [entry("a", "one"), { ...entry("b", "two"), opaque: true as const }];
            assert.deepEqual(yield* store.getBase(page.id), committed);
            assert.equal((yield* store.getLink(page.id))?.revisionId, "r2");
            assert.deepEqual(yield* store.listConflicts(page.id), [conflict("first")]);

            const resolve = (conflictId: string, text: string) =>
              store.resolveConflict({
                pageId: page.id,
                conflictId: C.SpaceDriveConflictId.make(conflictId),
                blockId: C.SpaceBlockId.make("a"),
                base: entry("a", text),
              });
            yield* resolve("stale", "lost");
            assert.deepEqual((yield* store.getBase(page.id))[0], entry("a", "one"));
            yield* resolve("first", "chosen");
            assert.deepEqual(yield* store.getBase(page.id), [entry("a", "chosen"), committed[1]!]);
            assert.deepEqual(yield* store.listConflicts(page.id), []);
          }),
        );
      }),
    ),
  );

  it.effect("keeps the link while a page is trashed and drops it when the page is purged", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const run = <A, E>(use: Effect.Effect<A, E, DriveStore>) => withStore(dbPath, use);
        const state = Effect.gen(function* () {
          const store = yield* DriveStore;
          return [yield* store.getLink(page.id), yield* store.getBase(page.id)] as const;
        });
        const linked = [link(page.id), [entry("a", "one")]] as const;
        yield* run(Effect.flatMap(DriveStore, (store) => store.createLink(linked[0], linked[1])));
        yield* service.trashPage(
          yield* recoveryIntent(service, common, page.id, "trash", "drive-trash"),
        );
        yield* service.restorePage(
          yield* recoveryIntent(service, common, page.id, "restore", "drive-restore"),
        );
        assert.deepEqual(yield* run(state), linked);
        yield* service.trashPage(
          yield* recoveryIntent(service, common, page.id, "trash", "drive-trash-again"),
        );
        yield* service.permanentlyDeletePage(
          yield* recoveryIntent(service, common, page.id, "permanentlyDelete", "drive-purge"),
        );
        assert.deepEqual(yield* run(state), [null, []]);
        assert.lengthOf((yield* service.listPages({ ...env, spaceId: page.spaceId })).items, 0);
      }),
    ),
  );
});
