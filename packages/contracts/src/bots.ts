import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { WorkflowRunStatus } from "./workflow.ts";

const BOT_NAME_PATTERN = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/u;
const BOT_BASE_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/u;
const BOT_ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[/\\]|\\\\[^\\/]+[/\\][^\\/]+)/u;
const BOT_REPORT_PREFIX = /^\s*\[bot report/iu;
const BOT_ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/gu;

export const BOT_MESSAGE_MAX_CHARS = 16_000;
export const KEEPERLESS_ROOM_GUARD_MESSAGE =
  "This room has no keeper; send messages from the Bots panel.";

/** Shared [bot report loop-guard matcher: NFKC-normalized with zero-width characters stripped. */
export function isBotReportText(text: string): boolean {
  return BOT_REPORT_PREFIX.test(text.normalize("NFKC").replace(BOT_ZERO_WIDTH, ""));
}

export const BotProjectPath = Schema.String.check(
  Schema.makeFilter((value) => BOT_ABSOLUTE_PATH.test(value), {
    expected: "an absolute project path",
  }),
);
export type BotProjectPath = typeof BotProjectPath.Type;

export const BotName = Schema.String.check(
  Schema.makeFilter((value) => BOT_NAME_PATTERN.test(value) && value !== "all", {
    expected:
      'a bot name of 1 to 32 lowercase letters, digits, and dashes (not "all", ending in a letter or digit)',
  }),
);
export type BotName = typeof BotName.Type;

export const BotBaseBranch = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      BOT_BASE_PATTERN.test(value) &&
      !value.includes("..") &&
      !value.includes("//") &&
      !value.endsWith("/") &&
      !value.endsWith(".") &&
      !/(^|\/)\./u.test(value) &&
      !/\.lock(\/|$)/u.test(value),
    { expected: "a valid origin branch name" },
  ),
);
export type BotBaseBranch = typeof BotBaseBranch.Type;

export const BotDeliver = Schema.Literals(["answer", "branch", "pr"]);
export type BotDeliver = typeof BotDeliver.Type;

export const BotAgentOption = Schema.Struct({
  id: Schema.String,
  value: Schema.Union([Schema.String, Schema.Number, Schema.Boolean]),
});
export type BotAgentOption = typeof BotAgentOption.Type;

export const BotAgent = Schema.Struct({
  instanceId: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString,
  options: Schema.optional(Schema.Array(BotAgentOption)),
  ceiling: Schema.optional(Schema.Boolean),
});
export type BotAgent = typeof BotAgent.Type;

const BotPositiveUsd = Schema.Number.check(
  Schema.isFinite(),
  Schema.makeFilter((value) => Math.floor(value * 100 + 1e-9) > 0, {
    expected: "a dollar amount of $0.01 or more",
  }),
);

export const BotTaskUsd = Schema.Union([BotPositiveUsd, Schema.Literal("none")]);
export type BotTaskUsd = typeof BotTaskUsd.Type;

// A field it doesn't know is refused, not dropped: a misspelling would otherwise save the default
// (BOTS.md). The decoder's own excess-property option is per call, so the schema checks its keys.
const refusingUnknownFields = <Entry extends Schema.Struct<Schema.Struct.Fields>>(
  entry: Entry,
): Schema.Codec<
  Entry["Type"],
  Entry["Encoded"],
  Entry["DecodingServices"],
  Entry["EncodingServices"]
