import {
  Bot,
  BotBusyError,
  BotNotFoundError,
  BotRunEndedError,
  BotRunId,
  BotRunNotFoundError,
  BotRunTrigger,
  BotScheduleResult,
  CommandId,
  IsoDateTime,
  MessageId,
  RunStartReceipt,
  TemplateVersion,
  ThreadId,
  isBotProviderDriver,
  type BotId,
  type BotRun,
  type BotRunOutcome,
  type BotRunPage,
  type ProjectId,
  type RunId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerActivation from "../../serverActivation.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import {
  ThreadManagementService,
  isTerminalRunStatus,
} from "../../orchestration-v2/ThreadManagementService.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { BotDatabase, BotScheduleResults } from "../BotDatabase.ts";
import { BotRegistry, TemplateLoader, ensureBotHomeProject } from "../contract/services.ts";
import { runBotSchedules } from "../registry/schedules.ts";
import { registerBotRunThread } from "./botRunEnv.ts";

const FINISH_GRACE_MS = 60_000;
const RUN_TIMEOUT_MS = 60 * 60_000;
const triggerCodec = Schema.fromJsonString(BotRunTrigger);
const versionCodec = Schema.fromJsonString(Schema.NullOr(TemplateVersion));
const receiptCodec = Schema.fromJsonString(RunStartReceipt);
const encodeTrigger = Schema.encodeSync(triggerCodec);
const encodeVersion = Schema.encodeSync(versionCodec);
const encodeReceipt = Schema.encodeSync(receiptCodec);
const encodeScheduleResult = Schema.encodeSync(Schema.fromJsonString(BotScheduleResult));
const decodeTrigger = Schema.decodeSync(triggerCodec);
const decodeVersion = Schema.decodeSync(versionCodec);
const decodeReceipt = Schema.decodeSync(receiptCodec);
const decodeBot = Schema.decodeUnknownSync(
  Schema.Struct({
    name: Bot.fields.name,
    source_json: Schema.fromJsonString(Bot.fields.source),
    model_selection_json: Schema.fromJsonString(Bot.fields.modelSelection),
    credential_refs_json: Schema.fromJsonString(Bot.fields.credentialRefs),
    allowed_topics_json: Schema.fromJsonString(Bot.fields.allowedTopics),
    manual_prompt: Schema.NullOr(Schema.String),
    schedule_prompt: Schema.NullOr(Schema.String),
  }),
);

interface RunRow {
  readonly id: BotRunId;
  readonly bot_id: BotId;
  readonly trigger_json: string;
  readonly input: string | null;
  readonly thread_id: ThreadId | null;
  readonly template_version_json: string | null;
  readonly start_receipt_json: string | null;
  readonly started_at: string;
  readonly start_received_at: string | null;
  readonly finish_received_at: string | null;
  readonly finish_summary: string | null;
  readonly finish_deadline_ms: number | null;
  readonly ended_at: string | null;
  readonly status: BotRunOutcome["status"];
  readonly error_reason: string | null;
  readonly output_count: number;
}

function toRun(row: RunRow): BotRun {
  const outcome: BotRunOutcome =
    row.status === "succeeded"
      ? { status: row.status, summary: row.finish_summary! }
      : row.status === "errored"
        ? { status: row.status, reason: row.error_reason! }
        : { status: row.status };
  return {
    id: row.id,
    botId: row.bot_id,
    trigger: decodeTrigger(row.trigger_json),
    input: row.input,
    threadId: row.thread_id,
    templateVersion:
      row.template_version_json === null ? null : decodeVersion(row.template_version_json),
    startedAt: row.started_at,
    startReceivedAt: row.start_received_at,
    finishReceivedAt: row.finish_received_at,
    endedAt: row.ended_at,
    outcome,
    outputCount: row.output_count,
  };
}

const isoTime = (millis: number) =>
  IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(millis)));
const runMessageId = (id: BotRunId) => MessageId.make(`bot-run:${id}:prompt`);

