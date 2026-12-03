import {
  KinAgentId,
  KinChatId,
  KinDeferralCard,
  KinEvent,
  KinEventId,
  KinMemoryItemId,
  KinMessageId,
  KinOrgId,
  type KinCardAsker,
  type KinReminderCard,
  type KinTriggerFired,
  KinWidgetId,
  type MemoryItemHead,
  kinReminderWidgetId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Chat from "../../chat/KinChatService.ts";
import * as Repository from "../../chat/KinChatRepository.ts";
import { episodeNotice } from "../../hostBackup.ts";
import { textLocale, type TextClock } from "../../work/companyProfile.ts";
import * as KinBudget from "../../lead/KinBudget.ts";
import type * as KinLevels from "../../lead/KinLevels.ts";
import * as LeadDelivery from "../../lead/LeadDelivery.ts";
import { CHIEF_OF_STAFF_DOMAIN, liveLead } from "../../lead/orgLeads.ts";
import * as Memory from "../../memory/Memory.ts";
import * as MemoryCache from "../../memory/MemoryCache.ts";
import { holdCoversRecord, liveHolds, recordHoldScopes } from "../../pulse/holds.ts";
import { personHandledRecords } from "../../pulse/factState.ts";
import { pauseTriggers } from "../../triggers/KinTriggerStore.ts";
import {
  askerOf,
  askersChat,
  cardChatFor,
  directChatWith,
  sharedChatOf,
  wordsReadable,
} from "../../triggers/deferralOrigin.ts";
import {
  DeferralSnapshot,
  deferralRecordReferences,
  deferralTriggerId,
  deferralWidgetId,
  lateNote,
  ownerDateTime,
  deferralFingerprint,
  deferralLead,
  promiserLead,
  deferredSectionOff,
  makeDeferralCards,
  hex,
} from "../../triggers/deferrals.ts";

import { admit } from "../admit.ts";

interface Run {
  readonly state: string;
  readonly dueAt: number | null;
  readonly onDue: string;
  readonly snapshot: string;
}

const decodeCard = Schema.decodeUnknownEffect(KinDeferralCard);
const encodeReferences = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeEvent = Schema.decodeUnknownEffect(KinEvent);
const decodeSnapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(DeferralSnapshot));
const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(DeferralSnapshot));
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

