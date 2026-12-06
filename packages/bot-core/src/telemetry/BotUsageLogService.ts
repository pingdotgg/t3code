// @effect-diagnostics globalJsonInEffect:off -- usage payload scrubbing is best-effort metadata serialization; serializeUsagePayload is total and never throws.
import {
  type BotId,
  type BotSessionId,
  type BotUsageCategory,
  type BotUsageEvent,
  type BotUsageEventId,
  type BotUsageListInput,
  type BotUsageListResult,
  type BotUsageOutcome,
  type BotUsageRecordInput,
  type BotUsageRecordItem,
  type BotUsageRecordResult,
  type BotUsageSummary,
  type BotUsageSummaryInput,
  type BotUsageSurface,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { ensureBotUsageLogSchema } from "./schema.ts";

export class BotUsageLogError extends Schema.TaggedError<BotUsageLogError>()("BotUsageLogError", {
  operation: Schema.String,
  cause: Schema.Unknown,
}) {
  override get message(): string {
    return `Bot usage logging failed during ${this.operation}.`;
  }
}

/** Supplies the NDJSON mirror path; absent config keeps SQLite-only persistence. */
export class BotUsageLogConfig extends Context.Service<
  BotUsageLogConfig,
  {
    readonly jsonlPath?: string | undefined;
  }
>()("@t3tools/bot-core/telemetry/BotUsageLogService/BotUsageLogConfig") {}

export const layerConfig = (input: { readonly jsonlPath?: string | undefined }) =>
  Layer.succeed(BotUsageLogConfig, input);

export const DEFAULT_PRUNE_MAX_AGE_DAYS = 90;
export const DEFAULT_PRUNE_MAX_ROWS = 100_000;

const SECRET_KEY_PATTERN =
  /(token|secret|password|authorization|cookie|verifier|webhookkey|apikey|credential)/i;
const MAX_VALUE_CHARS = 512;
const MAX_ARRAY_ITEMS = 32;
const MAX_DEPTH = 8;
const MAX_PAYLOAD_BYTES = 4 * 1024;
const REDACTED = "[redacted]";
const TRUNCATED = "[truncated]";

const utf8Length = (() => {
  const encoder = new TextEncoder();
  return (text: string) => encoder.encode(text).length;
})();

/** Cyclic structures or BigInt values must never drop a telemetry batch, so serialize defensively. */
const stringifySafe = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? "{}";
  } catch {
    return "{}";
  }
};

/**
 * Recursive metadata scrubber: any key that looks credential-shaped collapses to `[redacted]`,
 * long strings truncate, and deep or wide structures collapse. Payloads carry product metadata
 * only — never prompts, message bodies, or raw tool arguments.
 */
export const scrubUsagePayload = (payload: Record<string, unknown>): Record<string, unknown> => {
  const scrubValue = (key: string, value: unknown, depth: number): unknown => {
    if (SECRET_KEY_PATTERN.test(key)) return REDACTED;
    if (typeof value === "string") {
      return value.length > MAX_VALUE_CHARS ? `${value.slice(0, MAX_VALUE_CHARS)}…` : value;
    }
    if (Array.isArray(value)) {
      if (depth >= MAX_DEPTH) return TRUNCATED;
      const items = value
        .slice(0, MAX_ARRAY_ITEMS)
        .map((entry) => scrubValue("", entry, depth + 1));
      return value.length > MAX_ARRAY_ITEMS
        ? [...items, `+${value.length - MAX_ARRAY_ITEMS} more`]
        : items;
    }
    if (typeof value === "object" && value !== null) {
      if (depth >= MAX_DEPTH) return TRUNCATED;
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([entryKey, entry]) => [
          entryKey,
          scrubValue(entryKey, entry, depth + 1),
        ]),
      );
    }
    return value;
  };
  return Object.fromEntries(
    Object.entries(payload).map(([key, value]) => [key, scrubValue(key, value, 0)]),
  );
};

