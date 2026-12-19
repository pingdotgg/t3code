import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

/**
 * Opt-in wire form: on each record (top-level array element, top-level object, or `item`), values
 * under `id`, `*Id`, and `*Ids` index the response's `ids` table. Both peers must apply this exact
 * rule; changing it needs a new opt-in (`compactItemFields=1`, or a new `accept*` key over WS).
 */
type JsonObject = { [key: string]: unknown };

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isIdKey = (key: string) => key === "id" || key.endsWith("Id");
const isIdListKey = (key: string) => key.endsWith("Ids");

function internRecordIds(container: JsonObject, ids: Array<string | number>): JsonObject {
  const index = new Map<string | number, number>();
  const ref = (value: unknown) => {
    if (typeof value !== "string" && typeof value !== "number") return value;
    let position = index.get(value);
    if (position === undefined) {
      position = ids.length;
      ids.push(value);
      index.set(value, position);
    }
    return position;
  };
  // Copies each record: unknown members can pass through encoding by reference.
  const internRecord = (record: JsonObject): JsonObject => {
    const out: JsonObject = {};
    for (const key in record) {
      const value = record[key];
      out[key] = isIdKey(key)
        ? ref(value)
        : isIdListKey(key) && Array.isArray(value)
          ? value.map(ref)
          : key === "item" && isObject(value)
            ? internRecord(value)
            : value;
    }
    return out;
  };
  const out: JsonObject = {};
  for (const key in container) {
    const value = container[key];
    out[key] = Array.isArray(value)
      ? value.map((record) => (isObject(record) ? internRecord(record) : record))
      : isObject(value)
        ? internRecord(value)
        : value;
  }
  return out;
}

// Mutates freshly parsed JSON in place; the client owns it and this avoids a copy.
function expandRecordIds(container: JsonObject, ids: ReadonlyArray<unknown>): void {
  const expandRecord = (record: JsonObject) => {
    for (const key in record) {
      const value = record[key];
      if (typeof value === "number") {
        if (isIdKey(key)) record[key] = ids[value];
      } else if (Array.isArray(value)) {
        if (isIdListKey(key)) {
          for (let i = 0; i < value.length; i++) {
            const entry = value[i];
            if (typeof entry === "number") value[i] = ids[entry];
          }
        }
      } else if (key === "item" && isObject(value)) {
        expandRecord(value);
      }
    }
  };
  for (const key in container) {
    const value = container[key];
    if (Array.isArray(value)) {
      for (const record of value) if (isObject(record)) expandRecord(record);
    } else if (isObject(value)) {
      expandRecord(value);
    }
  }
}

// `toCodecJson` turns `Schema.Unknown` into a recursive JSON check of the whole
// tree. The input is parsed JSON and the inner codec validates it anyway.
const ParsedJson = Schema.declare((_: unknown): _ is unknown => true, {
  toCodecJson: () => undefined,
});

const STREAMING_ITEM_TYPES = new Set(["reasoning", "assistant_message", "proposed_plan"]);
const NULLABLE_NON_INHERITED_ITEM_KEYS = ["nativeItemRef", "parentItemId", "title"] as const;
const INHERITED_NULLABLE_ITEM_KEYS = [
  "runId",
  "nodeId",
  "providerThreadId",
  "providerTurnId",
] as const;

interface ItemDeltaState {
  position: number;
  ordinal: number;
  threadId: unknown;
  runId: unknown;
  nodeId: unknown;
  providerThreadId: unknown;
  providerTurnId: unknown;
  updatedAtMs: number | undefined;
}

function makeItemDeltaState(): ItemDeltaState {
  return {
    position: -1,
    ordinal: -1,
    threadId: undefined,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    updatedAtMs: undefined,
  };
}

function toCanonicalIsoMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = DateTime.make(value);
  if (parsed._tag !== "Some") return undefined;
  return DateTime.formatIso(parsed.value) === value
    ? DateTime.toEpochMillis(parsed.value)
    : undefined;
}