export const makeDeferralReads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const memory = yield* Memory.Memory;
  const repo = yield* Repository.KinChatRepository;
  const cards = yield* makeDeferralCards;
  const readRun = (orgId: KinOrgId, itemId: KinMemoryItemId) =>
    sql<Run>`SELECT state, due_at AS "dueAt", on_due AS "onDue", snapshot_json AS snapshot
      FROM kin_deferral_runs WHERE org_id = ${orgId} AND item_id = ${itemId} ORDER BY item_id`.pipe(
      Effect.map((rows) => rows[0]),
    );
  /** The committed item with its body, which a decision card's fingerprint covers. */
  const readCommitted = (orgId: KinOrgId, itemId: KinMemoryItemId) =>
    memory.readItemQuietly(orgId, itemId, "triggers").pipe(
      Effect.map((item): { head: MemoryItemHead; body: string } | undefined => item),
      Effect.catchTags({
        MemoryNotFound: () => Effect.undefined,
        MemoryDuplicateId: () => Effect.undefined,
      }),
    );
  // The item's chat when it belongs to the org and was never shared, else an owner chat: the
  // owner chat of the lead it fires with once that chat was shared, else the first lead's.
  const cardChat = Effect.fn("KinHandler.cardChat")(function* (
    orgId: KinOrgId,
    item: MemoryItemHead | undefined,
  ) {
    if (item?.chat !== undefined) {
      const lead = yield* promiserLead(sql, orgId, item);
      const chatId = yield* cardChatFor(sql, orgId, item.chat, lead?.ownerChatId ?? null);
      if (chatId !== null) return chatId;
    }
    const lead = yield* liveLead(sql, orgId, { prefer: CHIEF_OF_STAFF_DOMAIN });
    return lead === undefined ? null : lead.ownerChatId;
  });

  const recordSetAside = Effect.fn("KinHandler.recordSetAside")(function* (
    orgId: KinOrgId,
    item: MemoryItemHead | undefined,
    now: number,
  ) {
    if (item === undefined || item.trust === "owner" || item.trust === "member") return undefined;
    const references = deferralRecordReferences(item.title, item.links);
    if (references.size === 0) return undefined;
    const rows = yield* sql<{ recordId: string; key: string; number: string | null }>`
      WITH wanted AS (SELECT value FROM json_each(${yield* encodeReferences([...references])}))
      SELECT record_id AS "recordId", key, json_extract(fields_json, '$.number') AS number
      FROM kin_records WHERE org_id = ${orgId}
        AND (key IN (SELECT upper(value) FROM wanted)
          OR json_extract(fields_json, '$.number') IN (SELECT value FROM wanted))
      ORDER BY key`;
    const keys = new Map(rows.map((row) => [row.key, row]));
    const numbers = new Map<string, (typeof rows)[number] | null>();
    for (const row of rows)
      if (row.number !== null) numbers.set(row.number, numbers.has(row.number) ? null : row);
    const records = new Map<string, string>();
    for (const reference of references) {
      const record = keys.get(reference.toUpperCase()) ?? numbers.get(reference);
      if (record != null) records.set(record.recordId, record.key);
    }
    const firstKey = [...records.values()].sort()[0];
    if (firstKey === undefined) return undefined;
    const pending = new Set(records.keys());
    const holds = (yield* liveHolds(orgId, now)).filter(
      (hold) => hold.forPersonId === null && (hold.byKind === "person" || hold.onWordOf !== null),
    );
    if (holds.length > 0) {
      const scopes = yield* recordHoldScopes(orgId, [...records.values()]);
      for (const row of scopes)
        if (holds.some((hold) => holdCoversRecord(hold, row))) pending.delete(row.recordId);
      if (pending.size === 0) return firstKey;
    }

    const handled = yield* personHandledRecords(orgId, pending, now);
    return handled.size === pending.size ? firstKey : undefined;
  });

  const skipSetAside = Effect.fn("KinHandler.skipSetAside")(function* (
    orgId: KinOrgId,
    itemId: KinMemoryItemId,
    run: Run,
    snapshot: DeferralSnapshot,
    skippedRecord: string,
    now: number,
  ) {
    const json = yield* encodeSnapshot({
      ...snapshot,
      skipped: { record: skippedRecord, at: now },
    });
    yield* sql`UPDATE kin_deferral_runs SET state = 'undone', snapshot_json = ${json},
              updated_at = ${now}
            WHERE org_id = ${orgId} AND item_id = ${itemId} AND due_at = ${run.dueAt}
              AND state = ${run.state}`;
    yield* pauseTriggers(
      orgId,
      [deferralTriggerId(itemId, "heads_up"), deferralTriggerId(itemId, "due")],
      now,
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const widgetId = KinWidgetId.make(deferralWidgetId(orgId, itemId));
    const existing = yield* repo.getWidget({ orgId, widgetId });
    if (Option.isSome(existing) && existing.value.closedAt === null) {
      const widget = existing.value;
      const card = yield* decodeCard(widget.state);
      const at = iso(now);
      const closed = yield* repo.updateWidget({
        ...widget,
        audience: "chat",
        expectedRevision: widget.revision,
        state: { ...card, actions: [] },
        closedAt: at,
        updatedAt: at,
      });
      yield* cards.publish({ type: "widget.updated", orgId, widget: closed });
    }
    yield* Effect.logInfo("Kin follow-up skipped: its record is set aside", {
      orgId,
      itemId,
      record: skippedRecord,
    });
  });
  return { readRun, readCommitted, cardChat, recordSetAside, skipSetAside };
});

