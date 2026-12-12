import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A bot file's stem. A plain file name, so `<botsDirectory>/<id>.md` never leaves the directory. */
export const ForkBotId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
);
export type ForkBotId = typeof ForkBotId.Type;

/** One declared handoff from a bot brief's `Lanes and handoffs` section to another bot. */
export const ForkBotLane = Schema.Struct({
  targetId: ForkBotId,
  /** Short topic or rule from the table row or bullet, when present. */
  topic: Schema.optional(Schema.String),
  /** Direction relative to this bot: outbound (hands off to target), inbound (receives from target), or both. */
  direction: Schema.optional(Schema.Literals(["outbound", "inbound", "both"])),
});
export type ForkBotLane = typeof ForkBotLane.Type;

/** One bot file, as the sidebar and breadcrumb show it. The brief body stays on the server. */
export const ForkBot = Schema.Struct({
  id: ForkBotId,
  name: Schema.String,
  /** A lucide icon name from frontmatter. */
  icon: Schema.optional(Schema.String),
  color: Schema.optional(Schema.String),
  /** Bots that share a group render together under one sidebar row. */
  group: Schema.optional(Schema.String),
  /** This bot's thread is its group's row. */
  lead: Schema.optional(Schema.Boolean),
  /** Bots this brief links to by file path, the map's edges. */
  links: Schema.optional(Schema.Array(ForkBotId)),
  /** Declared handoffs parsed from the brief's `Lanes and handoffs` section. */
  lanes: Schema.optional(Schema.Array(ForkBotLane)),
  /** Absolute path, for the file viewer. */
  path: Schema.String,
});
export type ForkBot = typeof ForkBot.Type;

export const ForkBotsListResult = Schema.Struct({
  /** Null while the bots directory setting is empty. */
  directory: Schema.NullOr(Schema.String),
  bots: Schema.Array(ForkBot),
});
export type ForkBotsListResult = typeof ForkBotsListResult.Type;

/** The last reply to a run the user started on a bot thread, which stays news until they visit. */
export const ForkBotReply = Schema.Struct({
  runId: TrimmedNonEmptyString,
  /** The run's last assistant message, where opening the row scrolls to. */
  messageId: Schema.NullOr(TrimmedNonEmptyString),
  completedAt: IsoDateTime,
});
export type ForkBotReply = typeof ForkBotReply.Type;

/** How many inbox messages a bot thread holds, and how long each may be. */
export const FORK_BOT_INBOX_MAX_MESSAGES = 20;
export const FORK_BOT_INBOX_MESSAGE_MAX_LENGTH = 8_000;

/** A message left for a bot thread's next run, as sent; the server stamps `sentAt`. */
export const ForkBotInboxAdd = Schema.Struct({
  messageId: TrimmedNonEmptyString,
  text: Schema.String,
  /** The thread that left it. */
  senderThreadId: Schema.optional(TrimmedNonEmptyString),
});

/** A message waiting in a bot thread for its next run, sent without starting one. */
export const ForkBotInboxMessage = Schema.Struct({
  ...ForkBotInboxAdd.fields,
  sentAt: IsoDateTime,
});
export type ForkBotInboxMessage = typeof ForkBotInboxMessage.Type;

/** The longest status line a bot keeps; the server cuts a longer one. */
const FORK_BOT_STATUS_MAX_LENGTH = 80;

/** How many queue items one report keeps, and how long each summary may be. */
const FORK_BOT_MAX_ITEMS = 30;
const FORK_BOT_ITEM_SUMMARY_MAX_LENGTH = 120;
const DUE_SOON_MS = 48 * 60 * 60 * 1_000;

/** An ISO date (`2026-12-05`) or date-time. */
const ForkBotItemDue = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/),
  Schema.makeFilter((value) => !Number.isNaN(Date.parse(value)) || "Not a real date"),
);

