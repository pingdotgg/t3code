import { OrchestrationV2ThreadProjectionJson } from "@t3tools/contracts/orchestrationV2";
import {
  omitLocalVisibleTurnItems,
  restoreLocalVisibleTurnItems,
} from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { yieldToHostTimer } from "./hostYield.ts";
import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
} from "./orchestrationCache.ts";

// Keep the full format for web/desktop; older clients discard compact records.
export const COMPACT_THREAD_CACHE_SCHEMA_VERSION = 6 as const;

/**
 * A thread followed live keeps every item it streams, so its projection can grow
 * to hundreds of MB. Larger ones are not cached; reopening loads the bounded window.
 */
const THREAD_CACHE_MAX_JSON_LENGTH = 4 * 1024 * 1024;

const ROWS_PER_CHUNK = 32;

const StoredCompactThreadSnapshot = StoredOrchestrationThreadSnapshot.mapFields((fields) => ({
  ...fields,
  schemaVersion: Schema.Literal(COMPACT_THREAD_CACHE_SCHEMA_VERSION),
  snapshot: fields.snapshot.mapFields((snapshotFields) => ({
    ...snapshotFields,
    // Required metadata prevents partial compact records from masquerading as full ones.
    turnItemsOmitLocalVisible: Schema.Boolean,
    turnItemCount: Schema.Int,
    visibleTurnItemCount: Schema.Int,
  })),
}));

class InvalidThreadCache extends Schema.TaggedError<InvalidThreadCache>()(
  "InvalidThreadCache",
  {},
) {}

const decodeCompactSchema = Schema.decodeUnknownEffect(StoredCompactThreadSnapshot);
const decodeFullSchema = Schema.decodeUnknownEffect(StoredOrchestrationThreadSnapshot);

const OPTIONAL_NULLABLE_APP_THREAD_DATE_KEYS = [
  "unsettledAt",
  "snoozedUntil",
  "snoozedAt",
  "lastSnoozeWakeAt",
  "pinnedAt",
  "autoSettleDisabledAt",
] as const;

function parseUtcDateTime(value: unknown): DateTime.Utc | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? parsed.value : undefined;
}

function hydrateRequiredDate(record: Record<string, unknown>, key: string): boolean {
  const parsed = parseUtcDateTime(record[key]);
  if (parsed === undefined) return false;
  record[key] = parsed;
  return true;
}

function hydrateNullableDate(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (value === null) return true;
  const parsed = parseUtcDateTime(value);
  if (parsed === undefined) return false;
  record[key] = parsed;
  return true;
}

function hydrateOptionalDate(record: Record<string, unknown>, key: string): boolean {
  if (!(key in record) || record[key] === undefined) return true;
  return hydrateRequiredDate(record, key);
}

function hydrateOptionalNullableDate(record: Record<string, unknown>, key: string): boolean {
  if (!(key in record) || record[key] === undefined) return true;
  return hydrateNullableDate(record, key);
}

function hydrateArrayDates(
  rows: unknown,
  hydrateRow: (record: Record<string, unknown>) => boolean,
): boolean {
  if (!Array.isArray(rows)) return false;
  for (const row of rows) {
    if (!Predicate.isObject(row) || !hydrateRow(row as Record<string, unknown>)) return false;
  }
  return true;
}

function normalizeNotificationSource(record: Record<string, unknown>, key: string): boolean {
  const source = record[key];
  if (!Predicate.isObject(source)) return false;
  const src = source as Record<string, unknown>;
  if (src.kind === "background_task" && src.work === "subagent") {
    if (
      src.childThreadId !== undefined &&
      (typeof src.childThreadId !== "string" || src.childThreadId.trim().length === 0)
    ) {
      return false;
    }
    record[key] =
      src.childThreadId === undefined
        ? { kind: "subagent" }
        : { kind: "subagent", childThreadId: src.childThreadId };
    return true;
  }
  if (src.kind === "background_command") {
    record[key] = { kind: "command" };
    return true;
  }
  if (
    src.kind === "delegated_task" ||
    src.kind === "subagent" ||
    src.kind === "command" ||
    src.kind === "monitor" ||
    src.kind === "system" ||
    (src.kind === "background_task" && src.work === undefined)
  ) {
    return true;
  }
  return false;
}