> =>
  Schema.StructWithRest(entry, [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter(
      (record: object) => Object.keys(record).every((key) => Object.hasOwn(entry.fields, key)),
      { expected: `only the fields ${Object.keys(entry.fields).join(", ")}` },
    ),
  );

const BotAgentInput = refusingUnknownFields(BotAgent);

export const BotBudgetInput = refusingUnknownFields(
  Schema.Struct({
    taskUsd: Schema.optional(BotTaskUsd),
    dayUsd: Schema.optional(BotPositiveUsd),
  }),
);
export type BotBudgetInput = typeof BotBudgetInput.Type;

export const BotBudget = Schema.Struct({
  taskUsd: BotTaskUsd,
  dayUsd: BotPositiveUsd,
});
export type BotBudget = typeof BotBudget.Type;

/** The MCP servers a bot's tasks get, by name, and no other of the project's. Absent, the project's own. */
export const BotTools = Schema.Struct({ mcp: Schema.Array(TrimmedNonEmptyString) });
export type BotTools = typeof BotTools.Type;

/** The machine a bot's runs go to: a linked machine's environment id, or "here". Absent, the one with most room. */
export const BotMachine = TrimmedNonEmptyString;
/** The platform a bot's runs need, such as macOS for an Apple build. Absent, any. */
export const BotRunsOn = Schema.Literals(["macos", "linux"]);
export type BotRunsOn = typeof BotRunsOn.Type;
/** The linked machine whose accounts push a pinned bot's pull request: the one it's pinned to, named to say so. */
export const BotPushFrom = TrimmedNonEmptyString;

export const BotRecordInput = refusingUnknownFields(
  Schema.Struct({
    project: BotProjectPath,
    agent: BotAgentInput,
    instructions: TrimmedNonEmptyString,
    base: Schema.optional(BotBaseBranch),
    deliver: Schema.optional(BotDeliver),
    budget: Schema.optional(BotBudgetInput),
    listen: Schema.optional(Schema.Boolean),
    /** Whether a posted answer pushes to the owner's phone (OwnPush, FORK.md "Push"). */
    notify: Schema.optional(Schema.Boolean),
    tools: Schema.optional(refusingUnknownFields(BotTools)),
    machine: Schema.optional(BotMachine),
    runsOn: Schema.optional(BotRunsOn),
    pushFrom: Schema.optional(BotPushFrom),
  }),
);
export type BotRecordInput = typeof BotRecordInput.Type;

export const BotRecord = Schema.Struct({
  name: BotName,
  project: BotProjectPath,
  agent: BotAgent,
  instructions: Schema.String,
  base: Schema.String,
  deliver: BotDeliver,
  budget: BotBudget,
  listen: Schema.Boolean,
  notify: Schema.optional(Schema.Boolean),
  tools: Schema.optional(BotTools),
  machine: Schema.optional(BotMachine),
  runsOn: Schema.optional(BotRunsOn),
  pushFrom: Schema.optional(BotPushFrom),
});
export type BotRecord = typeof BotRecord.Type;

export const BotSpentDay = Schema.Struct({
  pricedUsd: Schema.Number,
  unpriced: Schema.Boolean,
  runs: Schema.Array(Schema.String),
});
export type BotSpentDay = typeof BotSpentDay.Type;

export const BotDayReached = Schema.Struct({
  spentUsd: Schema.Number,
  dayUsd: Schema.Number,
  unknown: Schema.Boolean,
});
export type BotDayReached = typeof BotDayReached.Type;

export const BotActiveRun = Schema.Struct({
  runId: Schema.String,
  title: Schema.String,
  status: WorkflowRunStatus,
  detail: Schema.NullOr(Schema.String),
  startedAt: Schema.String,
  updatedAt: Schema.String,
});
export type BotActiveRun = typeof BotActiveRun.Type;

export const BotListItem = Schema.Struct({
  name: Schema.String,
  record: Schema.NullOr(BotRecord),
  problems: Schema.Array(Schema.String),
  spentToday: Schema.NullOr(BotSpentDay),
  dayReached: Schema.NullOr(BotDayReached),
  activeRuns: Schema.Array(BotActiveRun),
  /** The stored record as listed: an editor hands it back to `bots.set` so a save made from an older one is refused. */
  revision: Schema.optional(Schema.String),
});
export type BotListItem = typeof BotListItem.Type;

export const BotRoom = Schema.Struct({
  threadId: Schema.String,
  environment: Schema.optional(Schema.String),
  /** False for rooms opened through the app without a keeper agent; true for room-open keeper rooms. */
  keeper: Schema.Boolean,
});
export type BotRoom = typeof BotRoom.Type;

export const BotsListInput = Schema.Struct({
  project: BotProjectPath,
});
export type BotsListInput = typeof BotsListInput.Type;

export const BotsListResult = Schema.Struct({
  project: Schema.String,
  projectTag: Schema.String,
  workflowsEnabled: Schema.Boolean,
  roomWorkflowRegistered: Schema.Boolean,
  botWorkflowRegistered: Schema.Boolean,
  room: Schema.NullOr(BotRoom),
  roomClaimedBy: Schema.NullOr(Schema.String),
  day: Schema.String,
  /** Authoritative provider instance ids on this server that enforce per-task spend ceilings. */
  ceilingInstanceIds: Schema.optional(Schema.Array(Schema.String)),
  bots: Schema.Array(BotListItem),
  /** Why the list is empty when the path isn't a registered project; read from the registry alone, never the disk. */
  unregistered: Schema.optional(Schema.String),
});
export type BotsListResult = typeof BotsListResult.Type;

export const BotsSetInput = Schema.Struct({
  name: BotName,
  record: BotRecordInput,
  /** The `revision` the edit was opened from; a bot changed or deleted since is refused (`stale`). Absent: no check. */
  expectedRevision: Schema.optional(Schema.String),
});
export type BotsSetInput = typeof BotsSetInput.Type;

export const BotsSetResult = Schema.Struct({
  bot: BotRecord,
});
export type BotsSetResult = typeof BotsSetResult.Type;

export const BotsDeleteInput = Schema.Struct({
  project: BotProjectPath,
  name: BotName,
});
export type BotsDeleteInput = typeof BotsDeleteInput.Type;

export const BotsDeleteResult = Schema.Struct({
  deleted: Schema.Boolean,
});
export type BotsDeleteResult = typeof BotsDeleteResult.Type;

export const BotsOpenRoomInput = Schema.Struct({
  project: BotProjectPath,
});
export type BotsOpenRoomInput = typeof BotsOpenRoomInput.Type;

export const BotsOpenRoomResult = Schema.Struct({
  room: BotRoom,
});
export type BotsOpenRoomResult = typeof BotsOpenRoomResult.Type;

export const BotRoomMessageText = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      value.length <= BOT_MESSAGE_MAX_CHARS && value.trim() !== "" && !isBotReportText(value),
    {
      expected: `a non-blank message up to ${BOT_MESSAGE_MAX_CHARS} characters that does not start with [bot report`,
    },
  ),
);
export type BotRoomMessageText = typeof BotRoomMessageText.Type;