function compactTurnItemObject(item: JsonObject, delta: ItemDeltaState): JsonObject {
  const out: JsonObject = { ...item };
  for (const key of NULLABLE_NON_INHERITED_ITEM_KEYS) {
    if (out[key] === null) delete out[key];
  }
  if (out.threadId !== undefined && out.threadId === delta.threadId) {
    delete out.threadId;
  } else if (out.threadId !== undefined) {
    delta.threadId = out.threadId;
  }
  for (const key of INHERITED_NULLABLE_ITEM_KEYS) {
    if (key in out) {
      if (out[key] === delta[key]) {
        delete out[key];
      } else {
        delta[key] = out[key];
      }
    }
  }
  if (typeof out.ordinal === "number") {
    const ordinal = out.ordinal;
    if (ordinal === delta.ordinal + 1) {
      delete out.ordinal;
    }
    delta.ordinal = ordinal;
  }
  if (out.status === "completed") delete out.status;
  if (typeof out.updatedAt === "string") {
    if (out.startedAt === out.updatedAt) delete out.startedAt;
    if (out.completedAt === out.updatedAt) delete out.completedAt;
    const ms = toCanonicalIsoMs(out.updatedAt);
    if (ms !== undefined) {
      if (
        delta.updatedAtMs !== undefined &&
        Number.isSafeInteger(ms) &&
        Number.isSafeInteger(delta.updatedAtMs) &&
        Number.isSafeInteger(ms - delta.updatedAtMs) &&
        DateTime.formatIso(DateTime.makeUnsafe(delta.updatedAtMs + (ms - delta.updatedAtMs))) ===
          out.updatedAt
      ) {
        out.updatedAt = ms - delta.updatedAtMs;
      }
      delta.updatedAtMs = ms;
    }
  }
  if (
    typeof out.type === "string" &&
    STREAMING_ITEM_TYPES.has(out.type) &&
    out.streaming === false
  ) {
    delete out.streaming;
  }
  if (
    out.type === "user_message" &&
    Array.isArray(out.attachments) &&
    out.attachments.length === 0
  ) {
    delete out.attachments;
  }
  return out;
}

function expandTurnItemObject(item: JsonObject, delta: ItemDeltaState): void {
  for (const key of NULLABLE_NON_INHERITED_ITEM_KEYS) {
    if (!(key in item)) item[key] = null;
  }
  if (!("threadId" in item) && delta.threadId !== undefined) {
    item.threadId = delta.threadId;
  } else if ("threadId" in item) {
    delta.threadId = item.threadId;
  }
  for (const key of INHERITED_NULLABLE_ITEM_KEYS) {
    if (!(key in item)) {
      item[key] = delta[key];
    } else {
      delta[key] = item[key];
    }
  }
  if (!("ordinal" in item)) {
    delta.ordinal += 1;
    item.ordinal = delta.ordinal;
  } else if (typeof item.ordinal === "number") {
    delta.ordinal = item.ordinal;
  }
  if (!("status" in item)) item.status = "completed";
  if (typeof item.updatedAt === "number" && delta.updatedAtMs !== undefined) {
    const ms = delta.updatedAtMs + item.updatedAt;
    delta.updatedAtMs = ms;
    item.updatedAt = DateTime.formatIso(DateTime.makeUnsafe(ms));
  } else if (typeof item.updatedAt === "string") {
    const ms = toCanonicalIsoMs(item.updatedAt);
    if (ms !== undefined) delta.updatedAtMs = ms;
  }
  if (typeof item.updatedAt === "string") {
    if (!("startedAt" in item)) item.startedAt = item.updatedAt;
    if (!("completedAt" in item)) item.completedAt = item.updatedAt;
  }
  if (
    typeof item.type === "string" &&
    STREAMING_ITEM_TYPES.has(item.type) &&
    !("streaming" in item)
  ) {
    item.streaming = false;
  }
  if (item.type === "user_message" && !("attachments" in item)) {
    item.attachments = [];
  }
}

function compactProjectedRow(row: JsonObject, delta: ItemDeltaState): JsonObject {
  const rawItem = row.item;
  if (!isObject(rawItem)) return row;
  const item = compactTurnItemObject(rawItem, delta);
  const out: JsonObject = { ...row, item };
  if (typeof out.position === "number") {
    const pos = out.position;
    if (pos === delta.position + 1) {
      delete out.position;
    }
    delta.position = pos;
  }
  if (out.visibility === "local") delete out.visibility;
  if (out.sourceThreadId === rawItem.threadId) delete out.sourceThreadId;
  if (out.sourceItemId === rawItem.id) delete out.sourceItemId;
  return out;
}