/** When an item falls due: a bare date runs to the end of that local day. */
export function forkBotItemDueMs(due: string): number {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(due);
  if (!dateOnly) return Date.parse(due);
  return DateTime.toEpochMillis(
    DateTime.makeZonedUnsafe(`${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T23:59:59.999`, {
      timeZone: DateTime.zoneMakeLocal(),
      adjustForTimeZone: true,
    }),
  );
}

const ForkBotItemId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

/** When a snoozed ask returns to the user's questions. */
const ForkBotSnoozedUntil = IsoDateTime.check(
  Schema.makeFilter((value) => !Number.isNaN(Date.parse(value)) || "Not a real date"),
);

/** What `thread.bot.item.snooze` carries: the item, and its wake time or null to wake it now. */
export const ForkBotItemSnoozeFields = {
  itemId: ForkBotItemId,
  snoozedUntil: Schema.NullOr(ForkBotSnoozedUntil),
};
const ForkBotItemSummary = TrimmedNonEmptyString.check(
  Schema.isMaxLength(FORK_BOT_ITEM_SUMMARY_MAX_LENGTH),
);

/** One answer a decide offers, as a question picker shows it. */
export const ForkBotDecideOption = Schema.Struct({
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  description: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
});
export type ForkBotDecideOption = typeof ForkBotDecideOption.Type;

/** What turns a decide into a question the user can answer without opening the thread. */
const ForkBotDecideFields = {
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  /** Markdown: the facts and the why behind the question. */
  context: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
  /** The recommended option first, its label ending "(Recommended)". */
  options: Schema.Array(ForkBotDecideOption).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
  multiSelect: Schema.optional(Schema.Boolean),
};

/** A decision only the user can make, asked the way a question picker asks it. */
const ForkBotDecideItem = Schema.Struct({
  id: ForkBotItemId,
  kind: Schema.Literal("decide"),
  summary: ForkBotItemSummary,
  due: Schema.optional(ForkBotItemDue),
  ...ForkBotDecideFields,
  question: ForkBotDecideFields.question.annotateKey({
    messageMissingKey: "A `decide` needs `question`: the full question the user answers.",
  }),
  context: ForkBotDecideFields.context.annotateKey({
    messageMissingKey:
      "A `decide` needs `context`: markdown with the facts and the why, at most 2000 characters.",
  }),
  options: ForkBotDecideFields.options.annotateKey({
    messageMissingKey:
      "A `decide` needs 2 to 4 `options` of `{label, description}`, recommended first. Work done elsewhere is a `do`.",
  }),
});

/** An act only the user can do somewhere else, such as a reply, a call, or a review. */
const ForkBotDoItem = Schema.Struct({
  id: ForkBotItemId,
  kind: Schema.Literal("do"),
  summary: ForkBotItemSummary,
  due: Schema.optional(ForkBotItemDue),
});

/** A bot's whole queue as it reports it: every decide carries its question, context and options. */
export const ForkBotReportedItems = Schema.Array(
  Schema.Union([ForkBotDecideItem, ForkBotDoItem]),
).check(Schema.isMaxLength(FORK_BOT_MAX_ITEMS));

/**
 * One queue item as stored. Decides logged before they carried a question have only a summary,
 * so the question fields stay optional here.
 */
export const ForkBotItem = Schema.Struct({
  id: ForkBotItemId,
  kind: Schema.Literals(["decide", "do"]),
  summary: ForkBotItemSummary,
  due: Schema.optional(ForkBotItemDue),
  question: Schema.optional(ForkBotDecideFields.question),
  context: Schema.optional(ForkBotDecideFields.context),
  options: Schema.optional(ForkBotDecideFields.options),
  multiSelect: ForkBotDecideFields.multiSelect,
  /** Set by the user, never by the bot: the ask stays out of their questions until then. */
  snoozedUntil: Schema.optional(ForkBotSnoozedUntil),
});
export type ForkBotItem = typeof ForkBotItem.Type;

export function isForkBotItemSnoozed(item: Pick<ForkBotItem, "snoozedUntil">, nowMs: number) {
  return item.snoozedUntil !== undefined && Date.parse(item.snoozedUntil) > nowMs;
}

