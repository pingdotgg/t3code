import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t2code/contracts/baseSchemas";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { withSpaceActor } from "../Actor.ts";
import { historyLimits } from "../CorePolicy.ts";
import { exec } from "./Databases.testkit.ts";
import { block, boot, childPage, env, fixture, recoveryIntent } from "./Spaces.testkit.ts";

const agent: C.SpaceActor = { kind: "agent", threadId: ThreadId.make("thread-1") };

const insertAll = (ids: readonly string[]) =>
  ids.map((id, index) => ({ kind: "insert", block: block(id, index + 1) }) as const);
const touch = (ids: readonly string[], text: string) =>
  ids.map(
    (id, index) =>
      ({
        kind: "replace",
        block: { ...block(id, index + 1), content: { runs: [{ text, marks: [] }] } },
      }) as const,
  );

it.layer(NodeServices.layer)("Spaces revision actors", (it) => {
  it.effect("records the user, the touched block ids and their count for a block batch", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, page, request } = yield* boot();
        yield* service.applyBlockBatch(request("insert", 0, insertAll(["a", "b"])));
        const listed = yield* service.listPageRevisions({ ...env, pageId: page.id });
        assert.equal(listed.revision, 1);
        assert.deepEqual(
          listed.entries.map((entry) => [entry.revision, entry.actor]),
          [
            [1, { kind: "user" }],
            [0, { kind: "user" }],
          ],
        );
        assert.deepEqual(listed.entries[0]?.blockIds, [
          C.SpaceBlockId.make("a"),
          C.SpaceBlockId.make("b"),
        ]);
        assert.equal(listed.entries[0]?.blockCount, 2);
        assert.deepEqual(listed.entries[1]?.blockIds, []);
        assert.equal(listed.entries[1]?.blockCount, 0);
      }),
    ),
  );

  it.effect("records the agent when the save runs under an agent actor", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, page, request } = yield* boot();
        yield* service.applyBlockBatch(request("insert", 0, insertAll(["a"])));
        yield* service
          .applyBlockBatch(request("agent", 1, touch(["a"], "agent")))
          .pipe(withSpaceActor(agent));
        const labeled: C.SpaceActor = { kind: "agent", label: "Outside client" };
        yield* service
          .applyBlockBatch(request("labeled", 2, touch(["a"], "labeled")))
          .pipe(withSpaceActor(labeled));
        yield* service
          .applyBlockBatch(request("unknown", 3, touch(["a"], "unknown")))
          .pipe(withSpaceActor(null));
        const listed = yield* service.listPageRevisions({ ...env, pageId: page.id });
        assert.deepEqual(
          listed.entries.map((entry) => entry.actor),
          [null, labeled, agent, { kind: "user" }, { kind: "user" }],
        );
      }),
    ),
  );

  it.effect("keeps no ids but the count when more than 50 blocks were touched", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, page, request } = yield* boot();
        const ids = Array.from({ length: 51 }, (_, index) => `block-${index}`);
        yield* service.applyBlockBatch(request("many", 0, insertAll(ids)));
        const exact = ids.slice(0, 50);
        yield* service.applyBlockBatch(request("fifty", 1, touch(exact, "again")));
        const listed = yield* service.listPageRevisions({ ...env, pageId: page.id });
        assert.equal(listed.entries[0]?.blockIds.length, 50);
        assert.equal(listed.entries[0]?.blockCount, 50);
        assert.deepEqual(listed.entries[1]?.blockIds, []);
        assert.equal(listed.entries[1]?.blockCount, 51);
      }),
    ),
  );

  it.effect("lists newest first, at most the retained revisions of the page", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, page, request } = yield* boot();
        const total = historyLimits.maxRevisionsPerPage + 5;
        for (let revision = 0; revision < total; revision++)
          yield* service.applyBlockBatch(
            request(
              `edit-${revision}`,
              revision,
              revision === 0 ? insertAll(["a"]) : touch(["a"], `edit ${revision}`),
            ),
          );
        const listed = yield* service.listPageRevisions({ ...env, pageId: page.id });
        assert.equal(listed.revision, total);
        assert.lengthOf(listed.entries, historyLimits.maxRevisionsPerPage);
        assert.equal(listed.entries[0]?.revision, total);
        assert.equal(
          listed.entries.at(-1)?.revision,
          total - historyLimits.maxRevisionsPerPage + 1,
        );
      }),
    ),
  );

  it.effect("drops a revision once its retention has passed", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, page, request } = yield* boot();
        yield* service.applyBlockBatch(request("old", 0, insertAll(["a"])));
        yield* TestClock.adjust(historyLimits.retentionMs + 1);
        const listed = yield* service.listPageRevisions({ ...env, pageId: page.id });
        assert.deepEqual(listed.entries, []);
        assert.equal(listed.revision, 1);
      }),
    ),
  );

  it.effect("reads an undecodable stored actor as unknown", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const { service, page, request } = yield* boot();
        yield* service.applyBlockBatch(request("insert", 0, insertAll(["a"])));
        yield* exec(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE spaces_revisions SET actor = '{"kind":"robot"}' WHERE to_revision = 1`;
            yield* sql`UPDATE spaces_revisions SET actor = 'not json' WHERE to_revision = 0`;
          }),
        );
        const listed = yield* service.listPageRevisions({ ...env, pageId: page.id });
        assert.deepEqual(
          listed.entries.map((entry) => entry.actor),
          [null, null],
        );
      }),
    ),
  );

  it.effect("lists a trashed page and refuses a missing one", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        yield* service.trashPage(yield* recoveryIntent(service, common, page.id, "trash", "trash"));
        const listed = yield* service.listPageRevisions({ ...env, pageId: page.id });
        assert.isAbove(listed.entries.length, 0);
        const missing = yield* Effect.flip(
          service.listPageRevisions({ ...env, pageId: C.SpacePageId.make("missing") }),
        );
        assert.equal(missing._tag, "SpaceNotFoundError");
      }),
    ),
  );

  it.effect("lists a nested page after its parent was trashed", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const child = yield* childPage(service, common, page.id, "child");
        yield* service.trashPage(yield* recoveryIntent(service, common, page.id, "trash", "trash"));
        const listed = yield* service.listPageRevisions({ ...env, pageId: child.page.id });
        assert.equal(listed.pageId, child.page.id);
      }),
    ),
  );
});