function hydrateTurnItem(record: Record<string, unknown>): boolean {
  if (
    typeof record.id !== "string" ||
    typeof record.threadId !== "string" ||
    typeof record.type !== "string" ||
    typeof record.ordinal !== "number" ||
    typeof record.status !== "string"
  ) {
    return false;
  }
  if (
    !hydrateNullableDate(record, "startedAt") ||
    !hydrateNullableDate(record, "completedAt") ||
    !hydrateRequiredDate(record, "updatedAt")
  ) {
    return false;
  }
  switch (record.type) {
    case "notification":
      return normalizeNotificationSource(record, "source") && typeof record.summary === "string";
    case "user_message":
      return (
        typeof record.messageId === "string" &&
        typeof record.text === "string" &&
        Array.isArray(record.attachments)
      );
    case "assistant_message":
      return (
        typeof record.messageId === "string" &&
        typeof record.text === "string" &&
        typeof record.streaming === "boolean"
      );
    case "reasoning":
      return typeof record.text === "string" && typeof record.streaming === "boolean";
    case "proposed_plan":
      return (
        typeof record.planId === "string" &&
        typeof record.markdown === "string" &&
        typeof record.streaming === "boolean"
      );
    case "todo_list":
      return typeof record.planId === "string" && Array.isArray(record.steps);
    case "user_input_request":
      return typeof record.requestId === "string" && Array.isArray(record.questions);
    case "file_change":
      return typeof record.fileName === "string" && record.fileName.trim().length > 0;
    case "command_execution":
      return typeof record.input === "string";
    case "file_search":
    case "web_search":
      return true;
    case "approval_request":
      return typeof record.requestId === "string" && typeof record.requestKind === "string";
    case "checkpoint":
      return (
        typeof record.checkpointId === "string" &&
        typeof record.scopeId === "string" &&
        Array.isArray(record.files)
      );
    case "run_interrupt_request":
      return typeof record.message === "string" && hydrateOptionalDate(record, "unresponsiveAt");
    case "run_interrupt_result":
    case "system_notice":
      return typeof record.message === "string";
    case "error":
      return Predicate.isObject(record.failure);
    case "compaction":
      return record.driver === null || typeof record.driver === "string";
    case "handoff":
      return (
        typeof record.contextHandoffId === "string" &&
        Array.isArray(record.fromProviderThreadIds) &&
        typeof record.toProviderThreadId === "string" &&
        Array.isArray(record.fromProviderInstanceIds) &&
        typeof record.toProviderInstanceId === "string" &&
        typeof record.strategy === "string"
      );
    case "fork":
      return Predicate.isObject(record.source) && typeof record.targetThreadId === "string";
    case "thread_created":
      return (
        typeof record.targetThreadId === "string" &&
        typeof record.targetProviderInstanceId === "string" &&
        typeof record.targetModel === "string"
      );
    case "secret_request":
      return (
        typeof record.label === "string" &&
        typeof record.reason === "string" &&
        typeof record.secretStatus === "string"
      );
    case "link_request":
      return typeof record.reason === "string" && typeof record.linkStatus === "string";
    case "feedback_request":
      return Predicate.isObject(record.preview) && typeof record.feedbackStatus === "string";
    case "handoff_request":
      return typeof record.handoffStatus === "string";
    case "subagent":
      return (
        typeof record.subagentId === "string" &&
        typeof record.origin === "string" &&
        typeof record.driver === "string" &&
        typeof record.providerInstanceId === "string" &&
        typeof record.prompt === "string" &&
        (record.result === null || typeof record.result === "string")
      );
    case "dynamic_tool":
      return record.toolName === null || typeof record.toolName === "string";
    default:
      return false;
  }
}

