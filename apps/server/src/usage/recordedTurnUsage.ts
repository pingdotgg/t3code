import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageModelFilter, UsageProviderKind, UsageSource } from "@t3tools/contracts/usage";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageScan,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { keepsUsageRecord, usagePeriodOf, usageTimestampFilter } from "./usageAggregation.ts";

/** How far this machine's clock may differ from the provider's. */
const CLOCK_MARGIN_MS = 5 * 60 * 1000;

type AccountHistory = NonNullable<ProviderUsageScan["accountHistory"]>;

/** `record.timestampMs` is when the turn started, where providers stamp its usage. */
interface RecordedTurn {
  readonly endedAtMs: number;
  readonly record: UsageRecord;
}

interface TurnRow {
  readonly threadId: string;
  readonly attemptId: string;
  readonly sessionId: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string;
  readonly model: string | null;
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
}

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** The tokens T3 Code recorded for finished turns of these instances, stopped turns included. */
const readRecordedTurns = Effect.fn("readRecordedTurns")(function* (input: {
  readonly driver: string;
  readonly provider: UsageProviderKind;
  readonly rateModel: ((model: string) => string) | undefined;
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly sinceMs: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const since = DateTime.formatIso(DateTime.makeUnsafe(Math.max(0, input.sinceMs)));
  const rows = yield* sql<TurnRow>`
    SELECT
      turn.thread_id AS "threadId",
      attempt.attempt_id AS "attemptId",
      COALESCE(
        json_extract(attempt.payload_json, '$.nativeThreadId'),
        json_extract(thread.payload_json, '$.nativeThreadRef.nativeId')
      ) AS "sessionId",
      turn.started_at AS "startedAt",
      turn.completed_at AS "completedAt",
      COALESCE(
        json_extract(turn.payload_json, '$.model'),
        json_extract(turn.payload_json, '$.turnTokenUsage.models[0]'),
        json_extract(run.payload_json, '$.modelSelection.model')
      ) AS "model",
      json_extract(turn.payload_json, '$.turnTokenUsage.inputTokens') AS "inputTokens",
      json_extract(turn.payload_json, '$.turnTokenUsage.cachedInputTokens') AS "cachedInputTokens",
      json_extract(turn.payload_json, '$.turnTokenUsage.cacheCreationTokens')
        AS "cacheCreationTokens",
      json_extract(turn.payload_json, '$.turnTokenUsage.outputTokens') AS "outputTokens",
      json_extract(turn.payload_json, '$.turnTokenUsage.reasoningTokens') AS "reasoningTokens"
    FROM orchestration_v2_projection_provider_threads AS thread
    JOIN orchestration_v2_projection_provider_turns AS turn
      ON turn.provider_thread_id = thread.provider_thread_id
    JOIN orchestration_v2_projection_run_attempts AS attempt
      ON attempt.attempt_id = turn.run_attempt_id
      AND attempt.provider_instance_id = thread.provider_instance_id
    LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
    WHERE ${sql.in("thread.provider_instance_id", input.instanceIds)}
      AND thread.driver = ${input.driver}
      AND turn.completed_at >= ${since}
      AND json_extract(turn.payload_json, '$.turnTokenUsage') IS NOT NULL
  `.pipe(readOnly);

  // Deleting a thread removes its runs but keeps the event each attempt started with.
  const unnamed = rows.filter((row) => row.model === null);
  const startedModels = new Map<string, string>();
  if (unnamed.length > 0) {
    const started = yield* sql<{ readonly attemptId: string; readonly model: string | null }>`
      SELECT
        json_extract(event.payload_json, '$.activeAttemptId') AS "attemptId",
        json_extract(event.payload_json, '$.modelSelection.model') AS "model"
      FROM json_each(${encodeIds([...new Set(unnamed.map((row) => row.threadId))])}) AS thread
      CROSS JOIN orchestration_events AS event INDEXED BY orchestration_events_v2_run_updated_idx
      WHERE event.aggregate_kind = 'thread'
        AND event.stream_id = thread.value
        AND event.application_event_version = 2
        AND event.event_type = 'run.updated'
        AND json_extract(event.payload_json, '$.status') = 'running'
        AND json_extract(event.payload_json, '$.activeAttemptId') IN (
          SELECT value FROM json_each(${encodeIds(unnamed.map((row) => row.attemptId))})
        )
      ORDER BY event.sequence
    `.pipe(readOnly);
    for (const { attemptId, model } of started) {
      if (model !== null && !startedModels.has(attemptId)) startedModels.set(attemptId, model);
    }
  }

  return rows.flatMap((row): RecordedTurn[] => {
    const endedAtMs = parseTimestampMs(row.completedAt);
    const inputTokens = tokenCount(row.inputTokens);
    const cachedInputTokens = Math.min(inputTokens, tokenCount(row.cachedInputTokens));
    const cacheCreationTokens = Math.min(
      inputTokens - cachedInputTokens,
      tokenCount(row.cacheCreationTokens),
    );
    const outputTokens = tokenCount(row.outputTokens);
    const totals = {
      uncachedInputTokens: inputTokens - cachedInputTokens - cacheCreationTokens,
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens: Math.min(outputTokens, tokenCount(row.reasoningTokens)),
    };
    if (endedAtMs === null || totalTokens(totals) === 0) return [];
    const named = row.model ?? startedModels.get(row.attemptId);
    const model = (typeof named === "string" && named.trim()) || "unknown";
    return [
      {
        endedAtMs,
        record: {
          provider: input.provider,
          timestampMs: Math.min(parseTimestampMs(row.startedAt) ?? endedAtMs, endedAtMs),
          model,
          ...(input.rateModel === undefined ? {} : { rateModel: input.rateModel(model) }),
          sessionId: typeof row.sessionId === "string" ? row.sessionId : "",
          totals,
          reportedCostUsd: null,
          speed: "standard",
          requestSizeUnknown: true,
          dedupeKey: null,
        },
      },
    ];
  });
});

/** Whether an ascending list holds a time in [fromMs, toMs]. */
function hasTimeBetween(times: readonly number[] | undefined, fromMs: number, toMs: number) {
  if (times === undefined) return false;
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (times[middle]! < fromMs) low = middle + 1;
    else high = middle;
  }
  return low < times.length && times[low]! <= toMs;
}