export const BotsSendInput = Schema.Struct({
  project: BotProjectPath,
  text: BotRoomMessageText,
  idempotencyKey: Schema.optional(TrimmedNonEmptyString),
});
export type BotsSendInput = typeof BotsSendInput.Type;

export const BotsSendResult = Schema.Struct({
  runId: Schema.String,
  kind: Schema.Literals(["message", "stop", "usage"]),
  posted: Schema.optional(Schema.Boolean),
  postError: Schema.optional(Schema.String),
});
export type BotsSendResult = typeof BotsSendResult.Type;

/** An item of the owner's memory: what a bot saw (`seen`), a task (`task`), or a line it kept (`fact`). */
export const BotMemoryItem = Schema.Struct({
  key: Schema.String,
  kind: Schema.Literals(["task", "seen", "fact"]),
  bot: Schema.String,
  project: Schema.String,
  run: Schema.String,
  at: Schema.String,
  /** The MCP servers it came from. */
  sources: Schema.Array(Schema.String),
  text: Schema.String,
  /** A secret was taken out of it. */
  redacted: Schema.Boolean,
});
export type BotMemoryItem = typeof BotMemoryItem.Type;

export const BotsMemoryListInput = Schema.Struct({
  bot: Schema.optional(BotName),
  project: Schema.optional(BotProjectPath),
  text: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  /** The last key of the page before. */
  before: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
});
export type BotsMemoryListInput = typeof BotsMemoryListInput.Type;

export const BotsMemoryListResult = Schema.Struct({
  items: Schema.Array(BotMemoryItem),
  next: Schema.NullOr(Schema.String),
  /** How many items there are, and how many are kept before the oldest go. */
  total: Schema.Number,
  cap: Schema.Number,
  recording: Schema.Boolean,
});
export type BotsMemoryListResult = typeof BotsMemoryListResult.Type;

export const BotsMemoryUpdateInput = Schema.Struct({
  key: TrimmedNonEmptyString,
  text: Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(4000)),
});
export type BotsMemoryUpdateInput = typeof BotsMemoryUpdateInput.Type;

export const BotsMemoryUpdateResult = Schema.Struct({
  item: BotMemoryItem,
  /** False when a reader still held the database's log, so the old text waits there for the next checkpoint. */
  walCleared: Schema.Boolean,
});
export type BotsMemoryUpdateResult = typeof BotsMemoryUpdateResult.Type;

export const BotsMemoryDeleteInput = Schema.Struct({ key: TrimmedNonEmptyString });
export type BotsMemoryDeleteInput = typeof BotsMemoryDeleteInput.Type;

export const BotsMemoryDeleteResult = Schema.Struct({
  removed: Schema.Boolean,
  walCleared: Schema.Boolean,
});
export type BotsMemoryDeleteResult = typeof BotsMemoryDeleteResult.Type;

/** Deleting all of it is said in words, so it's never one stray call. */
export const BotsMemoryDeleteAllInput = Schema.Struct({
  confirm: Schema.Literal("delete all memory"),
});
export type BotsMemoryDeleteAllInput = typeof BotsMemoryDeleteAllInput.Type;

export const BotsMemoryDeleteAllResult = Schema.Struct({
  items: Schema.Number,
  /** Bots whose own lines (`bots/<name>/memory`) went too. */
  botMemories: Schema.Number,
  walCleared: Schema.Boolean,
});
export type BotsMemoryDeleteAllResult = typeof BotsMemoryDeleteAllResult.Type;

export const BotsMemorySetRecordingInput = Schema.Struct({ enabled: Schema.Boolean });
export type BotsMemorySetRecordingInput = typeof BotsMemorySetRecordingInput.Type;

export const BotsMemorySetRecordingResult = Schema.Struct({ recording: Schema.Boolean });
export type BotsMemorySetRecordingResult = typeof BotsMemorySetRecordingResult.Type;

export class BotsRequestError extends Schema.TaggedError<BotsRequestError>()("BotsRequestError", {
  message: Schema.String,
  /** The bot changed since the edit was opened: the client reloads it rather than retry the same draft. */
  stale: Schema.optional(Schema.Literal(true)),
}) {}
