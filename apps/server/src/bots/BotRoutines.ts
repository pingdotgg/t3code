import {
  BOT_T3_CHANNEL,
  BotAsker,
  BotError,
  type BotErrorReason,
  type BotRoutineAlert,
  type BotRoutineLimits,
  type BotRoutinesOverview,
  type BotRoutineSummary,
  type BotSetRoutineCapInput,
  type BotSetRoutineLimitsInput,
  type RoutinePauseRecord,
  type RoutineRun,
} from "@t3tools/contracts/bots";
import {
  BotRoutineProposalItem,
  type BotRoutineProposal,
  type BotRoutineProposalDecideInput,
  type BotRoutineProposalsInput,
  type BotRoutineProposalsResult,
} from "@t3tools/contracts/botRoutineProposals";
import {
  BotId,
  CommandId,
  type MessageId,
  type RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { type OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  type ScheduledTask,
  type ScheduledTaskError,
  type ScheduledTaskUpsertInput,
  type ScheduledTaskUpsertSchedule,
} from "@t3tools/contracts/scheduledTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RoutineHooks from "../scheduledTasks/RoutineHooks.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import type { RateTable } from "../usage/usagePricing.ts";
import * as BotChannel from "./BotChannel.ts";
import * as BotThreads from "./BotThreads.ts";
import {
  costAlertThreshold,
  estimateRunCost,
  routineHealth,
  startsFailureStreak,
  worstHealth,
} from "./routineMath.ts";

/** Routines a bot may own unless an Admin sets otherwise. */
const DEFAULT_ROUTINE_CAP = 20;
/** A routine's memory is a note between runs, not a store. */
export const MEMORY_MAX_CHARS = 8_000;
/** Runs a routine's health and the bot's median are read from. */
const RECENT_RUNS = 20;
/** A connector refusing the bot's own credentials, as providers and MCP servers word it. */
const AUTH_FAILURE =
  /\b(401|403)\b|unauthori[sz]ed|forbidden|invalid[_ ]?(token|grant|credentials)|auth(entication)? (failed|required|expired)/i;

/**
 * Runs are priced at each family's list price (routineMath), so every run has a cost even before
 * the server has fetched a rate table. Wiring UsageService's live table in would sharpen it.
 */
const RATES: RateTable = new Map();

/** What a bot sends to create or edit one of its own routines. */
export interface BotRoutineSave {
  readonly taskId?: ScheduledTaskId;
  readonly title: string;
  readonly prompt: string;
  readonly schedule: ScheduledTaskUpsertSchedule;
  readonly enabled?: boolean;
  readonly timeZone?: string | null;
  readonly expiresAt?: string | null;
  readonly runsRemaining?: number | null;
  readonly modelOverride?: ModelSelection | null;
  readonly costCapUsd?: number | null;
}

export class BotRoutines extends Context.Service<
  BotRoutines,
  {
    /** What the scheduler calls for a bot's routines. */
    readonly hooks: RoutineHooks.RoutineHooksShape;
    readonly install: (slot: RoutineHooks.RoutineHooksSlot["Service"]) => Effect.Effect<void>;
    readonly overview: (botId: BotId) => Effect.Effect<BotRoutinesOverview, BotError>;
    readonly setLimits: (
      input: BotSetRoutineLimitsInput,
    ) => Effect.Effect<BotRoutinesOverview, BotError>;
    readonly setRoutineCap: (
      input: BotSetRoutineCapInput,
    ) => Effect.Effect<BotRoutinesOverview, BotError>;
    /** The bot whose thread this is, for the bot tool. */
    readonly botForThread: (threadId: ThreadId) => Effect.Effect<BotId | undefined>;
    readonly botList: (botId: BotId) => Effect.Effect<ReadonlyArray<ScheduledTask>, BotError>;
    readonly botSave: (
      botId: BotId,
      input: BotRoutineSave,
    ) => Effect.Effect<ScheduledTask, BotError>;
    readonly botSetEnabled: (
      botId: BotId,
      input: {
        readonly taskId: ScheduledTaskId;
        readonly enabled: boolean;
        readonly reason: string;
      },
    ) => Effect.Effect<ScheduledTask, BotError>;
    readonly botDelete: (botId: BotId, taskId: ScheduledTaskId) => Effect.Effect<void, BotError>;
    readonly readMemory: (botId: BotId, taskId: ScheduledTaskId) => Effect.Effect<string, BotError>;
    readonly writeMemory: (
      botId: BotId,
      taskId: ScheduledTaskId,
      text: string,
    ) => Effect.Effect<void, BotError>;
    /** Keeps routines a turn may not make for the owner to approve; nothing changes yet. */
    readonly propose: (
      botId: BotId,
      input: BotRoutineProposeInput,
    ) => Effect.Effect<BotRoutineProposal, BotError>;
    readonly proposals: (
      input: BotRoutineProposalsInput,
    ) => Effect.Effect<BotRoutineProposalsResult, BotError>;
    /**
     * The owner's approval: makes every proposed routine exactly as proposed. Repeating it, or
     * racing it, makes none twice.
     */
    readonly approveProposal: (
      input: BotRoutineProposalDecideInput,
    ) => Effect.Effect<BotRoutineProposalsResult, BotError>;
    readonly discardProposal: (
      input: BotRoutineProposalDecideInput,
    ) => Effect.Effect<BotRoutineProposalsResult, BotError>;
    /** Stops a routine run whose estimated cost passed its cap. */
    readonly observe: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/bots/BotRoutines") {}

interface BotRow {
  readonly bot_id: string;
  readonly owner: string;
  readonly enabled: number;
  readonly model_selection_json: string;
  readonly runtime_mode: string;
  readonly project_id: string;
  readonly workspace_strategy_json: string;
}

interface RunRow {
  readonly message_id: string;
  readonly task_id: string;
  readonly bot_id: string;
  readonly asker: string;
  readonly thread_id: string | null;
  readonly status: string;
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly cost_usd: number;
  readonly cost_priced: number;
  readonly error: string | null;
  readonly failure_kind: string | null;
}

interface PauseRow {
  readonly by_kind: string;
  readonly reason: string;
  readonly detail: string | null;
  readonly at: string;
  readonly until: string | null;
}

const fail = (reason: BotErrorReason, message: string, botId?: BotId, cause?: unknown) =>
  new BotError({
    reason,
    message,
    ...(botId === undefined ? {} : { botId }),
    ...(cause === undefined ? {} : { cause }),
  });
const failed = (message: string, botId?: BotId) => (cause: unknown) =>
  fail("failed", message, botId, cause);

const decodeModel = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelSelection));
const decodeRuntimeMode = Schema.decodeUnknownEffect(RuntimeMode);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const ROUTINE_ASKER = `${BotThreads.T3_OWNER_ASKER.channel}:${BotThreads.T3_OWNER_ASKER.id}`;
const encodeAsker = Schema.encodeSync(Schema.fromJsonString(BotAsker));
const decodeProposalItems = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(BotRoutineProposalItem)),
);
const encodeProposalItems = Schema.encodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(BotRoutineProposalItem)),
);
const decodeTaskIds = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ScheduledTaskId)),
);
const encodeTaskIds = Schema.encodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ScheduledTaskId)),
);

