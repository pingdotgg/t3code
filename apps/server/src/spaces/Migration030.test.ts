import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { exec } from "./service/Databases.testkit.ts";
import { block, boot, env, fixture } from "./service/Spaces.testkit.ts";
import Migration0030 from "./Migrations/030_PageLinks.ts";
import * as SpacesSql from "./SpacesSql.ts";

const mark = (type: string, target: Record<string, string>): C.SpaceMark => ({
  type,
  version: 1,
  target,
});

it.layer(NodeServices.layer)("Spaces migration 30", (it) => {
  it.effect("indexes mentions already stored when it runs and ignores other marks", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const { service, request } = yield* boot();
        const pageTarget = { environmentId: env.environmentId, pageId: "target-page" };
        const withRuns = (
          id: string,
          order: number,
          marks: readonly C.SpaceMark[],
        ): C.SpaceBlock => ({
          ...block(id, order),
          content: { runs: marks.map((m) => ({ text: "x", marks: [m] })) },
        });
        yield* service.applyBlockBatch(
          request("seed", 0, [
            {
              kind: "insert",
              block: withRuns("has-page", 1, [
                mark("page_mention", pageTarget),
                mark("page_mention", pageTarget),
                mark("block_mention", { ...pageTarget, pageId: "other-page", blockId: "b" }),
              ]),
            },
            {
              kind: "insert",
              block: withRuns("has-thread", 2, [
                mark("thread_mention", { environmentId: env.environmentId, threadId: "t" }),
                { type: "bold", version: 1 },
              ]),
            },
          ]),
        );
        const rows = yield* exec(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DROP TRIGGER spaces_page_links_insert`;
            yield* sql`DROP TRIGGER spaces_page_links_update`;
            yield* sql`DROP TABLE spaces_page_links`;
            yield* Migration0030.pipe(Effect.provideService(SpacesSql.SpacesSql, sql));
            return yield* sql<{
              readonly source_block_id: string;
              readonly target_page_id: string;
            }>`SELECT source_block_id, target_page_id FROM spaces_page_links ORDER BY source_block_id, target_page_id`;
          }),
        );
        assert.deepEqual(rows, [
          { source_block_id: "has-page", target_page_id: "other-page" },
          { source_block_id: "has-page", target_page_id: "target-page" },
        ]);
      }),
    ),
  );

  it.effect("keeps a caption mention indexed and drops it with the block", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const { service, request } = yield* boot();
        yield* service.applyBlockBatch(
          request("seed", 0, [{ kind: "insert", block: block("cap") }]),
        );
        const states = yield* exec(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const payload = JSON.stringify({
              type: "image",
              content: {
                caption: [{ text: "c", marks: [mark("page_mention", { pageId: "cap-target" })] }],
              },
            });
            yield* sql`UPDATE spaces_blocks SET payload = ${payload} WHERE block_id = 'cap'`;
            const indexed =
              yield* sql`SELECT target_page_id FROM spaces_page_links WHERE source_block_id = 'cap'`;
            yield* sql`UPDATE spaces_blocks SET deleted = 1 WHERE block_id = 'cap'`;
            const removed =
              yield* sql`SELECT target_page_id FROM spaces_page_links WHERE source_block_id = 'cap'`;
            return { indexed, removed };
          }),
        );
        assert.deepEqual(states, { indexed: [{ target_page_id: "cap-target" }], removed: [] });
      }),
    ),
  );
});