function hydrateTrustedThreadProjection(raw: unknown): boolean {
  if (!Predicate.isObject(raw)) return false;
  const projection = raw as Record<string, unknown>;
  if (!Predicate.isObject(projection.thread) || !hydrateRequiredDate(projection, "updatedAt")) {
    return false;
  }
  const thread = projection.thread as Record<string, unknown>;
  if (
    typeof thread.id !== "string" ||
    typeof thread.projectId !== "string" ||
    typeof thread.title !== "string" ||
    !hydrateRequiredDate(thread, "createdAt") ||
    !hydrateRequiredDate(thread, "updatedAt") ||
    !hydrateNullableDate(thread, "archivedAt") ||
    !hydrateNullableDate(thread, "deletedAt")
  ) {
    return false;
  }
  if (thread.settledOverride === undefined) thread.settledOverride = null;
  if (thread.settledAt === undefined) thread.settledAt = null;
  else if (!hydrateNullableDate(thread, "settledAt")) return false;
  if (thread.lastVisitedAt === undefined) thread.lastVisitedAt = null;
  else if (!hydrateNullableDate(thread, "lastVisitedAt")) return false;
  for (const key of OPTIONAL_NULLABLE_APP_THREAD_DATE_KEYS) {
    if (!hydrateOptionalNullableDate(thread, key)) return false;
  }
  if (thread.titleRegeneration !== undefined && thread.titleRegeneration !== null) {
    if (
      !Predicate.isObject(thread.titleRegeneration) ||
      !hydrateRequiredDate(thread.titleRegeneration as Record<string, unknown>, "startedAt")
    ) {
      return false;
    }
  }
  if (thread.lastTitleRegeneration !== undefined && thread.lastTitleRegeneration !== null) {
    if (
      !Predicate.isObject(thread.lastTitleRegeneration) ||
      !hydrateRequiredDate(thread.lastTitleRegeneration as Record<string, unknown>, "completedAt")
    ) {
      return false;
    }
  }
  if (
    !hydrateArrayDates(
      projection.runs,
      (row) =>
        hydrateRequiredDate(row, "requestedAt") &&
        hydrateNullableDate(row, "startedAt") &&
        hydrateNullableDate(row, "completedAt") &&
        hydrateOptionalDate(row, "workStartedAt"),
    ) ||
    !hydrateArrayDates(
      projection.attempts,
      (row) => hydrateNullableDate(row, "startedAt") && hydrateNullableDate(row, "completedAt"),
    ) ||
    !hydrateArrayDates(
      projection.nodes,
      (row) => hydrateNullableDate(row, "startedAt") && hydrateNullableDate(row, "completedAt"),
    ) ||
    !hydrateArrayDates(
      projection.subagents,
      (row) =>
        hydrateNullableDate(row, "startedAt") &&
        hydrateNullableDate(row, "completedAt") &&
        hydrateRequiredDate(row, "updatedAt"),
    ) ||
    !hydrateArrayDates(projection.providerSessions, (row) => {
      if (!hydrateRequiredDate(row, "createdAt") || !hydrateRequiredDate(row, "updatedAt")) {
        return false;
      }
      if (row.extensionStatuses === undefined) row.extensionStatuses = [];
      if (Predicate.isObject(row.capabilities)) {
        const caps = row.capabilities as Record<string, unknown>;
        if (caps.runtimePolicy === undefined) {
          caps.runtimePolicy = { enforcement: "client-boundary" };
        }
      }
      return true;
    }) ||
    !hydrateArrayDates(projection.providerThreads, (row) => {
      if (!hydrateRequiredDate(row, "createdAt") || !hydrateRequiredDate(row, "updatedAt")) {
        return false;
      }
      if (row.pendingBackgroundTasks === undefined) row.pendingBackgroundTasks = [];
      if (row.contextUsage === undefined) row.contextUsage = null;
      if (row.nativeMetadata === undefined) row.nativeMetadata = null;
      if (row.goal === undefined) row.goal = null;
      return true;
    }) ||
    !hydrateArrayDates(
      projection.providerTurns,
      (row) => hydrateNullableDate(row, "startedAt") && hydrateNullableDate(row, "completedAt"),
    ) ||
    !hydrateArrayDates(
      projection.runtimeRequests,
      (row) => hydrateRequiredDate(row, "createdAt") && hydrateNullableDate(row, "resolvedAt"),
    ) ||
    !hydrateArrayDates(projection.messages, (row) => {
      if (!hydrateRequiredDate(row, "createdAt") || !hydrateRequiredDate(row, "updatedAt")) {
        return false;
      }
      if (row.notification !== undefined) {
        if (
          !Predicate.isObject(row.notification) ||
          !normalizeNotificationSource(row.notification as Record<string, unknown>, "source")
        ) {
          return false;
        }
      }
      return true;
    }) ||
    !Array.isArray(projection.plans) ||
    !hydrateArrayDates(projection.turnItems, hydrateTurnItem) ||
    !hydrateArrayDates(projection.checkpointScopes, (row) =>
      hydrateRequiredDate(row, "createdAt"),
    ) ||
    !hydrateArrayDates(projection.checkpoints, (row) => hydrateRequiredDate(row, "capturedAt")) ||
    !hydrateArrayDates(
      projection.contextHandoffs,
      (row) => hydrateRequiredDate(row, "createdAt") && hydrateRequiredDate(row, "updatedAt"),
    ) ||
    !hydrateArrayDates(
      projection.contextTransfers,
      (row) =>
        hydrateRequiredDate(row, "createdAt") &&
        hydrateRequiredDate(row, "updatedAt") &&
        hydrateNullableDate(row, "consumedAt"),
    ) ||
    !hydrateArrayDates(
      projection.visibleTurnItems,
      (row) =>
        typeof row.position === "number" &&
        (row.visibility === "local" ||
          row.visibility === "inherited" ||
          row.visibility === "synthetic") &&
        typeof row.sourceThreadId === "string" &&
        typeof row.sourceItemId === "string" &&
        Predicate.isObject(row.item) &&
        hydrateTurnItem(row.item as Record<string, unknown>),
    )
  ) {
    return false;
  }
  return true;
}

