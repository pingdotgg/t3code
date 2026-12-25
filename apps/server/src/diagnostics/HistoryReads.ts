import type { ThreadId, TurnItemId } from "@t2code/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t2code/contracts/orchestrationV2";
import { makeAsyncRotatingFileSink } from "@t2code/shared/logging";
import * as NodeSqliteClient from "@t2code/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";

type Route =
  | "snapshot"
  | "window"
  | "history"
  | "work"
  | "detail"
  | "command"
  | "export"
  | "agentMessages"
  | "agentActivity"
  | "taskResultLookup"
  | "guestWindow"
  | "guestHistory"
  | "guestDetail"
  | "handoff";

type Observe = (
  ...args:
    | ["open", ThreadId]
    | [
        route: Route,
        rows: ReadonlyArray<
          | OrchestrationV2ProjectedTurnItem
          | OrchestrationV2TurnItem
          | { readonly skipped: true }
          | { readonly unread: true }
        >,
        selected?: ReadonlyArray<{ readonly itemId: TurnItemId }>,
      ]
) => void;

export class HistoryReads extends Context.Reference<Observe | null>(
  "@t2code/cli/diagnostics/HistoryReads",
  {
    defaultValue: () => null,
  },
) {}

const age = (ms: number) => {
  const days = ms / 86_400_000;
  if (!Number.isFinite(days) || days < 0) return "unknown";
  if (days < 1) return "<1d";
  if (days < 3) return "1-3d";
  if (days < 7) return "3-7d";
  if (days < 14) return "7-14d";
  if (days < 30) return "14-30d";
  return "30d+";
};

function category(item: OrchestrationV2TurnItem) {
  switch (item.type) {
    case "command_execution":
    case "dynamic_tool":
    case "file_change":
    case "file_search":
    case "web_search":
    case "subagent":
    case "reasoning":
    case "user_message":
    case "assistant_message":
      return item.type;
    default:
      return "other";
  }
}

interface Count {
  readonly route: Route | "open";
  readonly kind: ReturnType<typeof category> | "thread";
  readonly itemAge: string | null;
  rows: number;
  outputs?: number;
}

const batch = () => ({
  requests: new Map<Count["route"], number>(),
  counts: new Map<string, { threadId: ThreadId; firstRead: number; count: Count }>(),
  droppedRows: 0,
});

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const flag = Config.String("T2CODE_DEBUG_HISTORY_READS").pipe(Config.withDefault(""));