export const makeReminder = Effect.fn("KinHandler.makeReminder")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cache = yield* MemoryCache.MemoryCache;
  const chat = yield* Chat.KinChatService;
  const cards = yield* makeDeferralCards;
  const repo = yield* Repository.KinChatRepository;
  const deliveries = yield* LeadDelivery.KinLeadDelivery;
  const budget = yield* KinBudget.KinBudget;
  const { readRun, readCommitted, cardChat, recordSetAside, skipSetAside } =
    yield* makeDeferralReads;

  /**
   * Hands a due reminder to its lead, who writes it in its own voice; the server attaches the
   * card. Without a lead, budget or a running Kin, Kin posts its own line with the card at once.
   */
  const remind = Effect.fn("KinHandler.remind")(function* (input: {
    readonly orgId: KinOrgId;
    readonly itemId: KinMemoryItemId;
    readonly title: string;
    readonly fire: KinTriggerFired;
    readonly fireAt: number;
    readonly now: number;
    readonly clock: TextClock;
    /** Set when a wake-up can run now. */
    readonly lead:
      | {
          readonly agentId: KinAgentId;
          readonly ownerChatId: KinChatId;
          readonly origin: KinLevels.KinOrigin | undefined;
        }
      | undefined;
    readonly leadName: string | undefined;
    readonly fallbackChat: KinChatId | null;
    /** Set when someone set it in their own chat with the lead: Kin reminds them there. */
    readonly askersChat: { readonly chatId: KinChatId; readonly theirs: boolean } | undefined;
    /**
     * A shared chat's own (`sharedChatOf`): its lead writes it there. Once it can't (`moved`),
     * Kin's line goes to whoever asked, saying where it was meant for.
     */
    readonly inChat:
      | {
          readonly chatId: KinChatId;
          readonly askedBy: KinCardAsker | undefined;
          readonly moved: { readonly to: KinChatId; readonly why: string } | undefined;
          /** The chat's bare line, when someone there now couldn't read where it was set. */
          readonly bare: string | undefined;
          /** One bare line for the owner, when neither the chat nor the asker can be reached. */
          readonly owner: { readonly to: KinChatId; readonly body: string } | undefined;
        }
      | undefined;
  }) {
    const { orgId, itemId, title, fire, fireAt, now } = input;
    const card = {
      itemId,
      title,
      dueAt: iso(fireAt),
      status: "due",
    } as const satisfies KinReminderCard;
    const widgetId = KinWidgetId.make(kinReminderWidgetId(orgId, itemId, fireAt));
    const reminder = `Reminder: ${title}.${lateNote(fireAt, now, input.clock)}`;
    const fallbackBody = `${reminder} (${input.leadName ?? "Your agent"} couldn't write this one, so Avalon Flow sent it.)`;
    if (input.inChat !== undefined) {
      const { chatId, askedBy, moved, bare, owner } = input.inChat;
      const state = { ...card, ...(askedBy === undefined ? {} : { askedBy }) };
      if (bare !== undefined)
        yield* chat.notice({
          orgId,
          chatId,
          messageId: KinMessageId.make(`reminder-bare-${fire.fireId}`),
          audience: "chat",
          body: bare,
        });
      if (owner !== undefined)
        yield* chat.notice({
          orgId,
          chatId: owner.to,
          messageId: KinMessageId.make(`reminder-unreached-${fire.fireId}`),
          audience: "owner",
          body: owner.body,
        });
      if (bare !== undefined || owner !== undefined || moved !== undefined) {
        if (moved === undefined) return;
        yield* deliveries.fallback({
          orgId,
          eventId: KinEventId.make(`reminder-moved-${fire.fireId}`),
          kind: "reminder",
          agentId: KinAgentId.make("kin"),
          chatId: moved.to,
          widget: { widgetId, type: "reminder", state: card },
          fallbackBody: `${reminder} ${moved.why}`,
          deadlineAt: now,
          forChat: true,
        });
        return;
      }
      if (input.lead !== undefined) {
        const dedupeKey = fire.fireId;
        const eventId = KinEventId.make(`reminder_${hex(`${orgId.length}:${orgId}${dedupeKey}`)}`);
        const event = yield* decodeEvent({
          _tag: "deferral.due",
          eventId,
          orgId,
          agentId: input.lead.agentId,
          receivedAt: fire.firedAt,
          provenance: { _tag: "system" },
          dedupeKey,
          subject: { type: "reminder", itemId },
          lateByMs: Math.max(0, now - fireAt),
          origin: { agentId: input.lead.agentId, chatId },
          chatId,
        });
        yield* deliveries.handOff(event, {
          orgId,
          eventId,
          kind: "reminder",
          agentId: input.lead.agentId,
          chatId,
          widget: { widgetId, type: "reminder", state },
          fallbackBody,
          deadlineAt: now + LeadDelivery.DELIVERY_DEADLINE_MS.reminder,
        });
        return;
      }
      yield* deliveries.fallback({
        orgId,
        eventId: KinEventId.make(`reminder-fallback-${fire.fireId}`),
        kind: "reminder",
        agentId: KinAgentId.make("kin"),
        chatId,
        widget: { widgetId, type: "reminder", state: { ...state, fallback: true } },
        fallbackBody,
        deadlineAt: now,
        forChat: true,
      });
      return;
    }
    // The lead's wake-up answers in its owner's chat, so a teammate's own reminder is Kin's line.
    if (input.askersChat !== undefined) {
      const theirs = input.askersChat.theirs;
      yield* deliveries.fallback({
        orgId,
        eventId: KinEventId.make(`reminder-own-${fire.fireId}`),
        kind: "reminder",
        agentId: KinAgentId.make("kin"),
        chatId: input.askersChat.chatId,
        widget: { widgetId, type: "reminder", state: { ...card, theirs } },
        fallbackBody: reminder,
        deadlineAt: now,
        forChat: true,
      });
      return;
    }
    if (input.lead !== undefined) {
      const dedupeKey = fire.fireId;
      const eventId = KinEventId.make(`reminder_${hex(`${orgId.length}:${orgId}${dedupeKey}`)}`);
      const event = yield* decodeEvent({
        _tag: "deferral.due",
        eventId,
        orgId,
        agentId: input.lead.agentId,
        receivedAt: fire.firedAt,
        provenance: { _tag: "system" },
        dedupeKey,
        subject: { type: "reminder", itemId },
        lateByMs: Math.max(0, now - fireAt),
        ...(input.lead.origin === undefined ? {} : { origin: input.lead.origin }),
      });
      yield* deliveries.handOff(event, {
        orgId,
        eventId,
        kind: "reminder",
        agentId: input.lead.agentId,
        chatId: input.lead.ownerChatId,
        widget: { widgetId, type: "reminder", state: card },
        fallbackBody,
        deadlineAt: now + LeadDelivery.DELIVERY_DEADLINE_MS.reminder,
      });
      return;
    }
    if (input.fallbackChat === null) return false;
    yield* deliveries.fallback({
      orgId,
      eventId: KinEventId.make(`reminder-fallback-${fire.fireId}`),
      kind: "reminder",
      agentId: KinAgentId.make("kin"),
      chatId: input.fallbackChat,
      widget: { widgetId, type: "reminder", state: { ...card, fallback: true } },
      fallbackBody,
      deadlineAt: now,
    });
  });
  /**
   * Where a shared chat's own reminder goes and who asked. Its words go to the chat only while
   * everyone reading it now could read where it was set (`wordsReadable`); else the chat gets a
   * bare line and the asker the reminder, in their own chat with a live agent. Gone, archived or
   * left by its agent: the asker alone; with no chat of theirs, the owner one bare line.
   */
  const inChatReminder = Effect.fn("KinHandler.inChatReminder")(function* (
    orgId: KinOrgId,
    item: MemoryItemHead | undefined,
    chat: NonNullable<Effect.Success<ReturnType<typeof sharedChatOf>>>,
    clock: TextClock,
  ) {
    const askedBy = item === undefined ? undefined : yield* askerOf(sql, orgId, item.said_by);
    const readable =
      item?.source_event !== undefined && (yield* wordsReadable(sql, orgId, item.source_event));
    const base = {
      chatId: chat.chatId,
      askedBy,
      moved: undefined,
      bare: undefined,
      owner: undefined,
    };
    if (chat.open && readable) return base;
    const agent =
      chat.lead === undefined
        ? (yield* liveLead(sql, orgId, { prefer: CHIEF_OF_STAFF_DOMAIN }))?.agentId
        : chat.agentId;
    const theirs =
      askedBy === undefined || askedBy.left === true || agent === undefined
        ? undefined
        : yield* directChatWith(sql, orgId, askedBy.personId, agent);
    const name = askedBy?.left === true ? "Someone who has left" : (askedBy?.name ?? "Someone");
    const set =
      item === undefined ? "" : ` on ${ownerDateTime(Date.parse(item.recorded_at), clock)}`;
    if (chat.open)
      return {
        ...base,
        bare: `A reminder ${name} set${set} is due.`,
        moved:
          theirs === undefined
            ? undefined
            : {
                to: theirs,
                why: `${chat.name} got only that it is due: someone there now couldn't read where you set it.`,
              },
      };
    if (theirs !== undefined)
      return {
        ...base,
        moved: {
          to: theirs,
          why: `It was for ${chat.name}, which ${chat.lead?.name ?? "its agent"} can no longer post in.`,
        },
      };
    const lead = yield* liveLead(sql, orgId, { prefer: CHIEF_OF_STAFF_DOMAIN });
    if (lead === undefined) return base;
    const [inRoom] = yield* sql`SELECT 1 FROM kin_chat_members WHERE org_id = ${orgId}
      AND chat_id = ${chat.chatId} AND principal_kind = 'person'
      AND person_id = ${lead.ownerPersonId} AND left_at IS NULL LIMIT 1`;
    return {
      ...base,
      owner: {
        to: lead.ownerChatId,
        body: `A reminder ${name} set${set}${inRoom === undefined ? "" : ` for ${chat.name}`} is due, but it couldn't reach them or that chat.`,
      },
    };
  });

  const prepareAct = Effect.fn("KinHandler.prepareReminderAct")(function* (
    fire: KinTriggerFired,
    itemId: KinMemoryItemId,
    phase: string,
    run: Run,
    committed: { head: MemoryItemHead; body: string } | undefined,
    now: number,
  ) {
    const { orgId } = fire;
    const snapshot = yield* decodeSnapshot(run.snapshot);
    const fireAt = Date.parse(fire.dueAt);
    const dueAt = run.dueAt;
    const currentRun = Effect.gen(function* () {
      const current = yield* readRun(orgId, itemId);
      return (
        current?.onDue === run.onDue &&
        current.state === run.state &&
        current.dueAt === dueAt &&
        current.snapshot === run.snapshot
      );
    });
    if (
      phase !== "due" ||
      dueAt === null ||
      !(
        (fireAt === dueAt && run.state === "armed") ||
        (fireAt !== dueAt && run.state === "snoozed" && fireAt === snapshot.snoozedUntil)
      )
    )
      return Effect.gen(function* () {
        if (yield* currentRun)
          return { outcome: "skipped", reason: "the reminder is no longer due." } as const;
      });

    const item = committed?.head;
    const skippedRecord = yield* recordSetAside(orgId, item, now).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      NodeSqliteClient.readOnly,
    );
    const clock = {
      zone: yield* cache.ownerTimeZone(orgId),
      locale: yield* textLocale(orgId).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    };
    const chatOwn = skippedRecord === undefined ? yield* sharedChatOf(sql, orgId, item) : undefined;
    const inChat =
      chatOwn === undefined ? undefined : yield* inChatReminder(orgId, item, chatOwn, clock);
    const ownChat =
      skippedRecord === undefined && chatOwn === undefined
        ? yield* askersChat(sql, orgId, item)
        : undefined;
    const reminderLead =
      skippedRecord === undefined && ownChat === undefined
        ? chatOwn === undefined
          ? yield* deferralLead(sql, orgId, item)
          : inChat?.moved === undefined &&
              inChat?.bare === undefined &&
              inChat?.owner === undefined &&
              chatOwn.lead !== undefined
            ? { agentId: chatOwn.agentId, ...chatOwn.lead, origin: undefined }
            : undefined
        : undefined;
    const reason =
      reminderLead === undefined
        ? undefined
        : yield* admit(orgId, reminderLead, "P1").pipe(
            Effect.provideService(KinBudget.KinBudget, budget),
            Effect.provideService(SqlClient.SqlClient, sql),
          );
    return Effect.gen(function* () {
      if (!(yield* currentRun)) return;
      const title = item?.title ?? itemId;
      if (
        yield* deferredSectionOff(orgId, title, item?.links).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        )
      )
        return;
      if (skippedRecord !== undefined) {
        yield* skipSetAside(orgId, itemId, run, snapshot, skippedRecord, now);
        return { outcome: "skipped", reason: "its record is set aside" } as const;
      }
      const lead = reason === undefined ? reminderLead : undefined;
      const delivered = yield* remind({
        orgId,
        itemId,
        title,
        fire,
        fireAt,
        now,
        clock,
        lead,
        leadName: reminderLead?.name,
        fallbackChat: reminderLead?.ownerChatId ?? (yield* cardChat(orgId, item)),
        askersChat: ownChat,
        inChat,
      });
      const kept: DeferralSnapshot =
        committed === undefined
          ? snapshot
          : {
              ...snapshot,
              links: committed.head.links,
              source: {
                ...(committed.head.chat === undefined ? {} : { chat: committed.head.chat }),
                ...(committed.head.source_event === undefined
                  ? {}
                  : { sourceEvent: committed.head.source_event }),
              },
              drawn: { fingerprint: deferralFingerprint(committed) },
            };
      yield* sql`UPDATE kin_deferral_runs SET state = 'reminded',
        snapshot_json = ${yield* encodeSnapshot(kept)}, updated_at = ${now}
        WHERE org_id = ${orgId} AND item_id = ${itemId}`;
      yield* cards.close({ orgId, itemId, now, closed: undefined, fired: true });
      return delivered === false
        ? ({ outcome: "skipped", reason: "there is no chat to remind in." } as const)
        : ({ outcome: lead === undefined ? "posted" : "queued" } as const);
    });
  });
  const prepare = Effect.fn("KinHandler.prepareReminder")(function* (
    fire: KinTriggerFired,
    now: number,
  ) {
    const { orgId, payload } = fire;
    if (payload.kind !== "time" || payload.subject.type !== "deferral") return;
    const { itemId, phase } = payload.subject;
    const run = yield* readRun(orgId, itemId).pipe(NodeSqliteClient.readOnly);
    if (run?.onDue !== "remind") return;
    const committed = yield* readCommitted(orgId, itemId);
    const prepared = yield* prepareAct(fire, itemId, phase, run, committed, now).pipe(
      Effect.result,
    );
    return {
      act: prepared._tag === "Success" ? prepared.success : Effect.fail(prepared.failure),
      title: committed?.head.title ?? itemId,
    };
  });
  const giveUp = Effect.fn("KinHandler.giveUpReminder")(function* (
    fire: KinTriggerFired,
    _now: number,
    _permanent: boolean,
    title?: string,
  ) {
    const { orgId, payload } = fire;
    if (
      payload.kind !== "time" ||
      payload.subject.type !== "deferral" ||
      payload.subject.phase !== "due"
    )
      return;
    const run = yield* readRun(orgId, payload.subject.itemId);
    if (run?.onDue !== "remind" || (run.state !== "armed" && run.state !== "snoozed")) return;
    const name =
      (title ?? payload.subject.itemId).replace(/\s+/g, " ").trim() || payload.subject.itemId;
    yield* episodeNotice(
      orgId,
      "kin-reminder-failed:",
      { id: hex(fire.fireId), body: `Reminder "${name}" did not run.` },
      { informational: true },
    ).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(Repository.KinChatRepository, repo),
      Effect.provideService(Chat.KinChatService, chat),
    );
  });
  return {
    prepare,
    giveUp,
    failureMessage: "Kin deferral fire processing failed",
    matches: (payload: KinTriggerFired["payload"]) =>
      payload.kind === "time" && payload.subject.type === "deferral",
  };
});