/** Pending proposals a bot may have waiting, so nobody can flood its owner's chat. */
const MAX_PENDING_PROPOSALS = 5;

interface ProposalRow {
  readonly proposal_id: string;
  readonly bot_id: string;
  readonly status: string;
  readonly requested_by: string;
  readonly reason: string | null;
  readonly routines_json: string;
  readonly created_json: string;
  readonly created_at: string;
  readonly decided_at: string | null;
}

/** What a turn that may not change routines proposes for its owner. */
export interface BotRoutineProposeInput {
  readonly routines: ReadonlyArray<BotRoutineProposalItem>;
  readonly reason?: string | undefined;
  /** Who the proposing turn acts for, as its channel named them. */
  readonly requestedBy: string;
  readonly threadId?: ThreadId | undefined;
}

const toRun = (row: RunRow): RoutineRun => ({
  taskId: row.task_id as ScheduledTaskId,
  botId: BotId.make(row.bot_id),
  threadId: row.thread_id === null ? null : ThreadId.make(row.thread_id),
  asker: row.asker,
  status: row.status,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  costUsd: row.cost_usd,
  costPriced: row.cost_priced === 1,
  error: row.error,
});

const toPause = (row: PauseRow): RoutinePauseRecord => ({
  by: row.by_kind as RoutinePauseRecord["by"],
  reason: row.reason,
  ...(row.detail === null ? {} : { detail: row.detail }),
  at: row.at,
  ...(row.until === null ? {} : { until: row.until }),
});