function expandProjectedRow(row: JsonObject, delta: ItemDeltaState): void {
  const rawItem = row.item;
  if (!isObject(rawItem)) return;
  expandTurnItemObject(rawItem, delta);
  if (!("position" in row)) {
    delta.position += 1;
    row.position = delta.position;
  } else if (typeof row.position === "number") {
    delta.position = row.position;
  }
  if (!("visibility" in row)) row.visibility = "local";
  if (!("sourceThreadId" in row)) row.sourceThreadId = rawItem.threadId;
  if (!("sourceItemId" in row)) row.sourceItemId = rawItem.id;
}

function compactContainerItemFields(container: JsonObject): JsonObject {
  let changed = false;
  const out: JsonObject = { ...container };
  for (const arrayKey of ["items", "visibleTurnItems"] as const) {
    const arr = out[arrayKey];
    if (Array.isArray(arr) && arr.length > 0) {
      const delta = makeItemDeltaState();
      out[arrayKey] = arr.map((row) => (isObject(row) ? compactProjectedRow(row, delta) : row));
      changed = true;
    }
  }
  if (Array.isArray(out.turnItems) && out.turnItems.length > 0) {
    const delta = makeItemDeltaState();
    out.turnItems = out.turnItems.map((item) =>
      isObject(item) ? compactTurnItemObject(item, delta) : item,
    );
    changed = true;
  }
  return changed ? out : container;
}

function expandContainerItemFields(container: JsonObject): void {
  for (const arrayKey of ["items", "visibleTurnItems"] as const) {
    const arr = container[arrayKey];
    if (Array.isArray(arr)) {
      const delta = makeItemDeltaState();
      for (const row of arr) if (isObject(row)) expandProjectedRow(row, delta);
    }
  }
  if (Array.isArray(container.turnItems)) {
    const delta = makeItemDeltaState();
    for (const item of container.turnItems) {
      if (isObject(item)) expandTurnItemObject(item, delta);
    }
  }
}

const PROJECTION_ARRAY_KEYS = [
  "runs",
  "attempts",
  "nodes",
  "subagents",
  "providerSessions",
  "providerThreads",
  "providerTurns",
  "runtimeRequests",
  "messages",
  "plans",
  "turnItems",
  "checkpointScopes",
  "checkpoints",
  "contextHandoffs",
  "contextTransfers",
  "visibleTurnItems",
] as const;

interface TimestampDeltaState {
  ms: number | undefined;
}

function encodeDeltaTimestamp(value: unknown, state: TimestampDeltaState): unknown {
  if (typeof value !== "string") return value;
  const ms = toCanonicalIsoMs(value);
  if (ms === undefined) return value;
  let encoded: unknown = value;
  if (
    state.ms !== undefined &&
    Number.isSafeInteger(ms) &&
    Number.isSafeInteger(state.ms) &&
    Number.isSafeInteger(ms - state.ms) &&
    DateTime.formatIso(DateTime.makeUnsafe(state.ms + (ms - state.ms))) === value
  ) {
    encoded = ms - state.ms;
  }
  state.ms = ms;
  return encoded;
}

function decodeDeltaTimestamp(value: unknown, state: TimestampDeltaState): unknown {
  if (typeof value === "number" && state.ms !== undefined) {
    const ms = state.ms + value;
    state.ms = ms;
    return DateTime.formatIso(DateTime.makeUnsafe(ms));
  }
  if (typeof value === "string") {
    const ms = toCanonicalIsoMs(value);
    if (ms !== undefined) state.ms = ms;
  }
  return value;
}

function inheritField(out: JsonObject, state: JsonObject, key: string, allowNull = false): void {
  if (!(key in out)) return;
  const value = out[key];
  if (value === undefined || (!allowNull && value === null)) return;
  if (key in state && value === state[key]) {
    delete out[key];
  } else {
    state[key] = value;
  }
}

function restoreInheritedField(record: JsonObject, state: JsonObject, key: string): void {
  if (!(key in record)) {
    if (key in state) record[key] = state[key];
  } else if (record[key] !== undefined) {
    state[key] = record[key];
  }
}

