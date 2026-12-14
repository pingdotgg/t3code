import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import betaCommits from "./betaCommits.json" with { type: "json" };
import { UsageReadError, type WrappedSummary } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/sql/SqlClient";

// Sorted Unix timestamps from git log --first-parent --format=%ct v0.1.0.
function commitsBeforeBeta(at: number) {
  const start = at / 1000;
  return betaCommits.reduce((count, second) => count + Number(second > start), 0);
}

const isReadError = Schema.is(UsageReadError);
type Prompt = {
  thread: string;
  at: string;
  source: string;
  model: string | null;
};

export const readWrapped = Effect.fn("UsageService.readWrapped")(
  function* (sql: SqlClient, timeZone: string) {
    const format = yield* Effect.try({
      try: () =>
        new Intl.DateTimeFormat("sv-SE", {
          timeZone,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          hourCycle: "h23",
        }),
      catch: () => new UsageReadError({ reason: "invalidWindow", detail: "Invalid time zone." }),
    });

    // An imported handoff replays messages as server history. Count originals at
    // the source. Read V1 directly because transcript migration can be lazy.
    const [first] = yield* sql<{ at: string | null }>`
    SELECT min(created_at) AS at FROM orchestration_v2_projection_threads t
    WHERE t.deleted_at IS NULL AND (
      (json_extract(t.payload_json,'$.createdBy') = 'user'
       AND json_extract(t.payload_json,'$.lineage.parentThreadId') IS NULL)
      OR EXISTS (SELECT 1 FROM orchestration_v2_legacy_imports l WHERE l.thread_id=t.thread_id)
    )
  `;
    const rows = yield* sql<Prompt>`
    SELECT m.thread_id AS thread, m.created_at AS at,
      json_extract(m.payload_json,'$.creationSource') AS source,
      json_extract(r.payload_json,'$.modelSelection.model') AS model
    FROM orchestration_v2_projection_messages m
    JOIN orchestration_v2_projection_threads t ON t.thread_id=m.thread_id
    LEFT JOIN orchestration_v2_projection_runs r ON r.run_id=m.run_id
    WHERE m.role='user' AND t.deleted_at IS NULL
      AND m.message_id NOT GLOB 'async-answer:*'
      AND m.created_at >= '2025-12-31' AND m.created_at < '2027-01-02'
      AND json_extract(m.payload_json,'$.createdBy')='user'
      AND json_extract(m.payload_json,'$.creationSource') IN ('web','mobile')
      AND json_extract(m.payload_json,'$.notification') IS NULL
    UNION ALL
    SELECT m.thread_id, m.created_at, 'legacy', NULL
    FROM projection_thread_messages m
    JOIN orchestration_v2_legacy_imports l ON l.thread_id=m.thread_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id=m.thread_id
    WHERE m.role='user' AND t.deleted_at IS NULL
      AND m.created_at >= '2025-12-31' AND m.created_at < '2027-01-02'
  `;
    const days: Record<string, number> = {};
    const hours = Array<number>(24).fill(0);
    const models = new Map<string, number>();
    const threads = new Set<string>();
    let mobile = 0,
      unknownSurface = 0;
    for (const row of rows) {
      const stamp = DateTime.make(row.at);
      if (Option.isNone(stamp)) continue;
      const local = format.format(DateTime.toEpochMillis(stamp.value));
      if (!local.startsWith("2026-")) continue;
      const day = local.slice(0, 10);
      const hour = Number(local.slice(-2));
      hours[hour] = (hours[hour] ?? 0) + 1;
      days[day] = (days[day] ?? 0) + 1;
      threads.add(row.thread);
      if (row.source === "mobile") mobile++;
      if (row.source === "legacy") unknownSurface++;
      if (
        typeof row.model === "string" &&
        row.model.length <= 128 &&
        row.model.trim() &&
        (models.size < 128 || models.has(row.model))
      )
        models.set(row.model, (models.get(row.model) ?? 0) + 1);
    }
    const date = first?.at ? DateTime.make(first.at) : Option.none();
    const firstMs = Option.isSome(date) ? DateTime.toEpochMillis(date.value) : null;
    const eligible = firstMs !== null && format.format(firstMs).slice(0, 4) <= "2026";
    return {
      firstThread: eligible ? (first?.at ?? null) : null,
      commitsBeforeBeta: eligible ? commitsBeforeBeta(firstMs) : 0,
      threads: threads.size,
      mobile,
      unknownSurface,
      days,
      hours,
      models: Array.from(models, ([model, count]) => ({ model, count })),
    } satisfies WrappedSummary;
  },
  Effect.mapError((error) =>
    isReadError(error)
      ? error
      : new UsageReadError({
          reason: "scanFailed",
          detail: "Could not read prompt history.",
          cause: error,
        }),
  ),
);
