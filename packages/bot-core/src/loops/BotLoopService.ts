import {
  BotLoopRunId,
  BotTriggerId,
  type BotId,
  BotLoopRun,
  type BotLoopRunListInput,
  type BotLoopRunListResult,
  type BotLoopRunStatus,
  BotTrackedWorker,
  type BotTrackedWorkerState,
  BotTrigger,
  type BotTriggerCreateInput,
  type BotTriggerDeleteInput,
  type BotTriggerKind,
  type BotTriggerListInput,
  type BotTriggerListResult,
  type BotTriggerUpdateInput,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { ensureBotLoopsSchema } from "./schema.ts";

export class BotLoopStorageError extends Schema.TaggedError<BotLoopStorageError>()(
  "BotLoopStorageError",
  {
    operation: Schema.String,
    entityId: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Bot loop storage failed during ${this.operation}.`;
  }
}

export class BotLoopNotFoundError extends Schema.TaggedError<BotLoopNotFoundError>()(
  "BotLoopNotFoundError",
  {
    entityKind: Schema.String,
    entityId: Schema.String,
  },
) {
  override get message(): string {
    return `The bot loop ${this.entityKind} does not exist.`;
  }
}

export class BotLoopValidationError extends Schema.TaggedError<BotLoopValidationError>()(
  "BotLoopValidationError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type BotLoopError = BotLoopStorageError | BotLoopNotFoundError | BotLoopValidationError;

export interface BotLoopClaimedTrigger {
  readonly trigger: BotTrigger;
  readonly run: BotLoopRun;
}

export interface BotLoopClaimDueInput {
  readonly nowIso: string;
  readonly maxRunsPerDayByBot: (botId: BotId) => number;
}

export interface BotLoopTriggerWebhookInput {
  readonly webhookKey: string;
  readonly nowIso: string;
  readonly maxRunsPerDay: number;
}

export interface BotLoopWebhookResult {
  readonly status: "started" | "skipped_cooldown" | "skipped_budget" | "disabled";
  readonly trigger: BotTrigger;
  readonly run: BotLoopRun | null;
}

export interface BotLoopRunNowInput {
  readonly botId: BotId;
  readonly triggerId?: BotTriggerId | undefined;
  readonly nowIso: string;
  readonly maxRunsPerDay: number;
}

export interface BotLoopRunNowResult {
  readonly status: "started" | "skipped_cooldown" | "skipped_budget";
  readonly trigger: BotTrigger | null;
  readonly run: BotLoopRun;
}

export interface BotLoopFinishRunInput {
  readonly runId: BotLoopRunId;
  readonly status: BotLoopRunStatus;
  readonly summary: string | null;
  readonly notifiedUser: boolean;
  readonly finishedAt?: string | undefined;
}

export interface BotLoopTrackWorkerInput {
  readonly botId: BotId;
  readonly workerThreadId: ThreadId;
  readonly projectId?: ProjectId | undefined;
  readonly purpose: string;
  readonly callerThreadId?: ThreadId | undefined;
}

export interface BotLoopListTrackedWorkersInput {
  readonly botId?: BotId | undefined;
  readonly activeOnly?: boolean | undefined;
}

export interface BotLoopWorkerMilestoneInput {
  readonly workerThreadId: ThreadId;
  readonly state: BotTrackedWorkerState;
  readonly summary?: string | undefined;
  readonly nowIso: string;
}

export class BotLoopService extends Context.Service<
  BotLoopService,
  {
    readonly createTrigger: (
      input: BotTriggerCreateInput,
    ) => Effect.Effect<BotTrigger, BotLoopError>;
    readonly updateTrigger: (
      input: BotTriggerUpdateInput,
    ) => Effect.Effect<BotTrigger, BotLoopError>;
    readonly deleteTrigger: (input: BotTriggerDeleteInput) => Effect.Effect<void, BotLoopError>;
    readonly listTriggers: (
      input: BotTriggerListInput,
    ) => Effect.Effect<BotTriggerListResult, BotLoopError>;
    readonly claimDueTriggers: (
      input: BotLoopClaimDueInput,
    ) => Effect.Effect<ReadonlyArray<BotLoopClaimedTrigger>, BotLoopError>;
    readonly triggerWebhook: (
      input: BotLoopTriggerWebhookInput,
    ) => Effect.Effect<BotLoopWebhookResult, BotLoopError>;
    readonly runNow: (
      input: BotLoopRunNowInput,
    ) => Effect.Effect<BotLoopRunNowResult, BotLoopError>;
    readonly finishLoopRun: (
      input: BotLoopFinishRunInput,
    ) => Effect.Effect<BotLoopRun, BotLoopError>;
    readonly listLoopRuns: (
      input: BotLoopRunListInput,
    ) => Effect.Effect<BotLoopRunListResult, BotLoopError>;
    readonly trackWorkerThread: (
      input: BotLoopTrackWorkerInput,
    ) => Effect.Effect<BotTrackedWorker, BotLoopError>;
    readonly listTrackedWorkers: (
      input: BotLoopListTrackedWorkersInput,
    ) => Effect.Effect<ReadonlyArray<BotTrackedWorker>, BotLoopError>;
    readonly recordWorkerMilestone: (
      input: BotLoopWorkerMilestoneInput,
    ) => Effect.Effect<ReadonlyArray<BotTrackedWorker>, BotLoopError>;
  }
>()("@t3tools/bot-core/loops/BotLoopService") {}

const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

const MS_PER_DAY = 86_400_000;

/** Maximum simultaneously active (running or waiting_approval) tracked workers per bot. */
export const BOT_MAX_ACTIVE_TRACKED_WORKERS = 8;

/** How long a `started` loop run counts as in flight before a new run may be claimed. */
export const BOT_LOOP_RUN_LEASE_MS = 30 * 60_000;

/** Minimum cadence for interval triggers so accidental sub-5-minute spam loops cannot exist. */
export const BOT_MIN_TRIGGER_INTERVAL_MINUTES = 5;

const BOT_PROJECT_PREFIX = "project:bot:";
const BOT_BRIDGE_THREAD_PREFIX = "thread:bot-bridge:";

// Epoch day 0 (1970-01-01) was a Thursday, which is index 4 in the Sunday-first weekday order.
const utcWeekdayOfEpochMs = (ms: number) => ((((Math.floor(ms / MS_PER_DAY) % 7) + 4) % 7) + 7) % 7;

const encodeWeekdaysJson = (weekdays: ReadonlyArray<number>) => JSON.stringify(weekdays);

export const computeNextTriggerRunAt = (input: {
  readonly kind: BotTriggerKind;
  readonly everyMinutes?: number | null | undefined;
  readonly timeOfDay?: string | null | undefined;
  readonly weekdays?: ReadonlyArray<number> | undefined;
  readonly fromIso: string;
}): string | null => {
  let fromMs: number;
  try {
    fromMs = DateTime.toEpochMillis(DateTime.makeUnsafe(input.fromIso));
  } catch {
    return null;
  }
  if (input.kind === "interval") {
    const everyMinutes = input.everyMinutes;
    if (everyMinutes === null || everyMinutes === undefined || everyMinutes <= 0) return null;
    return DateTime.formatIso(DateTime.makeUnsafe(fromMs + everyMinutes * 60_000));
  }
  if (input.kind === "fixed_time") {
    const match = input.timeOfDay == null ? null : TIME_OF_DAY_PATTERN.exec(input.timeOfDay);
    if (match === null) return null;
    const offsetMs = (Number(match[1]) * 60 + Number(match[2])) * 60_000;
    let candidateMs = Math.floor(fromMs / MS_PER_DAY) * MS_PER_DAY + offsetMs;
    if (candidateMs <= fromMs) candidateMs += MS_PER_DAY;
    const weekdays = input.weekdays ?? [];
    if (weekdays.length > 0) {
      let guard = 0;
      while (!weekdays.includes(utcWeekdayOfEpochMs(candidateMs)) && guard < 7) {
        candidateMs += MS_PER_DAY;
        guard += 1;
      }
      if (!weekdays.includes(utcWeekdayOfEpochMs(candidateMs))) return null;
    }
    return DateTime.formatIso(DateTime.makeUnsafe(candidateMs));
  }
  return null;
};

interface BotTriggerRow {
  readonly id: string;
  readonly bot_id: string;
  readonly name: string;
  readonly kind: string;
  readonly enabled: number;
  readonly prompt: string;
  readonly every_minutes: number | null;
  readonly time_of_day: string | null;
  readonly weekdays_json: string | null;
  readonly webhook_key: string | null;
  readonly cooldown_seconds: number;
  readonly last_triggered_at: string | null;
  readonly next_run_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface BotTrackedWorkerRow {
  readonly bot_id: string;
  readonly worker_thread_id: string;
  readonly project_id: string | null;
  readonly purpose: string;
  readonly state: string;
  readonly callback_delivered_at: string | null;
  readonly last_summary: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface BotLoopRunRow {
  readonly id: string;
  readonly bot_id: string;
  readonly trigger_id: string | null;
  readonly worker_thread_id: string | null;
  readonly status: string;
  readonly summary: string | null;
  readonly notified_user: number;
  readonly started_at: string;
  readonly finished_at: string | null;
}

const decodeBotTrigger = Schema.decodeUnknownEffect(BotTrigger);
const decodeBotTrackedWorker = Schema.decodeUnknownEffect(BotTrackedWorker);
const decodeBotLoopRun = Schema.decodeUnknownEffect(BotLoopRun);

const parseWeekdays = (weekdaysJson: string | null): ReadonlyArray<number> => {
  if (weekdaysJson === null) return [];
  try {
    const parsed: unknown = JSON.parse(weekdaysJson);
    return Array.isArray(parsed)
      ? parsed.filter((day): day is number => typeof day === "number")
      : [];
  } catch {
    return [];
  }
};

const decodeTriggerRow = Effect.fnUntraced(function* (row: BotTriggerRow) {
  return yield* decodeBotTrigger({
    id: row.id,
    botId: row.bot_id,
    name: row.name,
    kind: row.kind,
    enabled: row.enabled === 1,
    prompt: row.prompt,
    everyMinutes: row.every_minutes,
    timeOfDay: row.time_of_day,
    weekdays: parseWeekdays(row.weekdays_json),
    webhookKey: row.webhook_key,
    cooldownSeconds: row.cooldown_seconds,
    lastTriggeredAt: row.last_triggered_at,
    nextRunAt: row.next_run_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
});

const decodeTrackedWorkerRow = Effect.fnUntraced(function* (row: BotTrackedWorkerRow) {
  return yield* decodeBotTrackedWorker({
    botId: row.bot_id,
    workerThreadId: row.worker_thread_id,
    projectId: row.project_id,
    purpose: row.purpose,
    state: row.state,
    callbackDeliveredAt: row.callback_delivered_at,
    lastSummary: row.last_summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
});

const decodeLoopRunRow = Effect.fnUntraced(function* (row: BotLoopRunRow) {
  return yield* decodeBotLoopRun({
    id: row.id,
    botId: row.bot_id,
    triggerId: row.trigger_id,
    workerThreadId: row.worker_thread_id,
    status: row.status,
    summary: row.summary,
    notifiedUser: row.notified_user === 1,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  });
});

const mapStorageErrors =
  (operation: string, entityId: string | null) =>
  <A, R>(
    effect: Effect.Effect<A, BotLoopError | SqlError.SqlError | Schema.SchemaError, R>,
  ): Effect.Effect<A, BotLoopError, R> =>
    Effect.catchIf(
      effect,
      (cause): cause is SqlError.SqlError | Schema.SchemaError =>
        SqlError.isSqlError(cause) || Schema.isSchemaError(cause),
      (cause) => Effect.fail(new BotLoopStorageError({ operation, entityId, cause })),
    );

const TRIGGER_TERMINAL_WORKER_STATES: ReadonlyArray<BotTrackedWorkerState> = [
  "completed",
  "failed",
  "cancelled",
];

const isCallbackState = (state: BotTrackedWorkerState) =>
  state === "waiting_approval" || TRIGGER_TERMINAL_WORKER_STATES.includes(state);

const validateTriggerFields = (
  kind: BotTriggerKind,
  everyMinutes: number | null,
  timeOfDay: string | null,
  webhookKey: string | null,
): BotLoopValidationError | null => {
  if (
    kind === "interval" &&
    (everyMinutes === null || everyMinutes < BOT_MIN_TRIGGER_INTERVAL_MINUTES)
  ) {
    return new BotLoopValidationError({
      detail: `Interval triggers require everyMinutes of at least ${BOT_MIN_TRIGGER_INTERVAL_MINUTES} minutes.`,
    });
  }
  if (
    kind === "fixed_time" &&
    (timeOfDay === null || TIME_OF_DAY_PATTERN.exec(timeOfDay) === null)
  ) {
    return new BotLoopValidationError({
      detail: "Fixed-time triggers require a timeOfDay in HH:MM (UTC) format.",
    });
  }
  if (kind === "webhook" && webhookKey === null) {
    return new BotLoopValidationError({ detail: "Webhook triggers require a webhookKey." });
  }
  return null;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  yield* ensureBotLoopsSchema();

  const nowIso = Effect.fnUntraced(function* () {
    return DateTime.formatIso(yield* DateTime.now);
  });

  const newTriggerId = Effect.fnUntraced(function* () {
    return BotTriggerId.make(yield* random.uuidV4());
  });

  const newLoopRunId = Effect.fnUntraced(function* () {
    return BotLoopRunId.make(yield* random.uuidV4());
  });

  const requireTriggerRow = Effect.fnUntraced(function* (triggerId: BotTriggerId) {
    const rows = yield* sql<BotTriggerRow>`
      SELECT * FROM bot_triggers WHERE id = ${triggerId} LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined) {
      return yield* new BotLoopNotFoundError({ entityKind: "trigger", entityId: triggerId });
    }
    return row;
  });

  const insertLoopRun = Effect.fnUntraced(function* (run: {
    readonly botId: BotId;
    readonly triggerId: BotTriggerId | null;
    readonly workerThreadId: ThreadId | null;
    readonly status: BotLoopRunStatus;
    readonly summary: string | null;
    readonly notifiedUser: boolean;
    readonly startedAt: string;
    readonly finishedAt: string | null;
  }) {
    const row: BotLoopRunRow = {
      id: yield* newLoopRunId(),
      bot_id: run.botId,
      trigger_id: run.triggerId,
      worker_thread_id: run.workerThreadId,
      status: run.status,
      summary: run.summary,
      notified_user: run.notifiedUser ? 1 : 0,
      started_at: run.startedAt,
      finished_at: run.finishedAt,
    };
    yield* sql`
      INSERT INTO bot_loop_runs (
        id, bot_id, trigger_id, worker_thread_id, status, summary, notified_user, started_at,
        finished_at
      ) VALUES (
        ${row.id}, ${row.bot_id}, ${row.trigger_id}, ${row.worker_thread_id}, ${row.status},
        ${row.summary}, ${row.notified_user}, ${row.started_at}, ${row.finished_at}
      )
    `;
    return yield* decodeLoopRunRow(row);
  });

  const countRecentRuns = Effect.fnUntraced(function* (botId: BotId, sinceIso: string) {
    const rows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM bot_loop_runs
      WHERE bot_id = ${botId}
        AND started_at > ${sinceIso}
        AND status NOT IN ('skipped_cooldown', 'skipped_budget')
    `;
    return rows[0]?.count ?? 0;
  });

  const hasInFlightRun = Effect.fnUntraced(function* (botId: BotId, nowIsoValue: string) {
    const leaseCutoffIso = DateTime.formatIso(
      DateTime.makeUnsafe(
        DateTime.toEpochMillis(DateTime.makeUnsafe(nowIsoValue)) - BOT_LOOP_RUN_LEASE_MS,
      ),
    );
    const rows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM bot_loop_runs
      WHERE bot_id = ${botId}
        AND status = 'started'
        AND started_at > ${leaseCutoffIso}
    `;
    return (rows[0]?.count ?? 0) > 0;
  });

  const advanceTriggerSchedule = Effect.fnUntraced(function* (
    row: BotTriggerRow,
    nowIsoValue: string,
    lastTriggeredAt: string | null,
  ) {
    const nextRunAt = computeNextTriggerRunAt({
      kind: row.kind as BotTriggerKind,
      everyMinutes: row.every_minutes,
      timeOfDay: row.time_of_day,
      weekdays: parseWeekdays(row.weekdays_json),
      fromIso: nowIsoValue,
    });
    yield* sql`
      UPDATE bot_triggers
      SET last_triggered_at = ${lastTriggeredAt}, next_run_at = ${nextRunAt},
          updated_at = ${nowIsoValue}
      WHERE id = ${row.id}
    `;
    return yield* decodeTriggerRow({
      ...row,
      last_triggered_at: lastTriggeredAt,
      next_run_at: nextRunAt,
      updated_at: nowIsoValue,
    });
  });

  const createTrigger: BotLoopService["Service"]["createTrigger"] = Effect.fn(
    "BotLoopService.createTrigger",
  )(
    function* (input: BotTriggerCreateInput) {
      const enabled = input.enabled ?? true;
      const everyMinutes = input.everyMinutes ?? null;
      const timeOfDay = input.timeOfDay ?? null;
      const webhookKey = input.webhookKey ?? null;
      const validationError = validateTriggerFields(
        input.kind,
        everyMinutes,
        timeOfDay,
        webhookKey,
      );
      if (validationError !== null) return yield* validationError;
      const now = yield* nowIso();
      const weekdays = input.weekdays ?? [];
      const nextRunAt = enabled
        ? computeNextTriggerRunAt({
            kind: input.kind,
            everyMinutes,
            timeOfDay,
            weekdays,
            fromIso: now,
          })
        : null;
      const row: BotTriggerRow = {
        id: yield* newTriggerId(),
        bot_id: input.botId,
        name: input.name,
        kind: input.kind,
        enabled: enabled ? 1 : 0,
        prompt: input.prompt,
        every_minutes: everyMinutes,
        time_of_day: timeOfDay,
        weekdays_json: encodeWeekdaysJson(weekdays),
        webhook_key: webhookKey,
        cooldown_seconds: input.cooldownSeconds ?? 0,
        last_triggered_at: null,
        next_run_at: nextRunAt,
        created_at: now,
        updated_at: now,
      };
      yield* sql`
        INSERT INTO bot_triggers (
          id, bot_id, name, kind, enabled, prompt, every_minutes, time_of_day, weekdays_json,
          webhook_key, cooldown_seconds, last_triggered_at, next_run_at, created_at, updated_at
        ) VALUES (
          ${row.id}, ${row.bot_id}, ${row.name}, ${row.kind}, ${row.enabled}, ${row.prompt},
          ${row.every_minutes}, ${row.time_of_day}, ${row.weekdays_json}, ${row.webhook_key},
          ${row.cooldown_seconds}, ${row.last_triggered_at}, ${row.next_run_at}, ${row.created_at},
          ${row.updated_at}
        )
      `;
      return yield* decodeTriggerRow(row);
    },
    (effect, input) => effect.pipe(mapStorageErrors("createTrigger", input.botId)),
  );

  const updateTrigger: BotLoopService["Service"]["updateTrigger"] = Effect.fn(
    "BotLoopService.updateTrigger",
  )(
    function* (input: BotTriggerUpdateInput) {
      const row = yield* requireTriggerRow(input.triggerId);
      const merged = {
        name: input.name ?? row.name,
        enabled: input.enabled ?? row.enabled === 1,
        prompt: input.prompt ?? row.prompt,
        everyMinutes: input.everyMinutes !== undefined ? input.everyMinutes : row.every_minutes,
        timeOfDay: input.timeOfDay !== undefined ? input.timeOfDay : row.time_of_day,
        weekdays: input.weekdays !== undefined ? input.weekdays : parseWeekdays(row.weekdays_json),
        webhookKey: input.webhookKey !== undefined ? input.webhookKey : row.webhook_key,
        cooldownSeconds: input.cooldownSeconds ?? row.cooldown_seconds,
      };
      const validationError = validateTriggerFields(
        row.kind as BotTriggerKind,
        merged.everyMinutes,
        merged.timeOfDay,
        merged.webhookKey,
      );
      if (validationError !== null) return yield* validationError;
      const now = yield* nowIso();
      const scheduleChanged =
        input.enabled !== undefined ||
        input.everyMinutes !== undefined ||
        input.timeOfDay !== undefined ||
        input.weekdays !== undefined;
      const nextRunAt = !merged.enabled
        ? null
        : scheduleChanged
          ? computeNextTriggerRunAt({
              kind: row.kind as BotTriggerKind,
              everyMinutes: merged.everyMinutes,
              timeOfDay: merged.timeOfDay,
              weekdays: merged.weekdays,
              fromIso: now,
            })
          : row.next_run_at;
      yield* sql`
        UPDATE bot_triggers
        SET name = ${merged.name}, enabled = ${merged.enabled ? 1 : 0}, prompt = ${merged.prompt},
            every_minutes = ${merged.everyMinutes}, time_of_day = ${merged.timeOfDay},
            weekdays_json = ${encodeWeekdaysJson(merged.weekdays)}, webhook_key = ${merged.webhookKey},
            cooldown_seconds = ${merged.cooldownSeconds}, next_run_at = ${nextRunAt},
            updated_at = ${now}
        WHERE id = ${input.triggerId}
      `;
      return yield* decodeTriggerRow({
        ...row,
        name: merged.name,
        enabled: merged.enabled ? 1 : 0,
        prompt: merged.prompt,
        every_minutes: merged.everyMinutes,
        time_of_day: merged.timeOfDay,
        weekdays_json: encodeWeekdaysJson(merged.weekdays),
        webhook_key: merged.webhookKey,
        cooldown_seconds: merged.cooldownSeconds,
        next_run_at: nextRunAt,
        updated_at: now,
      });
    },
    (effect, input) => effect.pipe(mapStorageErrors("updateTrigger", input.triggerId)),
  );

  const deleteTrigger: BotLoopService["Service"]["deleteTrigger"] = Effect.fn(
    "BotLoopService.deleteTrigger",
  )(
    function* (input: BotTriggerDeleteInput) {
      yield* requireTriggerRow(input.triggerId);
      yield* sql`DELETE FROM bot_triggers WHERE id = ${input.triggerId}`;
    },
    (effect, input) => effect.pipe(mapStorageErrors("deleteTrigger", input.triggerId)),
  );

  const listTriggers: BotLoopService["Service"]["listTriggers"] = Effect.fn(
    "BotLoopService.listTriggers",
  )(
    function* (input: BotTriggerListInput) {
      const rows =
        input.botId === undefined
          ? yield* sql<BotTriggerRow>`
              SELECT * FROM bot_triggers ORDER BY created_at ASC, id ASC
            `
          : yield* sql<BotTriggerRow>`
              SELECT * FROM bot_triggers WHERE bot_id = ${input.botId}
              ORDER BY created_at ASC, id ASC
            `;
      return { triggers: yield* Effect.forEach(rows, (row) => decodeTriggerRow(row)) };
    },
    mapStorageErrors("listTriggers", null),
  );

  const claimDueTriggers: BotLoopService["Service"]["claimDueTriggers"] = Effect.fn(
    "BotLoopService.claimDueTriggers",
  )(
    function* (input: BotLoopClaimDueInput) {
      const { nowIso: now, maxRunsPerDayByBot } = input;
      const dayAgoIso = DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(now), { days: -1 }));
      const dueRows = yield* sql<BotTriggerRow>`
        SELECT * FROM bot_triggers
        WHERE enabled = 1
          AND kind IN ('interval', 'fixed_time')
          AND next_run_at IS NOT NULL
          AND next_run_at <= ${now}
        ORDER BY next_run_at ASC, id ASC
      `;
      const claimed: Array<BotLoopClaimedTrigger> = [];
      for (const row of dueRows) {
        const botId = row.bot_id as BotId;
        const cooldownUntilMs =
          row.last_triggered_at !== null && row.cooldown_seconds > 0
            ? Date.parse(row.last_triggered_at) + row.cooldown_seconds * 1000
            : null;
        if (cooldownUntilMs !== null && cooldownUntilMs > Date.parse(now)) {
          const trigger = yield* advanceTriggerSchedule(row, now, row.last_triggered_at);
          yield* insertLoopRun({
            botId,
            triggerId: trigger.id,
            workerThreadId: null,
            status: "skipped_cooldown",
            summary: null,
            notifiedUser: false,
            startedAt: now,
            finishedAt: now,
          });
          continue;
        }
        const recentRuns = yield* countRecentRuns(botId, dayAgoIso);
        if (recentRuns >= maxRunsPerDayByBot(botId)) {
          const trigger = yield* advanceTriggerSchedule(row, now, row.last_triggered_at);
          yield* insertLoopRun({
            botId,
            triggerId: trigger.id,
            workerThreadId: null,
            status: "skipped_budget",
            summary: null,
            notifiedUser: false,
            startedAt: now,
            finishedAt: now,
          });
          continue;
        }
        if (yield* hasInFlightRun(botId, now)) {
          const trigger = yield* advanceTriggerSchedule(row, now, row.last_triggered_at);
          yield* insertLoopRun({
            botId,
            triggerId: trigger.id,
            workerThreadId: null,
            status: "skipped_cooldown",
            summary: null,
            notifiedUser: false,
            startedAt: now,
            finishedAt: now,
          });
          continue;
        }
        const trigger = yield* advanceTriggerSchedule(row, now, now);
        const run = yield* insertLoopRun({
          botId,
          triggerId: trigger.id,
          workerThreadId: null,
          status: "started",
          summary: null,
          notifiedUser: false,
          startedAt: now,
          finishedAt: null,
        });
        claimed.push({ trigger, run });
      }
      return claimed;
    },
    mapStorageErrors("claimDueTriggers", null),
  );

  const triggerWebhook: BotLoopService["Service"]["triggerWebhook"] = Effect.fn(
    "BotLoopService.triggerWebhook",
  )(
    function* (input: BotLoopTriggerWebhookInput) {
      const rows = yield* sql<BotTriggerRow>`
        SELECT * FROM bot_triggers WHERE webhook_key = ${input.webhookKey} LIMIT 1
      `;
      const row = rows[0];
      if (row === undefined) {
        return yield* new BotLoopNotFoundError({
          entityKind: "trigger",
          entityId: input.webhookKey,
        });
      }
      const botId = row.bot_id as BotId;
      const now = input.nowIso;
      if (row.enabled !== 1) {
        return {
          status: "disabled" as const,
          trigger: yield* decodeTriggerRow(row),
          run: null,
        };
      }
      const cooldownUntilMs =
        row.last_triggered_at !== null && row.cooldown_seconds > 0
          ? Date.parse(row.last_triggered_at) + row.cooldown_seconds * 1000
          : null;
      if (cooldownUntilMs !== null && cooldownUntilMs > Date.parse(now)) {
        const run = yield* insertLoopRun({
          botId,
          triggerId: row.id as BotTriggerId,
          workerThreadId: null,
          status: "skipped_cooldown",
          summary: null,
          notifiedUser: false,
          startedAt: now,
          finishedAt: now,
        });
        return { status: "skipped_cooldown" as const, trigger: yield* decodeTriggerRow(row), run };
      }
      const dayAgoIso = DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(now), { days: -1 }));
      const recentRuns = yield* countRecentRuns(botId, dayAgoIso);
      if (recentRuns >= input.maxRunsPerDay) {
        const run = yield* insertLoopRun({
          botId,
          triggerId: row.id as BotTriggerId,
          workerThreadId: null,
          status: "skipped_budget",
          summary: null,
          notifiedUser: false,
          startedAt: now,
          finishedAt: now,
        });
        return { status: "skipped_budget" as const, trigger: yield* decodeTriggerRow(row), run };
      }
      if (yield* hasInFlightRun(botId, now)) {
        const run = yield* insertLoopRun({
          botId,
          triggerId: row.id as BotTriggerId,
          workerThreadId: null,
          status: "skipped_cooldown",
          summary: null,
          notifiedUser: false,
          startedAt: now,
          finishedAt: now,
        });
        return { status: "skipped_cooldown" as const, trigger: yield* decodeTriggerRow(row), run };
      }
      yield* sql`
        UPDATE bot_triggers
        SET last_triggered_at = ${now}, updated_at = ${now}
        WHERE id = ${row.id}
      `;
      const trigger = yield* decodeTriggerRow({
        ...row,
        last_triggered_at: now,
        updated_at: now,
      });
      const run = yield* insertLoopRun({
        botId,
        triggerId: trigger.id,
        workerThreadId: null,
        status: "started",
        summary: null,
        notifiedUser: false,
        startedAt: now,
        finishedAt: null,
      });
      return { status: "started" as const, trigger, run };
    },
    (effect, input) => effect.pipe(mapStorageErrors("triggerWebhook", input.webhookKey)),
  );

  const runNow: BotLoopService["Service"]["runNow"] = Effect.fn("BotLoopService.runNow")(
    function* (input: BotLoopRunNowInput) {
      const now = input.nowIso;
      let triggerRow: BotTriggerRow | null = null;
      if (input.triggerId !== undefined) {
        const row = yield* requireTriggerRow(input.triggerId);
        if (row.bot_id !== input.botId) {
          return yield* new BotLoopNotFoundError({
            entityKind: "trigger",
            entityId: input.triggerId,
          });
        }
        triggerRow = row;
      }
      const triggerId = triggerRow === null ? null : (triggerRow.id as BotTriggerId);
      const decodeTrigger = () =>
        triggerRow === null ? Effect.succeed(null) : decodeTriggerRow(triggerRow);
      const dayAgoIso = DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(now), { days: -1 }));
      const recentRuns = yield* countRecentRuns(input.botId, dayAgoIso);
      if (recentRuns >= input.maxRunsPerDay) {
        const run = yield* insertLoopRun({
          botId: input.botId,
          triggerId,
          workerThreadId: null,
          status: "skipped_budget",
          summary: null,
          notifiedUser: false,
          startedAt: now,
          finishedAt: now,
        });
        return { status: "skipped_budget" as const, trigger: yield* decodeTrigger(), run };
      }
      if (yield* hasInFlightRun(input.botId, now)) {
        const run = yield* insertLoopRun({
          botId: input.botId,
          triggerId,
          workerThreadId: null,
          status: "skipped_cooldown",
          summary: null,
          notifiedUser: false,
          startedAt: now,
          finishedAt: now,
        });
        return { status: "skipped_cooldown" as const, trigger: yield* decodeTrigger(), run };
      }
      if (triggerRow !== null) {
        yield* sql`
          UPDATE bot_triggers
          SET last_triggered_at = ${now}, updated_at = ${now}
          WHERE id = ${triggerRow.id}
        `;
        triggerRow = { ...triggerRow, last_triggered_at: now, updated_at: now };
      }
      const run = yield* insertLoopRun({
        botId: input.botId,
        triggerId,
        workerThreadId: null,
        status: "started",
        summary: null,
        notifiedUser: false,
        startedAt: now,
        finishedAt: null,
      });
      return { status: "started" as const, trigger: yield* decodeTrigger(), run };
    },
    (effect, input) => effect.pipe(mapStorageErrors("runNow", input.botId)),
  );

  const finishLoopRun: BotLoopService["Service"]["finishLoopRun"] = Effect.fn(
    "BotLoopService.finishLoopRun",
  )(
    function* (input: BotLoopFinishRunInput) {
      const rows = yield* sql<BotLoopRunRow>`
        SELECT * FROM bot_loop_runs WHERE id = ${input.runId} LIMIT 1
      `;
      const row = rows[0];
      if (row === undefined) {
        return yield* new BotLoopNotFoundError({ entityKind: "loop run", entityId: input.runId });
      }
      const finishedAt = input.finishedAt ?? (yield* nowIso());
      yield* sql`
        UPDATE bot_loop_runs
        SET status = ${input.status}, summary = ${input.summary},
            notified_user = ${input.notifiedUser ? 1 : 0}, finished_at = ${finishedAt}
        WHERE id = ${input.runId}
      `;
      return yield* decodeLoopRunRow({
        ...row,
        status: input.status,
        summary: input.summary,
        notified_user: input.notifiedUser ? 1 : 0,
        finished_at: finishedAt,
      });
    },
    (effect, input) => effect.pipe(mapStorageErrors("finishLoopRun", input.runId)),
  );

  const listLoopRuns: BotLoopService["Service"]["listLoopRuns"] = Effect.fn(
    "BotLoopService.listLoopRuns",
  )(
    function* (input: BotLoopRunListInput) {
      const limit = input.limit ?? 50;
      const rows = yield* sql<BotLoopRunRow>`
        SELECT * FROM bot_loop_runs
        WHERE bot_id = ${input.botId}
        ORDER BY started_at DESC, id DESC
        LIMIT ${limit}
      `;
      return { runs: yield* Effect.forEach(rows, (row) => decodeLoopRunRow(row)) };
    },
    (effect, input) => effect.pipe(mapStorageErrors("listLoopRuns", input.botId)),
  );

  const trackWorkerThread: BotLoopService["Service"]["trackWorkerThread"] = Effect.fn(
    "BotLoopService.trackWorkerThread",
  )(
    function* (input: BotLoopTrackWorkerInput) {
      if (input.projectId !== undefined && input.projectId.startsWith(BOT_PROJECT_PREFIX)) {
        return yield* new BotLoopValidationError({
          detail: "Bot-owned projects cannot be tracked as worker threads.",
        });
      }
      if (input.workerThreadId.startsWith(BOT_BRIDGE_THREAD_PREFIX)) {
        return yield* new BotLoopValidationError({
          detail: "Synthetic bot-bridge threads cannot be tracked as worker threads.",
        });
      }
      if (input.callerThreadId !== undefined && input.callerThreadId === input.workerThreadId) {
        return yield* new BotLoopValidationError({
          detail: "A thread cannot track itself as a worker.",
        });
      }
      const existing = yield* sql<{ readonly state: string }>`
        SELECT state FROM bot_tracked_workers
        WHERE bot_id = ${input.botId} AND worker_thread_id = ${input.workerThreadId}
        LIMIT 1
      `;
      if (existing[0] === undefined) {
        const activeRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM bot_tracked_workers
          WHERE bot_id = ${input.botId} AND state IN ('running', 'waiting_approval')
        `;
        if ((activeRows[0]?.count ?? 0) >= BOT_MAX_ACTIVE_TRACKED_WORKERS) {
          return yield* new BotLoopValidationError({
            detail: `A bot cannot track more than ${BOT_MAX_ACTIVE_TRACKED_WORKERS} active worker threads.`,
          });
        }
      }
      const now = yield* nowIso();
      yield* sql`
        INSERT INTO bot_tracked_workers (
          bot_id, worker_thread_id, project_id, purpose, state, callback_delivered_at,
          last_summary, created_at, updated_at
        ) VALUES (
          ${input.botId}, ${input.workerThreadId}, ${input.projectId ?? null}, ${input.purpose},
          'running', NULL, NULL, ${now}, ${now}
        )
        ON CONFLICT (bot_id, worker_thread_id) DO UPDATE SET
          project_id = excluded.project_id,
          purpose = excluded.purpose,
          state = 'running',
          callback_delivered_at = NULL,
          last_summary = NULL,
          updated_at = excluded.updated_at
      `;
      const rows = yield* sql<BotTrackedWorkerRow>`
        SELECT * FROM bot_tracked_workers
        WHERE bot_id = ${input.botId} AND worker_thread_id = ${input.workerThreadId}
        LIMIT 1
      `;
      const row = rows[0];
      if (row === undefined) {
        return yield* new BotLoopNotFoundError({
          entityKind: "tracked worker",
          entityId: input.workerThreadId,
        });
      }
      return yield* decodeTrackedWorkerRow(row);
    },
    (effect, input) => effect.pipe(mapStorageErrors("trackWorkerThread", input.workerThreadId)),
  );

  const listTrackedWorkers: BotLoopService["Service"]["listTrackedWorkers"] = Effect.fn(
    "BotLoopService.listTrackedWorkers",
  )(
    function* (input: BotLoopListTrackedWorkersInput) {
      const activeOnly = input.activeOnly === true;
      const rows =
        input.botId === undefined
          ? activeOnly
            ? yield* sql<BotTrackedWorkerRow>`
                SELECT * FROM bot_tracked_workers
                WHERE state IN ('running', 'waiting_approval')
                ORDER BY created_at ASC, worker_thread_id ASC
              `
            : yield* sql<BotTrackedWorkerRow>`
                SELECT * FROM bot_tracked_workers
                ORDER BY created_at ASC, worker_thread_id ASC
              `
          : activeOnly
            ? yield* sql<BotTrackedWorkerRow>`
                SELECT * FROM bot_tracked_workers
                WHERE bot_id = ${input.botId} AND state IN ('running', 'waiting_approval')
                ORDER BY created_at ASC, worker_thread_id ASC
              `
            : yield* sql<BotTrackedWorkerRow>`
                SELECT * FROM bot_tracked_workers
                WHERE bot_id = ${input.botId}
                ORDER BY created_at ASC, worker_thread_id ASC
              `;
      return yield* Effect.forEach(rows, (row) => decodeTrackedWorkerRow(row));
    },
    mapStorageErrors("listTrackedWorkers", null),
  );

  const recordWorkerMilestone: BotLoopService["Service"]["recordWorkerMilestone"] = Effect.fn(
    "BotLoopService.recordWorkerMilestone",
  )(
    function* (input: BotLoopWorkerMilestoneInput) {
      const rows = yield* sql<BotTrackedWorkerRow>`
        SELECT * FROM bot_tracked_workers WHERE worker_thread_id = ${input.workerThreadId}
      `;
      const deliverable: Array<BotTrackedWorker> = [];
      for (const row of rows) {
        const shouldDeliverCallback =
          isCallbackState(input.state) &&
          (row.callback_delivered_at === null || row.state !== input.state);
        const callbackDeliveredAt = shouldDeliverCallback
          ? input.nowIso
          : row.callback_delivered_at;
        const summary = input.summary ?? null;
        yield* sql`
          UPDATE bot_tracked_workers
          SET state = ${input.state}, last_summary = ${summary},
              callback_delivered_at = ${callbackDeliveredAt}, updated_at = ${input.nowIso}
          WHERE bot_id = ${row.bot_id} AND worker_thread_id = ${row.worker_thread_id}
        `;
        if (shouldDeliverCallback) {
          deliverable.push(
            yield* decodeTrackedWorkerRow({
              ...row,
              state: input.state,
              last_summary: summary,
              callback_delivered_at: callbackDeliveredAt,
              updated_at: input.nowIso,
            }),
          );
        }
      }
      return deliverable;
    },
    (effect, input) => effect.pipe(mapStorageErrors("recordWorkerMilestone", input.workerThreadId)),
  );

  return BotLoopService.of({
    createTrigger,
    updateTrigger,
    deleteTrigger,
    listTriggers,
    claimDueTriggers,
    triggerWebhook,
    runNow,
    finishLoopRun,
    listLoopRuns,
    trackWorkerThread,
    listTrackedWorkers,
    recordWorkerMilestone,
  });
});

export const layer = Layer.effect(BotLoopService, make);