export const make = Effect.gen(function* () {
  const sql = yield* BotDatabase;
  const scheduleResults = yield* BotScheduleResults;
  const registry = yield* BotRegistry;
  const launch = yield* ThreadLaunchService;
  const threads = yield* ThreadManagementService;
  const templates = yield* TemplateLoader;
  const providers = yield* ProviderInstanceRegistry;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Scope.Scope;
  const folders = yield* ManagedProjectFolders;
  const changes = yield* PubSub.unbounded<BotRun>();
  const registrations = new Map<ThreadId, () => void>();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const release of registrations.values()) release();
    }),
  );

  const readRow = Effect.fn("BotRunService.readRow")(function* (id: BotRunId) {
    const [row] = yield* sql<RunRow>`SELECT * FROM bot_runs WHERE id = ${id}`.pipe(Effect.orDie);
    return row ?? (yield* new BotRunNotFoundError({ botRunId: id }));
  });

  const withThreadState = Effect.fn("BotRunService.withThreadState")(function* (
    runs: readonly BotRun[],
  ) {
    const ids = runs.flatMap(({ threadId }) => (threadId === null ? [] : [threadId]));
    const titles = ids.length === 0 ? {} : yield* threads.getThreadTitles(ids).pipe(Effect.orDie);
    return runs.map((run): BotRun => ({
      ...run,
      threadState:
        run.threadId === null
          ? "not_started"
          : Object.hasOwn(titles, run.threadId)
            ? "opened"
            : "deleted",
    }));
  });

  const stopTracking = (threadId: ThreadId) => {
    registrations.get(threadId)?.();
    registrations.delete(threadId);
  };

  const publish = (row: RunRow) =>
    sql.afterCommit(
      Effect.gen(function* () {
        if (row.status !== "running" && row.thread_id !== null) stopTracking(row.thread_id);
        yield* PubSub.publish(changes, toRun(row));
      }),
    );

  const end = Effect.fn("BotRunService.end")(function* (input: {
    readonly id: BotRunId;
    readonly status: Exclude<BotRunOutcome["status"], "running">;
    readonly now: number;
    readonly reason?: string;
    readonly clearThread?: boolean;
  }) {
    const [row] = yield* sql<RunRow>`
      UPDATE bot_runs SET status = ${input.status}, ended_at = ${isoTime(input.now)},
        error_reason = ${input.reason ?? null},
        thread_id = CASE WHEN ${input.clearThread ? 1 : 0} = 1 THEN NULL ELSE thread_id END
      WHERE id = ${input.id} AND status = 'running' RETURNING *
    `.pipe(Effect.orDie);
    if (row !== undefined) {
      yield* publish(row);
      if (decodeTrigger(row.trigger_json).kind === "schedule") {
        yield* sql.afterCommit(PubSub.publish(scheduleResults, undefined));
      }
    }
    return row;
  });

  const judgeCompleted = Effect.fn("BotRunService.judgeCompleted")(function* (
    row: RunRow,
    now: number,
  ) {
    const deadline = row.finish_deadline_ms;
    if (deadline === null || row.status !== "running") return row;
    const finishedInTime =
      row.finish_received_at !== null &&
      DateTime.toEpochMillis(DateTime.makeUnsafe(row.finish_received_at)) < deadline;
    if (!finishedInTime && now < deadline) return row;
    return (
      (yield* end({
        id: row.id,
        status: finishedInTime ? "succeeded" : "silent_failure",
        now,
      })) ?? row
    );
  });

  const awaitFinish = Effect.fn("BotRunService.awaitFinish")(function* (
    id: BotRunId,
    deadline: number,
  ) {
    yield* Effect.sleep(Duration.millis(Math.max(0, deadline - (yield* Clock.currentTimeMillis))));
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const row = yield* readRow(id);
          yield* judgeCompleted(row, yield* Clock.currentTimeMillis);
        }),
      )
      .pipe(Effect.orDie);
  });

  const watch = Effect.fn("BotRunService.watch")(
    function* (row: RunRow, projectId: ProjectId, threadId: ThreadId, runId: RunId) {
      const { id } = row;
      const expiresAt = Date.parse(row.started_at) + RUN_TIMEOUT_MS;
      const remaining = expiresAt - (yield* Clock.currentTimeMillis);
      const { run: settled, timedOut } =
        remaining <= 0
          ? { run: null, timedOut: true }
          : yield* threads.waitForThread({ projectId, threadId, runId, timeoutMs: remaining });
      let run = settled;
      if (timedOut) {
        const result = yield* threads.interruptThread({
          projectId,
          threadId,
          runId,
          commandId: CommandId.make(`bot-run:${id}:timeout`),
          followRestart: true,
          reason: "Bot Run reached its 60-minute limit.",
        });
        if (result.type !== "already_terminal") {
          yield* end({ id, status: "timed_out", now: yield* Clock.currentTimeMillis });
          return;
        }
        run = result.run;
      }
      const now = yield* Clock.currentTimeMillis;
      if (run?.status !== "completed") {
        const shell = yield* threads.getThreadShell(threadId);
        const status = run !== null && isTerminalRunStatus(run.status) ? run.status : "unavailable";
        yield* end({
          id,
          status: "errored",
          now,
          reason: shell?.lastError ?? `Thread: ${status}`,
        });
        return;
      }

      const deadline =
        (run.completedAt === null ? now : DateTime.toEpochMillis(run.completedAt)) +
        FINISH_GRACE_MS;
      const judged = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [row] = yield* sql<RunRow>`
        UPDATE bot_runs SET finish_deadline_ms = ${deadline}
        WHERE id = ${id} AND status = 'running' RETURNING *
      `;
            return row === undefined ? undefined : yield* judgeCompleted(row, now);
          }),
        )
        .pipe(Effect.orDie);
      if (judged?.status === "running") yield* awaitFinish(id, deadline);
    },
    (effect, row, _projectId, threadId) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* end({
              id: row.id,
              status: "errored",
              now: yield* Clock.currentTimeMillis,
              reason: error.message,
            });
          }),
        ),
        Effect.ensuring(Effect.sync(() => stopTracking(threadId))),
      ),
  );

  const trigger = Effect.fn("BotRunService.trigger")(function* (
    botId: BotId,
    by: BotRunTrigger,
    input?: string,
    advance?: { readonly cron: string; readonly nextDueAt: string | null },
  ) {
    const [source] = yield* sql`
      SELECT name, source_json, model_selection_json, credential_refs_json, allowed_topics_json,
        manual_prompt, (SELECT prompt FROM bot_schedules WHERE bot_id = bots.id
          AND id = ${by.kind === "schedule" ? by.scheduleId : null}) AS schedule_prompt
      FROM bots WHERE id = ${botId} AND status <> 'deleted'
    `.pipe(Effect.orDie);
    if (source === undefined) return yield* new BotNotFoundError({ botId });
    const bot = decodeBot(source);
    const loaded =
      bot.source_json.kind === "template"
        ? yield* templates.load(bot.source_json.templateId).pipe(Effect.result)
        : null;
    const template = loaded?._tag === "Success" ? loaded.success : null;
    const id = BotRunId.make(yield* random.uuidV4().pipe(Effect.orDie));
    const startedAt = yield* Clock.currentTimeMillis;
    const reserve = sql<RunRow>`
      INSERT INTO bot_runs (id, bot_id, trigger_json, input, template_version_json, started_at, status)
      SELECT ${id}, id, ${encodeTrigger(by)}, ${input ?? null},
        ${template === null ? null : encodeVersion(template.version)}, ${isoTime(startedAt)}, 'running'
      FROM bots WHERE id = ${botId} AND status <> 'deleted'
      ON CONFLICT (bot_id) WHERE status = 'running' DO NOTHING RETURNING *
    `;
    const [reserved] =
      by.kind === "schedule" && advance !== undefined
        ? yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const [claimed] = yield* sql`
                  UPDATE bot_schedules SET next_due_at = ${advance.nextDueAt}, last_due_at = ${by.dueAt}
                  WHERE id = ${by.scheduleId} AND bot_id = ${botId} AND enabled = 1
                    AND cron = ${advance.cron} AND next_due_at = ${by.dueAt}
                    AND EXISTS (SELECT 1 FROM bots WHERE id = ${botId} AND status = 'enabled')
                  RETURNING id
                `;
                if (claimed === undefined) return yield* new BotNotFoundError({ botId });
                const rows = yield* reserve;
                const lastResult: BotScheduleResult =
                  rows.length > 0
                    ? { status: "running", dueAt: by.dueAt, runId: id }
                    : {
                        status: "skipped",
                        dueAt: by.dueAt,
                        reason: new BotBusyError({ botId }).message,
                      };
                yield* sql`
                  UPDATE bot_schedules SET last_result_json = ${encodeScheduleResult(lastResult)}
                  WHERE id = ${by.scheduleId}
                `;
                yield* sql.afterCommit(PubSub.publish(scheduleResults, undefined));
                return rows;
              }),
            )
            .pipe(Effect.catchTags({ SqlError: Effect.die }))
        : yield* reserve.pipe(Effect.orDie);
    if (reserved === undefined) {
      const [bot] =
        yield* sql`SELECT id FROM bots WHERE id = ${botId} AND status <> 'deleted'`.pipe(
          Effect.orDie,
        );
      return bot === undefined
        ? yield* new BotNotFoundError({ botId })
        : yield* new BotBusyError({ botId });
    }

    let threadId: ThreadId | null = null;
    const failLaunch = Effect.fn("BotRunService.failLaunch")(function* (reason: string) {
      const opened =
        threadId !== null &&
        (yield* threads.getThreadShell(threadId).pipe(
          Effect.map((shell) => shell !== null),
          Effect.orElseSucceed(() => true),
        ));
      if (threadId !== null) stopTracking(threadId);
      yield* end({
        id,
        status: "errored",
        now: yield* Clock.currentTimeMillis,
        reason,
        clearThread: !opened,
      });
    });

    yield* Effect.gen(function* () {
      if (loaded?._tag === "Failure") {
        yield* failLaunch("Template 缺失或无效");
        return;
      }
      const selection = bot.model_selection_json;
      const driver =
        (yield* providers.getInstance(selection.instanceId))?.driverKind ?? selection.instanceId;
      if (!isBotProviderDriver(driver)) {
        yield* failLaunch("这个模型暂不支持 Bot");
        return;
      }

      const home = yield* ensureBotHomeProject(botId, bot.name).pipe(
        Effect.provideService(ManagedProjectFolders, folders),
      );
      const allocated = ThreadId.make(yield* random.uuidV4().pipe(Effect.orDie));
      threadId = allocated;
      const version = template?.version;
      const receipt: RunStartReceipt = {
        botRunId: id,
        homeDir: home.homeDir,
        memoryFile: path.join(home.homeDir, "MEMORY.md"),
        templateDir: template?.dir ?? "",
        templateVersion:
          version === undefined ? "" : version.kind === "git" ? version.sha : version.sha256,
        credentialRefs: bot.credential_refs_json,
        allowedTopics: bot.allowed_topics_json,
        input: input ?? null,
      };
      yield* sql`
        UPDATE bot_runs SET thread_id = ${allocated}, start_receipt_json = ${encodeReceipt(receipt)}
        WHERE id = ${id}
      `.pipe(Effect.orDie);
      registrations.set(allocated, registerBotRunThread(allocated, id));

      const messageId = runMessageId(id);
      const text = [
        template?.soul,
        template?.prompt ?? bot.manual_prompt,
        bot.schedule_prompt,
        input,
      ]
        .filter((part) => part?.trim())
        .join("\n\n");
      const launched = yield* launch.launch({
        commandId: CommandId.make(`bot-run:${id}`),
        threadId: allocated,
        projectId: home.projectId,
        title: bot.name,
        generateTitle: true,
        modelSelection: selection,
        runtimeMode: "auto",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { messageId, text, attachments: [] },
        createdBy: "system",
        creationSource: "server",
      });
      const run = launched.projection.runs.find(
        (candidate) => candidate.userMessageId === messageId,
      );
      if (run === undefined) {
        yield* failLaunch("线程已创建，但未开启首轮运行");
        return;
      }
      const row = yield* readRow(id).pipe(Effect.orDie);
      yield* publish(row);
      yield* watch(row, home.projectId, allocated, run.id).pipe(
        Effect.interruptible,
        Effect.forkIn(scope),
      );
    }).pipe(
      Effect.catch((error) => failLaunch(error.message)),
      Effect.onInterrupt(() => failLaunch("线程启动被中断")),
    );
    return (yield* withThreadState([toRun(yield* readRow(id).pipe(Effect.orDie))]))[0]!;
  }, Effect.uninterruptible);

  const start = Effect.fn("BotRunService.start")(function* (id: BotRunId) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const row = yield* readRow(id);
          if (row.status !== "running") return yield* new BotRunEndedError({ botRunId: id });
          if (row.start_receipt_json === null)
            return yield* new BotRunNotFoundError({ botRunId: id });
          if (row.start_received_at === null) {
            const [started] = yield* sql<RunRow>`
          UPDATE bot_runs SET start_received_at = ${isoTime(yield* Clock.currentTimeMillis)}
          WHERE id = ${id} RETURNING *
        `;
            yield* publish(started!);
          }
          return decodeReceipt(row.start_receipt_json);
        }),
      )
      .pipe(Effect.catchTags({ SqlError: Effect.die }));
  });

  const finish = Effect.fn("BotRunService.finish")(function* (id: BotRunId, summary: string) {
    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const row = yield* readRow(id);
          if (row.status !== "running") return false;
          const now = yield* Clock.currentTimeMillis;
          const judged = yield* judgeCompleted(row, now);
          if (judged.status !== "running") return false;
          if (row.finish_received_at !== null) return true;
          const [received] = yield* sql<RunRow>`
        UPDATE bot_runs SET finish_received_at = ${isoTime(now)}, finish_summary = ${summary}
        WHERE id = ${id} RETURNING *
      `;
          const updated = yield* judgeCompleted(received!, now);
          if (updated.status === "running") yield* publish(updated);
          return true;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: Effect.die }));
    if (!result) return yield* new BotRunEndedError({ botRunId: id });
  });

  const get = Effect.fn("BotRunService.get")(function* (id: BotRunId) {
    return (yield* withThreadState([toRun(yield* readRow(id))]))[0]!;
  });

  const listForBot = Effect.fn("BotRunService.listForBot")(function* (
    botId: BotId,
    page: BotRunPage,
  ) {
    const rows = yield* sql<RunRow>`
      SELECT * FROM bot_runs WHERE bot_id = ${botId}
        ${page.before === undefined ? sql`` : sql`AND started_at < ${page.before}`}
      ORDER BY started_at DESC, id LIMIT ${page.limit}
    `.pipe(Effect.orDie);
    return yield* withThreadState(rows.map(toRun));
  });

  const subscribe = (botId?: BotId) =>
    Stream.fromPubSub(changes).pipe(
      Stream.filter((run) => botId === undefined || run.botId === botId),
      Stream.mapEffect((run) => withThreadState([run]).pipe(Effect.map(([record]) => record!))),
    );

  const pending = yield* sql<RunRow>`SELECT * FROM bot_runs WHERE status = 'running'`.pipe(
    Effect.orDie,
  );
  const restoreRuns = Effect.forEach(
    pending,
    (row) =>
      Effect.gen(function* () {
        if (row.finish_deadline_ms !== null) {
          if (row.thread_id !== null) {
            registrations.set(row.thread_id, registerBotRunThread(row.thread_id, row.id));
          }
          yield* awaitFinish(row.id, row.finish_deadline_ms).pipe(Effect.forkIn(scope));
          return;
        }
        if (row.thread_id !== null) {
          const threadId = row.thread_id;
          const projection = yield* threads
            .getThreadRecords(threadId, ["runs"])
            .pipe(
              Effect.catchTags({ OrchestratorProjectionError: () => Effect.succeed(null) }),
              Effect.orDie,
            );
          const run = projection?.runs.find(
            ({ userMessageId }) => userMessageId === runMessageId(row.id),
          );
          if (projection !== null && run !== undefined) {
            registrations.set(threadId, registerBotRunThread(threadId, row.id));
            yield* watch(row, projection.thread.projectId, threadId, run.id).pipe(
              Effect.forkIn(scope),
            );
            return;
          }
        }
        yield* end({
          id: row.id,
          status: "errored",
          now: yield* Clock.currentTimeMillis,
          reason: "The Bot Run thread was unavailable after restart.",
        });
      }),
    { discard: true },
  );
  yield* ServerActivation.forkParked(
    restoreRuns.pipe(
      Effect.andThen(
        runBotSchedules(sql, registry.subscribe(), (botId, by, advance) =>
          trigger(botId, by, undefined, advance),
        ),
      ),
    ),
  );

  const awaitOutcome = Effect.fn("BotRunService.awaitOutcome")(function* (id: BotRunId) {
    const subscription = yield* PubSub.subscribe(changes);
    const current = yield* get(id);
    if (current.outcome.status !== "running") return current;
    yield* Stream.fromSubscription(subscription).pipe(
      Stream.filter((run) => run.id === id && run.outcome.status !== "running"),
      Stream.runHead,
    );
    return yield* get(id);
  }, Effect.scoped);

  return { trigger, start, finish, get, listForBot, subscribe, awaitOutcome };
});