type DecodedThreadEnvelope =
  | typeof StoredCompactThreadSnapshot.Type
  | typeof StoredOrchestrationThreadSnapshot.Type;

function hydrateTrustedStoredThread(
  parsed: unknown,
  compact: boolean,
): DecodedThreadEnvelope | undefined {
  if (!Predicate.isObject(parsed)) return undefined;
  const root = parsed as Record<string, unknown>;
  if (
    typeof root.environmentId !== "string" ||
    root.environmentId.trim().length === 0 ||
    typeof root.threadId !== "string" ||
    root.threadId.trim().length === 0 ||
    !Predicate.isObject(root.snapshot)
  ) {
    return undefined;
  }
  const snapshot = root.snapshot as Record<string, unknown>;
  if (
    typeof snapshot.snapshotSequence !== "number" ||
    !Number.isInteger(snapshot.snapshotSequence) ||
    snapshot.snapshotSequence < 0
  ) {
    return undefined;
  }
  if (compact) {
    if (
      typeof snapshot.turnItemsOmitLocalVisible !== "boolean" ||
      typeof snapshot.turnItemCount !== "number" ||
      !Number.isInteger(snapshot.turnItemCount) ||
      typeof snapshot.visibleTurnItemCount !== "number" ||
      !Number.isInteger(snapshot.visibleTurnItemCount)
    ) {
      return undefined;
    }
  }
  if (!hydrateTrustedThreadProjection(snapshot.projection)) return undefined;
  return root as unknown as DecodedThreadEnvelope;
}

const EncodedRows = Schema.Array(Schema.Unknown);
const ProjectionWithEncodedRows = OrchestrationV2ThreadProjectionJson.mapFields((fields) => ({
  ...fields,
  turnItems: EncodedRows,
  visibleTurnItems: EncodedRows,
}));
const encodeFullEnvelope = Schema.encodeEffect(
  Schema.fromJsonString(
    StoredOrchestrationThreadSnapshot.mapFields((fields) => ({
      ...fields,
      snapshot: fields.snapshot.mapFields((snapshotFields) => ({
        ...snapshotFields,
        projection: ProjectionWithEncodedRows,
      })),
    })),
  ),
);
const encodeCompactEnvelope = Schema.encodeEffect(
  Schema.fromJsonString(
    StoredCompactThreadSnapshot.mapFields((fields) => ({
      ...fields,
      snapshot: fields.snapshot.mapFields((snapshotFields) => ({
        ...snapshotFields,
        projection: ProjectionWithEncodedRows,
      })),
    })),
  ),
);
const encodeTurnItemChunk = Schema.encodeEffect(
  OrchestrationV2ThreadProjectionJson.fields.turnItems,
);
const encodeVisibleRowChunk = Schema.encodeEffect(
  OrchestrationV2ThreadProjectionJson.fields.visibleTurnItems,
);

type StoredThread = Pick<
  typeof StoredOrchestrationThreadSnapshot.Type,
  "environmentId" | "threadId" | "snapshot"