/** How far `timeMs` lies outside the turn; 0 inside it. */
const distanceMs = ({ record, endedAtMs }: RecordedTurn, timeMs: number) =>
  Math.max(0, record.timestampMs - timeMs, timeMs - endedAtMs);

/** The turn around `timeMs`, else the closest one. Turns of a session follow one another. */
function nearestTurn(turns: readonly RecordedTurn[], timeMs: number) {
  let low = 0;
  let high = turns.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (turns[middle]!.record.timestampMs <= timeMs) low = middle + 1;
    else high = middle;
  }
  const before = turns[low - 1];
  const after = turns[low];
  if (before === undefined || after === undefined) return before ?? after;
  return distanceMs(before, timeMs) <= distanceMs(after, timeMs) ? before : after;
}

const totalsKey = ({ totals }: UsageRecord) =>
  `${totalTokens(totals) - totals.outputTokens}:${totals.outputTokens}`;

/**
 * Turns that events of their own session report. Each event reports one turn: the turn with its
 * exact token totals, else the turn it falls in, else the closest. Exact matches, which most
 * events are, also reveal how far the clocks differ, so the rest land in the right turn.
 */
function reportedTurns(events: readonly UsageRecord[], turns: readonly RecordedTurn[]) {
  const sessions = new Map<string, { turns: RecordedTurn[]; events: UsageRecord[] }>();
  for (const turn of turns) {
    const { sessionId } = turn.record;
    if (sessionId === "") continue;
    const session = sessions.get(sessionId);
    if (session === undefined) sessions.set(sessionId, { turns: [turn], events: [] });
    else session.turns.push(turn);
  }
  for (const event of events) sessions.get(event.sessionId)?.events.push(event);

  const reported = new Set<RecordedTurn>();
  const unmatched: Array<{ turns: RecordedTurn[]; event: UsageRecord }> = [];
  let minShift = -CLOCK_MARGIN_MS;
  let maxShift = CLOCK_MARGIN_MS;
  for (const session of sessions.values()) {
    if (session.events.length === 0) continue;
    session.turns.sort((a, b) => a.record.timestampMs - b.record.timestampMs);
    session.events.sort((a, b) => a.timestampMs - b.timestampMs);
    const byTotals = Map.groupBy(session.turns, (turn) => totalsKey(turn.record));
    for (const event of session.events) {
      let match: RecordedTurn | undefined;
      for (const turn of byTotals.get(totalsKey(event)) ?? []) {
        const distance = distanceMs(turn, event.timestampMs);
        if (
          !reported.has(turn) &&
          distance <= CLOCK_MARGIN_MS &&
          (match === undefined || distance < distanceMs(match, event.timestampMs))
        ) {
          match = turn;
        }
      }
      if (match === undefined) {
        unmatched.push({ turns: session.turns, event });
        continue;
      }
      reported.add(match);
      const low = Math.max(minShift, match.record.timestampMs - event.timestampMs);
      const high = Math.min(maxShift, match.endedAtMs - event.timestampMs);
      if (low <= high) {
        minShift = low;
        maxShift = high;
      }
    }
  }
  const shift = Math.min(Math.max(0, minShift), maxShift);
  for (const { turns: candidates, event } of unmatched) {
    const timeMs = event.timestampMs + shift;
    const turn = nearestTurn(candidates, timeMs);
    if (turn !== undefined && distanceMs(turn, timeMs) <= CLOCK_MARGIN_MS) reported.add(turn);
  }
  return reported;
}

