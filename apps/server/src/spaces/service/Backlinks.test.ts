import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import { exec, databaseKit } from "./Databases.testkit.ts";
import {
  block,
  blockMoveIntent,
  boot,
  childPage,
  env,
  fixture,
  recoveryIntent,
  rootPage,
} from "./Spaces.testkit.ts";

const bid = C.SpaceBlockId.make;
const pageMark = (pageId: string) => ({
  type: "page_mention",
  version: 1,
  target: { environmentId: env.environmentId, pageId },
});
const blockMark = (pageId: string, blockId: string) => ({
  type: "block_mention",
  version: 1,
  target: { environmentId: env.environmentId, pageId, blockId },
});
const mentioning = (id: string, mark: C.SpaceMark, order = 1): C.SpaceBlock => ({
  ...block(id, order),
  content: { runs: [{ text: "see", marks: [mark] }] },
});
const tableMentioning = (id: string, mark: C.SpaceMark): C.SpaceBlock => ({
  id: bid(id),
  parentId: null,
  order: (1).toString(16).padStart(32, "0"),
  type: "table",
  version: 1,
  content: { headerRow: false, rows: [[[{ text: "cell", marks: [mark] }]]] },
});

it.layer(NodeServices.layer)("Spaces backlinks", (it) => {
  it.effect("lists source pages with their mention counts and reacts to every kind of write", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const { service, common, page, library } = yield* boot();
        const space = library.defaultSpaceId;
        const a = yield* rootPage(service, common, space, "src-a");
        const b = yield* rootPage(service, common, space, "src-b");
        const c = yield* rootPage(service, common, space, "src-c");
        const edit = Effect.fn("BacklinksTest.edit")(function* (
          pageId: C.SpacePageId,
          mutationId: string,
          mutations: readonly C.SpaceBlockMutation[],
        ) {
          const current = (yield* service.getPage({ ...env, pageId })).page.revision;
          return yield* service.applyBlockBatch({
            ...common,
            mutationId: C.SpaceMutationId.make(mutationId),
            pageId,
            baseRevision: current,
            generation: 0,
            mutations,
          });
        });
        const listed = Effect.fn("BacklinksTest.listed")(function* (pageId = page.id) {
          const result = yield* service.listPageBacklinks({ ...env, pageId });
          return {
            total: result.total,
            items: result.items.map((item) => [item.page.id, item.mentions] as const),
          };
        });
        assert.deepEqual(yield* listed(), { total: 0, items: [] });

        yield* edit(a.id, "a1", [
          { kind: "insert", block: mentioning("a-1", pageMark(page.id), 1) },
          { kind: "insert", block: mentioning("a-2", pageMark(page.id), 2) },
        ]);
        assert.deepEqual(yield* listed(), { total: 1, items: [[a.id, 2]] });

        yield* TestClock.adjust("5 seconds");
        yield* edit(b.id, "b1", [
          { kind: "insert", block: mentioning("b-1", blockMark(page.id, "elsewhere")) },
        ]);
        yield* TestClock.adjust("5 seconds");
        yield* edit(c.id, "c1", [
          { kind: "insert", block: tableMentioning("c-1", pageMark(page.id)) },
        ]);
        assert.deepEqual(yield* listed(), {
          total: 3,
          items: [
            [c.id, 1],
            [b.id, 1],
            [a.id, 2],
          ],
        });

        yield* edit(page.id, "self", [
          { kind: "insert", block: mentioning("self-1", pageMark(page.id)) },
        ]);
        assert.equal((yield* listed()).total, 3);

        yield* edit(a.id, "a-away", [
          {
            kind: "replace",
            block: { ...block("a-1"), order: (1).toString(16).padStart(32, "0") },
          },
        ]);
        assert.deepEqual(
          (yield* listed()).items.find(([id]) => id === a.id),
          [a.id, 1],
        );
        yield* edit(a.id, "a-gone", [{ kind: "delete", blockId: bid("a-2") }]);
        assert.deepEqual(
          (yield* listed()).items.map(([id]) => id),
          [c.id, b.id],
        );

        const moved = yield* service.moveBlocks(
          yield* blockMoveIntent(
            service,
            common,
            b.id,
            [bid("b-1")],
            { pageId: a.id, parentId: null, beforeBlockId: null },
            "move-b1",
          ),
        );
        assert.equal(moved.status, "saved");
        assert.deepEqual((yield* listed()).items.map(([id]) => id).sort(), [a.id, c.id].sort());

        yield* service.trashPage(yield* recoveryIntent(service, common, c.id, "trash", "trash-c"));
        assert.deepEqual(
          (yield* listed()).items.map(([id]) => id),
          [a.id],
        );
        yield* service.restorePage(
          yield* recoveryIntent(service, common, c.id, "restore", "restore-c"),
        );
        assert.equal((yield* listed()).total, 2);

        yield* service.trashPage(yield* recoveryIntent(service, common, c.id, "trash", "trash-c2"));
        yield* service.permanentlyDeletePage(
          yield* recoveryIntent(service, common, c.id, "permanentlyDelete", "purge-c"),
        );
        assert.equal((yield* listed()).total, 1);
        const leftover = yield* exec(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql`SELECT source_block_id FROM spaces_page_links WHERE source_block_id = 'c-1'`;
          }),
        );
        assert.deepEqual(leftover, []);
      }),
    ),
  );

  it.effect(
    "keeps a trashed target answerable, lists an unknown page as missing and omits pages inside a dead database",
    () =>
      fixture(() =>
        Effect.gen(function* () {
          const { service, common, page, library } = yield* boot();
          const target = yield* rootPage(service, common, library.defaultSpaceId, "target");
          const source = yield* childPage(service, common, page.id, "nested-source");
          yield* service.applyBlockBatch({
            ...common,
            mutationId: C.SpaceMutationId.make("nested-mention"),
            pageId: source.page.id,
            baseRevision: 0,
            generation: 0,
            mutations: [{ kind: "insert", block: mentioning("nested-1", pageMark(target.id)) }],
          });
          const kit = databaseKit(service, common, page.spaceId);
          const created = yield* kit.create("Hosted", { appendToPageId: page.id });
          const [row] = (yield* kit.addRows(created.dataSourceId, [{ title: "row" }])).rows;
          yield* service.applyBlockBatch({
            ...common,
            mutationId: C.SpaceMutationId.make("row-mention"),
            pageId: row!.pageId,
            baseRevision: 0,
            generation: 0,
            mutations: [{ kind: "insert", block: mentioning("row-1", pageMark(target.id)) }],
          });
          const before = yield* service.listPageBacklinks({ ...env, pageId: target.id });
          assert.equal(before.total, 2);
          assert.includeMembers(
            before.items.map((item) => item.page.id),
            [source.page.id, row!.pageId],
          );

          yield* service.trashPage(
            yield* recoveryIntent(service, common, target.id, "trash", "trash-target"),
          );
          assert.equal((yield* service.listPageBacklinks({ ...env, pageId: target.id })).total, 2);

          const host = yield* service.getPage({ ...env, pageId: page.id });
          yield* service.applyBlockBatch({
            ...common,
            mutationId: C.SpaceMutationId.make("drop-home"),
            pageId: page.id,
            baseRevision: host.page.revision,
            generation: 0,
            mutations: [{ kind: "delete", blockId: created.block!.blockId }],
          });
          const after = yield* service.listPageBacklinks({ ...env, pageId: target.id });
          assert.deepEqual(
            after.items.map((item) => item.page.id),
            [source.page.id],
          );

          const missing = yield* Effect.flip(
            service.listPageBacklinks({ ...env, pageId: C.SpacePageId.make("no-such-page") }),
          );
          assert.equal(missing._tag, "SpaceNotFoundError");
        }),
      ),
  );
});