function elideNativeItemRefMode(rawId: unknown, ref: unknown): 1 | 2 | 0 {
  if (typeof rawId !== "string" || !isObject(ref)) return 0;
  if (
    typeof ref.driver !== "string" ||
    ref.driver.length === 0 ||
    ref.driver.includes(":") ||
    typeof ref.nativeId !== "string" ||
    ref.nativeId.length === 0 ||
    ref.strength !== "strong" ||
    ref.fingerprint !== undefined ||
    ref.ordinal !== undefined ||
    Object.keys(ref).length !== 3
  ) {
    return 0;
  }
  const prefix = `turn-item:provider:${ref.driver}:native-item:`;
  if (rawId === prefix + ref.nativeId) return 1;
  try {
    const encodedNativeId = encodeURIComponent(ref.nativeId);
    if (
      rawId === prefix + encodedNativeId &&
      decodeURIComponent(encodedNativeId) === ref.nativeId
    ) {
      return 2;
    }
  } catch {
    return 0;
  }
  return 0;
}

function restoreNativeItemRef(rawId: unknown, mode: 1 | 2): JsonObject | null {
  const prefix = "turn-item:provider:";
  const marker = ":native-item:";
  if (typeof rawId !== "string" || !rawId.startsWith(prefix)) return null;
  const markerIndex = rawId.indexOf(marker, prefix.length);
  if (markerIndex <= prefix.length) return null;
  const driver = rawId.slice(prefix.length, markerIndex);
  if (driver.length === 0 || driver.includes(":")) return null;
  const rawNativeId = rawId.slice(markerIndex + marker.length);
  if (rawNativeId.length === 0) return null;
  let nativeId = rawNativeId;
  if (mode === 2) {
    try {
      nativeId = decodeURIComponent(rawNativeId);
    } catch {
      return null;
    }
  }
  return { driver, nativeId, strength: "strong" };
}

function compactRecordTurnItem(
  item: JsonObject,
  subagentState: JsonObject,
  ids?: ReadonlyArray<unknown>,
): JsonObject {
  const out: JsonObject = { ...item };
  if (out.textOmitted === true && out.text === "") delete out.text;
  if (out.promptOmitted === true && out.prompt === "") delete out.prompt;
  if (out.resultOmitted === true && out.result === null) delete out.result;
  if (out.filesOmitted === true && Array.isArray(out.files) && out.files.length === 0) {
    delete out.files;
  }
  const rawId = typeof out.id === "number" && ids !== undefined ? ids[out.id] : out.id;
  const nativeMode = elideNativeItemRefMode(rawId, out.nativeItemRef);
  if (nativeMode !== 0) {
    delete out.nativeItemRef;
    out.n = nativeMode;
  }
  if (out.type === "subagent") {
    if (out.childThreadId === null) delete out.childThreadId;
    if (out.origin === "app_owned") delete out.origin;
    inheritField(out, subagentState, "driver");
    inheritField(out, subagentState, "providerInstanceId");
  }
  return out;
}

function expandRecordTurnItem(
  item: JsonObject,
  subagentState: JsonObject,
  ids?: ReadonlyArray<unknown>,
): void {
  if (item.textOmitted === true && !("text" in item)) item.text = "";
  if (item.promptOmitted === true && !("prompt" in item)) item.prompt = "";
  if (item.resultOmitted === true && !("result" in item)) item.result = null;
  if (item.filesOmitted === true && !("files" in item)) item.files = [];
  if (item.n === 1 || item.n === 2) {
    const rawId = typeof item.id === "number" && ids !== undefined ? ids[item.id] : item.id;
    const restored = restoreNativeItemRef(rawId, item.n);
    if (restored !== null) {
      item.nativeItemRef = restored;
      delete item.n;
    }
  }
  if (item.type === "subagent") {
    if (!("childThreadId" in item)) item.childThreadId = null;
    if (!("origin" in item)) item.origin = "app_owned";
    restoreInheritedField(item, subagentState, "driver");
    restoreInheritedField(item, subagentState, "providerInstanceId");
  }
}