const usd = (amount: number) => `$${amount.toFixed(2)}`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const channels = yield* BotChannel.BotChannels;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const random = yield* SecureRandom.SecureRandom;
  // Budgets reset at midnight where the server runs, as fixed-time routines default to.
  const zone = Option.getOrUndefined(yield* Effect.serviceOption(DateTime.CurrentTimeZone));
  const now =
    zone === undefined
      ? DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone)
      : DateTime.nowInCurrentZone.pipe(Effect.provideService(DateTime.CurrentTimeZone, zone));
  const nowIso = now.pipe(Effect.map(DateTime.formatIso));
  const today = now.pipe(
    Effect.map((current) => {
      const start = DateTime.startOf(current, "day");
      return {
        start: DateTime.formatIso(start),
        next: DateTime.formatIso(DateTime.add(start, { days: 1 })),
      };
    }),
  );

  const audit = Effect.fnUntraced(function* (row: {
    readonly botId: BotId;
    readonly subject: string;
    readonly outcome: string;
    /** `bot` when the bot made the change itself; `system` when routines did it on their own. */
    readonly channel: "bot" | "system" | "person";
  }) {
    yield* sql`
      INSERT INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
      VALUES (${yield* nowIso}, ${row.botId}, NULL, ${row.channel}, 'admin', ${row.subject},
        ${row.outcome}, NULL)
    `;
  });

  const findBot = (botId: string) =>
    sql<BotRow>`
      SELECT bot_id, owner, enabled, model_selection_json, runtime_mode, project_id,
        workspace_strategy_json
      FROM bot WHERE bot_id = ${botId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]),
    );

  const getBot = (botId: BotId) =>
    findBot(botId).pipe(
      Effect.mapError(failed("Could not read the bot.", botId)),
      Effect.filterOrFail(
        (row): row is BotRow => row !== undefined,
        () => fail("not-found", "Bot not found.", botId),
      ),
    );

  const readLimits = Effect.fnUntraced(function* (botId: string) {
    const rows = yield* sql<{
      daily_budget_usd: number | null;
      run_cost_cap_usd: number | null;
      routine_cap_override: number | null;
    }>`SELECT daily_budget_usd, run_cost_cap_usd, routine_cap_override
       FROM bot_routine_limits WHERE bot_id = ${botId}`;
    const row = rows[0];
    return {
      dailyBudgetUsd: row?.daily_budget_usd ?? null,
      runCostCapUsd: row?.run_cost_cap_usd ?? null,
      routineCapOverride: row?.routine_cap_override ?? null,
    } satisfies BotRoutineLimits;
  });

  const ownerBudget = Effect.fnUntraced(function* (owner: string) {
    const rows = yield* sql<{ daily_budget_usd: number | null }>`
      SELECT daily_budget_usd FROM owner_routine_limits WHERE owner = ${owner}
    `;
    return rows[0]?.daily_budget_usd ?? null;
  });

  const spentSince = Effect.fnUntraced(function* (
    column: "bot_id" | "owner" | "task_id",
    value: string,
    since: string,
  ) {
    const rows =
      column === "bot_id"
        ? yield* sql<{ total: number | null }>`
            SELECT SUM(cost_usd) AS total FROM routine_run
            WHERE bot_id = ${value} AND started_at >= ${since}`
        : column === "owner"
          ? yield* sql<{ total: number | null }>`
              SELECT SUM(cost_usd) AS total FROM routine_run
              WHERE owner = ${value} AND started_at >= ${since}`
          : yield* sql<{ total: number | null }>`
              SELECT SUM(cost_usd) AS total FROM routine_run
              WHERE task_id = ${value} AND started_at >= ${since}`;
    return rows[0]?.total ?? 0;
  });

  const openPause = Effect.fnUntraced(function* (kind: "routine" | "bot", subjectId: string) {
    const at = yield* nowIso;
    const rows = yield* sql<PauseRow>`
      SELECT by_kind, reason, detail, at, until FROM routine_pause
      WHERE subject_kind = ${kind} AND subject_id = ${subjectId} AND cleared_at IS NULL
        AND (until IS NULL OR until > ${at})
      ORDER BY pause_id DESC LIMIT 1
    `;
    return rows[0] === undefined ? null : toPause(rows[0]);
  });

  const recordPause = Effect.fnUntraced(function* (input: {
    readonly kind: "routine" | "bot";
    readonly subjectId: string;
    readonly botId: string;
    readonly pause: RoutineHooks.RoutinePauseInput;
    readonly until?: string;
  }) {
    if ((yield* openPause(input.kind, input.subjectId)) !== null) return false;
    yield* sql`
      INSERT INTO routine_pause
        (subject_kind, subject_id, bot_id, by_kind, by_ref, reason, detail, at, until)
      VALUES (${input.kind}, ${input.subjectId}, ${input.botId}, ${input.pause.by},
        ${input.pause.byRef ?? null}, ${input.pause.reason}, ${input.pause.detail ?? null},
        ${yield* nowIso}, ${input.until ?? null})
    `;
    return true;
  });

  const clearPause = Effect.fnUntraced(function* (kind: "routine" | "bot", subjectId: string) {
    yield* sql`
      UPDATE routine_pause SET cleared_at = ${yield* nowIso}
      WHERE subject_kind = ${kind} AND subject_id = ${subjectId} AND cleared_at IS NULL
    `;
  });

  /** Stored for Comms and sent to the owner through every channel that can reach them. */
  const alert = Effect.fnUntraced(function* (input: {
    readonly botId: string;
    readonly owner: string;
    readonly taskId: string | null;
    readonly kind: string;
    readonly text: string;
    /** Once-only marker, so a replayed run alerts once. */
    readonly ref: string;
  }) {
    const inserted = yield* sql<{ alert_id: number }>`
      INSERT OR IGNORE INTO routine_alert (bot_id, task_id, kind, message, at, ref)
      VALUES (${input.botId}, ${input.taskId}, ${input.kind}, ${input.text}, ${yield* nowIso},
        ${input.ref})
      RETURNING alert_id
    `;
    if (inserted.length === 0) return;
    yield* Effect.forEach(
      channels.all(),
      (channel) =>
        channel.alertOwner === undefined
          ? Effect.void
          : channel
              .alertOwner({
                botId: BotId.make(input.botId),
                owner: input.owner,
                kind: input.kind,
                text: input.text,
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("alerting a bot's owner failed", {
                    channel: channel.id,
                    cause,
                  }),
                ),
              ),
      { discard: true },
    );
  });

  /** Pauses the bot's routines until tomorrow when it or its owner spent the day's budget. */
  const enforceBudgets = Effect.fnUntraced(function* (bot: BotRow) {
    const day = yield* today;
    const limits = yield* readLimits(bot.bot_id);
    const ownerLimit = yield* ownerBudget(bot.owner);
    const botSpent = yield* spentSince("bot_id", bot.bot_id, day.start);
    const ownerSpent = yield* spentSince("owner", bot.owner, day.start);
    const over =
      limits.dailyBudgetUsd !== null && botSpent >= limits.dailyBudgetUsd
        ? `The bot spent ${usd(botSpent)} of its ${usd(limits.dailyBudgetUsd)} daily budget.`
        : ownerLimit !== null && ownerSpent >= ownerLimit
          ? `Its owner's bots spent ${usd(ownerSpent)} of the ${usd(ownerLimit)} daily budget.`
          : null;
    if (over === null) return null;
    const paused = yield* recordPause({
      kind: "bot",
      subjectId: bot.bot_id,
      botId: bot.bot_id,
      pause: { by: "system", reason: "budget", detail: over },
      until: day.next,
    });
    if (paused) {
      yield* alert({
        botId: bot.bot_id,
        owner: bot.owner,
        taskId: null,
        kind: "budget",
        text: `${over} Its routines are paused until tomorrow.`,
        ref: `budget:${bot.bot_id}:${day.start}`,
      });
    }
    return over;
  });

  const runCost = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const { attempts, providerTurns } = yield* projections.getThreadRecords(
      threadId,
      ["attempts", "providerTurns"],
      { runIds: [runId] },
    );
    const attemptIds = new Set(
      attempts.filter((attempt) => attempt.runId === runId).map((attempt) => attempt.id),
    );
    const turns = providerTurns.flatMap((turn) =>
      turn.runAttemptId !== null &&
      attemptIds.has(turn.runAttemptId) &&
      turn.turnTokenUsage !== undefined
        ? [
            {
              model: turn.model ?? turn.turnTokenUsage.models?.[0] ?? "unknown",
              usage: turn.turnTokenUsage,
            },
          ]
        : [],
    );
    return estimateRunCost(turns, RATES);
  });

  const runCap = Effect.fnUntraced(function* (taskId: string, botId: string) {
    const rows = yield* sql<{ cost_cap_usd: number | null }>`
      SELECT cost_cap_usd FROM scheduled_tasks WHERE task_id = ${taskId}
    `;
    return rows[0]?.cost_cap_usd ?? (yield* readLimits(botId)).runCostCapUsd;
  });

  const findRun = (messageId: string) =>
    sql<RunRow & { owner: string }>`SELECT * FROM routine_run WHERE message_id = ${messageId}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  const recentRuns = (column: "task_id" | "bot_id", value: string) =>
    column === "task_id"
      ? sql<RunRow>`
          SELECT * FROM routine_run WHERE task_id = ${value} AND status != 'running'
          ORDER BY started_at DESC, rowid DESC LIMIT ${RECENT_RUNS}`
      : sql<RunRow>`
          SELECT * FROM routine_run WHERE bot_id = ${value} AND status != 'running'
          ORDER BY started_at DESC, rowid DESC LIMIT ${RECENT_RUNS}`;

  const hooks: RoutineHooks.RoutineHooksShape = {
    beforeRun: Effect.fn("BotRoutines.beforeRun")(
      function* ({ task, messageId, boundThreadId }) {
        const bot = yield* findBot(task.botId!);
        if (bot === undefined) {
          return { _tag: "skip", reason: "The routine's bot no longer exists." } as const;
        }
        if (bot.enabled !== 1) return { _tag: "skip", reason: "The bot is turned off." } as const;
        const paused = yield* openPause("bot", bot.bot_id);
        if (paused !== null) {
          return {
            _tag: "skip",
            reason: paused.detail ?? `The bot is paused: ${paused.reason}.`,
          } as const;
        }
        const over = yield* enforceBudgets(bot);
        if (over !== null) return { _tag: "skip", reason: over } as const;
        // The thread is the bot's before it exists, so its first turn already runs fenced.
        const threadId = boundThreadId ?? ThreadId.make(`thread:routine:${yield* random.uuidV4()}`);
        const at = yield* nowIso;
        const asker = encodeAsker(BotThreads.AUTOMATED_OWNER_ASKER);
        yield* sql`
          INSERT OR IGNORE INTO bot_conversation
            (bot_id, channel, conversation_key, thread_id, asker_json, created_at)
          VALUES (${bot.bot_id}, ${BOT_T3_CHANNEL}, ${`routine:${task.id}:${threadId}`},
            ${threadId}, ${asker}, ${at})
        `;
        yield* sql`
          INSERT OR IGNORE INTO bot_turn (message_id, bot_id, thread_id, asker_json, created_at)
          VALUES (${messageId}, ${bot.bot_id}, ${threadId}, ${asker}, ${at})
        `;
        return {
          _tag: "run",
          launch: {
            threadId,
            modelSelection: task.modelOverride ?? (yield* decodeModel(bot.model_selection_json)),
            runtimeMode: yield* decodeRuntimeMode(bot.runtime_mode),
          },
        } as const;
      },
      (effect) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("checking a routine before its run failed", { cause }).pipe(
              Effect.as({ _tag: "skip", reason: "Could not check the routine's bot." } as const),
            ),
          ),
        ),
    ),

    runDispatched: Effect.fn("BotRoutines.runDispatched")(
      function* ({ task, messageId, startedAt, threadId, error }) {
        const bot = yield* findBot(task.botId!);
        yield* sql`
          INSERT OR IGNORE INTO routine_run
            (message_id, task_id, bot_id, owner, asker, thread_id, status, started_at,
             finished_at, error)
          VALUES (${messageId}, ${task.id}, ${task.botId!}, ${bot?.owner ?? ""}, ${ROUTINE_ASKER},
            ${threadId}, ${threadId === null ? "failed" : "running"}, ${startedAt},
            ${threadId === null ? startedAt : null}, ${error})
        `;
      },
      (effect) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("recording a routine run failed", { cause }),
          ),
        ),
    ),

    runFinished: Effect.fn("BotRoutines.runFinished")(
      function* ({ messageId, threadId, runId, status, error }) {
        const run = yield* findRun(messageId);
        if (run === undefined) return {};
        const cost =
          runId === null
            ? { costUsd: run.cost_usd, priced: true }
            : yield* runCost(threadId, runId);
        const finalStatus =
          run.status === "stopped_cost_cap"
            ? "stopped_cost_cap"
            : status === "completed"
              ? "completed"
              : "failed";
        const failureKind =
          finalStatus === "failed" && error !== null && AUTH_FAILURE.test(error) ? "auth" : null;
        const earlier = yield* recentRuns("bot_id", run.bot_id);
        yield* sql`
          UPDATE routine_run SET status = ${finalStatus}, finished_at = ${yield* nowIso},
            cost_usd = ${Math.max(cost.costUsd, run.cost_usd)},
            cost_priced = ${cost.priced ? 1 : 0}, error = ${error ?? run.error},
            failure_kind = ${failureKind}
          WHERE message_id = ${messageId}
        `;
        const bot = yield* findBot(run.bot_id);
        const owner = bot?.owner ?? run.owner;
        const threshold = costAlertThreshold(
          earlier.filter((row) => row.status === "completed").map((row) => row.cost_usd),
        );
        if (threshold !== null && threshold > 0 && cost.costUsd >= threshold) {
          yield* alert({
            botId: run.bot_id,
            owner,
            taskId: run.task_id,
            kind: "cost_spike",
            text: `A routine run cost ${usd(cost.costUsd)}, at least twice the bot's usual ${usd(threshold / 2)}.`,
            ref: `cost_spike:${messageId}`,
          });
        }
        if (bot !== undefined) yield* enforceBudgets(bot);
        const recent = yield* recentRuns("task_id", run.task_id);
        const pause: RoutineHooks.RoutinePauseInput | undefined =
          failureKind === "auth"
            ? { by: "system", reason: "auth_failed" }
            : startsFailureStreak(recent.map((row) => ({ status: row.status })))
              ? { by: "system", reason: "repeated_failures" }
              : undefined;
        if (pause !== undefined) {
          yield* alert({
            botId: run.bot_id,
            owner,
            taskId: run.task_id,
            kind: pause.reason,
            text:
              pause.reason === "auth_failed"
                ? "A routine was paused: a connector refused the bot's credentials."
                : "A routine was paused after three failed runs in a row.",
            ref: `${pause.reason}:${messageId}`,
          });
        }
        return pause === undefined ? {} : { pause };
      },
      (effect) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("recording a finished routine run failed", { cause }).pipe(
              Effect.as({}),
            ),
          ),
        ),
    ),

    enabledChanged: Effect.fn("BotRoutines.enabledChanged")(
      function* ({ task, enabled, pause }) {
        if (enabled) yield* clearPause("routine", task.id);
        else yield* recordPause({ kind: "routine", subjectId: task.id, botId: task.botId!, pause });
        // A bot's own changes are audited by the bot tool; this covers people and the system.
        if (pause.by !== "bot") {
          yield* audit({
            botId: BotId.make(task.botId!),
            subject: `routine:${task.id}:${enabled ? "resume" : "pause"}`,
            outcome: pause.reason,
            channel: pause.by,
          });
        }
      },
      (effect) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("recording a routine pause failed", { cause }),
          ),
        ),
    ),

    removed: Effect.fn("BotRoutines.removed")(
      function* ({ task, reason }) {
        yield* audit({
          botId: BotId.make(task.botId!),
          subject: `routine:${task.id}:delete`,
          outcome: reason,
          channel: "system",
        });
        yield* sql`DELETE FROM routine_memory WHERE bot_id = ${task.botId!} AND task_id = ${task.id}`;
      },
      (effect) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("recording a spent routine failed", { cause }),
          ),
        ),
    ),
  };

  const routinesOf = (botId: BotId) =>
    scheduledTasks.list().pipe(
      Effect.map(({ tasks }) => tasks.filter((task) => task.botId === botId)),
      Effect.mapError(failed("Could not read the bot's routines.", botId)),
    );

  const overview: BotRoutines["Service"]["overview"] = Effect.fn("BotRoutines.overview")(
    function* (botId) {
      const bot = yield* getBot(botId);
      const routines = yield* routinesOf(botId);
      return yield* Effect.gen(function* () {
        const day = yield* today;
        const limits = yield* readLimits(botId);
        const summaries: Array<BotRoutineSummary> = [];
        for (const task of routines) {
          const recent = yield* recentRuns("task_id", task.id);
          const latest = yield* sql<RunRow>`
            SELECT * FROM routine_run WHERE task_id = ${task.id}
            ORDER BY started_at DESC, rowid DESC LIMIT 1`;
          summaries.push({
            taskId: task.id,
            title: task.title,
            enabled: task.enabled,
            health: routineHealth(
              recent.map((row) => ({ status: row.status, failureKind: row.failure_kind })),
            ),
            pause: yield* openPause("routine", task.id),
            spentTodayUsd: yield* spentSince("task_id", task.id, day.start),
            lastRun: latest[0] === undefined ? null : toRun(latest[0]),
          });
        }
        const alertRows = yield* sql<{
          alert_id: number;
          at: string;
          task_id: string | null;
          kind: string;
          message: string;
        }>`SELECT alert_id, at, task_id, kind, message FROM routine_alert
           WHERE bot_id = ${botId} ORDER BY alert_id DESC LIMIT 20`;
        const botPause =
          bot.enabled === 1
            ? yield* openPause("bot", botId)
            : ((yield* openPause("bot", botId)) ?? {
                by: "person" as const,
                reason: "disabled",
                at: day.start,
              });
        return {
          botId,
          limits,
          routineCap: limits.routineCapOverride ?? DEFAULT_ROUTINE_CAP,
          health: worstHealth(summaries.map((summary) => summary.health)),
          pause: botPause,
          spentTodayUsd: yield* spentSince("bot_id", botId, day.start),
          ownerDailyBudgetUsd: yield* ownerBudget(bot.owner),
          ownerSpentTodayUsd: yield* spentSince("owner", bot.owner, day.start),
          routines: summaries,
          alerts: alertRows.map((row): BotRoutineAlert => ({
            id: row.alert_id,
            at: row.at,
            taskId: row.task_id as ScheduledTaskId | null,
            kind: row.kind,
            message: row.message,
          })),
        } satisfies BotRoutinesOverview;
      }).pipe(Effect.mapError(failed("Could not read the bot's routines.", botId)));
    },
  );

  const upsertLimits = Effect.fn("BotRoutines.upsertLimits")(
    function* (botId: BotId, fields: Partial<BotRoutineLimits>) {
      const current = yield* readLimits(botId);
      const next = { ...current, ...fields };
      yield* sql`
        INSERT INTO bot_routine_limits
          (bot_id, daily_budget_usd, run_cost_cap_usd, routine_cap_override, updated_at)
        VALUES (${botId}, ${next.dailyBudgetUsd}, ${next.runCostCapUsd},
          ${next.routineCapOverride}, ${yield* nowIso})
        ON CONFLICT (bot_id) DO UPDATE SET daily_budget_usd = excluded.daily_budget_usd,
          run_cost_cap_usd = excluded.run_cost_cap_usd,
          routine_cap_override = excluded.routine_cap_override, updated_at = excluded.updated_at
      `;
    },
    (effect, botId) =>
      effect.pipe(Effect.mapError(failed("Could not save the bot's limits.", botId))),
  );

  const setLimits: BotRoutines["Service"]["setLimits"] = Effect.fn("BotRoutines.setLimits")(
    function* (input) {
      const bot = yield* getBot(input.botId);
      yield* upsertLimits(input.botId, {
        dailyBudgetUsd: input.dailyBudgetUsd,
        runCostCapUsd: input.runCostCapUsd,
      });
      if (input.ownerDailyBudgetUsd !== undefined) {
        yield* sql`
          INSERT INTO owner_routine_limits (owner, daily_budget_usd, updated_at)
          VALUES (${bot.owner}, ${input.ownerDailyBudgetUsd}, ${yield* nowIso})
          ON CONFLICT (owner) DO UPDATE SET daily_budget_usd = excluded.daily_budget_usd,
            updated_at = excluded.updated_at
        `.pipe(Effect.mapError(failed("Could not save the owner's budget.", input.botId)));
      }
      // A raised budget lifts today's budget pause.
      yield* sql`
        UPDATE routine_pause SET cleared_at = ${yield* nowIso}
        WHERE subject_kind = 'bot' AND subject_id = ${input.botId} AND reason = 'budget'
          AND cleared_at IS NULL
      `.pipe(Effect.mapError(failed("Could not save the bot's limits.", input.botId)));
      yield* enforceBudgets(bot).pipe(
        Effect.mapError(failed("Could not check budgets.", input.botId)),
      );
      yield* audit({
        botId: input.botId,
        subject: "routine-limits",
        outcome: "ok",
        channel: "person",
      }).pipe(Effect.mapError(failed("Could not record the change.", input.botId)));
      return yield* overview(input.botId);
    },
  );

  const setRoutineCap: BotRoutines["Service"]["setRoutineCap"] = Effect.fn(
    "BotRoutines.setRoutineCap",
  )(function* (input) {
    yield* getBot(input.botId);
    yield* upsertLimits(input.botId, { routineCapOverride: input.routineCapOverride });
    yield* audit({
      botId: input.botId,
      subject: "routine-cap",
      outcome: input.routineCapOverride === null ? "default" : String(input.routineCapOverride),
      channel: "person",
    }).pipe(Effect.mapError(failed("Could not record the change.", input.botId)));
    return yield* overview(input.botId);
  });

  const botForThread: BotRoutines["Service"]["botForThread"] = (threadId) =>
    sql<{ bot_id: string }>`SELECT bot_id FROM bot_conversation WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => (rows[0] === undefined ? undefined : BotId.make(rows[0].bot_id))),
      Effect.orElseSucceed(() => undefined),
    );

  const ownRoutine = Effect.fnUntraced(function* (botId: BotId, taskId: ScheduledTaskId) {
    const task = (yield* routinesOf(botId)).find((candidate) => candidate.id === taskId);
    if (task === undefined) {
      return yield* fail("not-allowed", "That is not one of this bot's routines.", botId);
    }
    return task;
  });

  const botAudit = (botId: BotId, taskId: string, action: string) =>
    audit({ botId, subject: `routine:${taskId}:${action}`, outcome: "ok", channel: "bot" }).pipe(
      Effect.mapError(failed("Could not record the change.", botId)),
    );

  const fromScheduler = (botId: BotId) =>
    Effect.mapError((error: ScheduledTaskError) => fail("invalid", error.message, botId, error));

  const botSave: BotRoutines["Service"]["botSave"] = Effect.fn("BotRoutines.botSave")(
    function* (botId, input) {
      const bot = yield* getBot(botId);
      const existing =
        input.taskId === undefined ? undefined : yield* ownRoutine(botId, input.taskId);
      if (existing === undefined) {
        const owned = (yield* routinesOf(botId)).length;
        const limits = yield* readLimits(botId).pipe(
          Effect.mapError(failed("Could not read the bot's limits.", botId)),
        );
        const cap = limits.routineCapOverride ?? DEFAULT_ROUTINE_CAP;
        if (owned >= cap) {
          return yield* fail(
            "routine-cap-reached",
            `This bot already has ${owned} routines, its limit. Delete one first, or ask an Admin to raise the limit.`,
            botId,
          );
        }
      }
      const botFields = yield* Effect.all({
        modelSelection: decodeModel(bot.model_selection_json),
        runtimeMode: decodeRuntimeMode(bot.runtime_mode),
        workspaceStrategy: decodeJson(bot.workspace_strategy_json),
      }).pipe(Effect.mapError(failed("Could not read the bot.", botId)));
      const upsert = {
        ...(existing === undefined ? {} : { id: existing.id, requireExisting: true }),
        title: input.title,
        prompt: input.prompt,
        enabled: input.enabled ?? existing?.enabled ?? true,
        schedule: input.schedule,
        projectId: existing?.projectId ?? bot.project_id,
        workspaceStrategy: existing?.workspaceStrategy ?? botFields.workspaceStrategy,
        modelSelection: existing?.modelSelection ?? botFields.modelSelection,
        runtimeMode: existing?.runtimeMode ?? botFields.runtimeMode,
        interactionMode: existing?.interactionMode ?? "default",
        createdBy: "agent",
        botId,
        ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
        ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
        ...(input.runsRemaining === undefined ? {} : { runsRemaining: input.runsRemaining }),
        ...(input.modelOverride === undefined ? {} : { modelOverride: input.modelOverride }),
        ...(input.costCapUsd === undefined ? {} : { costCapUsd: input.costCapUsd }),
      } as ScheduledTaskUpsertInput;
      const { task } = yield* scheduledTasks.upsert(upsert).pipe(fromScheduler(botId));
      yield* botAudit(botId, task.id, existing === undefined ? "create" : "update");
      return task;
    },
  );

  const botSetEnabled: BotRoutines["Service"]["botSetEnabled"] = Effect.fn(
    "BotRoutines.botSetEnabled",
  )(function* (botId, input) {
    yield* ownRoutine(botId, input.taskId);
    const { task } = yield* scheduledTasks
      .setEnabled(
        { id: input.taskId, enabled: input.enabled },
        { by: "bot", byRef: botId, reason: input.reason },
      )
      .pipe(fromScheduler(botId));
    yield* botAudit(botId, input.taskId, input.enabled ? "resume" : "pause");
    return task;
  });

  const botDelete: BotRoutines["Service"]["botDelete"] = Effect.fn("BotRoutines.botDelete")(
    function* (botId, taskId) {
      yield* ownRoutine(botId, taskId);
      yield* scheduledTasks.delete({ id: taskId }).pipe(fromScheduler(botId));
      yield* sql`DELETE FROM routine_memory WHERE bot_id = ${botId} AND task_id = ${taskId}`.pipe(
        Effect.mapError(failed("Could not delete the routine's memory.", botId)),
      );
      yield* botAudit(botId, taskId, "delete");
    },
  );

  const readMemory: BotRoutines["Service"]["readMemory"] = (botId, taskId) =>
    sql<{ text: string }>`
      SELECT text FROM routine_memory WHERE bot_id = ${botId} AND task_id = ${taskId}
    `.pipe(
      Effect.map((rows) => rows[0]?.text ?? ""),
      Effect.mapError(failed("Could not read the routine's memory.", botId)),
    );

  const writeMemory: BotRoutines["Service"]["writeMemory"] = Effect.fn("BotRoutines.writeMemory")(
    function* (botId, taskId, text) {
      yield* ownRoutine(botId, taskId);
      if (text.length > MEMORY_MAX_CHARS) {
        return yield* fail(
          "invalid",
          `A routine's memory holds at most ${MEMORY_MAX_CHARS} characters; keep only what the next run needs.`,
          botId,
        );
      }
      yield* sql`
        INSERT INTO routine_memory (bot_id, task_id, text, updated_at)
        VALUES (${botId}, ${taskId}, ${text}, ${yield* nowIso})
        ON CONFLICT (bot_id, task_id) DO UPDATE SET text = excluded.text,
          updated_at = excluded.updated_at
      `.pipe(Effect.mapError(failed("Could not save the routine's memory.", botId)));
    },
  );

  const observe: BotRoutines["Service"]["observe"] = Effect.fnUntraced(
    function* (event) {
      if (event.type !== "provider-turn.updated") return;
      const running = yield* sql<RunRow>`
        SELECT * FROM routine_run WHERE thread_id = ${event.threadId} AND status = 'running'
      `;
      for (const run of running) {
        const cap = yield* runCap(run.task_id, run.bot_id);
        if (cap === null) continue;
        const { runs } = yield* projections.getThreadRecords(event.threadId, ["runs"], {
          scheduledRunMessageId: run.message_id as MessageId,
        });
        const runId = runs[0]?.id;
        if (runId === undefined) continue;
        const cost = yield* runCost(event.threadId, runId);
        if (cost.costUsd < cap) continue;
        const stopped = yield* sql<{ message_id: string }>`
          UPDATE routine_run SET status = 'stopped_cost_cap', cost_usd = ${cost.costUsd}
          WHERE message_id = ${run.message_id} AND status = 'running'
          RETURNING message_id
        `;
        if (stopped.length === 0) continue;
        yield* engine.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`routine-cost-cap:${run.message_id}`),
          threadId: event.threadId,
          reason: `The routine run reached its ${usd(cap)} cost cap.`,
        });
        const bot = yield* findBot(run.bot_id);
        yield* alert({
          botId: run.bot_id,
          owner: bot?.owner ?? "",
          taskId: run.task_id,
          kind: "cost_cap",
          text: `A routine run was stopped at ${usd(cost.costUsd)}, its ${usd(cap)} cost cap.`,
          ref: `cost_cap:${run.message_id}`,
        });
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("checking a routine run's cost failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const toProposal = Effect.fnUntraced(function* (row: ProposalRow) {
    return {
      id: row.proposal_id,
      botId: BotId.make(row.bot_id),
      status: row.status as BotRoutineProposal["status"],
      requestedBy: row.requested_by,
      reason: row.reason,
      routines: yield* decodeProposalItems(row.routines_json),
      createdTaskIds: yield* decodeTaskIds(row.created_json),
      createdAt: row.created_at,
      decidedAt: row.decided_at,
    } satisfies BotRoutineProposal;
  });

  const readProposal = (botId: BotId, proposalId: string) =>
    sql<ProposalRow>`
      SELECT * FROM bot_routine_proposal WHERE proposal_id = ${proposalId} AND bot_id = ${botId}
    `.pipe(
      Effect.flatMap((rows) => (rows[0] === undefined ? Effect.undefined : toProposal(rows[0]))),
      Effect.mapError(failed("Could not read the proposal.", botId)),
    );

  const pendingProposals = (botId: BotId) =>
    sql<ProposalRow>`
      SELECT * FROM bot_routine_proposal WHERE bot_id = ${botId} AND status = 'pending'
      ORDER BY created_at, rowid
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.flatMap((rows) => Effect.forEach(rows, toProposal)),
      Effect.map((proposals) => ({ proposals })),
      Effect.mapError(failed("Could not read the bot's proposals.", botId)),
    );

  const propose: BotRoutines["Service"]["propose"] = Effect.fn("BotRoutines.propose")(
    function* (botId, input) {
      yield* getBot(botId);
      const pending = yield* pendingProposals(botId);
      if (pending.proposals.length >= MAX_PENDING_PROPOSALS) {
        return yield* fail(
          "invalid",
          `This bot already has ${pending.proposals.length} routine proposals waiting for its owner. Wait for them to decide before proposing more.`,
          botId,
        );
      }
      for (const item of input.routines) {
        if (item.taskId !== undefined) yield* ownRoutine(botId, item.taskId);
      }
      const proposalId = `routine-proposal:${yield* random.uuidV4()}`;
      const at = yield* nowIso;
      const routinesJson = yield* encodeProposalItems(input.routines).pipe(
        Effect.mapError((cause) => fail("invalid", "That proposal isn't valid.", botId, cause)),
      );
      yield* sql`
        INSERT INTO bot_routine_proposal (proposal_id, bot_id, status, requested_by, reason,
          routines_json, created_json, thread_id, created_at)
        VALUES (${proposalId}, ${botId}, 'pending', ${input.requestedBy}, ${input.reason ?? null},
          ${routinesJson}, '[]', ${input.threadId ?? null}, ${at})
      `.pipe(Effect.mapError(failed("Could not keep the proposal.", botId)));
      yield* audit({
        botId,
        subject: `routine-proposal:${proposalId}`,
        outcome: "pending",
        channel: "bot",
      }).pipe(Effect.mapError(failed("Could not record the proposal.", botId)));
      const saved = yield* readProposal(botId, proposalId);
      if (saved === undefined) return yield* fail("failed", "Could not keep the proposal.", botId);
      return saved;
    },
  );

  const proposals: BotRoutines["Service"]["proposals"] = Effect.fn("BotRoutines.proposals")(
    function* (input) {
      yield* getBot(input.botId);
      return yield* pendingProposals(input.botId);
    },
  );

  // One decision at a time, so two approvals can't both make the same routine.
  const decideLock = yield* Semaphore.make(1);

  const decidable = Effect.fnUntraced(function* (botId: BotId, proposalId: string) {
    const proposal = yield* readProposal(botId, proposalId);
    if (proposal === undefined) {
      return yield* fail("not-found", "That routine proposal was not found.", botId);
    }
    return proposal;
  });

  const approveProposal: BotRoutines["Service"]["approveProposal"] = Effect.fn(
    "BotRoutines.approveProposal",
  )(function* (input) {
    const { botId, proposalId } = input;
    yield* getBot(botId);
    yield* Effect.gen(function* () {
      const proposal = yield* decidable(botId, proposalId);
      if (proposal.status === "approved") return;
      if (proposal.status !== "pending") {
        return yield* fail("invalid", "That routine proposal was discarded.", botId);
      }
      // Each routine is recorded as it's made, so an approval cut short resumes where it stopped.
      const created = [...proposal.createdTaskIds];
      for (const item of proposal.routines.slice(created.length)) {
        const task = yield* botSave(botId, item);
        created.push(task.id);
        const createdJson = yield* encodeTaskIds(created).pipe(
          Effect.mapError(failed("Could not record the approval.", botId)),
        );
        yield* sql`
          UPDATE bot_routine_proposal SET created_json = ${createdJson}
          WHERE proposal_id = ${proposalId}
        `.pipe(Effect.mapError(failed("Could not record the approval.", botId)));
      }
      yield* sql`
        UPDATE bot_routine_proposal SET status = 'approved', decided_at = ${yield* nowIso}
        WHERE proposal_id = ${proposalId} AND status = 'pending'
      `.pipe(Effect.mapError(failed("Could not record the approval.", botId)));
      yield* audit({
        botId,
        subject: `routine-proposal:${proposalId}`,
        outcome: "approved",
        channel: "person",
      }).pipe(Effect.mapError(failed("Could not record the approval.", botId)));
    }).pipe(decideLock.withPermits(1));
    return yield* pendingProposals(botId);
  });

  const discardProposal: BotRoutines["Service"]["discardProposal"] = Effect.fn(
    "BotRoutines.discardProposal",
  )(function* (input) {
    const { botId, proposalId } = input;
    yield* getBot(botId);
    yield* Effect.gen(function* () {
      const proposal = yield* decidable(botId, proposalId);
      if (proposal.status === "discarded") return;
      if (proposal.status !== "pending" || proposal.createdTaskIds.length > 0) {
        return yield* fail("invalid", "That routine proposal was already approved.", botId);
      }
      yield* sql`
        UPDATE bot_routine_proposal SET status = 'discarded', decided_at = ${yield* nowIso}
        WHERE proposal_id = ${proposalId} AND status = 'pending'
      `.pipe(Effect.mapError(failed("Could not record the decision.", botId)));
      yield* audit({
        botId,
        subject: `routine-proposal:${proposalId}`,
        outcome: "discarded",
        channel: "person",
      }).pipe(Effect.mapError(failed("Could not record the decision.", botId)));
    }).pipe(decideLock.withPermits(1));
    return yield* pendingProposals(botId);
  });

  const install: BotRoutines["Service"]["install"] = (slot) => slot.install(hooks);

  const start: BotRoutines["Service"]["start"] = Effect.fn("BotRoutines.start")(function* () {
    const slot = yield* Effect.serviceOption(RoutineHooks.RoutineHooksSlot);
    if (Option.isSome(slot)) yield* install(slot.value);
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, observe).pipe(
        Effect.catchCause((cause) => Effect.logWarning("routine cost watch failed", { cause })),
      ),
    );
  });

  return BotRoutines.of({
    hooks,
    install,
    overview,
    setLimits,
    setRoutineCap,
    botForThread,
    botList: routinesOf,
    botSave,
    botSetEnabled,
    botDelete,
    readMemory,
    writeMemory,
    propose,
    proposals,
    approveProposal,
    discardProposal,
    observe,
    start,
  });
});

export const layer = Layer.effect(BotRoutines, make);

/** Keeps a pause record for a bot turned off or back on; used where bots are switched. */
export const recordBotSwitch = Effect.fnUntraced(function* (
  botId: BotId,
  enabled: boolean,
  pause: RoutineHooks.RoutinePauseInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const at = DateTime.formatIso(yield* DateTime.now);
  if (enabled) {
    yield* sql`
      UPDATE routine_pause SET cleared_at = ${at}
      WHERE subject_kind = 'bot' AND subject_id = ${botId} AND cleared_at IS NULL AND until IS NULL
    `;
    return;
  }
  yield* sql`
    INSERT INTO routine_pause (subject_kind, subject_id, bot_id, by_kind, by_ref, reason, detail, at)
    VALUES ('bot', ${botId}, ${botId}, ${pause.by}, ${pause.byRef ?? null}, ${pause.reason},
      ${pause.detail ?? null}, ${at})
  `;
});
