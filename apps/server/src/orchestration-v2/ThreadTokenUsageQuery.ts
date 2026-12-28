import {
  OrchestrationV2GetThreadTokenUsageError,
  type OrchestrationV2GetThreadTokenUsageInput,
  type OrchestrationV2ThreadTokenUsage,
} from "@t3tools/contracts/orchestrationV2";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

/** Adds up the counters stored on a thread's provider turns, on demand. */
export class ThreadTokenUsageQuery extends Context.Service<
  ThreadTokenUsageQuery,
  {
    readonly getThreadTokenUsage: (
      input: OrchestrationV2GetThreadTokenUsageInput,
    ) => Effect.Effect<OrchestrationV2ThreadTokenUsage, OrchestrationV2GetThreadTokenUsageError>;
  }
>()("t3/orchestration-v2/ThreadTokenUsageQuery") {}

type ModelTokens = OrchestrationV2ThreadTokenUsage["models"][number];

const totalTokens = (usage: ModelTokens) => usage.inputTokens + usage.outputTokens;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Claude's ledger already counts native subagents on the parent's turn, and their child threads
  // store no turns, so walking the family counts each subagent once whatever its provider.
  const readModels = (threadId: OrchestrationV2GetThreadTokenUsageInput["threadId"]) =>
    sql<ModelTokens>`
      WITH RECURSIVE family(thread_id) AS (
        SELECT ${threadId}
        UNION
        SELECT task.child_thread_id
        FROM family
        CROSS JOIN orchestration_v2_projection_subagents AS task
          ON task.thread_id = family.thread_id
        WHERE task.child_thread_id IS NOT NULL
      ),
      turns(usage, model) AS MATERIALIZED (
        SELECT
          json_extract(turn.payload_json, '$.turnTokenUsage'),
          -- Several models without a split cannot be told apart.
          CASE WHEN json_array_length(turn.payload_json, '$.turnTokenUsage.models') > 1 THEN NULL
          ELSE COALESCE(
            json_extract(turn.payload_json, '$.turnTokenUsage.models[0]'),
            json_extract(turn.payload_json, '$.model'),
            json_extract(run.payload_json, '$.modelSelection.model'),
            json_extract(thread.payload_json, '$.modelSelection.model')
          ) END
        FROM family
        CROSS JOIN orchestration_v2_projection_provider_turns AS turn
          ON turn.thread_id = family.thread_id
        LEFT JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = turn.thread_id
        LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
          ON attempt.attempt_id = turn.run_attempt_id
        LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
        WHERE turn.status NOT IN ('pending', 'running')
          AND json_type(turn.payload_json, '$.turnTokenUsage') = 'object'
      ),
      counts(model, input, cached, output) AS (
        SELECT
          model,
          json_extract(usage, '$.inputTokens'),
          json_extract(usage, '$.cachedInputTokens'),
          json_extract(usage, '$.outputTokens')
        FROM turns
        WHERE json_type(usage, '$.modelUsage') IS NULL
          AND json_type(usage, '$.localCommand') IS NOT 'true'
        UNION ALL
        SELECT
          NULL,
          json_extract(usage, '$.otherUsage.inputTokens'),
          0,
          json_extract(usage, '$.otherUsage.outputTokens')
        FROM turns
        WHERE json_type(usage, '$.modelUsage') IS NULL
        UNION ALL
        SELECT
          json_extract(entry.value, '$.model'),
          json_extract(entry.value, '$.inputTokens'),
          json_extract(entry.value, '$.cachedInputTokens'),
          json_extract(entry.value, '$.outputTokens')
        FROM turns, json_each(turns.usage, '$.modelUsage') AS entry
      )
      SELECT
        -- Claude names a model's 1M-context variant with a suffix; it is the same model.
        CASE WHEN model LIKE '%[1m]' THEN substr(model, 1, length(model) - 4) ELSE model END
          AS "model",
        COALESCE(SUM(input), 0) AS "inputTokens",
        COALESCE(SUM(cached), 0) AS "cachedInputTokens",
        COALESCE(SUM(output), 0) AS "outputTokens"
      FROM counts
      GROUP BY 1
      HAVING COALESCE(SUM(input), 0) + COALESCE(SUM(output), 0) > 0
    `;

  const getThreadTokenUsage = Effect.fn("ThreadTokenUsageQuery.getThreadTokenUsage")(function* (
    input: OrchestrationV2GetThreadTokenUsageInput,
  ) {
    const models = yield* readModels(input.threadId).pipe(
      readOnly,
      Effect.mapError(
        (cause) => new OrchestrationV2GetThreadTokenUsageError({ threadId: input.threadId, cause }),
      ),
    );
    return { models: models.toSorted((a, b) => totalTokens(b) - totalTokens(a)) };
  });

  return ThreadTokenUsageQuery.of({ getThreadTokenUsage });
});

export const layer = Layer.effect(ThreadTokenUsageQuery, make);
