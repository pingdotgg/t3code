import { stableStringify } from "@t3tools/shared/relaySigning";
import type { KinOrgId, KinAgentId, MemoryTrust } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Struct from "effect/Struct";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import {
  KinChatError,
  KinChatId,
  KinEvent,
  KinEventId,
  KinMemoryItemId,
  KinMessageId,
  KinPersonId,
  MemoryItemEvery,
  MemoryItemFrontMatter,
  MemoryItemHead,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { stringify } from "yaml";
import { isSqlError } from "effect/sql/SqlError";
import { KinRefreshObserver } from "../chat/KinRefreshHub.ts";
import { KinChatHub } from "../chat/KinChatHub.ts";
import * as KinChatRepository from "../chat/KinChatRepository.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import {
  SHARED_REFUSAL,
  aborted,
  askedIn,
  askersDirectChat,
  effectiveAudience,
  turnChat,
  type TurnAudience,
} from "./Audience.ts";
import * as KinLevels from "./KinLevels.ts";
import * as Memory from "../memory/Memory.ts";
import * as Writer from "../memory/MemoryWriter.ts";
import * as Cache from "../memory/MemoryCache.ts";
import {
  MemoryItemError,
  memoryDateMillis,
  parseFrontMatter,
  reviewOverdueBy,
} from "../memory/frontMatter.ts";
import { leadOwner, withReadableQuotes } from "../memory/quoteAccess.ts";
import { QUOTE_MAX, QUOTE_REFUSALS, writeRefusal } from "../memory/keeping.ts";
import {
  authorise,
  contentOf,
  fingerprint,
  hold,
  isSensitive,
  looksLikeSecret,
  mustBeSensitive,
  reaches,
  shareable,
  SharedHead,
  SharedItem,
  storedLabels,
  suggest,
  teamMemoryOn,
} from "../memory/sensitivity.ts";
import { ownerLevel, ownerLevelSql } from "../people/KinAccess.ts";
import { personMiss, personNamed } from "../people/personNamed.ts";
import {
  askerOf,
  deferralOrigin,
  directChatWith,
  sharedChatOf,
} from "../triggers/deferralOrigin.ts";
import { cancelDeferralRun } from "../triggers/KinTriggerService.ts";
import { withRuns } from "../triggers/deferralRuns.ts";
import { scheduledTaskTriggerId } from "../widgets/scheduledTaskCard.ts";
import * as KinSchedules from "../triggers/kinSchedules.ts";
import { feedOf, isFeedSchedule } from "../numbers/numberRows.ts";
import { slug } from "../work/docBody.ts";
import { turnSensitive } from "../work/sensitiveReads.ts";
import { TurnEvent } from "./eventIds.ts";
import {
  OUTSIDE_REFUSAL,
  OUTSIDE_SCHEDULE_REFUSAL,
  followsOutsideRead,
  outsideRead,
  outsideToolAllowed,
  recordSetup,
  setUpHere,
  snapshotSource,
} from "./OutsideContent.ts";
import { validZone } from "../triggers/quietHold.ts";
import { stillAway } from "../triggers/quietHours.ts";
import { onHostClock } from "../pulse/checkInSeeds.ts";
import { ownerZone } from "../work/recordRows.ts";
import { pauseTriggers } from "../triggers/KinTriggerStore.ts";
import { DAY_MS } from "../durations.ts";
import { keySentSql } from "../chat/keySent.ts";
import { ownTypedSql } from "./awaySet.ts";
import { knownArguments } from "../mcp/knownArguments.ts";

const text = Schema.String.check(Schema.isMaxLength(100_000));
const date = Schema.String.check(
  Schema.makeFilter((value) => Number.isFinite(memoryDateMillis(value)), {
    expected: "a date or timestamp with explicit offset",
  }),
);
const deferDue = date.check(
  Schema.makeFilter((value) => /^20\d\d-/.test(value), { expected: "a date in 2000-2099" }),
);
const itemId = KinMemoryItemId.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/));
export const SearchInput = Schema.Struct({
  text: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).annotate({
    description: "Words to find in an item's title or body, any case.",
  }),
  kind: Schema.optional(MemoryItemFrontMatter.fields.kind),
  status: Schema.optional(MemoryItemFrontMatter.fields.status),
  dueBefore: Schema.optional(date),
  dueAfter: Schema.optional(date),
  reviewOverdue: Schema.optional(Schema.Boolean),
  saidBy: Schema.optional(TrimmedNonEmptyString),
  linksTo: Schema.optional(text),
  limit: Schema.optional(
    Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(200)),
  ),
});
export const ReadInput = Schema.Struct({ id: KinMemoryItemId });
// The server writes these: where an item was asked, who said it, and who let the team know it.
const {
  chat: _chat,
  source_event: _sourceEvent,
  quote: _quote,
  sensitive: _sensitive,
  shared_by: _sharedBy,
  shared_from: _sharedFrom,
  for_chat: _forChat,
  ...writableFields
} = MemoryItemFrontMatter.fields;
const WriteItem = Schema.Struct({
  ...writableFields,
  recorded_at: Schema.optional(writableFields.recorded_at),
  valid_from: Schema.optional(writableFields.valid_from),
  invalid_at: Schema.optional(writableFields.invalid_at),
  superseded_by: Schema.optional(writableFields.superseded_by),
  source: Schema.optional(writableFields.source),
  said_by: Schema.optional(writableFields.said_by),
  links: Schema.optional(writableFields.links),
  sender_mail_voice: writableFields.sender_mail_voice.annotate({
    description:
      "true only when the person telling you describes their own mail style (greeting, sign-off, tone); drafts in their name follow it. Not for anyone else's, such as a client's.",
  }),
  id: Schema.optional(itemId),
  chat: Schema.optional(KinChatId),
  review_by: Schema.optional(MemoryItemFrontMatter.fields.review_by),
  body: text,
  sensitive: Schema.Boolean,
});
// A read head can be sent back on a write. Its server-owned values still come from Kin.
const legacyServerFields = [
  "source_event",
  "quote",
  "shared_by",
  "shared_from",
  "for_chat",
  "orgId",
  "path",
];
export const WriteInput = Schema.Struct({
  op: Schema.Literals(["create", "update", "supersede", "invalidate"]),
  item: knownArguments("Memory item", WriteItem, legacyServerFields).pipe(
    Schema.decodeTo(Schema.toType(WriteItem)),
  ),
  sourceEventId: TurnEvent,
  // Checked against that event's message, never trusted as sent (`MemoryWriter`).
  quote: Schema.optional(Schema.String.check(Schema.isMaxLength(QUOTE_MAX))),
  supersedes: Schema.optional(KinMemoryItemId),
  besides: Schema.optional(Schema.Array(KinMemoryItemId).check(Schema.isMaxLength(100))),
});
const ALONE =
  'In a chat with other people it fires there; true sends it to the asker\'s own chat with you ("remind me").';
export const DeferInput = Schema.Struct({
  itemId: Schema.optional(itemId),
  what: TrimmedNonEmptyString.check(Schema.isMaxLength(8000)),
  due: deferDue,
  onDue: Schema.Literals(["remind", "start", "ask", "chase"]).annotate({
    description:
      "What happens when it comes due. remind: you are woken to remind them of it; nothing starts. start: Avalon Flow asks on a card whether to start it, move it or cancel it; nothing starts on its own. Work meant to begin then is start, never remind.",
  }),
  ask: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).annotate({
    description:
      "With onDue ask or chase: the person you will ask or chase when it comes due, by name; omit it when that is whoever asked you.",
  }),
  chatId: KinChatId,
  alone: Schema.optional(Schema.Boolean).annotate({ description: ALONE }),
  sourceEventId: TurnEvent,
  replaces: Schema.optional(KinMemoryItemId),
});
export const ScheduleInput = Schema.Struct({
  itemId: Schema.optional(itemId),
  what: TrimmedNonEmptyString.check(Schema.isMaxLength(8000)),
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  at: MemoryItemEvery.fields.at,
  days: MemoryItemEvery.fields.days,
  chatId: KinChatId,
  alone: Schema.optional(Schema.Boolean).annotate({ description: ALONE }),
  sourceEventId: TurnEvent,
  replaces: Schema.optional(KinMemoryItemId),
  around: Schema.optional(Schema.Boolean).annotate({
    description:
      'Loose: fires once somewhere from 5 minutes before to 20 after at, a different minute each day. For "around", "-ish" or a check-in; a plain time stays exact. A replacement keeps what it replaces unless set.',
  }),
  checkIn: Schema.optional(Schema.Boolean).annotate({
    description:
      "A check-in: each run wakes you with what needs attention and what is new on connected sources, and is skipped when nothing is. A replacement keeps what it replaces unless set.",
  }),
});
export const CancelInput = Schema.Struct({
  itemId: KinMemoryItemId,
  sourceEventId: TurnEvent,
});
export const LabelInput = Schema.Struct({
  itemIds: Schema.Array(KinMemoryItemId).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  sensitive: Schema.Boolean,
  sourceEventId: TurnEvent,
});
export const JournalInput = Schema.Struct({
  saw: Schema.Array(text).check(Schema.isMaxLength(100)),
  did: Schema.Array(text).check(Schema.isMaxLength(100)),
  skipped: Schema.optional(Schema.Array(text).check(Schema.isMaxLength(100))),
});
export const ItemResult = Schema.Struct({ itemId: KinMemoryItemId });
/**
 * A follow-up posts nothing now. `scheduled` is what its due run does (`deferralFlow`): a reminder;
 * a start or an ask of someone else handed to a lead; a card asking whoever set it; a chase's
 * ping. `asks` is who an ask or chase is for, with their stored return date when away then.
 */
export const DeferResult = Schema.Struct({
  itemId: KinMemoryItemId,
  scheduled: Schema.Literals(["reminder", "start", "ask_follow_up", "due_card", "chase_ping"]),
  note: Schema.optional(Schema.String),
  asks: Schema.optional(
    Schema.Struct({ name: Schema.String, back: Schema.optional(Schema.String) }),
  ),
});
/**
 * What a cancel did, by the item's own title and due time. `stopped`: it can't run, now or before
 * this call; `not_armed`: nothing was armed to stop; `handed_off`: its due run already handed on
 * what `handedOff` names, which this did not stop.
 */
export const CancelResult = Schema.Struct({
  itemId: KinMemoryItemId,
  outcome: Schema.Literals(["stopped", "not_armed", "handed_off"]),
  handedOff: Schema.optional(Schema.Literals(["start", "ask", "ping", "reminder"])),
  title: Schema.optional(Schema.String),
  due: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
});
export const LabelResult = Schema.Struct({
  itemIds: Schema.Array(KinMemoryItemId),
  note: Schema.optional(Schema.String),
});
/** The whole item in a turn only the owner reads; in any other, only its shared projection. */
export const ReadResult = Schema.Union([
  Schema.Struct({
    head: MemoryItemHead,
    body: Schema.String,
    reviewOverdue: Schema.Boolean,
    misleading: Schema.Boolean,
  }),
  Schema.Struct({ item: SharedItem }),
]);
/** What the owner's search returns of an item: enough to choose what to read, nothing more. */
const SearchHit = Schema.Struct({
  ...Struct.pick(MemoryItemFrontMatter.fields, ["id", "kind", "title", "what", "status", "due"]),
  reviewOverdue: Schema.Boolean,
  misleading: Schema.optional(Schema.Literal(true)),
  supersededBy: Schema.optional(KinMemoryItemId),
  duplicate: Schema.Boolean,
  // Another lead's deferral: that lead's name, so the owner's word can name it (`ownersOther`).
  agent: Schema.optional(Schema.String),
});
const SEARCH_WHAT_CHARS = 200;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const NOTICE_TITLE_GRAPHEMES = 120;
const clipTitle = (title: string) => {
  const parts = Array.from(graphemes.segment(title), (part) => part.segment);
  return parts.length <= NOTICE_TITLE_GRAPHEMES
    ? title
    : `${parts.slice(0, NOTICE_TITLE_GRAPHEMES).join("")}…`;
};
export const SearchResult = Schema.Array(
  Schema.Union([SearchHit, Schema.Struct({ ...SharedHead.fields, duplicate: Schema.Boolean })]),
);
/** An authority refusal: who is calling, or when. Its reason is never spelled out. */
const denied = () =>
  new KinChatError({ reason: "not_allowed", message: "Agent operation is not allowed." });