/** Serialized payloads cap at 4 KiB; oversized payloads shed trailing entries until they fit. */
export const serializeUsagePayload = (payload: Record<string, unknown>): string => {
  const scrubbed = scrubUsagePayload(payload);
  const full = stringifySafe(scrubbed);
  if (utf8Length(full) <= MAX_PAYLOAD_BYTES) return full;
  const keys = Object.keys(scrubbed);
  for (let kept = keys.length - 1; kept > 0; kept--) {
    const partial: Record<string, unknown> = { truncated: true };
    for (let index = 0; index < kept; index++) {
      partial[keys[index]!] = scrubbed[keys[index]!];
    }
    const serialized = stringifySafe(partial);
    if (utf8Length(serialized) <= MAX_PAYLOAD_BYTES) return serialized;
  }
  return '{"truncated":true}';
};

interface UsageEventRow {
  readonly id: string;
  readonly occurred_at: string;
  readonly surface: BotUsageSurface;
  readonly category: BotUsageCategory;
  readonly event_type: string;
  readonly bot_id: string | null;
  readonly session_id: string | null;
  readonly thread_id: string | null;
  readonly duration_ms: number | null;
  readonly outcome: BotUsageOutcome | null;
  readonly payload_json: string;
}

const rowToEvent = (row: UsageEventRow): BotUsageEvent => ({
  id: row.id as BotUsageEventId,
  occurredAt: row.occurred_at,
  surface: row.surface,
  category: row.category,
  eventType: row.event_type as BotUsageEvent["eventType"],
  botId: row.bot_id as BotId | null,
  sessionId: row.session_id as BotSessionId | null,
  threadId: row.thread_id as ThreadId | null,
  durationMs: row.duration_ms,
  outcome: row.outcome,
  payloadJson: row.payload_json,
});

const isoFromMillis = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const currentIso = Effect.map(Clock.currentTimeMillis, isoFromMillis);

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;

const clampLimit = (limit: number | undefined) =>
  Math.min(Math.max(limit ?? DEFAULT_LIST_LIMIT, 1), MAX_LIST_LIMIT);

const NONE_BUCKET = "(none)";

interface CountRow {
  readonly key: string;
  readonly count: number;
}

export class BotUsageLogService extends Context.Service<
  BotUsageLogService,
  {
    readonly recordBatch: (
      input: BotUsageRecordInput,
    ) => Effect.Effect<BotUsageRecordResult, BotUsageLogError>;
    readonly recordEvent: (event: BotUsageRecordItem) => Effect.Effect<void, BotUsageLogError>;
    /** Telemetry never breaks product flows: errors are logged, never thrown. */
    readonly recordBestEffort: (event: BotUsageRecordItem) => Effect.Effect<void>;
    readonly listEvents: (
      input: BotUsageListInput,
    ) => Effect.Effect<BotUsageListResult, BotUsageLogError>;
    readonly summarize: (
      input: BotUsageSummaryInput,
    ) => Effect.Effect<BotUsageSummary, BotUsageLogError>;
    readonly pruneOldEvents: (input?: {
      readonly maxAgeDays?: number | undefined;
      readonly maxRows?: number | undefined;
    }) => Effect.Effect<{ readonly pruned: number }, BotUsageLogError>;
    readonly jsonlPath: string | null;
  }
>()("@t3tools/bot-core/telemetry/BotUsageLogService") {}