>;
type Projection = StoredThread["snapshot"]["projection"];

interface EncodedRow {
  readonly encoded: unknown;
  readonly length: number;
}

/**
 * Thread saves yield while encoding, so they can finish after a later save, a
 * removal, or an environment clear. Each takes a ticket when it starts; a save
 * writes only while no newer ticket exists for its thread or environment.
 */
export function makeThreadCacheWriteOrder() {
  let latest = 0;
  const tickets = new Map<string, number>();
  const threadKey = (environmentId: string, threadId: string) =>
    `${environmentId}\u0000${threadId}`;
  return {
    beginSave: (environmentId: string, threadId: string) => {
      const ticket = ++latest;
      const key = threadKey(environmentId, threadId);
      tickets.set(key, ticket);
      return () => tickets.get(key) === ticket && (tickets.get(environmentId) ?? 0) < ticket;
    },
    removeThread: (environmentId: string, threadId: string) => {
      tickets.set(threadKey(environmentId, threadId), ++latest);
    },
    clearEnvironment: (environmentId: string) => {
      tickets.set(environmentId, ++latest);
    },
  };
}

/**
 * Turn items are immutable and the projection reducer keeps unchanged ones by
 * reference, so each encoder remembers the encoding of rows it has encoded and
 * runs the row codec only for new ones, yielding to the host between chunks.
 * Encodes to none once the rows exceed `maxJsonLength`, before the envelope.
 */
export function makeStoredThreadSnapshotEncoder(options: {
  readonly format: "full" | "compact";
  readonly yieldToHost?: Effect.Effect<void>;
  readonly maxJsonLength?: number;
}) {
  const yieldToHost = options.yieldToHost ?? yieldToHostTimer;
  const maxJsonLength = options.maxJsonLength ?? THREAD_CACHE_MAX_JSON_LENGTH;
  const encodedTurnItems = new WeakMap<object, EncodedRow>();
  const encodedVisibleRows = new WeakMap<object, EncodedRow>();

  return Effect.fnUntraced(function* (stored: StoredThread) {
    let hasWorked = false;
    let length = 0;
    const encodeRows =
      /* Runs once per thread save inside the traced store call; avoid a span per row list. */
      Effect.fnUntraced(function* <Row extends object>(
        rows: ReadonlyArray<Row>,
        cache: WeakMap<object, EncodedRow>,
        encodeChunk: (
          chunk: ReadonlyArray<Row>,
        ) => Effect.Effect<ReadonlyArray<unknown>, Schema.SchemaError>,
      ) {
        let misses: Array<Row> = [];
        const encodeMisses = Effect.gen(function* () {
          if (hasWorked) yield* yieldToHost;
          hasWorked = true;
          const chunk = yield* encodeChunk(misses);
          chunk.forEach((encoded, index) => {
            const row = { encoded, length: JSON.stringify(encoded).length };
            cache.set(misses[index]!, row);
            length += row.length;
          });
          misses = [];
        });
        for (const row of rows) {
          const cached = cache.get(row);
          if (cached === undefined) misses.push(row);
          else length += cached.length;
          if (misses.length === ROWS_PER_CHUNK) yield* encodeMisses;
          if (length > maxJsonLength) return undefined;
        }
        if (misses.length > 0) yield* encodeMisses;
        if (length > maxJsonLength) return undefined;
        return rows.map((row) => cache.get(row)!.encoded);
      });
    const encodeProjectionRows =
      /* Runs once per thread save inside the traced store call. */
      Effect.fnUntraced(function* (projection: Projection) {
        const turnItems = yield* encodeRows(
          projection.turnItems,
          encodedTurnItems,
          encodeTurnItemChunk,
        );
        if (turnItems === undefined) return undefined;
        const visibleTurnItems = yield* encodeRows(
          projection.visibleTurnItems,
          encodedVisibleRows,
          encodeVisibleRowChunk,
        );
        if (visibleTurnItems === undefined) return undefined;
        if (hasWorked) yield* yieldToHost;
        return { ...projection, turnItems, visibleTurnItems };
      });

    const { snapshot } = stored;
    let payload: string;
    if (options.format === "full") {
      const projection = yield* encodeProjectionRows(snapshot.projection);
      if (projection === undefined) return Option.none<string>();
      payload = yield* encodeFullEnvelope({
        ...stored,
        schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
        snapshot: { ...snapshot, projection },
      });
    } else {
      const compact = omitLocalVisibleTurnItems(snapshot.projection);
      const projection = yield* encodeProjectionRows(compact ?? snapshot.projection);
      if (projection === undefined) return Option.none<string>();
      payload = yield* encodeCompactEnvelope({
        ...stored,
        schemaVersion: COMPACT_THREAD_CACHE_SCHEMA_VERSION,
        snapshot: {
          ...snapshot,
          projection,
          turnItemsOmitLocalVisible: compact !== null,
          turnItemCount: snapshot.projection.turnItems.length,
          visibleTurnItemCount: snapshot.projection.visibleTurnItems.length,
        },
      });
    }
    // The rest of the projection is not budgeted row by row; a huge one still stays out.
    return payload.length > maxJsonLength ? Option.none<string>() : Option.some(payload);
  });
}

function parseThreadCacheJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export const decodeStoredThreadSnapshot = Effect.fn("ThreadCache.decode")(function* (raw: string) {
  const parsed = parseThreadCacheJson(raw);
  if (parsed === undefined) return yield* new InvalidThreadCache();
  const schemaVersion = Predicate.isObject(parsed) ? parsed.schemaVersion : undefined;
  let stored: DecodedThreadEnvelope;
  if (schemaVersion === COMPACT_THREAD_CACHE_SCHEMA_VERSION) {
    const trusted = hydrateTrustedStoredThread(parsed, true);
    if (trusted !== undefined) {
      stored = trusted;
    } else {
      const fresh = parseThreadCacheJson(raw);
      if (fresh === undefined) return yield* new InvalidThreadCache();
      stored = yield* decodeCompactSchema(fresh);
    }
  } else if (schemaVersion === ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION) {
    const trusted = hydrateTrustedStoredThread(parsed, false);
    if (trusted !== undefined) {
      stored = trusted;
    } else {
      const fresh = parseThreadCacheJson(raw);
      if (fresh === undefined) return yield* new InvalidThreadCache();
      stored = yield* decodeFullSchema(fresh);
    }
  } else {
    return yield* new InvalidThreadCache();
  }
  if (stored.schemaVersion !== COMPACT_THREAD_CACHE_SCHEMA_VERSION) return stored;
  const { turnItemsOmitLocalVisible, turnItemCount, visibleTurnItemCount, ...snapshot } =
    stored.snapshot;
  const { projection } = snapshot;
  const threadId = projection.thread.id;
  let previousPosition = -1;
  const visibleIds = new Map<string, Set<string>>();
  const validRows = projection.visibleTurnItems.every((row) => {
    let byThread = visibleIds.get(row.sourceThreadId);
    const seen = byThread !== undefined && byThread.has(row.sourceItemId);
    const valid =
      row.sourceItemId === row.item.id &&
      (row.sourceThreadId === row.item.threadId ||
        (row.item.type === "fork" &&
          row.item.source.type === "run" &&
          row.sourceThreadId === row.item.source.threadId)) &&
      (row.visibility !== "local" || row.sourceThreadId === threadId) &&
      (row.visibility !== "inherited" || row.sourceThreadId !== threadId) &&
      row.position > previousPosition &&
      !seen;
    previousPosition = row.position;
    if (byThread === undefined) {
      byThread = new Set<string>();
      visibleIds.set(row.sourceThreadId, byThread);
    }
    byThread.add(row.sourceItemId);
    return valid;
  });
  const restored = turnItemsOmitLocalVisible
    ? restoreLocalVisibleTurnItems(projection)
    : projection;
  const itemIds = new Set<string>();
  const validItems = restored.turnItems.every((item) => {
    const valid = item.threadId === threadId && !itemIds.has(item.id);
    itemIds.add(item.id);
    return valid;
  });
  if (
    stored.threadId !== threadId ||
    restored.turnItems.length !== turnItemCount ||
    projection.visibleTurnItems.length !== visibleTurnItemCount ||
    !validRows ||
    !validItems ||
    projection.visibleTurnItems.some(
      (row) => row.sourceThreadId === threadId && !itemIds.has(row.sourceItemId),
    )
  ) {
    return yield* new InvalidThreadCache();
  }
  return { ...stored, snapshot: { ...snapshot, projection: restored } };
});