function compactContainerRecords(
  container: JsonObject,
  isProjection: boolean,
  ids?: ReadonlyArray<unknown>,
): JsonObject {
  const out: JsonObject = { ...container };
  if (Array.isArray(out.messages) && out.messages.length > 0) {
    const inherited: JsonObject = { runId: null, nodeId: null };
    const ts: TimestampDeltaState = { ms: undefined };
    out.messages = out.messages.map((entry) => {
      if (!isObject(entry)) return entry;
      const rec: JsonObject = { ...entry };
      inheritField(rec, inherited, "threadId");
      inheritField(rec, inherited, "runId", true);
      inheritField(rec, inherited, "nodeId", true);
      if (Array.isArray(rec.attachments) && rec.attachments.length === 0) delete rec.attachments;
      if (rec.streaming === false) delete rec.streaming;
      if (typeof rec.updatedAt === "string") {
        if (rec.createdAt === rec.updatedAt) delete rec.createdAt;
        rec.updatedAt = encodeDeltaTimestamp(rec.updatedAt, ts);
      }
      return rec;
    });
  }
  if (Array.isArray(out.subagents) && out.subagents.length > 0) {
    const inherited: JsonObject = { runId: null };
    const ts: TimestampDeltaState = { ms: undefined };
    out.subagents = out.subagents.map((entry) => {
      if (!isObject(entry)) return entry;
      const rec: JsonObject = { ...entry };
      inheritField(rec, inherited, "threadId");
      inheritField(rec, inherited, "runId", true);
      inheritField(rec, inherited, "parentNodeId");
      inheritField(rec, inherited, "driver");
      inheritField(rec, inherited, "providerInstanceId");
      if (rec.origin === "app_owned") delete rec.origin;
      if (rec.status === "completed") delete rec.status;
      if (rec.childThreadId === null) delete rec.childThreadId;
      if (rec.promptOmitted === true && rec.prompt === "") delete rec.prompt;
      if (rec.resultOmitted === true && rec.result === null) delete rec.result;
      if (typeof rec.updatedAt === "string") {
        if (rec.startedAt === rec.updatedAt) delete rec.startedAt;
        if (rec.completedAt === rec.updatedAt) delete rec.completedAt;
        rec.updatedAt = encodeDeltaTimestamp(rec.updatedAt, ts);
      }
      return rec;
    });
  }
  if (Array.isArray(out.checkpoints) && out.checkpoints.length > 0) {
    const inherited: JsonObject = { runId: null };
    const ts: TimestampDeltaState = { ms: undefined };
    out.checkpoints = out.checkpoints.map((entry) => {
      if (!isObject(entry)) return entry;
      const rec: JsonObject = { ...entry };
      inheritField(rec, inherited, "threadId");
      inheritField(rec, inherited, "runId", true);
      inheritField(rec, inherited, "nodeId");
      inheritField(rec, inherited, "scopeId");
      if (rec.status === "ready") delete rec.status;
      if (Array.isArray(rec.files) && rec.files.length === 0) delete rec.files;
      if (typeof rec.capturedAt === "string") {
        rec.capturedAt = encodeDeltaTimestamp(rec.capturedAt, ts);
      }
      return rec;
    });
  }
  if (Array.isArray(out.runs) && out.runs.length > 0) {
    const inherited: JsonObject = {};
    const ts: TimestampDeltaState = { ms: undefined };
    out.runs = out.runs.map((entry) => {
      if (!isObject(entry)) return entry;
      const rec: JsonObject = { ...entry };
      inheritField(rec, inherited, "threadId");
      inheritField(rec, inherited, "providerInstanceId");
      if (rec.status === "completed") delete rec.status;
      if (typeof rec.requestedAt === "string") {
        if (rec.startedAt === rec.requestedAt) delete rec.startedAt;
        if (rec.completedAt === rec.requestedAt) delete rec.completedAt;
        rec.requestedAt = encodeDeltaTimestamp(rec.requestedAt, ts);
      }
      return rec;
    });
  }
  for (const arrayKey of ["items", "visibleTurnItems"] as const) {
    const arr = out[arrayKey];
    if (Array.isArray(arr) && arr.length > 0) {
      const subagentState: JsonObject = {};
      out[arrayKey] = arr.map((row) => {
        if (!isObject(row) || !isObject(row.item)) return row;
        return { ...row, item: compactRecordTurnItem(row.item, subagentState, ids) };
      });
    }
  }
  if (Array.isArray(out.turnItems) && out.turnItems.length > 0) {
    const subagentState: JsonObject = {};
    out.turnItems = out.turnItems.map((item) =>
      isObject(item) ? compactRecordTurnItem(item, subagentState, ids) : item,
    );
  }
  if (isProjection) {
    for (const arrayKey of PROJECTION_ARRAY_KEYS) {
      const value = out[arrayKey];
      if (Array.isArray(value) && value.length === 0) {
        delete out[arrayKey];
      }
    }
  }
  return out;
}