/** A request the lead can fix: the message says what to change. */
const invalid = (message: string) => new KinChatError({ reason: "not_allowed", message });
const missing = () =>
  new KinChatError({ reason: "not_found", message: "Avalon Flow record not found." });
const SECRET_REFUSAL =
  "That holds an actual password, key or token, which is never saved. Save where it is kept instead.";
// The one refusal for anything a shared turn may not save, so it never tells what it can't see.
const TEAM_REFUSAL =
  "That can't be saved from this chat: it may be for the owner alone, or clash with something already saved. Leave it, or save a different claim under a new id.";
const TEAM_CLAIMS_ONLY =
  "From a chat other people read, save what someone said as a claim (kind claim), with create, update or invalidate.";
const TEAM_OWN_ITEMS =
  "From a chat other people read you can change only what was saved from this same chat.";
const TEAM_SOURCE = "sourceEventId must be the message, in this chat, of the person who said it.";
const OTHERS_REMINDER =
  "Another agent's reminder: use kin_cancel, which works on the owner's word in their own chat with you.";
const TEAM_CAP_REFUSAL =
  "That is as much as can be saved from one person's messages today, so it was not saved.";
const TEAM_FILTERS = "From a chat other people read, search memory only by kind or linksTo.";
/** What `memory_label` with sensitive false returns, for the lead to pass on as it is. */
export const AWAITING_OWNER =
  "Not shared yet: these wait for your yes in Memory, then the team can know them.";
const STOPPED = "Stopped: it doesn't run.";
// A repeating one has no single run to stop: one already started is not recalled.
const REPEAT_STOPPED = "Stopped: no further runs. A run already started isn't recalled.";
const SHARE_NEEDS_OWNER =
  "Only the owner's own message, in a chat only they read, lets the team know something. Ask the owner first.";
// What a teammate's messages can cause shared turns to save, per person per day.
const SHARED_WRITES_PER_DAY = 20;
const SHARED_BYTES_PER_DAY = 20_000;
const busy = () =>
  new KinChatError({
    reason: "unavailable",
    message:
      "Not saved yet: memory is busy saving other work. Try the same call again in a moment; nothing retries it on its own. If it stays busy, your reply opens by saying it isn't saved because memory was busy, and asks for it again in a moment; never say it is noted, kept or kept in mind, or that you will save it later.",
  });
// Writer rejections about the caller rather than the request.
const authorityRejections = new Set([
  "Wake-up is not running",
  "Unknown source person",
  "Invalid writer authority",
  "Invalid server context",
  "Different wake-up retry",
  "Invalid agent id",
  "Invalid dream branch",
  "Invalid undo target",
]);
// Writer refusals a lead's write can meet, as words it can pass on; others keep the writer's.
const WRITE_REFUSALS: Readonly<Record<string, string>> = {
  "Cannot overwrite malformed recorded item":
    "Not saved: the note already saved under this id is damaged and can't be read, so Avalon Flow won't write over it. Save this as a new item instead, leaving out id, and tell the person the old note is still there, damaged, until whoever looks after Avalon Flow repairs it.",
  "Supersession requires the same source and kind":
    "Not saved: the item it would replace is closed, of another kind or came from somewhere else, so that item still stands. Update it instead, or save this as a new item; then your reply says the old one still stands beside it.",
};
const UNAVAILABLE = "Avalon Flow memory is unavailable.";
const WRITE_UNAVAILABLE =
  "Not saved: Avalon Flow memory is unavailable right now, and nothing retries this on its own. Your reply opens by saying it isn't saved because memory isn't working just now; never say it is noted, kept or kept in mind, or that you will save it later, unless you set a reminder to try again.";
const WRITE_DENIED =
  "Not saved: Avalon Flow doesn't let this turn change memory, and nothing retries it. Your reply opens by saying it isn't saved because Avalon Flow didn't let it be saved here; never say it is noted, kept or kept in mind.";
const TITLES_SHOWN = 5;
const isChatError = Schema.is(KinChatError);
const isNotFound = Schema.is(Memory.MemoryNotFound);
const isDuplicate = Schema.is(Memory.MemoryDuplicateId);
const isConflict = Schema.is(Writer.MemoryConflict);
const isRejected = Schema.is(Writer.MemoryWriteRejected);
const isItemError = Schema.is(MemoryItemError);
const isQueryError = Schema.is(Memory.MemoryQueryDecodeError);
const failure = (error: unknown) => {
  if (isChatError(error)) return error;
  if (isNotFound(error)) return missing();
  if (isConflict(error)) {
    if (error.shared === undefined || error.shared.length === 0)
      return new KinChatError({
        reason: "conflict",
        message: `Memory item ${error.existingId} already exists. Update it, or leave out \`id\` to make a new item.`,
      });
    const more = error.shared.slice(TITLES_SHOWN).map((item) => item.id);
    const listed = error.shared
      .slice(0, TITLES_SHOWN)
      .map((item) => `${item.id} ${JSON.stringify(item.title.slice(0, 80))}`)
      .join(", ");
    return new KinChatError({
      reason: "conflict",
      message: `Open items of the same kind share a link with it: ${listed}${
        more.length > 0 ? `, and ${more.join(", ")}` : ""
      }. If it says the same, there is nothing to save; if it replaces one, supersede that id; if it is a different matter, send the same write again with besides: [${error.shared
        .map((item) => JSON.stringify(item.id))
        .join(", ")}].`,
    });
  }
  if (isRejected(error)) {
    if (error.reason === "Another wake-up owns the writer") return busy();
    if (authorityRejections.has(error.reason)) return denied();
    const words = WRITE_REFUSALS[error.reason];
    return invalid(words ?? `Memory write refused: ${error.reason}.`);
  }
  if (isItemError(error)) return invalid(`Memory item is malformed: ${error.reason}.`);
  if (isQueryError(error)) return invalid("Memory search filters are invalid.");
  return new KinChatError({ reason: "unavailable", message: UNAVAILABLE });
};
// A write memory couldn't take, or this turn may not make, says first that nothing was saved.
const writeFailure = (error: unknown) => {
  const refused = failure(error);
  if (refused.message === UNAVAILABLE)
    return new KinChatError({ reason: refused.reason, message: WRITE_UNAVAILABLE });
  if (refused.message === denied().message)
    return new KinChatError({ reason: refused.reason, message: WRITE_DENIED });
  return refused;
};
const decodeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(KinEvent));

export class LeadMemory extends Context.Service<
  LeadMemory,
  {
    readonly search: (
      scope: McpInvocationScope,
      input: typeof SearchInput.Type,
    ) => Effect.Effect<typeof SearchResult.Type, KinChatError>;
    readonly read: (
      scope: McpInvocationScope,
      input: typeof ReadInput.Type,
    ) => Effect.Effect<typeof ReadResult.Type, KinChatError>;
    readonly write: (
      scope: McpInvocationScope,
      input: typeof WriteInput.Type,
    ) => Effect.Effect<typeof ItemResult.Type, KinChatError>;
    readonly defer: (
      scope: McpInvocationScope,
      input: typeof DeferInput.Type,
    ) => Effect.Effect<typeof DeferResult.Type, KinChatError>;
    /** A recurring task, only from an owner's message in this batch; the server keeps their words. */
    readonly schedule: (
      scope: McpInvocationScope,
      input: typeof ScheduleInput.Type,
    ) => Effect.Effect<typeof ItemResult.Type, KinChatError>;
    /** Cancels an open deferral or scheduled task this lead set up; it stops firing at once. */
    readonly cancel: (
      scope: McpInvocationScope,
      input: typeof CancelInput.Type,
    ) => Effect.Effect<typeof CancelResult.Type, KinChatError>;
    /**
     * Marks an item as for the owner alone, or lets the team know it. The second is the owner's
     * decision: only their own stored message, in a turn only they read, allows it.
     */
    readonly label: (
      scope: McpInvocationScope,
      input: typeof LabelInput.Type,
    ) => Effect.Effect<typeof LabelResult.Type, KinChatError>;
    readonly journal: (
      scope: McpInvocationScope,
      input: typeof JournalInput.Type,
    ) => Effect.Effect<void, KinChatError>;
  }
>()("t3/kin/lead/LeadMemory") {}

export const authority = Layer.effect(
  Writer.MemoryWriterAuthority,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cache = yield* Cache.MemoryCache;
    // A wake-up that began before this server did lived through a restart; no other one did.
    const serverStartedAt = yield* Clock.currentTimeMillis;
    return Writer.MemoryWriterAuthority.of({
      resolve: Effect.fn("LeadMemory.writerAuthority")(
        function* (orgId, wakeupId) {
          const [row] = yield* sql<{
            agentId: KinAgentId;
            level: "L0" | "L1" | "L2" | "L3";
            startedAt: number;
          }>`SELECT w.agent_id AS "agentId", l.level, w.started_at AS "startedAt" FROM kin_wakeups w JOIN kin_leads l ON l.org_id = w.org_id AND l.agent_id = w.agent_id WHERE w.org_id = ${orgId} AND w.wakeup_id = ${wakeupId} AND w.status = 'running'`;
          if (!row)
            return yield* new Writer.MemoryWriteRejected({ reason: "Wake-up is not running" });
          const events = yield* sql<{
            json: string;
          }>`SELECT json FROM kin_events WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId} AND agent_id = ${row.agentId} ORDER BY event_id`;
          const sources = new Map<
            string,
            { saidBy: string; trust: MemoryTrust; source: string; text?: string }
          >();
          for (const record of events) {
            const event = yield* decodeEvent(record.json);
            const who = event.provenance;
            const person =
              who._tag === "human"
                ? (yield* sql<{
                    handle: string;
                    role: string;
                    level: number;
                  }>`SELECT p.handle, m.role, ${sql.literal(ownerLevelSql("p.org_id", "p.person_id"))} AS level FROM kin_people p JOIN kin_chat_members m ON m.org_id = p.org_id AND m.person_id = p.person_id WHERE p.org_id = ${orgId} AND p.person_id = ${who.personId} AND m.member_id = ${who.memberId}`)[0]
                : undefined;
            if (who._tag === "human" && !person)
              return yield* new Writer.MemoryWriteRejected({ reason: "Unknown source person" });
            const [said] =
              event._tag === "chat.message"
                ? yield* sql<{ body: string; copied: number; keyed: number }>`SELECT body,
                      origin_json IS NOT NULL AS copied,
                      ${sql.literal(keySentSql("client_message_id"))} AS keyed FROM kin_messages
                    WHERE org_id = ${orgId} AND chat_id = ${event.chatId}
                      AND message_id = ${event.messageId} AND status = 'posted'`
                : [];
            sources.set(event.eventId, {
              ...(said === undefined ? {} : { text: said.body }),
              saidBy: person?.handle ?? (who._tag === "agent" ? who.agentId : "external"),
              // A copy Kin passed on (`origin`) is their request, never the owner side's own word;
              // what their coding agent sent through its key is outside text.
              trust: person
                ? said?.keyed === 1
                  ? "external"
                  : (person.role === "owner" || person.level === 1) && said?.copied !== 1
                    ? "owner"
                    : "member"
                : who._tag === "agent"
                  ? "agent"
                  : "external",
              source:
                event._tag === "chat.message" || event._tag === "widget.action"
                  ? `kin:chat:${event.chatId}:message:${event.messageId}`
                  : `kin:event:${event.eventId}`,
            });
          }
          // The lane's level, not the lead's: an owner-DM wake-up writes the default branch.
          const level = yield* KinLevels.wakeupLevel({
            orgId,
            agentId: row.agentId,
            wakeupId,
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
          return {
            orgId,
            wakeupId,
            agentId: row.agentId,
            level,
            startedAt: DateTime.formatIso(DateTime.makeUnsafe(row.startedAt)),
            timeZone: yield* cache.ownerTimeZone(orgId),
            eventIds: [...sources.keys()],
            sources,
            stagedReceipts:
              row.startedAt < serverStartedAt &&
              (yield* sql`SELECT 1 FROM kin_lead_tool_calls WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId}
                -- A schedule is saved, and a review posted, when its call runs; neither waits for the turn's end.
                AND call_key NOT LIKE 'schedule:%' AND call_key NOT LIKE 'github-review:%'
                AND call_key NOT LIKE 'setup:%' LIMIT 1`).length > 0,
          };
        },
        Effect.mapError((error) =>
          isSqlError(error)
            ? toPersistenceSqlError("LeadMemory.writerAuthority")(error)
            : new Writer.MemoryWriteRejected({ reason: "Invalid writer authority" }),
        ),
      ),
    });
  }),
);