const make = Effect.gen(function* () {
  yield* ensureBotUsageLogSchema();
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configOption = yield* Effect.serviceOption(BotUsageLogConfig);
  const jsonlPath =
    Option.isSome(configOption) && configOption.value.jsonlPath !== undefined
      ? path.resolve(configOption.value.jsonlPath)
      : null;

  const storageError = (operation: string) => (cause: unknown) =>
    new BotUsageLogError({ operation, cause });

  // The NDJSON mirror exists for external analysis scripts (Python, DuckDB, agents) so they never
  // open the live state database. Disk hiccups here must never break app RPCs.
  const appendJsonl = Effect.fnUntraced(function* (lines: string) {
    if (jsonlPath === null) return;
    yield* fileSystem.makeDirectory(path.dirname(jsonlPath), { recursive: true });
    yield* fileSystem.writeFileString(jsonlPath, lines, { flag: "a", mode: 0o600 });
    yield* fileSystem.chmod(jsonlPath, 0o600).pipe(Effect.ignore);
  });

  const recordBatch: BotUsageLogService["Service"]["recordBatch"] = Effect.fn(
    "BotUsageLogService.recordBatch",
  )(function* (input) {
    const now = yield* currentIso;
    const rows: Array<UsageEventRow> = [];
    const lines: Array<string> = [];
    for (const item of input.events) {
      const occurredAt = item.occurredAt ?? now;
      const payloadJson = serializeUsagePayload(item.payload ?? {});
      const id = yield* random.uuidV4();
      rows.push({
        id,
        occurred_at: occurredAt,
        surface: item.surface,
        category: item.category,
        event_type: item.eventType,
        bot_id: item.botId ?? null,
        session_id: item.sessionId ?? null,
        thread_id: item.threadId ?? null,
        duration_ms: item.durationMs ?? null,
        outcome: item.outcome ?? null,
        payload_json: payloadJson,
      });
      lines.push(
        stringifySafe({
          id,
          occurredAt,
          surface: item.surface,
          category: item.category,
          eventType: item.eventType,
          botId: item.botId ?? null,
          sessionId: item.sessionId ?? null,
          threadId: item.threadId ?? null,
          durationMs: item.durationMs ?? null,
          outcome: item.outcome ?? null,
          payload: JSON.parse(payloadJson),
        }),
      );
    }
    yield* sql
      .withTransaction(
        Effect.forEach(
          rows,
          (row) =>
            sql`
            INSERT INTO bot_usage_events (
              id, occurred_at, surface, category, event_type, bot_id, session_id, thread_id,
              duration_ms, outcome, payload_json
            ) VALUES (
              ${row.id}, ${row.occurred_at}, ${row.surface}, ${row.category}, ${row.event_type},
              ${row.bot_id}, ${row.session_id}, ${row.thread_id}, ${row.duration_ms},
              ${row.outcome}, ${row.payload_json}
            )
          `,
          { discard: true },
        ),
      )
      .pipe(Effect.mapError(storageError("recordBatch")));
    yield* appendJsonl(lines.length === 0 ? "" : `${lines.join("\n")}\n`).pipe(
      Effect.ignoreCause({ log: true }),
    );
    return { recorded: rows.length as BotUsageRecordResult["recorded"] };
  });

  const recordEvent: BotUsageLogService["Service"]["recordEvent"] = Effect.fn(
    "BotUsageLogService.recordEvent",
  )((event) => recordBatch({ events: [event] }).pipe(Effect.asVoid));

  const recordBestEffort: BotUsageLogService["Service"]["recordBestEffort"] = (event) =>
    recordEvent(event).pipe(Effect.ignoreCause({ log: true }));

  const listEvents: BotUsageLogService["Service"]["listEvents"] = Effect.fn(
    "BotUsageLogService.listEvents",
  )(
    function* (input) {
      const clauses = [sql`1=1`];
      if (input.botId !== undefined) clauses.push(sql`bot_id = ${input.botId}`);
      if (input.category !== undefined) clauses.push(sql`category = ${input.category}`);
      if (input.eventType !== undefined) clauses.push(sql`event_type = ${input.eventType}`);
      if (input.surface !== undefined) clauses.push(sql`surface = ${input.surface}`);
      if (input.sinceIso !== undefined) clauses.push(sql`occurred_at >= ${input.sinceIso}`);
      const rows = yield* sql<UsageEventRow>`
        SELECT * FROM bot_usage_events
        WHERE ${sql.and(clauses)}
        ORDER BY occurred_at DESC, id DESC
        LIMIT ${clampLimit(input.limit)}
      `;
      return { events: rows.map(rowToEvent) };
    },
    Effect.mapError(storageError("listEvents")),
  );

  const summarize: BotUsageLogService["Service"]["summarize"] = Effect.fn(
    "BotUsageLogService.summarize",
  )(
    function* (input) {
      const clauses = [sql`1=1`];
      if (input.botId !== undefined) clauses.push(sql`bot_id = ${input.botId}`);
      if (input.sinceIso !== undefined) clauses.push(sql`occurred_at >= ${input.sinceIso}`);
      const where = sql`${sql.and(clauses)}`;
      const countRows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM bot_usage_events WHERE ${where}
      `;
      const bySurfaceRows = yield* sql<CountRow>`
        SELECT surface AS key, COUNT(*) AS count FROM bot_usage_events
        WHERE ${where} GROUP BY surface ORDER BY count DESC, key ASC
      `;
      const byCategoryRows = yield* sql<CountRow>`
        SELECT category AS key, COUNT(*) AS count FROM bot_usage_events
        WHERE ${where} GROUP BY category ORDER BY count DESC, key ASC
      `;
      const byEventTypeRows = yield* sql<CountRow>`
        SELECT event_type AS key, COUNT(*) AS count FROM bot_usage_events
        WHERE ${where} GROUP BY event_type ORDER BY count DESC, key ASC
      `;
      const byBotRows = yield* sql<CountRow>`
        SELECT COALESCE(bot_id, ${NONE_BUCKET}) AS key, COUNT(*) AS count FROM bot_usage_events
        WHERE ${where} GROUP BY bot_id ORDER BY count DESC, key ASC
      `;
      const byOutcomeRows = yield* sql<CountRow>`
        SELECT outcome AS key, COUNT(*) AS count FROM bot_usage_events
        WHERE ${where} AND outcome IS NOT NULL GROUP BY outcome ORDER BY count DESC, key ASC
      `;
      const avgRows = yield* sql<{ readonly avg: number | null }>`
        SELECT AVG(duration_ms) AS avg FROM bot_usage_events
        WHERE ${where} AND duration_ms IS NOT NULL
      `;
      const toEntries = (rows: ReadonlyArray<CountRow>) =>
        rows.map((row) => ({ key: row.key, count: row.count }));
      const avg = avgRows[0]?.avg ?? null;
      return {
        sinceIso: input.sinceIso ?? null,
        totalEvents: countRows[0]?.count ?? 0,
        bySurface: toEntries(bySurfaceRows),
        byCategory: toEntries(byCategoryRows),
        byEventType: toEntries(byEventTypeRows),
        byBot: toEntries(byBotRows),
        byOutcome: toEntries(byOutcomeRows),
        avgDurationMs: avg === null ? null : Math.round(avg),
        jsonlPath,
      } satisfies BotUsageSummary;
    },
    Effect.mapError(storageError("summarize")),
  );

  const pruneOldEvents: BotUsageLogService["Service"]["pruneOldEvents"] = Effect.fn(
    "BotUsageLogService.pruneOldEvents",
  )(
    function* (input) {
      const maxAgeDays = input?.maxAgeDays ?? DEFAULT_PRUNE_MAX_AGE_DAYS;
      const maxRows = input?.maxRows ?? DEFAULT_PRUNE_MAX_ROWS;
      const nowMillis = yield* Clock.currentTimeMillis;
      const cutoffIso = isoFromMillis(nowMillis - maxAgeDays * 86_400_000);
      const agedOut = yield* sql<{ readonly id: string }>`
        DELETE FROM bot_usage_events WHERE occurred_at < ${cutoffIso} RETURNING id
      `;
      const countRows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM bot_usage_events
      `;
      const excess = Math.max(0, (countRows[0]?.count ?? 0) - maxRows);
      if (excess > 0) {
        yield* sql`
          DELETE FROM bot_usage_events WHERE id IN (
            SELECT id FROM bot_usage_events ORDER BY occurred_at ASC, id ASC LIMIT ${excess}
          )
        `;
      }
      return { pruned: agedOut.length + excess };
    },
    Effect.mapError(storageError("pruneOldEvents")),
  );

  return BotUsageLogService.of({
    recordBatch,
    recordEvent,
    recordBestEffort,
    listEvents,
    summarize,
    pruneOldEvents,
    jsonlPath,
  });
});

export const layer: Layer.Layer<
  BotUsageLogService,
  SqlError.SqlError,
  SqlClient.SqlClient | SecureRandom.SecureRandom | FileSystem.FileSystem | Path.Path
> = Layer.effect(BotUsageLogService, make);