function expandContainerRecords(
  container: JsonObject,
  isProjection: boolean,
  ids?: ReadonlyArray<unknown>,
): void {
  if (isProjection) {
    for (const arrayKey of PROJECTION_ARRAY_KEYS) {
      if (!(arrayKey in container)) container[arrayKey] = [];
    }
  }
  if (Array.isArray(container.messages)) {
    const inherited: JsonObject = { runId: null, nodeId: null };
    const ts: TimestampDeltaState = { ms: undefined };
    for (const entry of container.messages) {
      if (!isObject(entry)) continue;
      restoreInheritedField(entry, inherited, "threadId");
      restoreInheritedField(entry, inherited, "runId");
      restoreInheritedField(entry, inherited, "nodeId");
      if (!("attachments" in entry)) entry.attachments = [];
      if (!("streaming" in entry)) entry.streaming = false;
      if ("updatedAt" in entry) entry.updatedAt = decodeDeltaTimestamp(entry.updatedAt, ts);
      if (!("createdAt" in entry) && typeof entry.updatedAt === "string") {
        entry.createdAt = entry.updatedAt;
      }
    }
  }
  if (Array.isArray(container.subagents)) {
    const inherited: JsonObject = { runId: null };
    const ts: TimestampDeltaState = { ms: undefined };
    for (const entry of container.subagents) {
      if (!isObject(entry)) continue;
      restoreInheritedField(entry, inherited, "threadId");
      restoreInheritedField(entry, inherited, "runId");
      restoreInheritedField(entry, inherited, "parentNodeId");
      restoreInheritedField(entry, inherited, "driver");
      restoreInheritedField(entry, inherited, "providerInstanceId");
      if (!("origin" in entry)) entry.origin = "app_owned";
      if (!("status" in entry)) entry.status = "completed";
      if (!("childThreadId" in entry)) entry.childThreadId = null;
      if (entry.promptOmitted === true && !("prompt" in entry)) entry.prompt = "";
      if (entry.resultOmitted === true && !("result" in entry)) entry.result = null;
      if ("updatedAt" in entry) entry.updatedAt = decodeDeltaTimestamp(entry.updatedAt, ts);
      if (typeof entry.updatedAt === "string") {
        if (!("startedAt" in entry)) entry.startedAt = entry.updatedAt;
        if (!("completedAt" in entry)) entry.completedAt = entry.updatedAt;
      }
    }
  }
  if (Array.isArray(container.checkpoints)) {
    const inherited: JsonObject = { runId: null };
    const ts: TimestampDeltaState = { ms: undefined };
    for (const entry of container.checkpoints) {
      if (!isObject(entry)) continue;
      restoreInheritedField(entry, inherited, "threadId");
      restoreInheritedField(entry, inherited, "runId");
      restoreInheritedField(entry, inherited, "nodeId");
      restoreInheritedField(entry, inherited, "scopeId");
      if (!("status" in entry)) entry.status = "ready";
      if (!("files" in entry)) entry.files = [];
      if ("capturedAt" in entry) entry.capturedAt = decodeDeltaTimestamp(entry.capturedAt, ts);
    }
  }
  if (Array.isArray(container.runs)) {
    const inherited: JsonObject = {};
    const ts: TimestampDeltaState = { ms: undefined };
    for (const entry of container.runs) {
      if (!isObject(entry)) continue;
      restoreInheritedField(entry, inherited, "threadId");
      restoreInheritedField(entry, inherited, "providerInstanceId");
      if (!("status" in entry)) entry.status = "completed";
      if ("requestedAt" in entry) entry.requestedAt = decodeDeltaTimestamp(entry.requestedAt, ts);
      if (typeof entry.requestedAt === "string") {
        if (!("startedAt" in entry)) entry.startedAt = entry.requestedAt;
        if (!("completedAt" in entry)) entry.completedAt = entry.requestedAt;
      }
    }
  }
  for (const arrayKey of ["items", "visibleTurnItems"] as const) {
    const arr = container[arrayKey];
    if (Array.isArray(arr)) {
      const subagentState: JsonObject = {};
      for (const row of arr) {
        if (isObject(row) && isObject(row.item)) {
          expandRecordTurnItem(row.item, subagentState, ids);
        }
      }
    }
  }
  if (Array.isArray(container.turnItems)) {
    const subagentState: JsonObject = {};
    for (const item of container.turnItems) {
      if (isObject(item)) expandRecordTurnItem(item, subagentState, ids);
    }
  }
}