const make = Effect.gen(function* () {
  if ((yield* flag.parse(ConfigProvider.fromEnv())) !== "1") return null;
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const clock = yield* Clock.Clock;
  const sql = yield* SqlClient.SqlClient;
  const sink = yield* makeAsyncRotatingFileSink({
    filePath: path.join(config.stateDir, "debug", "history-reads.ndjson"),
    maxBytes: 4 * 1024 * 1024,
    maxFiles: 3,
  });
  let pending = batch();
  let since = clock.currentTimeMillisUnsafe();
  let lostIntervals = 0;

  // Only keep counters and source keys. Never queue a result, even for a large export.
  function record(
    threadId: ThreadId,
    now: number,
    route: Count["route"],
    kind: Count["kind"],
    itemAge: string | null,
    output?: boolean,
  ) {
    const key = `${route}/${kind}/${itemAge}/${threadId}`;
    let entry = pending.counts.get(key);
    if (!entry) {
      if (pending.counts.size >= 4096) {
        pending.droppedRows++;
        return;
      }
      entry = { threadId, firstRead: now, count: { route, kind, itemAge, rows: 0 } };
      pending.counts.set(key, entry);
    }
    entry.count.rows++;
    if (output !== undefined) entry.count.outputs = (entry.count.outputs ?? 0) + Number(output);
  }

  const observe: Observe = (...args) => {
    const [route, rows, selected] = args;
    pending.requests.set(route, (pending.requests.get(route) ?? 0) + 1);
    const now = clock.currentTimeMillisUnsafe();
    if (route === "open") return record(rows, now, route, "thread", null);
    const ids = selected && new Set(selected.map((message) => message.itemId));
    const hasBody =
      route === "detail" || route === "guestDetail" || route === "command" || route === "export";
    for (const row of rows) {
      if ("skipped" in row || "unread" in row) continue;
      const item = "item" in row ? row.item : row;
      if (ids && !ids.has(item.id)) continue;
      const threadId = "item" in row ? row.sourceThreadId : item.threadId;
      const itemAge = age(now - DateTime.toEpochMillis(item.updatedAt));
      const output =
        hasBody && (item.type === "command_execution" || item.type === "dynamic_tool")
          ? item.output != null && item.output !== ""
          : undefined;
      record(threadId, now, route, category(item), itemAge, output);
    }
  };

  const lookup = Effect.fn("HistoryReads.lookup")(function* (ids: ReadonlySet<ThreadId>) {
    if (ids.size === 0) return [];
    return yield* sql<{
      thread_id: ThreadId;
      source: "subagent" | "fork" | "root" | "unknown";
      updated_at: string;
    }>`
      SELECT t.thread_id, t.updated_at,
        CASE
          WHEN json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
            OR json_type(t.payload_json, '$.delegatedFrom') = 'object' THEN 'subagent'
          WHEN json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'fork' THEN 'fork'
          WHEN json_type(t.payload_json, '$.lineage.relationshipToParent') = 'null' THEN 'root'
          ELSE 'unknown'
        END AS source
      FROM json_each(${yield* encode([...ids])}) AS wanted
      CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = wanted.value
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(() => []),
    );
  });

  const flush = Effect.gen(function* () {
    const from = since;
    since = clock.currentTimeMillisUnsafe();
    const interval = pending;
    pending = batch();
    const ids = new Set(Array.from(interval.counts.values(), (entry) => entry.threadId));
    // Resolve lineage once off the request path, including the actual owner of inherited rows.
    const threads = yield* lookup(ids);
    const byId = new Map(threads.map((thread) => [thread.thread_id, thread]));
    const groups = new Map<string, Count & { source: string; threadIdle: string }>();
    for (const { threadId, firstRead, count } of interval.counts.values()) {
      const thread = byId.get(threadId);
      const source = thread?.source ?? "unknown";
      // If a reopened thread changed before the lookup, its prior inactivity is unknown.
      const updatedAt = thread && Option.getOrUndefined(DateTime.make(thread.updated_at));
      const threadIdle = updatedAt ? age(firstRead - DateTime.toEpochMillis(updatedAt)) : "unknown";
      const key = `${source}/${threadIdle}/${count.route}/${count.kind}/${count.itemAge}`;
      const group = groups.get(key);
      if (!group) groups.set(key, { ...count, source, threadIdle });
      else {
        group.rows += count.rows;
        if (count.outputs !== undefined) group.outputs = (group.outputs ?? 0) + count.outputs;
      }
    }
    const report = {
      from: DateTime.formatIso(DateTime.makeUnsafe(from)),
      to: DateTime.formatIso(DateTime.makeUnsafe(since)),
      lostIntervals,
      droppedRows: interval.droppedRows,
      requests: Object.fromEntries(interval.requests),
      groups: [...groups.values()],
    };
    yield* sink.write((yield* encode(report)) + "\n");
    lostIntervals = 0;
  }).pipe(
    Effect.withTracerEnabled(false),
    Effect.onError(() =>
      Effect.sync(() => {
        lostIntervals++;
      }),
    ),
    Effect.ignore,
  );

  yield* Effect.addFinalizer(() => flush);
  yield* flush.pipe(Effect.delay("1 minute"), Effect.forever, Effect.forkScoped);
  return observe;
});

export const layer = Layer.effect(
  HistoryReads,
  make.pipe(
    Effect.catch(() =>
      Effect.logWarning("History read diagnostics unavailable").pipe(Effect.as(null)),
    ),
  ),
);