/** Kin-tool caller: a registered lead thread in its running wake-up, never another agent. */
export const resolveLead = Effect.fn("LeadMemory.resolveLead")(function* (
  scope: McpInvocationScope,
) {
  const identity = yield* KinIdentity;
  const sql = yield* SqlClient.SqlClient;
  const agent = yield* identity.resolveAgent(scope);
  const [row] = yield* sql<{
    wakeupId: string;
    startedAt: number;
  }>`SELECT w.wakeup_id AS "wakeupId", w.started_at AS "startedAt" FROM kin_wakeups w JOIN kin_leads l ON l.org_id = w.org_id AND l.agent_id = w.agent_id JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id WHERE w.org_id = ${agent.orgId} AND w.agent_id = ${agent.agentId} AND w.thread_id = ${agent.threadId} AND l.thread_id = w.thread_id AND a.role = 'lead' AND w.status = 'running'`;
  if (!row) return yield* denied();
  return { ...agent, ...row };
});

const make = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  const hash = Effect.fn("LeadMemory.hash")((value: unknown) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(stableStringify(value)))
      .pipe(Effect.map(Hex.encode)),
  );
  const identity = yield* KinIdentity;
  const memory = yield* Memory.Memory;
  const writer = yield* Writer.MemoryWriter;
  const writerAuthority = yield* Writer.MemoryWriterAuthority;
  const sql = yield* SqlClient.SqlClient;
  const schedules = yield* KinSchedules.KinSchedules;
  const chats = yield* KinChatRepository.KinChatRepository;
  const hub = yield* Effect.serviceOption(KinChatHub);
  // A lead runs one wake-up at a time, so the lock that orders its receipts is per lead:
  // keyed per wake-up, these maps would grow with every wake-up ever run.
  const locks = new Map<string, Semaphore.Semaphore>();
  const agentKey = (orgId: KinOrgId, agentId: KinAgentId) => `${orgId}\u0000${agentId}`;
  const locked = Effect.fn("LeadMemory.locked")(function* <A, E, R>(
    orgId: KinOrgId,
    agentId: KinAgentId,
    operation: Effect.Effect<A, E, R>,
  ) {
    const key = agentKey(orgId, agentId);
    let lock = locks.get(key);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(key, lock);
    }
    return yield* lock.withPermits(1)(operation);
  });
  const resolve = (scope: McpInvocationScope) =>
    resolveLead(scope).pipe(
      Effect.provideService(KinIdentity, identity),
      Effect.provideService(SqlClient.SqlClient, sql),
    );
  const refresh = yield* KinRefreshObserver;
  // The labels these write are what the memory page reads, so their commits tell its refresh.
  const provideSql = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(KinRefreshObserver, refresh),
    );
  /** The calling turn and who reads it; every memory read and write below starts here. */
  const turn = Effect.fn("LeadMemory.turn")(function* (scope: McpInvocationScope) {
    const ctx = yield* resolve(scope);
    // A turn aborted because someone joined does nothing more, here as at the gate.
    if (yield* aborted(ctx).pipe(provideSql)) return yield* invalid(SHARED_REFUSAL);
    return { ctx, audience: yield* effectiveAudience(ctx).pipe(provideSql) };
  });
  /**
   * Scheduled tasks, cancellations and who may know an item are the owner's: a turn someone else
   * reads changes none of them.
   */
  const notes = Effect.fn("LeadMemory.notes")(function* (scope: McpInvocationScope) {
    const { ctx, audience } = yield* turn(scope);
    if (audience !== "owner_only") return yield* invalid(SHARED_REFUSAL);
    return ctx;
  });
  /** Whether this turn was asked in `chatId` and it is an open chat that is not a direct one. */
  const sharedHere = Effect.fn("LeadMemory.sharedHere")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    chatId: string,
  ) {
    if (!(yield* askedIn(ctx, chatId).pipe(provideSql))) return false;
    const [row] = yield* sql`SELECT 1 FROM kin_chats WHERE org_id = ${ctx.orgId}
      AND chat_id = ${chatId} AND kind <> 'direct' AND archived_at IS NULL`;
    return row !== undefined;
  });
  /**
   * Where a reminder or routine set this turn fires: with `alone`, the asker's own chat with this
   * lead; else the chat named. `shared` when that is the chat with other people this turn was
   * asked in: only on a person's own message there, never after an outside read it didn't make.
   */
  const placeFor = Effect.fn("LeadMemory.placeFor")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    input: {
      readonly chatId: KinChatId;
      readonly alone?: boolean | undefined;
      readonly sourceEventId: string;
    },
  ) {
    if (input.alone === true) {
      const asker = yield* speaker(ctx, input.sourceEventId);
      if (asker === undefined) return yield* invalid(TEAM_SOURCE);
      const chatId = yield* directChatWith(sql, ctx.orgId, asker.person, ctx.agentId);
      if (chatId === undefined)
        return yield* invalid(
          `${asker.name} has no open chat with you, so it can't come to them alone. Set it for this chat instead.`,
        );
      return { chatId, shared: false, alone: true };
    }
    if (!(yield* sharedHere(ctx, input.chatId)))
      return { chatId: input.chatId, shared: false, alone: false };
    const asker = yield* speaker(ctx, input.sourceEventId);
    if (asker === undefined || asker.chat !== input.chatId) return yield* invalid(TEAM_SOURCE);
    // Read in this turn or followed from an earlier one: it offers it to a person instead.
    if (
      (yield* outsideRead(ctx).pipe(provideSql)) ||
      (yield* followsOutsideRead(ctx.orgId, ctx.wakeupId).pipe(provideSql))
    )
      return yield* invalid(OUTSIDE_REFUSAL);
    return { chatId: input.chatId, shared: true, alone: false };
  });
  /**
   * A turn someone else reads sets only a reminder: its asker's own, in their chat with this lead,
   * or one for the chat it was asked in.
   */
  const reminderTurn = Effect.fn("LeadMemory.reminderTurn")(function* (
    scope: McpInvocationScope,
    input: typeof DeferInput.Type,
  ) {
    const { ctx, audience } = yield* turn(scope);
    const place = yield* placeFor(ctx, input);
    if (audience === "owner_only") return { ctx, chatId: place.chatId, forChat: place.shared };
    // `replaces` is checked in `cancelOwn`: only a reminder this asker may change, in this chat.
    if (
      input.onDue !== "remind" ||
      !(
        place.alone ||
        place.shared ||
        (yield* askersDirectChat(ctx, input.chatId).pipe(provideSql))
      )
    )
      return yield* invalid(SHARED_REFUSAL);
    return { ctx, chatId: place.chatId, forChat: place.shared };
  });
  /** A routine: in a turn someone else reads, only for the chat it was asked in or the asker alone. */
  const routineTurn = Effect.fn("LeadMemory.routineTurn")(function* (
    scope: McpInvocationScope,
    input: typeof ScheduleInput.Type,
  ) {
    const { ctx, audience } = yield* turn(scope);
    const place = yield* placeFor(ctx, input);
    if (audience !== "owner_only" && !place.alone && !place.shared)
      return yield* invalid(SHARED_REFUSAL);
    return { ctx, chatId: place.chatId, forChat: place.shared };
  });
  /**
   * A shared chat's own reminder or routine, set by this lead, changed from a turn asked in that
   * chat: by whoever asked for it, the owner or a co-owner. Anyone else is told who can.
   */
  const chatsOwn = Effect.fn("LeadMemory.chatsOwn")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    item: {
      readonly chat?: string | undefined;
      readonly source_event?: string | undefined;
      readonly said_by: string;
      readonly for_chat?: true | undefined;
    },
    sourceEventId: string,
  ) {
    const shared = yield* sharedChatOf(sql, ctx.orgId, {
      chat: item.chat === undefined ? undefined : KinChatId.make(item.chat),
      source_event:
        item.source_event === undefined ? undefined : KinEventId.make(item.source_event),
      ...(item.for_chat === true ? { for_chat: true as const } : {}),
    });
    if (
      shared === undefined ||
      shared.agentId !== ctx.agentId ||
      !(yield* sharedHere(ctx, shared.chatId))
    )
      return false;
    const asker = yield* speaker(ctx, sourceEventId);
    if (asker === undefined || asker.chat !== shared.chatId) return false;
    const setter = yield* askerOf(sql, ctx.orgId, item.said_by);
    if (
      setter?.personId === asker.person ||
      (yield* ownerLevel(ctx.orgId, asker.person).pipe(provideSql))
    )
      return true;
    return yield* invalid(
      `Only ${setter === undefined ? "whoever asked for it" : `${setter.name} (who asked for it)`}, the owner or a co-owner can change it.`,
    );
  });
  /** The handle of the person a deferral will ask or chase, as the deferral flow reads it. */
  const askedHandle = Effect.fn("LeadMemory.askedHandle")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    input: typeof DeferInput.Type,
  ) {
    if (input.onDue !== "ask" && input.onDue !== "chase")
      return yield* invalid("ask names who to ask or chase: set onDue to ask or chase.");
    const named = yield* personNamed(ctx.orgId, input.ask ?? "").pipe(provideSql);
    if (named._tag !== "found")
      return yield* new KinChatError({
        reason: "not_found",
        message: `ask: ${personMiss(input.ask ?? "", named)}`,
      });
    const [person] = yield* sql<{ handle: string }>`SELECT handle FROM kin_people
      WHERE org_id = ${ctx.orgId} AND person_id = ${named.item.id} AND removed_at IS NULL
      ORDER BY person_id`;
    if (person === undefined) return yield* missing();
    return person.handle;
  });
  /** On a turn someone else reads: the item is a reminder its asker set, in their chat with this lead. */
  const askersOwnReminder = Effect.fn("LeadMemory.askersOwnReminder")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    head: MemoryItemHead,
    sourceEventId: string,
  ) {
    if (head.on_due !== "remind" || head.chat === undefined) return false;
    const source = (yield* writerAuthority.resolve(ctx.orgId, ctx.wakeupId)).sources.get(
      sourceEventId,
    );
    if (
      source !== undefined &&
      (source.trust === "owner" || source.trust === "member") &&
      source.saidBy === head.said_by &&
      source.source.startsWith(`kin:chat:${head.chat}:`) &&
      (yield* askersDirectChat(ctx, head.chat).pipe(provideSql))
    )
      return true;
    return yield* chatsOwn(ctx, head, sourceEventId);
  });
  /**
   * Who said the cited message and where, from stored rows: a person's own message in the chat
   * this turn answers. Their names are kept as they were then, for the owner's index.
   */
  const speaker = Effect.fn("LeadMemory.speaker")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    eventId: string,
  ) {
    const chat = yield* turnChat(ctx).pipe(provideSql);
    const [row] = yield* sql<{
      person: string;
      chat: string;
      name: string;
      title: string | null;
      kind: string;
    }>`SELECT m.author_person_id AS person, m.chat_id AS chat, p.display_name AS name,
        c.title, c.kind
      FROM kin_events e
      JOIN kin_messages m ON m.org_id = e.org_id AND m.author_kind = 'human'
        AND NOT ${sql.literal(keySentSql("m.client_message_id"))}
        AND m.message_id = json_extract(e.json, '$.messageId')
        AND m.chat_id = json_extract(e.json, '$.chatId') AND m.origin_json IS NULL
      JOIN kin_people p ON p.org_id = m.org_id AND p.person_id = m.author_person_id
      JOIN kin_chats c ON c.org_id = m.org_id AND c.chat_id = m.chat_id
      WHERE e.org_id = ${ctx.orgId} AND e.agent_id = ${ctx.agentId}
        AND e.wakeup_id = ${ctx.wakeupId} AND e.event_id = ${eventId} AND e.tag = 'chat.message'
      ORDER BY e.event_id`;
    if (row === undefined || chat?.chatId !== row.chat) return undefined;
    return {
      person: KinPersonId.make(row.person),
      chat: KinChatId.make(row.chat),
      name: row.name,
      chat_name: row.title ?? (row.kind === "direct" ? "a direct chat" : "a group"),
    };
  });
  /** The lead's owner, when the cited event is their own message in this turn. */
  const ownerSaid = Effect.fn("LeadMemory.ownerSaid")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    eventId: string,
  ) {
    const [row] = yield* sql<{ owner: string }>`SELECT m.author_person_id AS owner
      FROM kin_events e
      JOIN kin_agents a ON a.org_id = e.org_id AND a.agent_id = e.agent_id
      JOIN kin_messages m ON m.org_id = e.org_id AND m.author_kind = 'human'
        AND NOT ${sql.literal(keySentSql("m.client_message_id"))}
        AND m.message_id = json_extract(e.json, '$.messageId')
        AND m.chat_id = json_extract(e.json, '$.chatId') AND m.origin_json IS NULL
        AND (m.author_person_id = a.owner_person_id
          OR ${sql.literal(ownerLevelSql("m.org_id", "m.author_person_id"))})
      WHERE e.org_id = ${ctx.orgId} AND e.agent_id = ${ctx.agentId}
        AND e.wakeup_id = ${ctx.wakeupId} AND e.event_id = ${eventId} AND e.tag = 'chat.message'
      ORDER BY e.event_id`;
    return row === undefined ? undefined : { person: KinPersonId.make(row.owner) };
  });
  const checkSource = Effect.fn("LeadMemory.checkSource")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    eventId: string,
  ) {
    const [row] =
      yield* sql`SELECT 1 FROM kin_events WHERE org_id = ${ctx.orgId} AND agent_id = ${ctx.agentId} AND wakeup_id = ${ctx.wakeupId} AND event_id = ${eventId}`;
    if (!row) return yield* missing();
  });
  const reused = (key: string) =>
    invalid(
      `Memory item ${key.slice("item:".length)} was already written differently in this wake-up. Repeat the same call, or use a new id.`,
    );
  const receipt = Effect.fn("LeadMemory.receipt")(function* <E>(
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    key: string,
    request: unknown,
    operation: Effect.Effect<void, E>,
  ) {
    const digest = yield* hash(request);
    const [prior] = yield* sql<{
      request_hash: string;
    }>`SELECT request_hash FROM kin_lead_tool_calls WHERE org_id = ${ctx.orgId} AND wakeup_id = ${ctx.wakeupId} AND call_key = ${key}`;
    if (prior && prior.request_hash !== digest) return yield* reused(key);
    // Identical retries may re-stage; the writer reports lost sessions after restart.
    yield* operation;
    const inserted =
      yield* sql`INSERT INTO kin_lead_tool_calls (org_id, wakeup_id, call_key, request_hash) VALUES (${ctx.orgId}, ${ctx.wakeupId}, ${key}, ${digest}) ON CONFLICT DO NOTHING RETURNING request_hash`;
    if (inserted.length === 0) {
      const [stored] = yield* sql<{
        request_hash: string;
      }>`SELECT request_hash FROM kin_lead_tool_calls WHERE org_id = ${ctx.orgId} AND wakeup_id = ${ctx.wakeupId} AND call_key = ${key}`;
      if (stored?.request_hash !== digest) return yield* reused(key);
    }
  });
  /** Whether this exact call already went through in this wake-up. */
  const receipted = Effect.fn("LeadMemory.receipted")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    key: string,
    request: unknown,
  ) {
    const digest = yield* hash(request);
    const [prior] = yield* sql<{
      request_hash: string;
    }>`SELECT request_hash FROM kin_lead_tool_calls WHERE org_id = ${ctx.orgId} AND wakeup_id = ${ctx.wakeupId} AND call_key = ${key}`;
    return prior?.request_hash === digest;
  });
  /** What a due run that can no longer be stopped handed on, by its state (`deferralFlow`). */
  const handedOffBy = (run: { readonly state: string; readonly onDue: string }) =>
    run.state === "chased"
      ? ("ping" as const)
      : run.state === "started"
        ? run.onDue === "ask"
          ? ("ask" as const)
          : ("start" as const)
        : ("reminder" as const);
  const HANDED_OFF = {
    start: "the work to an agent",
    ask: "the ask to an agent",
    ping: "its ping",
    reminder: "its reminder",
  } as const;
  const cancelNote = (done: {
    readonly outcome: "stopped" | "not_armed" | "handed_off";
    readonly handedOff?: keyof typeof HANDED_OFF;
  }) =>
    done.outcome === "stopped"
      ? STOPPED
      : done.outcome === "not_armed"
        ? "Cancelled: nothing had been armed yet."
        : `Not stopped: its due run already handed off ${HANDED_OFF[done.handedOff ?? "start"]}.`;
  /** Once, in the reminder's own chat: which lead cancelled or replaced it, and on whose word. */
  const tellMaker = Effect.fn("LeadMemory.tellMaker")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    other: { readonly chatId: KinChatId; readonly by: string; readonly asker: string },
    head: MemoryItemHead,
    replacing: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const messageId = KinMessageId.make(`kin-reminder-changed:${head.id}`);
    const [told] = yield* sql`SELECT 1 FROM kin_messages WHERE org_id = ${ctx.orgId}
      AND message_id = ${messageId}`;
    if (told !== undefined) return;
    const message = yield* chats.insertMessage({
      orgId: ctx.orgId,
      chatId: other.chatId,
      audience: "owner",
      messageId,
      author: { _tag: "system" },
      kind: "text",
      body: `${other.by} ${replacing ? "replaced" : "cancelled"} the reminder "${clipTitle(head.title)}" on ${other.asker}'s word.`,
      intent: null,
      mentions: [],
      replyTo: null,
      widgetId: null,
      floorRunId: null,
      status: "posted",
      sentBy: null,
      clientMessageId: null,
      createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      editedAt: null,
      silent: true,
    });
    if (Option.isSome(hub))
      yield* sql.afterCommit(
        hub.value.publish({ type: "message.posted", orgId: ctx.orgId, message }),
      );
  });
  /**
   * Another lead's one-time reminder, set in an owner-level person's direct chat with it by them or
   * no one, changed on their own typed word in their direct chat with this lead, no outside read.
   * By decision the wake-up need only hold that word: the rest of an owner-only one is his own
   * agents' text, and a teammate's or outside text already turns this off.
   */
  const ownersOther = Effect.fn("LeadMemory.ownersOther")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    head: MemoryItemHead,
    sourceEventId: string,
  ) {
    if (
      head.kind !== "deferral" ||
      head.every !== undefined ||
      head.for_chat === true ||
      head.chat === undefined ||
      head.source_event === undefined ||
      (yield* effectiveAudience(ctx).pipe(provideSql)) !== "owner_only" ||
      (yield* outsideRead(ctx).pipe(provideSql)) ||
      (yield* followsOutsideRead(ctx.orgId, ctx.wakeupId).pipe(provideSql))
    )
      return undefined;
    const asker = yield* speaker(ctx, sourceEventId);
    const [typed] = yield* sql`SELECT 1 FROM kin_events e JOIN kin_messages m
        ON m.org_id = e.org_id AND m.message_id = json_extract(e.json, '$.messageId')
        AND m.chat_id = json_extract(e.json, '$.chatId') AND ${sql.literal(ownTypedSql("m"))}
      WHERE e.org_id = ${ctx.orgId} AND e.event_id = ${sourceEventId}
        AND json_extract(e.json, '$.origin') IS NULL ORDER BY e.event_id`;
    if (
      asker === undefined ||
      typed === undefined ||
      !(yield* ownerLevel(ctx.orgId, asker.person).pipe(provideSql)) ||
      (yield* directChatWith(sql, ctx.orgId, asker.person, ctx.agentId)) !== asker.chat
    )
      return undefined;
    const [maker] = yield* sql<{ agentId: string; by: string }>`SELECT e.agent_id AS "agentId",
        me.name AS by
      FROM kin_events e
      JOIN kin_agents a ON a.org_id = e.org_id AND a.agent_id = e.agent_id
      JOIN kin_agents mine ON mine.org_id = e.org_id AND mine.agent_id = ${ctx.agentId}
        AND mine.owner_person_id = a.owner_person_id
      JOIN kin_leads me ON me.org_id = e.org_id AND me.agent_id = mine.agent_id
      WHERE e.org_id = ${ctx.orgId} AND e.event_id = ${head.source_event}
        AND e.agent_id <> ${ctx.agentId} ORDER BY e.event_id`;
    if (
      maker === undefined ||
      (yield* directChatWith(sql, ctx.orgId, asker.person, maker.agentId)) !== head.chat
    )
      return undefined;
    const setter = yield* askerOf(sql, ctx.orgId, head.said_by);
    if (setter !== undefined && setter.personId !== asker.person) return undefined;
    return { chatId: KinChatId.make(head.chat), by: maker.by, asker: asker.name };
  });
  const checkCancel = Effect.fn("LeadMemory.checkCancel")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    itemId: KinMemoryItemId,
  ) {
    if (!(yield* outsideToolAllowed(ctx, "kin_cancel", { itemId }).pipe(provideSql)))
      return yield* invalid(OUTSIDE_REFUSAL);
  });
  /**
   * Only the lead that set an item up cancels it, asked from the chat it was set up in or that
   * lead's owner chat, or another lead's on the owner's word (`ownersOther`). The run stops in the
   * same transaction as the checks; memory follows at commit.
   */
  const cancelOwn = Effect.fn("LeadMemory.cancelOwn")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    itemId: KinMemoryItemId,
    sourceEventId: string,
    /** `replaces` takes only an open item: one already cancelled is refused, as before. */
    replacing = false,
  ) {
    yield* checkSource(ctx, sourceEventId);
    // A turn someone else reads learns nothing of an item that isn't its asker's own reminder.
    const sharedTurn = (yield* effectiveAudience(ctx).pipe(provideSql)) !== "owner_only";
    // The view triggers arm from, so the lead cancels what would fire, whichever branch holds it.
    const staged = (yield* setUpHere(ctx, itemId, "deferral").pipe(provideSql))
      ? yield* writer.stagedDeferral(ctx.orgId, ctx.wakeupId, itemId)
      : undefined;
    // An armed item with the same id cannot stand in for a staged deferral after it is gone.
    if (staged === undefined && (yield* outsideRead(ctx).pipe(provideSql)))
      return yield* invalid(OUTSIDE_REFUSAL);
    const read = yield* Effect.exit(
      staged === undefined
        ? memory.readItemQuietly(ctx.orgId, itemId, "triggers")
        : Effect.succeed(staged),
    );
    if (Exit.isFailure(read) && sharedTurn) return yield* invalid(SHARED_REFUSAL);
    const item = yield* read;
    const head = item.head;
    const askers = head.kind === "deferral" && (yield* askersOwnReminder(ctx, head, sourceEventId));
    if (sharedTurn && !askers) return yield* invalid(SHARED_REFUSAL);
    if (head.kind !== "deferral")
      return yield* invalid(`${itemId} is not a deferral or scheduled task.`);
    const other = sharedTurn ? undefined : yield* ownersOther(ctx, head, sourceEventId);
    // Cancelled already, by this lead or the owner's card: a repeat cancel changes nothing.
    const already = head.status === "cancelled" && !replacing;
    if (
      (head.status !== "open" && !already) ||
      head.invalid_at !== null ||
      head.superseded_by !== null
    )
      return yield* invalid(
        `${itemId} is already ${head.status === "open" ? "closed" : head.status}.`,
      );
    const allowed = yield* sql.withTransaction(
      Effect.gen(function* () {
        // Checked again where the run stops: a join may have aborted the turn since `notes`.
        if (staged === undefined && (yield* outsideRead(ctx).pipe(provideSql)))
          return yield* invalid(OUTSIDE_REFUSAL);
        yield* checkCancel(ctx, itemId);
        if (yield* aborted(ctx).pipe(provideSql)) return "shared" as const;
        const shared =
          (yield* effectiveAudience(ctx).pipe(Effect.provideService(SqlClient.SqlClient, sql))) !==
          "owner_only";
        if (shared && !askers) return "shared" as const;
        const [creator] =
          head.source_event === undefined
            ? []
            : yield* sql<{ agentId: string }>`SELECT agent_id AS "agentId" FROM kin_events
                WHERE org_id = ${ctx.orgId} AND event_id = ${head.source_event} ORDER BY event_id`;
        if (other === undefined) {
          if (creator?.agentId !== ctx.agentId) return false;
          const [lead] = yield* sql<{ ownerChatId: string }>`SELECT owner_chat_id AS "ownerChatId"
            FROM kin_leads WHERE org_id = ${ctx.orgId} AND agent_id = ${ctx.agentId} ORDER BY agent_id`;
          if (lead === undefined) return false;
          const asked = yield* deferralOrigin(
            sql,
            ctx.orgId,
            { source_event: KinEventId.make(sourceEventId), chat: undefined },
            { agentId: ctx.agentId, ownerChatId: KinChatId.make(lead.ownerChatId) },
          );
          if (asked !== undefined && asked.chatId !== head.chat) return false;
        }
        if (staged !== undefined) return { outcome: "stopped" as const };
        const now = yield* Clock.currentTimeMillis;
        if (head.every !== undefined) {
          yield* pauseTriggers(ctx.orgId, [scheduledTaskTriggerId(itemId)], now).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
          return { outcome: "stopped" as const };
        }
        const stopped = yield* cancelDeferralRun({ orgId: ctx.orgId, itemId, now }).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const [run] = stopped
          ? []
          : yield* sql<{ state: string; onDue: string }>`SELECT state, on_due AS "onDue"
              FROM kin_deferral_runs WHERE org_id = ${ctx.orgId} AND item_id = ${itemId}`;
        const done =
          stopped || run?.state === "undone"
            ? { outcome: "stopped" as const }
            : run === undefined || run.state === "disarmed"
              ? { outcome: already ? ("stopped" as const) : ("not_armed" as const) }
              : { outcome: "handed_off" as const, handedOff: handedOffBy(run) };
        if (other !== undefined && !already && !replacing && done.outcome !== "handed_off")
          yield* tellMaker(ctx, other, head, false);
        return done;
      }),
    );
    if (allowed === "shared") return yield* invalid(SHARED_REFUSAL);
    if (!allowed)
      return yield* invalid(
        "Only the agent that set it up can cancel or replace it, from the chat it was set up in or the owner's direct chat.",
      );
    const cancelled = {
      ...allowed,
      title: head.title,
      ...(head.due === null ? {} : { due: head.due }),
      note: cancelNote(allowed),
    };
    if (staged !== undefined) {
      const digest = yield* hash({ cancel: itemId, sourceEventId });
      yield* writer.dropStagedDeferral(ctx.orgId, ctx.wakeupId, itemId);
      // An identical retry of the setup must not stage the cancelled deferral again.
      yield* sql`UPDATE kin_lead_tool_calls SET request_hash = ${digest}
        WHERE org_id = ${ctx.orgId} AND wakeup_id = ${ctx.wakeupId} AND call_key = ${`item:${itemId}`}`;
      return { ...cancelled, told: Effect.void };
    }
    // Already cancelled, or past stopping: a cancel that stopped nothing changes nothing.
    if (already || allowed.outcome === "handed_off") return { ...cancelled, told: Effect.void };
    const { orgId: _org, path, ...frontMatter } = head;
    yield* receipt(
      ctx,
      `item:${itemId}`,
      { cancel: itemId, sourceEventId },
      writer.stage(ctx.orgId, ctx.wakeupId, {
        path,
        content: `---\n${stringify({ ...frontMatter, status: "cancelled" })}---\n${item.body}`,
        sourceEventId,
      }),
    );
    // A replace's maker is told by its caller, once the new item is staged.
    const told = replacing && other !== undefined ? tellMaker(ctx, other, head, true) : Effect.void;
    return { ...cancelled, told };
  });
  /** cancelOwn's rule for a native schedule: its own lead, asked from its chat or the owner chat. */
  const ownSchedule = Effect.fn("LeadMemory.ownSchedule")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    schedule: KinSchedules.KinSchedule,
    sourceEventId: string,
    /** A cancel of one already cancelled changes nothing, so it isn't refused. */
    cancelling = false,
  ) {
    yield* checkSource(ctx, sourceEventId);
    if (schedule.deletedAt !== null && !cancelling)
      return yield* invalid(`${schedule.scheduleId} is already cancelled.`);
    // Checked again here: a join may have aborted the turn since `notes`.
    if (
      (yield* effectiveAudience(ctx).pipe(provideSql)) !== "owner_only" &&
      !(yield* chatsOwn(
        ctx,
        {
          chat: schedule.chatId,
          source_event: schedule.sourceEvent,
          said_by: schedule.saidBy,
          ...(schedule.audience === "shared" ? { for_chat: true as const } : {}),
        },
        sourceEventId,
      ))
    )
      return yield* invalid(SHARED_REFUSAL);
    const [lead] = yield* sql<{ ownerChatId: string }>`SELECT owner_chat_id AS "ownerChatId"
      FROM kin_leads WHERE org_id = ${ctx.orgId} AND agent_id = ${ctx.agentId} ORDER BY agent_id`;
    const asked =
      lead === undefined
        ? undefined
        : yield* deferralOrigin(
            sql,
            ctx.orgId,
            { source_event: KinEventId.make(sourceEventId), chat: undefined },
            { agentId: ctx.agentId, ownerChatId: KinChatId.make(lead.ownerChatId) },
          );
    if (
      lead === undefined ||
      schedule.agentId !== ctx.agentId ||
      (asked !== undefined && asked.chatId !== schedule.chatId)
    )
      return yield* invalid(
        "Only the agent that set it up can cancel or replace it, from the chat it was set up in or the owner's direct chat.",
      );
  });
  /** Heads as the owner reads them in his own turn: a quote only from a message he can open. */
  const ownersView = Effect.fn("LeadMemory.ownersView")(function* <
    H extends { readonly source: string; readonly quote?: string | undefined },
  >(ctx: Effect.Success<ReturnType<typeof resolve>>, heads: ReadonlyArray<H>) {
    const owner = yield* leadOwner(ctx.orgId, ctx.agentId).pipe(provideSql);
    return yield* withReadableQuotes(ctx.orgId, owner, heads).pipe(provideSql);
  });
  /** The one gate on a shared turn's memory writes: none at all while team memory is off. */
  const sharedWrites = Effect.fn("LeadMemory.sharedWrites")(function* (
    orgId: KinOrgId,
    audience: TurnAudience,
  ) {
    if (audience !== "owner_only" && !(yield* teamMemoryOn(orgId).pipe(provideSql)))
      return yield* invalid(SHARED_REFUSAL);
  });
  /** The items a shared turn may see, judged and returned from one snapshot of the lead's view. */
  const visibleItems = Effect.fn("LeadMemory.visibleItems")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    audience: TurnAudience,
  ) {
    const labels = yield* storedLabels(ctx.orgId).pipe(provideSql);
    return (yield* memory.items(ctx.orgId, { lead: ctx.agentId })).filter((item) =>
      reaches(audience, item, labels),
    );
  });
  /**
   * A shared turn's write the writer refused: one fixed refusal, unless it names an item this
   * turn can see. Never an id, title or count of one it can't.
   */
  const sharedRefusal = Effect.fn("LeadMemory.sharedRefusal")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    audience: TurnAudience,
    error: unknown,
  ) {
    if (
      isRejected(error) &&
      (error.reason === "Another wake-up owns the writer" ||
        authorityRejections.has(error.reason) ||
        QUOTE_REFUSALS.has(error.reason))
    )
      return failure(error);
    if (isConflict(error)) {
      const visible = new Set<string>(
        (yield* visibleItems(ctx, audience)).map((item) => item.head.id),
      );
      if ((error.shared ?? [{ id: error.existingId }]).every((item) => visible.has(item.id)))
        return failure(error);
    }
    if (isConflict(error) || isRejected(error) || isNotFound(error) || isDuplicate(error))
      return invalid(TEAM_REFUSAL);
    return failure(error);
  });
  /**
   * Counts this write against what someone else's messages caused shared turns to save today,
   * checked and recorded in one transaction, so no two leads both take the last place.
   */
  const reserveShared = Effect.fn("LeadMemory.reserveShared")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    person: KinPersonId,
    itemId: string,
    bytes: number,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const [used] = yield* sql<{ writes: number; bytes: number }>`
          SELECT COUNT(*) AS writes, COALESCE(SUM(bytes), 0) AS bytes FROM kin_memory_shared_writes
          WHERE org_id = ${ctx.orgId} AND person_id = ${person} AND written_at > ${now - DAY_MS}
            AND NOT (wakeup_id = ${ctx.wakeupId} AND item_id = ${itemId})`;
        if (
          (used?.writes ?? 0) >= SHARED_WRITES_PER_DAY ||
          (used?.bytes ?? 0) + bytes > SHARED_BYTES_PER_DAY
        )
          return yield* invalid(TEAM_CAP_REFUSAL);
        const inserted = yield* sql`INSERT INTO kin_memory_shared_writes
            (org_id, wakeup_id, item_id, person_id, bytes, written_at)
          VALUES (${ctx.orgId}, ${ctx.wakeupId}, ${itemId}, ${person}, ${bytes}, ${now})
          ON CONFLICT (org_id, wakeup_id, item_id) DO NOTHING RETURNING item_id`;
        return inserted.length > 0;
      }),
    );
  });
  /** A create's id from its title, numbered on past what exists or this wake-up already wrote. */
  const freshId = Effect.fn("LeadMemory.freshId")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    input: typeof WriteInput.Type,
  ) {
    if (input.op !== "create")
      return yield* invalid(`${input.op} needs \`id\`: the item's id, from memory_search.`);
    const taken = new Set((yield* memory.items(ctx.orgId)).map((item) => item.head.id));
    const base = slug(input.item.title, "item");
    for (let n = 1; ; n++) {
      const id = KinMemoryItemId.make(n === 1 ? base : `${base}-${n}`);
      if (yield* receipted(ctx, `item:${id}`, { ...input, item: { ...input.item, id } })) return id;
      const [written] =
        yield* sql`SELECT 1 FROM kin_lead_tool_calls WHERE org_id = ${ctx.orgId} AND wakeup_id = ${ctx.wakeupId} AND call_key = ${`item:${id}`}`;
      if (!taken.has(id) && written === undefined) return id;
    }
  });
  const stage = Effect.fn("LeadMemory.stage")(function* (
    ctx: Effect.Success<ReturnType<typeof resolve>>,
    audience: TurnAudience,
    input: typeof WriteInput.Type & { readonly item: { readonly id: KinMemoryItemId } },
  ) {
    yield* sharedWrites(ctx.orgId, audience);
    if (input.item.kind === "deferral" && input.op !== "update" && input.op !== "invalidate")
      return yield* new KinChatError({
        reason: "not_allowed",
        message: "Use kin_defer to write deferrals.",
      });
    yield* checkSource(ctx, input.sourceEventId);
    const { body, sensitive: asked, ...given } = input.item;
    const content = contentOf({ head: { ...given, links: given.links ?? [] }, body });
    // The quote is judged with the item's words: it is stored beside them.
    const judged = input.quote === undefined ? content : `${content}\n${input.quote}`;
    if (looksLikeSecret(judged)) return yield* invalid(SECRET_REFUSAL);
    // Judged on the words sent alone, so the refusal says nothing about what is stored.
    const notMemory = writeRefusal(input, yield* Clock.currentTimeMillis);
    if (notMemory !== undefined) return yield* invalid(notMemory);
    const shared = audience !== "owner_only";
    if (shared && (given.kind !== "claim" || input.op === "supersede"))
      return yield* invalid(TEAM_CLAIMS_ONLY);
    // A chat other people read never stores, or says anything about, what is the owner's alone.
    if (shared && (asked || mustBeSensitive(judged))) return yield* invalid(TEAM_REFUSAL);
    const from = shared ? yield* speaker(ctx, input.sourceEventId) : undefined;
    if (shared && from === undefined) return yield* invalid(TEAM_SOURCE);
    // Only the owner's own stored message, cited as this write's source, is the owner's say-so.
    const owner = (yield* ownerSaid(ctx, input.sourceEventId))?.person;
    const capped = shared && owner === undefined ? from?.person : undefined;
    if (input.op === "supersede" && (!input.supersedes || input.supersedes === given.id))
      return yield* invalid("supersede needs `supersedes` naming another item's id.");
    if (input.op !== "supersede" && input.supersedes !== undefined)
      return yield* invalid("Only the supersede op takes `supersedes`.");
    const current = yield* memory
      .readItemQuietly(ctx.orgId, given.id, { lead: ctx.agentId })
      .pipe(Effect.asSome, Effect.catchTags({ MemoryNotFound: () => Effect.succeedNone }));
    const known = yield* storedLabels(ctx.orgId).pipe(provideSql);
    // Only what this turn can see may be named, so `besides` never tells what is there.
    if (shared && input.besides !== undefined && input.besides.length > 0) {
      const visible = new Set((yield* visibleItems(ctx, audience)).map((item) => item.head.id));
      if (input.besides.some((id) => !visible.has(id))) return yield* invalid(TEAM_REFUSAL);
    }
    if (shared && current._tag === "Some") {
      // What this turn can't see refuses like any other refused write; what an owner's turn
      // wrote is not its to change.
      if (!reaches(audience, current.value, known)) return yield* invalid(TEAM_REFUSAL);
      if (current.value.head.shared_from?.chat !== from?.chat)
        return yield* invalid(TEAM_OWN_ITEMS);
    }
    if (input.op === "update" || input.op === "invalidate") {
      if (current._tag === "None") return yield* shared ? invalid(TEAM_REFUSAL) : missing();
    }
    const replaced =
      input.op === "supersede" && input.supersedes !== undefined
        ? yield* memory
            .readItemQuietly(ctx.orgId, input.supersedes, { lead: ctx.agentId })
            .pipe(Effect.option)
        : Option.none();
    const stored =
      input.op === "create" || current._tag === "None" ? undefined : current.value.head;
    const source =
      given.source !== undefined && given.said_by !== undefined
        ? undefined
        : (yield* writerAuthority.resolve(ctx.orgId, ctx.wakeupId)).sources.get(
            input.sourceEventId,
          );
    if ((given.source === undefined || given.said_by === undefined) && source === undefined)
      return yield* missing();
    const recorded = DateTime.formatIso(DateTime.makeUnsafe(ctx.startedAt));
    const useStored = input.op === "update" || input.op === "invalidate" ? stored : undefined;
    const fields = {
      ...given,
      recorded_at: given.recorded_at ?? useStored?.recorded_at ?? recorded,
      valid_from: given.valid_from ?? useStored?.valid_from ?? recorded,
      invalid_at:
        given.invalid_at === undefined ? (useStored?.invalid_at ?? null) : given.invalid_at,
      superseded_by:
        given.superseded_by === undefined
          ? (useStored?.superseded_by ?? null)
          : given.superseded_by,
      source: given.source ?? source?.source,
      said_by: given.said_by ?? source?.saidBy,
      links: given.links ?? useStored?.links ?? [],
    };
    const sensitiveBefore = (head: MemoryItemHead) => isSensitive(head, known);
    // Only ever more sensitive here: an item the owner alone had stays theirs through an update
    // or a replacement, and `label` is the one way to let the team know it.
    // A turn shown something sensitive may be writing it down, so what it writes stays the owner's.
    const sensitive = shared
      ? false
      : (yield* turnSensitive(ctx.orgId, ctx.wakeupId).pipe(provideSql)) ||
        (stored !== undefined && input.op !== "supersede"
          ? asked || sensitiveBefore(stored)
          : asked ||
            mustBeSensitive(judged) ||
            (replaced._tag === "Some" && sensitiveBefore(replaced.value.head)));
    if (sensitive && stored !== undefined && !sensitiveBefore(stored))
      yield* hold(ctx.orgId, stored.id).pipe(provideSql);
    const labels = {
      sensitive,
      ...(shared ? { trust: "member" as const } : {}),
      ...(stored?.shared_from !== undefined
        ? { shared_from: stored.shared_from }
        : from === undefined
          ? {}
          : { shared_from: from }),
      ...(sensitive || stored?.shared_by === undefined ? {} : { shared_by: stored.shared_by }),
    };
    // Another lead's reminder changes only through kin_cancel, under its gate (`ownersOther`).
    if (current._tag === "Some" && current.value.head.kind === "deferral") {
      const [maker] =
        current.value.head.source_event === undefined
          ? []
          : yield* sql<{ agentId: string }>`SELECT agent_id AS "agentId" FROM kin_events
              WHERE org_id = ${ctx.orgId} AND event_id = ${current.value.head.source_event}
              ORDER BY event_id`;
      if (maker !== undefined && maker.agentId !== ctx.agentId)
        return yield* invalid(OTHERS_REMINDER);
    }
    if (fields.kind === "deferral") {
      if (current._tag === "None" || current.value.head.kind !== "deferral")
        return yield* invalid(`${fields.id} is not a deferral. Use kin_defer to make one.`);
      const { orgId: _org, path: _path, ...stored } = current.value.head;
      if (
        (fields.status !== current.value.head.status &&
          !["done", "cancelled"].includes(fields.status)) ||
        body !== current.value.body ||
        Object.entries(fields).some(
          ([key, value]) =>
            key !== "status" &&
            key !== "invalid_at" &&
            JSON.stringify(value) !== JSON.stringify(stored[key as keyof typeof stored]),
        )
      )
        return yield* invalid(
          "A deferral can only be marked done or cancelled, or invalidated; send its other fields unchanged.",
        );
    } else if (fields.chat !== undefined)
      return yield* invalid("Only deferrals carry `chat`. Leave it out.");
    if (input.op === "invalidate" && given.invalid_at == null)
      return yield* invalid("invalidate needs `invalid_at`.");
    const folder = fields.kind === "person" ? "people" : `${fields.kind}s`;
    const path = current._tag === "Some" ? current.value.head.path : `${folder}/${fields.id}.md`;
    const text = `---\n${stringify(
      current._tag === "Some" && fields.kind === "deferral"
        ? {
            ...fields,
            ...labels,
            chat: current.value.head.chat,
            source_event: current.value.head.source_event,
            what: current.value.head.what,
            on_due: current.value.head.on_due,
          }
        : { ...fields, ...labels, ...(input.quote === undefined ? {} : { quote: input.quote }) },
    )}---\n${body}`;
    const written = yield* parseFrontMatter(ctx.orgId, path, text, true);
    const saved = fingerprint({ head: written.frontMatter, body: written.body });
    yield* receipt(
      ctx,
      `item:${fields.id}`,
      input,
      Effect.gen(function* () {
        // A write that wasn't staged, however it ended, gives its place back.
        const staged = yield* Effect.acquireUseRelease(
          capped === undefined
            ? Effect.succeed(false)
            : reserveShared(ctx, capped, fields.id, Buffer.byteLength(judged)),
          () =>
            writer.stage(ctx.orgId, ctx.wakeupId, {
              path,
              content: text,
              sourceEventId: input.sourceEventId,
              ...(input.supersedes === undefined ? {} : { supersedes: input.supersedes }),
              ...(input.besides === undefined ? {} : { besides: input.besides }),
            }),
          (reserved, exit) =>
            !reserved || Exit.isSuccess(exit)
              ? Effect.void
              : sql`DELETE FROM kin_memory_shared_writes WHERE org_id = ${ctx.orgId}
                  AND wakeup_id = ${ctx.wakeupId} AND item_id = ${fields.id}`.pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Kin shared write reservation not released", cause),
                  ),
                ),
        ).pipe(Effect.result);
        if (staged._tag === "Failure") {
          return yield* shared
            ? Effect.fail(yield* sharedRefusal(ctx, audience, staged.failure))
            : Effect.fail(staged.failure);
        }
        // Who may know what was just written, from stored rows alone: the owner's own message
        // or a teammate's own words let the team know it; anything else only suggests it.
        if (sensitive) return;
        if (shared || owner !== undefined)
          yield* authorise(
            ctx.orgId,
            fields.id,
            saved,
            owner !== undefined ? "owner_message" : "teammate",
          ).pipe(provideSql);
        else yield* suggest(ctx.orgId, fields.id, saved).pipe(provideSql);
      }),
    );
    return { itemId: fields.id };
  });
  return LeadMemory.of({
    search: Effect.fn("LeadMemory.search")(function* (scope, input) {
      const { ctx, audience } = yield* turn(scope);
      if (audience !== "owner_only") {
        // Only by what the turn may read, so no filter tells it about the fields it may not.
        if (
          input.status !== undefined ||
          input.dueBefore !== undefined ||
          input.dueAfter !== undefined ||
          input.reviewOverdue !== undefined ||
          input.saidBy !== undefined
        )
          return yield* invalid(TEAM_FILTERS);
        // Filtered before the limit and the duplicate flag, so neither counts what is left out.
        const needle = input.text?.toLowerCase();
        const visible = (yield* visibleItems(ctx, audience)).filter(
          (item) =>
            (input.kind === undefined || item.head.kind === input.kind) &&
            (input.linksTo === undefined || item.head.links.includes(input.linksTo)) &&
            (needle === undefined || Memory.matchesMemoryText(item, needle)),
        );
        const counts = new Map<string, number>();
        for (const { head } of visible) counts.set(head.id, (counts.get(head.id) ?? 0) + 1);
        return visible.slice(0, input.limit ?? 50).map((item) => {
          const { body: _body, ...head } = shareable(item);
          return { ...head, duplicate: (counts.get(item.head.id) ?? 0) > 1 };
        });
      }
      const found = yield* memory.query(
        ctx.orgId,
        {
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.dueBefore === undefined ? {} : { dueBefore: input.dueBefore }),
          ...(input.dueAfter === undefined ? {} : { dueAfter: input.dueAfter }),
          ...(input.reviewOverdue === undefined ? {} : { reviewOverdue: input.reviewOverdue }),
          ...(input.saidBy === undefined ? {} : { saidBy: input.saidBy }),
          ...(input.text === undefined ? {} : { text: input.text }),
          ...(input.linksTo === undefined ? {} : { linksTo: input.linksTo }),
        },
        { lead: ctx.agentId },
      );
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      // A deferral as its run makes it: a status filter judges what the run says, not memory.
      const projected = (yield* withRuns(ctx.orgId, found).pipe(provideSql)).filter(
        (item) => input.status === undefined || item.status === input.status,
      );
      const counts = new Map<string, number>();
      for (const item of projected) counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
      const shown = projected.slice(0, input.limit ?? 50);
      const made = shown.flatMap((item) =>
        item.kind === "deferral" && item.source_event !== undefined ? [item.source_event] : [],
      );
      const makers = new Map(
        made.length === 0
          ? []
          : (yield* sql<{ eventId: string; name: string }>`SELECT e.event_id AS "eventId", l.name
              FROM kin_events e JOIN kin_leads l ON l.org_id = e.org_id AND l.agent_id = e.agent_id
              WHERE e.org_id = ${ctx.orgId} AND e.event_id IN ${sql.in(made)}
                AND e.agent_id <> ${ctx.agentId} ORDER BY e.event_id`).map(
              (row) => [row.eventId, row.name] as const,
            ),
      );
      return shown.map((item) => ({
        id: item.id,
        kind: item.kind,
        title: item.title,
        ...(item.what === undefined
          ? {}
          : {
              what:
                item.what.length <= SEARCH_WHAT_CHARS
                  ? item.what
                  : `${item.what.slice(0, SEARCH_WHAT_CHARS - 1)}…`,
            }),
        status: item.status,
        due: item.due,
        reviewOverdue: reviewOverdueBy(item, now),
        ...(item.invalid_at === null ? {} : { misleading: true as const }),
        ...(item.superseded_by === null ? {} : { supersededBy: item.superseded_by }),
        duplicate: (counts.get(item.id) ?? 0) > 1,
        ...(item.source_event !== undefined && makers.has(item.source_event)
          ? { agent: makers.get(item.source_event)! }
          : {}),
      }));
    }, Effect.mapError(failure)),
    read: Effect.fn("LeadMemory.read")(function* (scope, input) {
      const { ctx, audience } = yield* turn(scope);
      const shared = audience !== "owner_only";
      // In a shared turn only what it may see exists, judged on the very item returned: one it
      // can't see reads as not found, unrecorded, and a hidden duplicate changes nothing.
      const labels = shared ? yield* storedLabels(ctx.orgId).pipe(provideSql) : undefined;
      const item = yield* memory.readItem(
        ctx.orgId,
        input.id,
        { lead: ctx.agentId },
        labels === undefined ? undefined : (candidate) => reaches(audience, candidate, labels),
      );
      // Review dates and invalidation are not in the projection, so a shared turn never gets them.
      if (shared) return { item: shareable(item) };
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const [head] = yield* ownersView(
        ctx,
        yield* withRuns(ctx.orgId, [item.head]).pipe(provideSql),
      );
      return {
        ...item,
        head: head!,
        reviewOverdue: reviewOverdueBy(item.head, now),
        misleading: item.head.invalid_at !== null,
      };
    }, Effect.mapError(failure)),
    write: Effect.fn("LeadMemory.write")(function* (scope, input) {
      const { ctx } = yield* turn(scope);
      return yield* locked(
        ctx.orgId,
        ctx.agentId,
        Effect.gen(function* () {
          // Again under the lock: who reads the turn may have changed since.
          const now = yield* turn(scope);
          const id = input.item.id ?? (yield* freshId(now.ctx, input));
          return yield* stage(now.ctx, now.audience, { ...input, item: { ...input.item, id } });
        }),
      );
    }, Effect.mapError(writeFailure)),
    label: Effect.fn("LeadMemory.label")(function* (scope, input) {
      const ctx = yield* notes(scope);
      return yield* locked(
        ctx.orgId,
        ctx.agentId,
        Effect.gen(function* () {
          const ctx = yield* notes(scope);
          yield* checkSource(ctx, input.sourceEventId);
          // Letting the team know is a disclosure, so only the owner's own words decide it.
          const said = input.sensitive ? undefined : yield* ownerSaid(ctx, input.sourceEventId);
          if (!input.sensitive && said === undefined) return yield* invalid(SHARE_NEEDS_OWNER);
          const owner = said?.person;
          const itemIds = [...new Set(input.itemIds)];
          // Every item is found before any is changed, so a bad id changes none of them.
          const items = yield* Effect.forEach(itemIds, (itemId) =>
            memory.readItemQuietly(ctx.orgId, itemId, { lead: ctx.agentId }),
          );
          for (const item of items) {
            const { orgId: _org, path, shared_by: _before, ...frontMatter } = item.head;
            // Sensitive at once, ahead of the commit.
            if (input.sensitive) yield* hold(ctx.orgId, item.head.id).pipe(provideSql);
            yield* receipt(
              ctx,
              `item:${item.head.id}`,
              {
                itemId: item.head.id,
                sensitive: input.sensitive,
                sourceEventId: input.sourceEventId,
              },
              Effect.gen(function* () {
                yield* writer.stage(ctx.orgId, ctx.wakeupId, {
                  path,
                  content: `---\n${stringify({
                    ...frontMatter,
                    sensitive: input.sensitive,
                    ...(owner === undefined
                      ? {}
                      : {
                          shared_by: {
                            person: owner,
                            at: DateTime.formatIso(DateTime.makeUnsafe(ctx.startedAt)),
                          },
                        }),
                  })}---\n${item.body}`,
                  sourceEventId: input.sourceEventId,
                  label: owner === undefined ? "keep" : "share",
                });
                // Chat can't show which words he meant, so his yes in Memory, on the version
                // shown there, is what lets the team know them.
                if (owner !== undefined)
                  yield* suggest(ctx.orgId, item.head.id, fingerprint(item)).pipe(provideSql);
              }),
            );
          }
          return input.sensitive ? { itemIds } : { itemIds, note: AWAITING_OWNER };
        }),
      );
    }, Effect.mapError(failure)),
    defer: Effect.fn("LeadMemory.defer")(function* (scope, input) {
      const { ctx } = yield* reminderTurn(scope, input);
      return yield* locked(
        ctx.orgId,
        ctx.agentId,
        Effect.gen(function* () {
          // Again under the lock: a join may have aborted the turn since.
          const { ctx, chatId, forChat } = yield* reminderTurn(scope, input);
          if (!(yield* outsideToolAllowed(ctx, "kin_defer", input).pipe(provideSql)))
            return yield* invalid(OUTSIDE_REFUSAL);
          yield* checkSource(ctx, input.sourceEventId);
          const source = (yield* writerAuthority.resolve(ctx.orgId, ctx.wakeupId)).sources.get(
            input.sourceEventId,
          );
          if (!source) return yield* missing();
          const [chat] =
            yield* sql`SELECT 1 FROM kin_chats WHERE org_id = ${ctx.orgId} AND chat_id = ${chatId}`;
          if (!chat) return yield* missing();
          const asked = input.ask === undefined ? undefined : yield* askedHandle(ctx, input);
          const id =
            input.itemId ??
            KinMemoryItemId.make(
              `def-${(yield* hash({ wakeup: ctx.wakeupId, input })).slice(0, 32)}`,
            );
          if (input.replaces === id) return yield* invalid("`replaces` names this same item.");
          // A retry of a replacement already made has nothing left to replace.
          const retried =
            input.replaces !== undefined &&
            (yield* receipted(ctx, `item:${id}`, { ...input, itemId: id }));
          if (input.replaces !== undefined && !retried) yield* checkCancel(ctx, input.replaces);
          const replaced =
            input.replaces === undefined || retried
              ? undefined
              : yield* KinSchedules.readSchedule(sql, ctx.orgId, input.replaces);
          // A native schedule is cancelled only once its replacement is staged.
          const cut =
            replaced === undefined && input.replaces !== undefined && !retried
              ? yield* cancelOwn(ctx, input.replaces, input.sourceEventId, true)
              : undefined;
          if (replaced !== undefined && replaced.deletedAt === null)
            yield* ownSchedule(ctx, replaced, input.sourceEventId);
          const recorded = DateTime.formatIso(DateTime.makeUnsafe(ctx.startedAt));
          const fields = {
            id,
            kind: "deferral" as const,
            title: input.what,
            status: "open" as const,
            due: input.due,
            on_due: input.onDue,
            recorded_at: recorded,
            valid_from: recorded,
            invalid_at: null,
            superseded_by: null,
            source: source.source,
            said_by: source.saidBy,
            trust: source.trust,
            links: [],
            what: input.what,
            ...(asked === undefined ? {} : { owner: asked }),
            chat: chatId,
            ...(forChat ? { for_chat: true as const } : {}),
            source_event: input.sourceEventId,
            // Out of the team's memory, whoever set it.
            sensitive: true,
          };
          yield* receipt(
            ctx,
            `item:${id}`,
            { ...input, itemId: id },
            writer.stage(ctx.orgId, ctx.wakeupId, {
              path: `deferrals/${id}.md`,
              createOnly: true,
              content: `---\n${stringify(fields)}---\n${input.what}\n`,
              sourceEventId: input.sourceEventId,
            }),
          );
          yield* recordSetup(ctx, id, "deferral").pipe(provideSql);
          if (cut !== undefined) yield* cut.told;
          // What it was set up after, as of now: a later read in this turn is not its source.
          yield* snapshotSource(ctx, id).pipe(provideSql);
          if (replaced !== undefined && replaced.deletedAt === null) {
            yield* checkCancel(ctx, replaced.scheduleId);
            yield* schedules.cancel(ctx.orgId, replaced.scheduleId);
          }
          const other = asked !== undefined && asked !== source.saidBy;
          const scheduled =
            input.onDue === "remind"
              ? ("reminder" as const)
              : input.onDue === "start"
                ? ("start" as const)
                : input.onDue === "chase"
                  ? ("chase_ping" as const)
                  : other
                    ? ("ask_follow_up" as const)
                    : ("due_card" as const);
          // Who the due run asks or pings: a chase with no one named pings whoever set it.
          const target =
            scheduled === "chase_ping" ? (asked ?? source.saidBy) : other ? asked : undefined;
          const [person] =
            target === undefined
              ? []
              : yield* sql<{ name: string; zone: string | null; back: string | null }>`
                  SELECT display_name AS name, time_zone AS zone, away_until AS back FROM kin_people
                  WHERE org_id = ${ctx.orgId} AND handle = ${target} AND removed_at IS NULL
                  ORDER BY person_id LIMIT 1`;
          const zone =
            person === undefined
              ? undefined
              : (validZone(person.zone) ?? (yield* ownerZone(ctx.orgId).pipe(provideSql)));
          const back =
            person !== undefined &&
            zone !== undefined &&
            person.back !== null &&
            stillAway(person.back, zone, Date.parse(input.due))
              ? person.back
              : undefined;
          const to = person === undefined ? "" : ` ${person.name}`;
          const set = {
            reminder: "a reminder",
            // A due start always asks first; nothing starts deferred work without a person's tap.
            start: "a card asking to start, move or cancel it",
            ask_follow_up: `a follow-up to ask${to}`,
            due_card: "a card asking to start, move or cancel it",
            chase_ping: `a ping${to === "" ? "" : ` to${to}`}`,
          }[scheduled];
          return {
            itemId: id,
            scheduled,
            note: `No question was posted. Planned for its due time: ${set}; Avalon Flow checks then who and what still stand.${
              scheduled === "start" || scheduled === "due_card"
                ? " Nothing starts on its own then, so confirm that they will be asked, not that it will start."
                : ""
            }${back === undefined ? "" : ` Recorded return date: ${back}.`}`,
            ...(person === undefined
              ? {}
              : { asks: { name: person.name, ...(back === undefined ? {} : { back }) } }),
          };
        }),
      );
    }, Effect.mapError(failure)),
    schedule: Effect.fn("LeadMemory.schedule")(function* (scope, input) {
      const { ctx } = yield* routineTurn(scope, input);
      return yield* locked(
        ctx.orgId,
        ctx.agentId,
        Effect.gen(function* () {
          // Again under the lock: a join may have aborted the turn since.
          const { ctx, chatId, forChat } = yield* routineTurn(scope, input);
          if (!(yield* outsideToolAllowed(ctx, "kin_schedule", input).pipe(provideSql)))
            return yield* invalid(OUTSIDE_SCHEDULE_REFUSAL);
          // A feed of watched numbers is the numbers card's to change, and its ids are its own.
          if (
            input.replaces !== undefined &&
            (yield* feedOf(ctx.orgId, input.replaces).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            )) !== undefined
          )
            return yield* invalid(
              "That schedule fetches watched numbers. Change it with numbers_watch, or archive the number to stop it.",
            );
          if (input.itemId !== undefined && isFeedSchedule(input.itemId))
            return yield* invalid(
              "That id is a feed's. Leave itemId out and Avalon Flow picks one.",
            );
          yield* checkSource(ctx, input.sourceEventId);
          const source = (yield* writerAuthority.resolve(ctx.orgId, ctx.wakeupId)).sources.get(
            input.sourceEventId,
          );
          // Mirrors kin_defer's provenance, and narrows it: a scheduled run may start work, so
          // only the owner's own message sets one up, never a tap, reaction, event or member.
          const [event] = yield* sql<{ json: string }>`SELECT json FROM kin_events
            WHERE org_id = ${ctx.orgId} AND wakeup_id = ${ctx.wakeupId}
              AND event_id = ${input.sourceEventId} ORDER BY event_id`;
          const decoded = event === undefined ? undefined : yield* decodeEvent(event.json);
          if (!source || decoded === undefined) return yield* missing();
          if (source.trust !== "owner" || decoded._tag !== "chat.message")
            return yield* invalid(
              "Only the owner's own message can set up a scheduled task. Ask the owner to say what to run and when.",
            );
          const [message] = yield* sql`SELECT 1 FROM kin_messages
            WHERE org_id = ${ctx.orgId} AND message_id = ${decoded.messageId}
              AND chat_id = ${decoded.chatId} ORDER BY message_id`;
          const [chat] =
            yield* sql`SELECT 1 FROM kin_chats WHERE org_id = ${ctx.orgId} AND chat_id = ${chatId}`;
          if (!chat || !message) return yield* missing();
          const owner = yield* ownerSaid(ctx, input.sourceEventId);
          if (owner === undefined)
            return yield* invalid(
              "Only the owner's own message can set up a scheduled task. Ask the owner to say what to run and when.",
            );
          const id =
            input.itemId ??
            KinMemoryItemId.make(
              `sch-${(yield* hash({ wakeup: ctx.wakeupId, input })).slice(0, 32)}`,
            );
          if (input.replaces === id) return yield* invalid("`replaces` names this same item.");
          // The native task is the record; its prompt is the instruction, its row the authority.
          // Said in the owner's time; the native task runs on the host's (`followOwnerZone`).
          const zone = yield* ownerZone(ctx.orgId).pipe(provideSql);
          const days = [...new Set(input.days)].toSorted((a, b) => a - b);
          const save = (
            scheduleId: KinMemoryItemId,
            existing: boolean,
            kept?: KinSchedules.KinSchedule,
          ) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) =>
                schedules.save({
                  orgId: ctx.orgId,
                  agentId: ctx.agentId,
                  scheduleId,
                  existing,
                  chatId,
                  ...(forChat ? { audience: "shared" as const } : {}),
                  sourceEvent: input.sourceEventId,
                  saidBy: owner.person,
                  title: input.title ?? input.what.slice(0, 120),
                  prompt: input.what,
                  every: onHostClock(input.at, days, zone, KinSchedules.hostTimeZone(), now),
                  ownerTime: { at: input.at, days },
                  around: input.around ?? (kept !== undefined && kept.looseAt !== null),
                  checkIn: input.checkIn ?? kept?.checkIn === 1,
                  now,
                }),
              ),
            );
          const saveNew = Effect.fn("LeadMemory.saveNewSchedule")(function* (
            kept?: KinSchedules.KinSchedule,
          ) {
            if (
              (yield* KinSchedules.readSchedule(sql, ctx.orgId, id)) !== undefined &&
              !(yield* setUpHere(ctx, id, "schedule").pipe(provideSql))
            )
              return yield* new Writer.MemoryConflict({ existingId: id });
            yield* save(id, false, kept);
            yield* recordSetup(ctx, id, "schedule").pipe(provideSql);
          });
          const replaced =
            input.replaces === undefined
              ? undefined
              : yield* KinSchedules.readSchedule(sql, ctx.orgId, input.replaces);
          // Another place to report is another routine: the old one ends, its card closing there.
          if (
            replaced !== undefined &&
            (replaced.chatId !== chatId || (replaced.audience === "shared") !== forChat)
          ) {
            yield* ownSchedule(ctx, replaced, input.sourceEventId);
            yield* receipt(
              ctx,
              `schedule:${id}`,
              { ...input, itemId: id },
              saveNew(replaced).pipe(
                Effect.andThen(schedules.cancel(ctx.orgId, replaced.scheduleId)),
              ),
            );
            yield* snapshotSource(ctx, id).pipe(provideSql);
            return { itemId: id };
          }
          if (replaced !== undefined) {
            // Changed in place, so the Scheduled tasks screen and the card keep one row.
            yield* ownSchedule(ctx, replaced, input.sourceEventId);
            yield* receipt(
              ctx,
              `schedule:${replaced.scheduleId}`,
              { ...input, itemId: replaced.scheduleId },
              save(replaced.scheduleId, true, replaced),
            );
            yield* snapshotSource(ctx, replaced.scheduleId, true).pipe(provideSql);
            return { itemId: replaced.scheduleId };
          }
          const cut =
            input.replaces === undefined
              ? undefined
              : yield* cancelOwn(ctx, input.replaces, input.sourceEventId, true);
          yield* receipt(ctx, `schedule:${id}`, { ...input, itemId: id }, saveNew());
          if (cut !== undefined) yield* cut.told;
          yield* snapshotSource(ctx, id).pipe(provideSql);
          return { itemId: id };
        }),
      );
    }, Effect.mapError(failure)),
    // A turn someone else reads cancels only its asker's own reminder (`cancelOwn`).
    cancel: Effect.fn("LeadMemory.cancel")(function* (scope, input) {
      const { ctx } = yield* turn(scope);
      return yield* locked(
        ctx.orgId,
        ctx.agentId,
        Effect.gen(function* () {
          const { ctx } = yield* turn(scope);
          yield* checkCancel(ctx, input.itemId);
          const schedule = yield* KinSchedules.readSchedule(sql, ctx.orgId, input.itemId);
          if (schedule === undefined) {
            const { told: _told, ...cancelled } = yield* cancelOwn(
              ctx,
              input.itemId,
              input.sourceEventId,
            );
            return { itemId: input.itemId, ...cancelled };
          }
          yield* ownSchedule(ctx, schedule, input.sourceEventId, true);
          // Read first: the cancel deletes the native task, and Kin's tick then its row.
          const task = yield* KinSchedules.readNativeTask(sql, schedule.taskId);
          if (schedule.deletedAt === null) {
            yield* checkCancel(ctx, schedule.scheduleId);
            yield* schedules.cancel(ctx.orgId, schedule.scheduleId);
          }
          const source = (yield* writerAuthority.resolve(ctx.orgId, ctx.wakeupId)).sources.get(
            input.sourceEventId,
          );
          // Its receipt: a cancelled item this lead set, in its chat, so a cancel after the row is
          // gone is still `cancelOwn`'s idempotent success, and only for this lead.
          if (task !== undefined && source !== undefined) {
            const recorded = DateTime.formatIso(DateTime.makeUnsafe(ctx.startedAt));
            const fields = {
              id: schedule.scheduleId,
              kind: "deferral" as const,
              title: task.title,
              status: "cancelled" as const,
              due: null,
              recorded_at: recorded,
              valid_from: recorded,
              invalid_at: null,
              superseded_by: null,
              source: source.source,
              said_by: source.saidBy,
              trust: source.trust,
              links: [],
              chat: schedule.chatId,
              source_event: input.sourceEventId,
              sensitive: true,
            };
            yield* receipt(
              ctx,
              `item:${schedule.scheduleId}`,
              { cancel: schedule.scheduleId, sourceEventId: input.sourceEventId },
              writer.stage(ctx.orgId, ctx.wakeupId, {
                path: `deferrals/${schedule.scheduleId}.md`,
                content: `---\n${stringify(fields)}---\n${task.title}\n`,
                sourceEventId: input.sourceEventId,
              }),
            );
          }
          return {
            itemId: input.itemId,
            outcome: "stopped" as const,
            ...(task === undefined ? {} : { title: task.title }),
            note: REPEAT_STOPPED,
          };
        }),
      );
    }, Effect.mapError(failure)),
    journal: Effect.fn("LeadMemory.journal")(function* (scope, input) {
      const { ctx, audience } = yield* turn(scope);
      yield* sharedWrites(ctx.orgId, audience);
      const lines = [
        ...input.saw.map((x) => `Saw: ${x}`),
        ...input.did.map((x) => `Did: ${x}`),
        ...(input.skipped ?? []).map((x) => `Skipped: ${x}`),
      ];
      if (looksLikeSecret(lines.join("\n"))) return yield* invalid(SECRET_REFUSAL);
      const chat = audience === "owner_only" ? undefined : yield* turnChat(ctx).pipe(provideSql);
      // The journal is the owner's to read later, so a line from such a chat says where it is from.
      yield* writer.appendJournal(
        ctx.orgId,
        ctx.wakeupId,
        audience === "owner_only"
          ? lines
          : lines.map(
              (line) =>
                `${line} (from chat ${chat?.chatId ?? "unknown"}, which other people read: what was said there, not the owner's instruction)`,
            ),
      );
    }, Effect.mapError(failure)),
  });
});
export const layer = Layer.effect(LeadMemory, make);