const TEXT_DELTA_TARGETS = ["message", "turn-item", "plan"] as const;

function encodeCompactTextDelta(encoded: JsonObject): unknown {
  const { compactDelta: _compactDelta, ...rest } = encoded;
  const targetCode = TEXT_DELTA_TARGETS.indexOf(rest.target as (typeof TEXT_DELTA_TARGETS)[number]);
  if (
    targetCode < 0 ||
    typeof rest.sequence !== "number" ||
    typeof rest.id !== "string" ||
    typeof rest.offset !== "number" ||
    typeof rest.chunk !== "string"
  ) {
    return rest;
  }
  const occurredAtMs = toCanonicalIsoMs(rest.occurredAt);
  if (occurredAtMs === undefined || !Number.isSafeInteger(occurredAtMs)) return rest;
  let flags = rest.done === true ? 1 : 0;
  const trailing: Array<unknown> = [];
  let baseMs = occurredAtMs;
  if (typeof rest.updatedAt === "string") {
    const updatedAtMs = toCanonicalIsoMs(rest.updatedAt);
    if (
      updatedAtMs === undefined ||
      !Number.isSafeInteger(updatedAtMs) ||
      !Number.isSafeInteger(updatedAtMs - occurredAtMs)
    ) {
      return rest;
    }
    const delta = updatedAtMs - occurredAtMs;
    if (delta === 0) {
      flags |= 16;
    } else {
      flags |= 2;
      trailing.push(delta);
    }
    baseMs = updatedAtMs;
  }
  if (typeof rest.mirrorItemId === "string") {
    flags |= 4;
    trailing.push(rest.mirrorItemId);
  }
  if (typeof rest.mirrorUpdatedAt === "string") {
    const mirrorMs = toCanonicalIsoMs(rest.mirrorUpdatedAt);
    if (
      mirrorMs === undefined ||
      !Number.isSafeInteger(mirrorMs) ||
      !Number.isSafeInteger(mirrorMs - baseMs)
    ) {
      return rest;
    }
    const delta = mirrorMs - baseMs;
    if (delta === 0) {
      flags |= 32;
    } else {
      flags |= 8;
      trailing.push(delta);
    }
  }
  return {
    d: [
      targetCode,
      rest.sequence,
      rest.id,
      rest.offset,
      rest.chunk,
      occurredAtMs,
      flags,
      ...trailing,
    ],
  };
}

function decodeCompactTextDelta(tuple: ReadonlyArray<unknown>): JsonObject | null {
  if (tuple.length < 7) return null;
  const target = TEXT_DELTA_TARGETS[tuple[0] as number];
  const sequence = tuple[1];
  const id = tuple[2];
  const offset = tuple[3];
  const chunk = tuple[4];
  const occurredAtMs = tuple[5];
  const flags = tuple[6];
  if (
    target === undefined ||
    typeof sequence !== "number" ||
    typeof id !== "string" ||
    typeof offset !== "number" ||
    typeof chunk !== "string" ||
    typeof occurredAtMs !== "number" ||
    typeof flags !== "number"
  ) {
    return null;
  }
  const occurredAt = DateTime.formatIso(DateTime.makeUnsafe(occurredAtMs));
  const out: JsonObject = {
    kind: "text-delta",
    target,
    sequence,
    id,
    offset,
    chunk,
    occurredAt,
  };
  let cursor = 7;
  let baseMs = occurredAtMs;
  if ((flags & 1) !== 0) out.done = true;
  if ((flags & 16) !== 0) {
    out.updatedAt = occurredAt;
  } else if ((flags & 2) !== 0) {
    const delta = tuple[cursor++];
    if (typeof delta !== "number") return null;
    baseMs = occurredAtMs + delta;
    out.updatedAt = DateTime.formatIso(DateTime.makeUnsafe(baseMs));
  }
  if ((flags & 4) !== 0) {
    const mirrorItemId = tuple[cursor++];
    if (typeof mirrorItemId !== "string") return null;
    out.mirrorItemId = mirrorItemId;
  }
  if ((flags & 32) !== 0) {
    out.mirrorUpdatedAt = DateTime.formatIso(DateTime.makeUnsafe(baseMs));
  } else if ((flags & 8) !== 0) {
    const delta = tuple[cursor++];
    if (typeof delta !== "number") return null;
    out.mirrorUpdatedAt = DateTime.formatIso(DateTime.makeUnsafe(baseMs + delta));
  }
  return out;
}

