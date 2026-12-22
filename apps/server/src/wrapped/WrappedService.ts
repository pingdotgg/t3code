import {
  type WrappedFamily,
  type WrappedInput,
  WrappedReadError,
  type WrappedSummary,
} from "@t3tools/contracts";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveModelAliases } from "../usage/usageAggregation.ts";
import { COMPARED_FROM, WRAPPED_FROM, WRAPPED_UNTIL } from "./everyone.ts";
import { makeModelResolver } from "./modelNames.ts";
import { summarizeWrapped, type WrappedHistory } from "./summarize.ts";

const DAY_MS = 86_400_000;

const readFailed = (cause: unknown) => new WrappedReadError({ cause });

export class WrappedService extends Context.Service<
  WrappedService,
  {
    /** This machine's year, from T3 Code's own history. Reads no provider files. */
    readonly read: (input: WrappedInput) => Effect.Effect<WrappedSummary, WrappedReadError>;
  }
>()("t3/wrapped/WrappedService") {}

interface PromptRow {
  readonly messageId: string;
  readonly threadId: string;
  readonly sentAt: string;
  readonly source: string | null;
  readonly firstCharacter: string | null;
  readonly threadDriver: string | null;
  readonly threadModel: string | null;
  readonly lastReplyAt: string | null;
}

interface RunRow {
  readonly messageId: string | null;
  readonly driver: string;
  readonly model: string | null;
  readonly status: string;
  readonly requestedAt: string;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
}

interface TaskRow {
  readonly threadId: string;
  readonly endedAt: string;
  readonly fromDriver: string | null;
  readonly fromModel: string | null;
  readonly toDriver: string | null;
  readonly toModel: string | null;
}

const familyOf = (driver: string | null, slug: string): WrappedFamily => {
  if (/claude/i.test(slug)) return "claude";
  if (/gemini/i.test(slug)) return "gemini";
  if (/gpt|codex/i.test(slug)) return "codex";
  return driver === "claudeAgent"
    ? "claude"
    : driver === "codex"
      ? "codex"
      : driver === "antigravity"
        ? "gemini"
        : "other";
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;

  const readPrompts = sql<PromptRow>`
    SELECT
      message.message_id AS "messageId",
      message.thread_id AS "threadId",
      message.created_at AS "sentAt",
      json_extract(message.payload_json, '$.creationSource') AS "source",
      substr(ltrim(json_extract(message.payload_json, '$.text')), 1, 1) AS "firstCharacter",
      thread.default_provider AS "threadDriver",
      json_extract(thread.payload_json, '$.modelSelection.model') AS "threadModel",
      (
        SELECT MAX(reply.created_at)
        FROM orchestration_v2_projection_messages AS reply
        WHERE reply.thread_id = message.thread_id
          AND reply.created_at > message.created_at
          AND reply.created_at < COALESCE((
            SELECT next.created_at
            FROM orchestration_v2_projection_messages AS next
            WHERE next.thread_id = message.thread_id
              AND next.created_at > message.created_at
              AND next.role = 'user'
            ORDER BY next.created_at
            LIMIT 1
          ), ${WRAPPED_UNTIL})
      ) AS "lastReplyAt"
    FROM orchestration_v2_projection_messages AS message
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = message.thread_id
    WHERE message.role = 'user'
      AND message.created_at >= ${WRAPPED_FROM}
      AND message.created_at < ${WRAPPED_UNTIL}
      AND json_extract(message.payload_json, '$.createdBy') = 'user'
    ORDER BY message.created_at
  `;

  // Joined to prompts in memory: SQLite has no index on a run's message and scans every pair.
  const readRuns = sql<RunRow>`
    SELECT
      json_extract(payload_json, '$.userMessageId') AS "messageId",
      provider AS "driver",
      json_extract(payload_json, '$.modelSelection.model') AS "model",
      status,
      requested_at AS "requestedAt",
      json_extract(payload_json, '$.startedAt') AS "startedAt",
      completed_at AS "endedAt"
    FROM orchestration_v2_projection_runs
    ORDER BY requested_at
  `;

  const readSettledThreads = sql<{ readonly threadId: string; readonly settledAt: string }>`
    SELECT thread_id AS "threadId", json_extract(payload_json, '$.settledAt') AS "settledAt"
    FROM orchestration_v2_projection_threads
    WHERE json_extract(payload_json, '$.settledAt') >= ${WRAPPED_FROM}
      AND json_extract(payload_json, '$.settledAt') < ${WRAPPED_UNTIL}
  `;

  const readTurns = sql<{ readonly startedAt: string; readonly endedAt: string }>`
    SELECT started_at AS "startedAt", completed_at AS "endedAt"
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

  const read = Effect.fn("WrappedService.read")(function* ({ timeZone }: WrappedInput) {
    const { usageModelAliases } = yield* settings.getSettings.pipe(Effect.mapError(readFailed));
    const resolveModel = makeModelResolver(
      resolveModelAliases(usageModelAliases),
      yield* providers.getProviders,
    );
    const model = (driver: string | null, id: string | null) => {
      if (id === null) return null;
      const named = resolveModel(id);
      return named && { ...named, family: familyOf(driver, named.slug) };
    };
    const [promptRows, runRows, settledRows, turnRows, taskRows] = yield* Effect.all([
      readPrompts,
      readRuns,
      readSettledThreads,
      readTurns,
      readTasks,
    ]).pipe(readOnly, Effect.mapError(readFailed));

    const runs = new Map(runRows.map((run) => [run.messageId, run]));
    const firstRunAt = runRows[0]?.requestedAt ?? WRAPPED_UNTIL;

    const history: WrappedHistory = {
      prompts: promptRows.map((row) => {
        // Threads imported from before runs were stored have none. Their model is the last one
        // the thread used, and a turn ends at the last reply before the next prompt.
        const run = runs.get(row.messageId);
        const startedAt = Date.parse(run?.startedAt ?? row.sentAt);
        const endedAt = Date.parse((run ? run.endedAt : row.lastReplyAt) ?? "");
        const driver = run?.driver ?? row.threadDriver;
        const modelId = run?.model ?? row.threadModel;
        const named = model(driver, modelId);
        return {
          threadId: row.threadId,
          sentAt: Date.parse(row.sentAt),
          fromPhone: row.source === "mobile",
          // Since runs are stored, "server" messages answer an agent's question.
          typed:
            row.firstCharacter !== "/" &&
            (row.source === "web" || row.source === "mobile" || row.sentAt < firstRunAt),
          family: named?.family ?? familyOf(driver, modelId ?? ""),
          model: run ? named : null,
          turn:
            (!run || run.status === "completed") && endedAt > startedAt
              ? { startedAt, endedAt: Math.min(endedAt, startedAt + DAY_MS) }
              : null,
        };
      }),
      settledThreads: settledRows.map((row) => ({
        threadId: row.threadId,
        settledAt: Date.parse(row.settledAt),
      })),
      turns: turnRows.map((row) => ({
        startedAt: Date.parse(row.startedAt),
        endedAt: Date.parse(row.endedAt),
      })),
      tasks: taskRows.map((row) => ({
        threadId: row.threadId,
        endedAt: Date.parse(row.endedAt),
        from: model(row.fromDriver, row.fromModel),
        to: model(row.toDriver, row.toModel),
      })),
    };
    // Intl throws on a time zone it does not know.
    return yield* Effect.try({
      try: () => summarizeWrapped(history, timeZone),
      catch: readFailed,
    });
  });

  return WrappedService.of({ read });
});

export const layer = Layer.effect(WrappedService, make);
