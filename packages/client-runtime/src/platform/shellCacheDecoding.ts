import { OrchestrationV2ThreadShellJson } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import { StoredOrchestrationShellSnapshot } from "./orchestrationCache.ts";

const decodeEnvelope = Schema.decodeUnknownEffect(
  StoredOrchestrationShellSnapshot.mapFields((fields) => ({
    ...fields,
    snapshot: fields.snapshot.mapFields((snapshotFields) => ({
      ...snapshotFields,
      threads: Schema.Array(Schema.Unknown),
      archivedThreads: Schema.Array(Schema.Unknown),
    })),
  })),
);
const decodeRow = Schema.decodeUnknownEffect(OrchestrationV2ThreadShellJson);

const FALLBACK = Symbol("fallback");
type ReadMemo = Map<string, unknown>;
type Reader = (value: unknown, memo: ReadMemo) => unknown;

const fields = OrchestrationV2ThreadShellJson.fields;

function literalsOf(ast: SchemaAST.AST): ReadonlyArray<unknown> {
  if (ast.encoding !== undefined || ast.checks !== undefined) {
    throw new Error("Shell row literal fields must be plain literals.");
  }
  if (SchemaAST.isLiteral(ast)) return [ast.literal];
  if (SchemaAST.isNull(ast)) return [null];
  if (SchemaAST.isUndefined(ast)) return [];
  if (SchemaAST.isUnion(ast)) return ast.types.flatMap(literalsOf);
  throw new Error("Shell row literal fields must be plain literals.");
}

const oneOf = (schema: Schema.Top): Reader => {
  const values = new Set(literalsOf(schema.ast));
  return (value) => (values.has(value) ? value : FALLBACK);
};

const isVisibleAscii = (code: number) => code > 0x20 && code < 0x7f;
// Visible ASCII edges mean trimming and blank checks leave the string unchanged.
const trimmed: Reader = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  isVisibleAscii(value.charCodeAt(0)) &&
  isVisibleAscii(value.charCodeAt(value.length - 1))
    ? value
    : FALLBACK;
const string: Reader = (value) => (typeof value === "string" ? value : FALLBACK);
const boolean: Reader = (value) => (typeof value === "boolean" ? value : FALLBACK);
const count: Reader = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : FALLBACK;
const nullOnly: Reader = (value) => (value === null ? null : FALLBACK);
const emptyArray: Reader = (value) => (Array.isArray(value) && value.length === 0 ? [] : FALLBACK);
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// Same result as Schema.DateTimeUtcFromString, which parses a zoned string with `new Date`.
const time: Reader = (value) => {
  if (typeof value !== "string") return FALLBACK;
  if (ISO_UTC.test(value)) {
    const epochMillis = Date.parse(value);
    return Number.isNaN(epochMillis) ? FALLBACK : DateTime.makeUnsafe(epochMillis);
  }
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.toUtc(parsed.value) : FALLBACK;
};
const nullOr =
  (read: Reader): Reader =>
  (value, memo) =>
    value === null ? null : read(value, memo);

/** Runs the field's own codec, reusing results for identical raw values within one read. */
const codec = (
  name: string,
  schema: Schema.ConstraintDecoder<unknown>,
  memoize: boolean,
): Reader => {
  const decode = Schema.decodeUnknownExit(schema);
  const run = (value: unknown) => {
    const exit = decode(value);
    return Exit.isSuccess(exit) ? exit.value : FALLBACK;
  };
  if (!memoize) return run;
  return (value, memo) => {
    const key =
      typeof value === "string" ? `${name}\u0001${value}` : `${name}\u0000${JSON.stringify(value)}`;
    if (memo.has(key)) return memo.get(key);
    const decoded = run(value);
    if (decoded !== FALLBACK) memo.set(key, decoded);
    return decoded;
  };
};

const providerInstanceId = codec("providerInstanceId", fields.providerInstanceId, true);
const providerInstanceHistory: Reader = (value, memo) => {
  if (!Array.isArray(value)) return FALLBACK;
  const ids: Array<unknown> = [];
  for (const id of value) {
    const decoded = providerInstanceId(id, memo);
    if (decoded === FALLBACK) return FALLBACK;
    ids.push(decoded);
  }
  return ids;
};
const tags: Reader = (value) =>
  Array.isArray(value) && value.every((tag) => typeof tag === "string") ? value.slice() : FALLBACK;
const relationship = oneOf(fields.lineage.fields.relationshipToParent);
const nullableTrimmed = nullOr(trimmed);
// Only the three required lineage keys; side chats and workflow steps use the codec.
const lineage: Reader = (value, memo) => {
  if (!Predicate.isObject(value)) return FALLBACK;
  let keys = 0;
  for (const _key in value) keys += 1;
  if (keys !== 3) return FALLBACK;
  const parentThreadId = nullableTrimmed(value.parentThreadId, memo);
  const relationshipToParent = relationship(value.relationshipToParent, memo);
  const rootThreadId = trimmed(value.rootThreadId, memo);
  return parentThreadId === FALLBACK ||
    relationshipToParent === FALLBACK ||
    rootThreadId === FALLBACK
    ? FALLBACK
    : { parentThreadId, relationshipToParent, rootThreadId };
};

/**
 * How the cache reads each field of a common row without the row codec. `null` fields fall
 * back to the codec whenever present. Each reader accepts only values the codec decodes the
 * same way and returns FALLBACK for anything else.
 */