/**
 * Adds the optional ID table, optional lossless turn-item field compaction, and optional v2
 * record compaction to a snapshot-shaped schema. `container` returns the key whose value holds
 * the records, `null` when records sit at the top level, or `undefined` when the value has no
 * records (other stream item kinds).
 */
export const withRecordIdTable = <S extends Schema.Top>(
  schema: S,
  container: (value: JsonObject) => string | null | undefined,
) => {
  const codec = Schema.toCodecJson(schema);
  type Encoded = typeof codec.Encoded;
  return ParsedJson.pipe(
    Schema.decodeTo(codec, {
      decode: SchemaGetter.transform((raw: unknown): Encoded => {
        if (!isObject(raw)) return raw as Encoded;
        if (Array.isArray(raw.d)) {
          const expanded = decodeCompactTextDelta(raw.d);
          if (expanded !== null) return expanded as Encoded;
        }
        const hasIds = Array.isArray(raw.ids);
        const hasCompactItems = raw.compactItemFields === true;
        const hasCompactRecords = raw.compactRecords === true;
        if (!hasIds && !hasCompactItems && !hasCompactRecords) return raw as Encoded;
        const ids: ReadonlyArray<unknown> | undefined = hasIds
          ? (raw.ids as ReadonlyArray<unknown>)
          : undefined;
        if (hasIds) delete raw.ids;
        if (hasCompactItems) delete raw.compactItemFields;
        if (hasCompactRecords) delete raw.compactRecords;
        const key = container(raw);
        const target = key === null ? raw : key === undefined ? undefined : raw[key];
        if (isObject(target)) {
          // Expand compact records and item fields BEFORE ID expansion so omitted fields
          // inherit interned ID indices and get expanded together with their source IDs.
          if (hasCompactRecords) expandContainerRecords(target, key === "projection", ids);
          if (hasCompactItems) expandContainerItemFields(target);
          if (ids !== undefined) expandRecordIds(target, ids);
        }
        return raw as Encoded;
      }),
      encode: SchemaGetter.transform((encoded: Encoded): unknown => {
        if (!isObject(encoded)) return encoded;
        if (encoded.kind === "text-delta" && encoded.compactDelta === true) {
          return encodeCompactTextDelta(encoded);
        }
        const wantIds = encoded.idTable === true;
        const wantCompactItems = encoded.compactItemFields === true;
        const wantCompactRecords = encoded.compactRecords === true;
        if (!wantIds && !wantCompactItems && !wantCompactRecords) return encoded;
        const {
          idTable: _idTable,
          compactItemFields: _compactItemFields,
          compactRecords: _compactRecords,
          ...rest
        } = encoded;
        const key = container(rest);
        if (key === undefined) return rest;
        const target = key === null ? rest : rest[key];
        if (!isObject(target)) return rest;
        const ids: Array<string | number> = [];
        let nextTarget = wantIds ? internRecordIds(target, ids) : target;
        if (wantCompactItems) {
          nextTarget = compactContainerItemFields(nextTarget);
        }
        if (wantCompactRecords) {
          nextTarget = compactContainerRecords(
            nextTarget,
            key === "projection",
            wantIds ? ids : undefined,
          );
        }
        const markers = {
          ...(wantIds ? { ids } : {}),
          ...(wantCompactItems ? { compactItemFields: true as const } : {}),
          ...(wantCompactRecords ? { compactRecords: true as const } : {}),
        };
        if (key === null) return { ...nextTarget, ...markers };
        return { ...rest, [key]: nextTarget, ...markers };
      }),
    }),
  );
};