/** A stored decide the user can answer by picking: one that carries its question and options. */
export type ForkBotAskItem = ForkBotItem & {
  readonly kind: "decide";
  readonly question: string;
  readonly context: string;
  readonly options: ReadonlyArray<ForkBotDecideOption>;
};

export function isForkBotAskItem(item: ForkBotItem): item is ForkBotAskItem {
  return (
    item.kind === "decide" &&
    item.question !== undefined &&
    item.context !== undefined &&
    item.options !== undefined
  );
}

/** A bot's whole queue for the user: every open ask and owed act, or none. */
export const ForkBotItems = Schema.Array(ForkBotItem).check(Schema.isMaxLength(FORK_BOT_MAX_ITEMS));

/** What a bot said at the end of its last run: a note on its door, not the record. */
export const ForkBotReport = Schema.Struct({
  /** Open questions or decisions waiting on the user. */
  asks: NonNegativeInt,
  /** Messages and acts only the user can do, such as replies and important letters; not asks. */
  owed: Schema.optional(NonNegativeInt),
  /** One line, at most `FORK_BOT_STATUS_MAX_LENGTH` characters. */
  status: Schema.String,
  /** An ask or owed item is due within 48 hours. */
  due: Schema.Boolean,
  /** The queue itself; when present, `asks`, `owed` and `due` are read from it. */
  items: Schema.optional(ForkBotItems),
  /**
   * One entry per snoozed ask. `asks` still counts them and `due` leaves them out, so a client
   * reads what is open now from its own clock: see `forkBotOpenAsks` and `forkBotDueNow`.
   */
  snoozes: Schema.optional(
    Schema.Array(Schema.Struct({ until: IsoDateTime, due: Schema.Boolean })),
  ),
  reportedAt: IsoDateTime,
});
export type ForkBotReport = typeof ForkBotReport.Type;

type ForkBotCounts = Pick<ForkBotReport, "asks" | "due" | "snoozes">;

const awakeSnoozes = (report: ForkBotCounts, nowMs: number) =>
  (report.snoozes ?? []).filter((snooze) => Date.parse(snooze.until) <= nowMs);

/** The asks waiting on the user now: every decide but the ones still snoozed. */
export function forkBotOpenAsks(report: ForkBotCounts, nowMs: number): number {
  const snoozed = (report.snoozes?.length ?? 0) - awakeSnoozes(report, nowMs).length;
  return Math.max(0, report.asks - snoozed);
}

/** Whether something the user can see now is due soon; a snoozed ask counts once it returns. */
export function forkBotDueNow(report: ForkBotCounts, nowMs: number): boolean {
  return report.due || awakeSnoozes(report, nowMs).some((snooze) => snooze.due);
}

const dueSoon = (item: ForkBotItem, nowMs: number) =>
  item.due !== undefined && forkBotItemDueMs(item.due) - nowMs <= DUE_SOON_MS;

/** What a report says about its items: snoozed asks are counted, and kept out of `due`. */
function forkBotItemCounts(items: ReadonlyArray<ForkBotItem>, nowMs: number) {
  const snoozed = items.filter((item) => isForkBotItemSnoozed(item, nowMs));
  const owed = items.filter((item) => item.kind === "do").length;
  return {
    asks: items.filter((item) => item.kind === "decide").length,
    ...(owed ? { owed } : {}),
    due: items.some((item) => !isForkBotItemSnoozed(item, nowMs) && dueSoon(item, nowMs)),
    ...(snoozed.length > 0
      ? {
          snoozes: snoozed.map((item) => ({
            until: item.snoozedUntil!,
            due: dueSoon(item, nowMs),
          })),
        }
      : {}),
  };
}

/**
 * A bot's report as stored: the status flattened to one line and cut to fit, counts read from
 * items. A bot sends its whole queue every run, so a snooze follows its item by id from the
 * `previous` report, whatever else the bot changed about it, and ends when the bot drops the item.
 */
