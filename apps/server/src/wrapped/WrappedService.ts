import {
  WrappedFamily,
  type WrappedHistory,
  type WrappedModel,
  WrappedReadError,
} from "@t3tools/contracts";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import { COMPARED_FROM, WRAPPED_FROM, WRAPPED_UNTIL } from "@t3tools/shared/wrappedEveryone";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveModelAliases } from "../usage/usageAggregation.ts";
import { makeModelResolver } from "./modelNames.ts";

const readFailed = (cause: unknown) => new WrappedReadError({ cause });

export class WrappedService extends Context.Service<
  WrappedService,
  {
    /** This machine's year, from T3 Code's own history. Reads no provider files. */
    readonly read: () => Effect.Effect<WrappedHistory, WrappedReadError>;
  }
>()("t3/wrapped/WrappedService") {}

interface PromptRow {
  readonly messageId: string;
  readonly threadId: string;
  readonly sentAt: string;
  readonly source: string | null;
  readonly firstCharacter: string | null;
  readonly runId: string | null;
  readonly driver: string | null;
  readonly model: string | null;
}

interface TaskRow {
  readonly threadId: string;
  readonly endedAt: string;
  readonly fromDriver: string | null;
  readonly fromModel: string | null;
  readonly toDriver: string | null;
  readonly toModel: string | null;
}

const isWrappedFamily = Schema.is(WrappedFamily);

const familyOf = (driver: string | null, slug: string): WrappedFamily => {
  if (/claude/i.test(slug)) return "claude";
  if (/gemini/i.test(slug)) return "gemini";
  if (/gpt|codex/i.test(slug)) return "codex";
  if (/grok/i.test(slug)) return "cursor";
  if (/muse/i.test(slug)) return "muse";
  if (driver === "claudeAgent") return "claude";
  if (driver === "antigravity") return "gemini";
  return isWrappedFamily(driver) ? driver : "other";
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;

  // Threads from before runs were stored have none. Their model is the last one the thread used.
  const readPrompts = sql<PromptRow>`
    SELECT
      message.message_id AS "messageId",
      message.thread_id AS "threadId",
      message.created_at AS "sentAt",
      json_extract(message.payload_json, '$.creationSource') AS "source",
      substr(ltrim(json_extract(message.payload_json, '$.text')), 1, 1) AS "firstCharacter",
      run.run_id AS "runId",
      COALESCE(run.provider, thread.default_provider) AS "driver",
      json_extract(COALESCE(run.payload_json, thread.payload_json), '$.modelSelection.model')
        AS "model"
    FROM orchestration_v2_projection_messages AS message
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = message.thread_id
    LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = message.run_id
    WHERE message.role = 'user'
      AND message.created_at >= ${WRAPPED_FROM}
      AND message.created_at < ${WRAPPED_UNTIL}
      AND json_extract(message.payload_json, '$.createdBy') = 'user'
      -- Imported history was typed in another app or on another computer.
      AND NOT (
        run.run_id IS NULL
        AND (message.thread_id LIKE 'import:%' OR message.thread_id LIKE 'thread:import:%')
      )
    ORDER BY message.created_at
  `;

  const readSettledThreads = sql<{ readonly threadId: string; readonly settledAt: string }>`
    SELECT thread_id AS "threadId", json_extract(payload_json, '$.settledAt') AS "settledAt"
    FROM orchestration_v2_projection_threads
    WHERE json_extract(payload_json, '$.settledAt') >= ${WRAPPED_FROM}
      AND json_extract(payload_json, '$.settledAt') < ${WRAPPED_UNTIL}
  `;

  const readTurns = sql<{
    readonly threadId: string;
    readonly startedAt: string;
    readonly endedAt: string;
  }>`
    SELECT thread_id AS "threadId", started_at AS "startedAt", completed_at AS "endedAt"
    FROM orchestration_v2_projection_provider_turns
    WHERE started_at IS NOT NULL
      -- Deleting a thread removes its prompts but keeps its turns.
      AND thread_id NOT IN (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL
      )
      AND completed_at >= ${COMPARED_FROM}
      AND completed_at < ${WRAPPED_UNTIL}
  `;

  const readTasks = sql<TaskRow>`
    SELECT
      task.thread_id AS "threadId",
      task.completed_at AS "endedAt",
      run.provider AS "fromDriver",
      json_extract(run.payload_json, '$.modelSelection.model') AS "fromModel",
      task.driver AS "toDriver",
      json_extract(task.payload_json, '$.model') AS "toModel"
    FROM orchestration_v2_projection_subagents AS task
    LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = task.run_id
    WHERE task.origin = 'app_owned'
      AND task.completed_at >= ${WRAPPED_FROM}
      AND task.completed_at < ${WRAPPED_UNTIL}
  `;

  const read = Effect.fn("WrappedService.read")(function* () {
    const { usageModelAliases } = yield* settings.getSettings.pipe(Effect.mapError(readFailed));
    const resolveModel = makeModelResolver(
      resolveModelAliases(usageModelAliases),
      yield* providers.getProviders,
    );
    const [promptRows, settledRows, turnRows, taskRows] = yield* Effect.all([
      readPrompts,
      readSettledThreads,
      readTurns,
      readTasks,
    ]).pipe(readOnly, Effect.mapError(readFailed));

    const threads = new Map<string, number>();
    const thread = (id: string) => {
      const index = threads.get(id) ?? threads.size;
      threads.set(id, index);
      return index;
    };
    const models: WrappedModel[] = [];
    const modelIndexes = new Map<string, number>();
    const model = (driver: string | null, id: string | null) => {
      const named = id === null ? null : resolveModel(id);
      if (!named) return undefined;
      const known = modelIndexes.get(named.name);
      if (known !== undefined) return known;
      modelIndexes.set(named.name, models.length);
      return models.push({ name: named.name, family: familyOf(driver, named.slug) }) - 1;
    };

    return {
      prompts: promptRows.map((row): WrappedHistory["prompts"][number] => {
        const named = model(row.driver, row.model);
        const typed =
          row.firstCharacter !== "/" &&
          !row.messageId.startsWith("async-answer:") &&
          (row.source !== "server" || row.runId === null);
        return {
          t: thread(row.threadId),
          at: Date.parse(row.sentAt),
          f: named === undefined ? familyOf(row.driver, row.model ?? "") : models[named]!.family,
          // A thread without stored runs only knows the last model it used.
          ...(row.runId === null || named === undefined ? {} : { m: named }),
          ...(row.source === "mobile" ? { phone: 1 } : {}),
          ...(typed ? {} : { untyped: 1 }),
        };
      }),
      settled: settledRows.map((row) => [thread(row.threadId), Date.parse(row.settledAt)] as const),
      turns: turnRows.map(
        (row) =>
          [thread(row.threadId), Date.parse(row.startedAt), Date.parse(row.endedAt)] as const,
      ),
      tasks: taskRows.map((row) => {
        const from = model(row.fromDriver, row.fromModel);
        const to = model(row.toDriver, row.toModel);
        return {
          t: thread(row.threadId),
          at: Date.parse(row.endedAt),
          ...(from === undefined ? {} : { from }),
          ...(to === undefined ? {} : { to }),
        };
      }),
      threads: Array.from(threads.keys()),
      models,
    } satisfies WrappedHistory;
  });

  return WrappedService.of({ read });
});

export const layer = Layer.effect(WrappedService, make);