const ROW_READERS: { readonly [K in keyof typeof fields]: Reader | null } = {
  createdBy: oneOf(fields.createdBy),
  creationSource: oneOf(fields.creationSource),
  id: trimmed,
  projectId: trimmed,
  title: string,
  providerInstanceId,
  modelSelection: codec("modelSelection", fields.modelSelection, true),
  runtimeMode: oneOf(fields.runtimeMode),
  interactionMode: oneOf(fields.interactionMode),
  branch: nullableTrimmed,
  worktreePath: nullableTrimmed,
  linkedPullRequest: nullOnly,
  pullRequests: null,
  branchPullRequest: nullOnly,
  issues: emptyArray,
  lineage,
  forkedFrom: nullOnly,
  activeProviderThreadId: nullableTrimmed,
  historyOrigin: oneOf(fields.historyOrigin),
  linkOrigin: null,
  delegatedFrom: null,
  workflowRun: null,
  handoff: null,
  latestRunId: nullableTrimmed,
  latestRunRequestedAt: nullOr(time),
  latestRunStartedAt: nullOr(time),
  latestRunCompletedAt: nullOr(time),
  latestRunStopRequested: boolean,
  latestRunBackgroundWake: boolean,
  latestRunQuiet: boolean,
  activeRunId: nullableTrimmed,
  activityRunStartedAt: nullOr(time),
  activityRunStatus: oneOf(fields.activityRunStatus),
  blockedOnThreadWait: boolean,
  handoffBlocked: oneOf(fields.handoffBlocked),
  status: oneOf(fields.status),
  lastError: nullOr(string),
  lastErrorClass: oneOf(fields.lastErrorClass),
  lastErrorCode: nullOr(string),
  usageLimitResetAt: nullOr(string),
  pendingRuntimeRequest: nullOnly,
  pendingGuestMessageCount: count,
  latestVisibleMessage: nullOnly,
  latestUserMessageAt: nullOr(time),
  latestUserAuthoredMessageAt: nullOr(time),
  hasActionableProposedPlan: boolean,
  pendingBackgroundTasks: emptyArray,
  runningSubagentCount: count,
  providerInstanceHistory,
  goal: nullOnly,
  itemCount: count,
  visibleItemCount: count,
  createdAt: time,
  updatedAt: time,
  archivedAt: nullOr(time),
  settledOverride: oneOf(fields.settledOverride),
  settledAt: nullOr(time),
  unsettledAt: nullOr(time),
  snoozedUntil: nullOr(time),
  snoozedAt: nullOr(time),
  limitRecovery: nullOnly,
  pinnedAt: nullOr(time),
  autoSettleDisabledAt: nullOr(time),
  pinOrderKey: nullableTrimmed,
  activeOrderKey: nullableTrimmed,
  activeOrderAt: nullOr(time),
  tags,
  group: codec("group", fields.group, true),
  toolOverrides: null,
  lastVisitedAt: nullOr(time),
  opens: codec("opens", fields.opens, false),
  titleRegeneration: nullOnly,
  lastTitleRegeneration: nullOnly,
  deletedAt: nullOr(time),
};

// The row codec fills these when absent.
const ABSENT_DEFAULTS: ReadonlyArray<readonly [keyof typeof fields, () => unknown]> = [
  ["pendingBackgroundTasks", () => []],
  ["providerInstanceHistory", () => []],
];

const ROW_PLAN = new Map(
  (Object.keys(fields) as Array<keyof typeof fields>).flatMap((key) => {
    const read = ROW_READERS[key];
    return read === null
      ? []
      : [[key as string, { read, required: !SchemaAST.isOptional(fields[key].ast) }] as const];
  }),
);
let REQUIRED_FIELDS = 0;
for (const field of ROW_PLAN.values()) if (field.required) REQUIRED_FIELDS += 1;

const changedKeys: Array<string> = [];
const changedValues: Array<unknown> = [];

/** Decodes a parsed row in place, or returns undefined and leaves it untouched for the codec. */
function readCommonRow(row: unknown, memo: ReadMemo): OrchestrationV2ThreadShellJson | undefined {
  if (!Predicate.isObject(row)) return undefined;
  let required = 0;
  let changed = 0;
  for (const key in row) {
    const field = ROW_PLAN.get(key);
    const value = row[key];
    if (field === undefined || value === undefined) return undefined;
    const decoded = field.read(value, memo);
    if (decoded === FALLBACK) return undefined;
    if (decoded !== value) {
      changedKeys[changed] = key;
      changedValues[changed] = decoded;
      changed += 1;
    }
    if (field.required) required += 1;
  }
  if (required !== REQUIRED_FIELDS) return undefined;
  for (let index = 0; index < changed; index += 1) row[changedKeys[index]!] = changedValues[index];
  changedValues.fill(undefined, 0, changed);
  for (const [key, fill] of ABSENT_DEFAULTS) if (!(key in row)) row[key] = fill();
  // Every field above went through a reader that accepts only what the row codec accepts.
  return row as OrchestrationV2ThreadShellJson;
}

/**
 * Decodes a parsed stored shell like `StoredOrchestrationShellSnapshot`, reading common rows
 * directly and passing any other row, untouched, to the row codec.
 */
export const decodeStoredShellRows = Effect.fnUntraced(function* (parsed: unknown) {
  const envelope = yield* decodeEnvelope(parsed);
  const memo: ReadMemo = new Map();
  const readRows = Effect.fnUntraced(function* (rows: ReadonlyArray<unknown>) {
    const decoded: Array<OrchestrationV2ThreadShellJson> = [];
    for (const row of rows) decoded.push(readCommonRow(row, memo) ?? (yield* decodeRow(row)));
    return decoded;
  });
  const threads = yield* readRows(envelope.snapshot.threads);
  const archivedThreads = yield* readRows(envelope.snapshot.archivedThreads);
  return { ...envelope, snapshot: { ...envelope.snapshot, threads, archivedThreads } };
});