/**
 * Turns the account's history has no event for. Each turn is checked on its own, because a
 * history can stop and still list the odd later event. An instance can switch accounts, so
 * events of the same session in other accounts count too. Events naming no session cover any
 * turn of this account running then.
 */
function unreportedTurns(
  history: AccountHistory,
  events: readonly UsageRecord[],
  otherEvents: readonly UsageRecord[],
  turns: readonly RecordedTurn[],
) {
  const reported = reportedTurns(
    otherEvents.length === 0 ? events : [...events, ...otherEvents],
    turns,
  );
  const unnamed = events
    .flatMap(({ sessionId, timestampMs }) => (sessionId === "" ? [timestampMs] : []))
    .sort((a, b) => a - b);
  return turns.filter((turn) => {
    const { timestampMs } = turn.record;
    // Outside the fetched range the history is unknown, not empty.
    if (timestampMs < history.sinceMs || turn.endedAtMs > history.untilMs) return false;
    return (
      !reported.has(turn) &&
      !hasTimeBetween(unnamed, timestampMs - CLOCK_MARGIN_MS, turn.endedAtMs + CLOCK_MARGIN_MS)
    );
  });
}

/**
 * The turns T3 Code recorded that an account's history leaves out, with what merged environments
 * need to count each once. The turns get a source of their own, because merging keeps one copy
 * of an account's history but every machine's turns.
 */
export const fillAccountGaps = Effect.fn("fillAccountGaps")(function* (input: {
  readonly driver: string;
  readonly provider: UsageProviderKind;
  readonly rateModel: ((model: string) => string) | undefined;
  readonly account: string;
  readonly history: AccountHistory;
  readonly events: readonly UsageRecord[];
  /** Events of the provider's other accounts on this server. */
  readonly otherEvents: readonly UsageRecord[];
  readonly sinceMs: number;
  readonly window: Parameters<typeof usagePeriodOf>[0];
  readonly modelFilter: UsageModelFilter | undefined;
}) {
  const inWindow = usageTimestampFilter(input.window);
  const periodOf = usagePeriodOf(input.window);
  const accountEvents: Record<string, number> = {};
  const reportedSessions = new Set<string>();
  for (const event of input.events) {
    if (!inWindow(event.timestampMs)) continue;
    const period = periodOf(event.timestampMs);
    accountEvents[period] = (accountEvents[period] ?? 0) + 1;
    if (keepsUsageRecord(input.modelFilter, event)) reportedSessions.add(event.sessionId);
  }
  const turns = yield* readRecordedTurns({
    ...input,
    sinceMs: Math.max(input.sinceMs, input.history.sinceMs),
    instanceIds: input.history.instanceIds,
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read recorded turn usage", cause).pipe(Effect.as(null)),
    ),
  );
  const missing =
    turns === null
      ? []
      : unreportedTurns(input.history, input.events, input.otherEvents, turns).filter(
          ({ record }) => inWindow(record.timestampMs),
        );
  const spans: Record<string, readonly [string, string]> = {};
  for (const { endedAtMs, record } of missing) {
    const period = periodOf(record.timestampMs);
    const [from, to] = spans[period] ?? [period, period];
    const first = periodOf(record.timestampMs - CLOCK_MARGIN_MS);
    const last = periodOf(endedAtMs + CLOCK_MARGIN_MS);
    if (first < from || last > to)
      spans[period] = [first < from ? first : from, last > to ? last : to];
  }
  // Clients add up sources' sessions, so a session the account history has is counted there.
  const sessionPeriods = new Map<string, Set<string>>();
  for (const { record } of missing) {
    if (record.sessionId === "" || reportedSessions.has(record.sessionId)) continue;
    if (!keepsUsageRecord(input.modelFilter, record)) continue;
    const periods = sessionPeriods.get(record.sessionId) ?? new Set<string>();
    sessionPeriods.set(record.sessionId, periods.add(periodOf(record.timestampMs)));
  }
  const groups = new Map<string, { count: number; periods: string[] }>();
  for (const periods of sessionPeriods.values()) {
    const sorted = [...periods].sort();
    const key = sorted.join(" ");
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { count: 1, periods: sorted });
    else group.count += 1;
  }
  const accountFill: NonNullable<UsageSource["accountFill"]> = {
    account: input.account,
    ...(Object.keys(spans).length === 0 ? {} : { spans }),
    sessions: [...groups.values()],
  };
  return {
    accountEvents,
    accountFill,
    distinctSessions: sessionPeriods.size,
    // Null when the recorded turns could not be read.
    records: turns === null ? null : missing.map(({ record }) => record),
  };
});
