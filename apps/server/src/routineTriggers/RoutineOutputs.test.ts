import { assert, it } from "@effect/vitest";
import type { ScheduledTaskOutput } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { parseHopMarker } from "./loopGuard.ts";
import { makeOutputTargets, performRoutineOutputs, RoutineOutputError } from "./RoutineOutputs.ts";

const outputs = (value: ReadonlyArray<object>) => value as ReadonlyArray<ScheduledTaskOutput>;

it.layer(SqlitePersistence.layerMemory)("routine outputs", (it) => {
  it.effect("posts the final answer once to each declared output, aimed at the trigger", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO routine_trigger_context (run_key, task_id, context_json, created_at)
        VALUES ('m1', 't1', ${JSON.stringify({
          slack: { botId: "bot-1", channel: "C1", threadTs: "1.1" },
          github: { repo: "acme/app", pr: 7 },
          hops: 1,
        })}, '2026-12-09T00:00:00.000Z')
      `;
      const posted: Array<[string, unknown]> = [];
      const targets = makeOutputTargets();
      yield* targets.register({
        slackPost: (input) => Effect.sync(() => void posted.push(["slack", input])),
        prComment: (input) => Effect.sync(() => void posted.push(["pr", input])),
        teamRelayPost: (input) => Effect.sync(() => void posted.push(["relay", input])),
      });
      const run = performRoutineOutputs(targets, {
        taskId: "t1",
        messageId: "m1",
        threadId: "thread-1",
        projectId: "project-1",
        answer: "All green.",
        outputs: outputs([
          { type: "slack_post", botId: "bot-1", thread: "trigger" },
          { type: "slack_post", botId: "bot-1", channel: "C9" },
          { type: "pr_comment" },
          { type: "team_relay_post", botId: "bot-1", groupId: "g1" },
          { type: "none" },
        ]),
      });
      yield* run;
      yield* run;

      assert.deepEqual(
        posted.map(([kind, input]): [string, object] => [
          kind,
          { ...(input as object), text: undefined },
        ]),
        [
          [
            "slack",
            {
              botId: "bot-1",
              channel: "C1",
              threadTs: "1.1",
              hops: 2,
              threadId: "thread-1",
              text: undefined,
            },
          ],
          [
            "slack",
            { botId: "bot-1", channel: "C9", hops: 2, threadId: "thread-1", text: undefined },
          ],
          ["pr", { projectId: "project-1", repo: "acme/app", pr: 7, text: undefined }],
          [
            "relay",
            { botId: "bot-1", groupId: "g1", hops: 2, threadId: "thread-1", text: undefined },
          ],
        ],
      );
      const pr = posted[2]![1] as { text: string };
      assert.include(pr.text, "All green.");
      assert.equal(parseHopMarker(pr.text), 2);
      assert.equal((posted[0]![1] as { text: string }).text, "All green.");
    }),
  );

  it.effect("records a failed or unaimed output without stopping the others", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const targets = makeOutputTargets();
      const posted: string[] = [];
      yield* targets.register({
        slackPost: () => Effect.fail(new RoutineOutputError({ detail: "channel_not_found" })),
        teamRelayPost: (input) => Effect.sync(() => void posted.push(input.groupId)),
      });
      yield* performRoutineOutputs(targets, {
        taskId: "t2",
        messageId: "m2",
        threadId: "thread-2",
        projectId: "project-1",
        answer: "Hi",
        outputs: outputs([
          { type: "slack_post", botId: "bot-1", channel: "C1" },
          { type: "pr_comment" },
          { type: "team_relay_post", botId: "bot-1", groupId: "g2" },
        ]),
      });
      assert.deepEqual(posted, ["g2"]);
      const rows = yield* sql<{ output_type: string; outcome: string; error: string | null }>`
        SELECT output_type, outcome, error FROM routine_output_delivery
        WHERE message_id = 'm2' ORDER BY output_index
      `;
      assert.deepEqual(
        rows.map((row) => [row.output_type, row.outcome]),
        [
          ["slack_post", "failed"],
          ["pr_comment", "skipped"],
          ["team_relay_post", "posted"],
        ],
      );
    }),
  );
});