export function forkBotReport(
  input: Pick<ForkBotReport, "asks" | "owed" | "status" | "due" | "items">,
  now: DateTime.Utc,
  previous?: ForkBotReport | null,
): ForkBotReport {
  const line = Array.from(input.status.replace(/\s+/g, " ").trim());
  const nowMs = DateTime.toEpochMillis(now);
  const snoozedUntil = new Map(
    (previous?.items ?? []).flatMap((item) =>
      isForkBotItemSnoozed(item, nowMs) ? [[item.id, item.snoozedUntil!] as const] : [],
    ),
  );
  const items = input.items?.map(({ snoozedUntil: _sent, ...item }) => {
    const until = item.kind === "decide" ? snoozedUntil.get(item.id) : undefined;
    return until === undefined ? item : { ...item, snoozedUntil: until };
  });
  const counts =
    items === undefined
      ? { asks: input.asks, ...(input.owed ? { owed: input.owed } : {}), due: input.due }
      : forkBotItemCounts(items, nowMs);
  return {
    ...counts,
    status:
      line.length > FORK_BOT_STATUS_MAX_LENGTH
        ? `${line
            .slice(0, FORK_BOT_STATUS_MAX_LENGTH - 1)
            .join("")
            .trimEnd()}…`
        : line.join(""),
    ...(items === undefined ? {} : { items }),
    reportedAt: DateTime.formatIso(now),
  };
}

/**
 * The report after the user snoozes one logged ask until a time, or wakes it with null. Only a
 * decide the report holds can be snoozed, and a time already past wakes it.
 */
export function forkBotSnoozeItem(
  report: ForkBotReport,
  change: { readonly itemId: string; readonly snoozedUntil: string | null },
  now: DateTime.Utc,
): ForkBotReport {
  if (!report.items?.some((item) => item.id === change.itemId && item.kind === "decide")) {
    return report;
  }
  const nowMs = DateTime.toEpochMillis(now);
  const items = report.items.map(({ snoozedUntil, ...item }) => {
    const until = item.id === change.itemId ? (change.snoozedUntil ?? undefined) : snoozedUntil;
    return until !== undefined && Date.parse(until) > nowMs
      ? { ...item, snoozedUntil: until }
      : item;
  });
  const { snoozes: _snoozes, owed: _owed, ...rest } = report;
  return { ...rest, ...forkBotItemCounts(items, nowMs), items };
}

/** A report as every client's thread list carries it: the counts, never the queue's items. */
export function forkBotShellReport(report: ForkBotReport): ForkBotReport {
  if (report.items === undefined) return report;
  const { items: _items, ...counts } = report;
  return counts;
}

/** One queue item and the bot thread that reported it. */
export const ForkBotQueueEntry = Schema.Struct({
  threadId: TrimmedNonEmptyString,
  botId: TrimmedNonEmptyString,
  item: ForkBotItem,
});
export type ForkBotQueueEntry = typeof ForkBotQueueEntry.Type;

export const ForkBotQueueResult = Schema.Struct({ entries: Schema.Array(ForkBotQueueEntry) });
export type ForkBotQueueResult = typeof ForkBotQueueResult.Type;

/** The inbox after one `thread.bot.inbox` command: delivered messages out, a new one in once. */
export function forkBotInbox(
  inbox: ReadonlyArray<ForkBotInboxMessage> | undefined,
  change: {
    readonly add?: typeof ForkBotInboxAdd.Type | undefined;
    readonly delivered?: ReadonlyArray<string> | undefined;
  },
  now: DateTime.Utc,
): ReadonlyArray<ForkBotInboxMessage> {
  const delivered = new Set(change.delivered);
  const kept = (inbox ?? []).filter((message) => !delivered.has(message.messageId));
  const { add } = change;
  if (add === undefined || kept.some((message) => message.messageId === add.messageId)) {
    return kept;
  }
  return [...kept, { ...add, sentAt: DateTime.formatIso(now) }];
}
