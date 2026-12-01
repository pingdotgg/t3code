import { pauseMailRulesFor } from "../arrivals/ruleLifecycle.ts";
import {
  KinCardAsker,
  KinChatId,
  type KinChoiceOutcome,
  KinEventId,
  KinMessageId,
  type KinOrgId,
  KinPersonId,
  KinWidgetId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { KinChatHub } from "../chat/KinChatHub.ts";
import { KinChatRepository } from "../chat/KinChatRepository.ts";
import { sharedChatOf } from "../triggers/deferralOrigin.ts";

import { KinChatService } from "../chat/KinChatService.ts";
import { DAY_MS } from "../durations.ts";
import { CHIEF_OF_STAFF_DOMAIN, liveLead } from "../lead/orgLeads.ts";
import { noticeHolder } from "../pulse/holderNotice.ts";
import type { LeaverPlan } from "../widgets/cardPlans.ts";
import { handOverLeaver, LEAVER_OWNERS_ONLY, type LeaverHeld, leaverHeld } from "../work/deals.ts";
import { accessSql, ownerLevel } from "./KinAccess.ts";

/*
 * When someone who looked after clients leaves: one card for the owner level, in the owner's chat
 * with the Chief of staff, with "Give them to…" one person or "Leave them as they are". The owner
 * or any co-owner answers it once. Everything said here is Kin's own words, never an agent's.
 */

/** One option per person who could take them, and Leave: a choice card holds eight. */
const RECEIVERS_SHOWN = 7;
const LABEL_MAX = 80;
const LEAVE = "Leave them as they are";
/** The longest a host ask may live (`KinAsks.open`); one that runs out comes back (`leaverCardsAgain`). */
const ASK_LIFE_MS = 30 * DAY_MS;

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** "4 open deals, 7 prospects, 2 clients and 5 follow-ups": only the kinds there are. */
const heldText = (held: LeaverHeld) => {
  const parts = [
    held.deals > 0 ? plural(held.deals, "open deal", "open deals") : null,
    held.prospects > 0 ? plural(held.prospects, "prospect", "prospects") : null,
    held.clients > 0 ? plural(held.clients, "client", "clients") : null,
    held.followUps > 0 ? plural(held.followUps, "follow-up", "follow-ups") : null,
    held.promises > 0 ? plural(held.promises, "promise", "promises") : null,
    held.watches > 0 ? plural(held.watches, "watch", "watches") : null,
  ].filter((part) => part !== null);
  return parts.length < 2
    ? (parts[0] ?? "nothing open")
    : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
};
const recordCount = (held: LeaverHeld) =>
  held.deals + held.prospects + held.clients + held.followUps + held.promises;
const heldCount = (held: LeaverHeld) => recordCount(held) + held.watches;

const clamp = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** The card's button and the line under it, for each answer. */
export const leaverShown = (plan: Pick<LeaverPlan, "personName" | "to">) =>
  plan.to === null
    ? {
        label: LEAVE,
        line: `They stay in ${plan.personName}'s name, and are ${plan.personName}'s again if ${plan.personName} comes back`,
      }
    : {
        label: clamp(`Give them to ${plan.to.name}`, LABEL_MAX),
        line: `${plan.to.name} looks after every one from now on, and is told once`,
      };

/**
 * In the removal's transaction: when `gone` looked after anything a hand-over moves, one card for
 * the owner level. A card that can't be posted is logged and never fails the removal. `expired`
 * counts this removal's asks that ran out, so the card offered again has a key of its own.
 */
export const leaverCards = Effect.fn("KinLeaver.cards")(function* (input: {
  readonly orgId: KinOrgId;
  readonly gone: { readonly personId: KinPersonId; readonly displayName: string };
  readonly removedAt: number;
  readonly expired?: number;
}) {
  const { orgId, gone, removedAt } = input;
  const held = yield* leaverHeld(orgId, gone.personId);
  if (heldCount(held) === 0) return;
  const sql = yield* SqlClient.SqlClient;
  const lead = yield* liveLead(sql, orgId, { prefer: CHIEF_OF_STAFF_DOMAIN });
  if (lead === undefined) return;
  // Whoever could hold them, the one who already looks after the most first.
  const receivers = yield* sql<{ personId: string; name: string }>`SELECT p.person_id AS
      "personId", p.display_name AS name FROM kin_people p
    WHERE p.org_id = ${orgId} AND p.removed_at IS NULL AND p.person_id != ${gone.personId}
      AND (${sql.literal(accessSql("p"))} IN ('owner', 'co_owner') OR p.sees_clients = 1)
    ORDER BY (SELECT COUNT(*) FROM kin_records r WHERE r.org_id = p.org_id
        AND r.owner_kind = 'person' AND r.owner_id = p.person_id AND r.state = 'open'
        AND r.register_id IN ('clients', 'deals')) DESC, p.display_name, p.person_id`;
  const shown = receivers.slice(0, RECEIVERS_SHOWN);
  const plans = [...shown.map((one) => ({ personId: one.personId, name: one.name })), null].map(
    (to) =>
      ({
        kind: "leaver",
        personId: gone.personId,
        personName: gone.displayName,
        removedAt,
        to,
      }) satisfies LeaverPlan,
  );
  const words = plans.map(leaverShown);
  const more = receivers.length - shown.length;
  const detail = [
    `Until someone chooses, they stay in ${gone.displayName}'s name and can still be found.`,
    ...(more > 0 && recordCount(held) > 0
      ? [
          `${plural(more, "more person", "more people")} could take them; to give ${held.watches === 0 ? "one" : "a record"} to them, change who looks after it on its page.`,
        ]
      : []),
  ].join(" ");
  // One card for the owner level, in the owner's chat with the lead: the owner or any co-owner
  // answers it. Kin asks it itself, so it wakes no agent; coming back moots it by the name.
  yield* (yield* KinChatService)
    .openHostAsk({
      source: "host",
      orgId,
      agentId: lead.agentId,
      to: { level: "owner" },
      about: [gone.displayName],
      clientId: `kin-leaver:${gone.personId}:${removedAt}${input.expired ? `:${input.expired}` : ""}`,
      expiresAt: (yield* Clock.currentTimeMillis) + ASK_LIFE_MS,
      render: () => ({
        question: clamp(
          `${gone.displayName} left the team and looked after ${heldText(held)}. Who takes them?`,
          240,
        ),
        detail,
        options: words.map((one) => ({ label: one.label, kind: undefined })),
        plans: plans.map((plan, i) => ({ plan, label: words[i]!.label, line: words[i]!.line })),
        extras: { whileOpen: detail },
      }),
    })
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Kin couldn't ask who takes what a leaver looked after", { cause }),
      ),
    );
});

/**
 * In the pulse: a removal whose last ask ran out unanswered, while the person is still gone, is
 * asked again (`leaverCards` posts nothing once they hold nothing). A dismissed or answered ask
 * is not asked again.
 */
export const leaverCardsAgain = Effect.fn("KinLeaver.cardsAgain")(function* (orgId: KinOrgId) {
  const chat = yield* Effect.serviceOption(KinChatService);
  if (Option.isNone(chat)) return;
  const sql = yield* SqlClient.SqlClient;
  const asks = sql`SELECT a.serial, a.ending FROM kin_asks a
    WHERE a.org_id = p.org_id AND a.widget_id IN (SELECT c.widget_id FROM kin_card_plans c
      WHERE c.org_id = p.org_id AND json_extract(c.plan_json, '$.kind') = 'leaver'
        AND json_extract(c.plan_json, '$.personId') = p.person_id
        AND json_extract(c.plan_json, '$.removedAt') = p.removed_at)`;
  const rows = yield* sql<{
    personId: string;
    displayName: string;
    removedAt: number;
    expired: number;
  }>`SELECT p.person_id AS "personId", p.display_name AS "displayName",
      p.removed_at AS "removedAt",
      (SELECT COUNT(*) FROM (${asks}) WHERE ending = 'expired') AS expired
    FROM kin_people p
    WHERE p.org_id = ${orgId} AND p.removed_at IS NOT NULL
      AND (SELECT ending FROM (${asks}) ORDER BY serial DESC LIMIT 1) = 'expired'
    ORDER BY p.person_id`;
  for (const row of rows)
    yield* leaverCards({
      orgId,
      gone: { personId: KinPersonId.make(row.personId), displayName: row.displayName },
      removedAt: row.removedAt,
      expired: row.expired,
    }).pipe(Effect.provideService(KinChatService, chat.value));
});

/** Every open card about `personId`'s leaving; `removedAt` limits it to that removal's. */
const openCards = Effect.fn("KinLeaver.openCards")(function* (
  orgId: KinOrgId,
  personId: string,
  removedAt?: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ widgetId: string }>`SELECT DISTINCT p.widget_id AS "widgetId"
    FROM kin_card_plans p JOIN kin_widgets w ON w.org_id = p.org_id AND w.widget_id = p.widget_id
    WHERE p.org_id = ${orgId} AND json_extract(p.plan_json, '$.kind') = 'leaver'
      AND json_extract(p.plan_json, '$.personId') = ${personId} AND w.closed_at IS NULL
      ${removedAt === undefined ? sql`` : sql`AND json_extract(p.plan_json, '$.removedAt') = ${removedAt}`}
    ORDER BY p.widget_id`;
  return rows.map((row) => KinWidgetId.make(row.widgetId));
});

type CardChat = Pick<KinChatService["Service"], "closeReplaced">;
type BackChat = Pick<KinChatService["Service"], "closeReplaced" | "mootAsks">;

/** Back with a new link: an unanswered card about their leaving closes, saying so. */
export const leaverBack = Effect.fn("KinLeaver.back")(function* (
  orgId: KinOrgId,
  gone: { readonly personId: KinPersonId; readonly displayName: string },
  chat: BackChat,
) {
  const name = gone.displayName;
  // Its ask ends as no longer needed; a card from before asks closes saying they came back.
  yield* chat.mootAsks({ orgId, reason: { kind: "record", key: name, state: "back on the team" } });
  for (const widgetId of yield* openCards(orgId, gone.personId))
    yield* chat.closeReplaced({
      orgId,
      widgetId,
      outcome: {
        title: "Back on the team",
        text: `${name} came back, so what ${name} looked after is ${name}'s again.`,
      },
    });
});

/**
 * A tap on the card, in the tap's transaction: the owner level only, and only while that removal
 * stands. Give moves it all (`handOverLeaver`) and tells whoever takes it once; Leave changes
 * nothing. Either closes every other copy with what was chosen.
 */
export const runLeaver = Effect.fn("KinLeaver.run")(function* (
  tap: {
    readonly orgId: KinOrgId;
    readonly widget: { readonly widgetId: string };
    readonly personId: KinPersonId;
  },
  plan: LeaverPlan,
  chat: CardChat,
) {
  const { orgId } = tap;
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* ownerLevel(orgId, tap.personId))) return yield* LEAVER_OWNERS_ONLY;
  const gone = plan.personName;
  const [me] = yield* sql<{ name: string }>`SELECT display_name AS name FROM kin_people
    WHERE org_id = ${orgId} AND person_id = ${tap.personId}`;
  const byName = me?.name ?? "Someone";
  const [now] = yield* sql<{ removedAt: number | null }>`SELECT removed_at AS "removedAt"
    FROM kin_people WHERE org_id = ${orgId} AND person_id = ${plan.personId}`;
  const settle = Effect.fn("KinLeaver.settle")(function* (
    mine: KinChoiceOutcome,
    others: KinChoiceOutcome,
  ) {
    for (const widgetId of yield* openCards(orgId, plan.personId, plan.removedAt))
      if (widgetId !== tap.widget.widgetId)
        yield* chat.closeReplaced({ orgId, widgetId, outcome: others });
    return mine;
  });
  if (now?.removedAt !== plan.removedAt) {
    const back = {
      title: "Nothing changed",
      text: `${gone} is back on the team, so what ${gone} looked after stays ${gone}'s.`,
    };
    return yield* settle(back, back);
  }
  if (plan.to === null) {
    const held = yield* leaverHeld(orgId, KinPersonId.make(plan.personId));
    const text =
      heldCount(held) === 0
        ? `Nothing open is left in ${gone}'s name.`
        : `${heldText(held)} stay in ${gone}'s name. If ${gone} comes back with a new link, they are ${gone}'s again.`;
    return yield* settle(
      { title: "Left as they are", text },
      { title: "Left as they are", text: `${byName} left them as they are. ${text}` },
    );
  }
  const to = KinPersonId.make(plan.to.personId);
  const { moved: held, given } = yield* handOverLeaver({
    orgId,
    by: tap.personId,
    from: KinPersonId.make(plan.personId),
    to,
  });
  const [named] = yield* sql<{ name: string }>`SELECT display_name AS name FROM kin_people
    WHERE org_id = ${orgId} AND person_id = ${to}`;
  const toName = named?.name ?? plan.to.name;
  if (heldCount(held) === 0) {
    const none = {
      title: "Nothing to give",
      text: `${gone} looks after nothing open now, so nothing moved.`,
    };
    return yield* settle(none, none);
  }
  const what = heldText(held);
  const someRecords = recordCount(held) > 0;
  const tell = to !== tap.personId && heldCount(given) > 0;
  if (tell) {
    const lead = yield* liveLead(sql, orgId, { prefer: CHIEF_OF_STAFF_DOMAIN });
    if (lead !== undefined)
      yield* noticeHolder({
        orgId,
        personId: to,
        agentId: lead.agentId,
        body: `${byName} gave you what ${gone} looked after: ${heldText(given)}.${
          given.watches === 0
            ? " Each one's Activity says so."
            : recordCount(given) > 0
              ? " Each record's Activity says so."
              : ""
        }`,
        key: `leaver-${plan.personId}-${plan.removedAt}`,
      });
  }
  const title = clamp(`Given to ${toName}`, 120);
  const after =
    held.watches === 0
      ? " To move one on, change who looks after it on its page."
      : someRecords
        ? " To move a record on, change who looks after it on its page."
        : "";
  return yield* settle(
    {
      title,
      text:
        to === tap.personId
          ? `You now look after ${what} that ${gone} looked after.${after}`
          : `${toName} now looks after ${what} that ${gone} looked after${tell ? ", and was told" : ""}.${after}`,
    },
    {
      title,
      text: `${byName} gave ${toName} ${what} that ${gone} looked after.${after}`,
    },
  );
});

const decodeAsked = Schema.decodeUnknownOption(Schema.Struct({ askedBy: KinCardAsker }));

/**
 * In the removal's transaction: what `gone` asked for in shared chats stays, as the chat's. Their
 * reminder and routine cards there say they left; their routines pause, and the owner is told
 * once, in his chat with the Chief of staff, which ones and that each resumes from its card.
 */
export const leaverChatOwn = Effect.fn("KinLeaver.chatOwn")(function* (input: {
  readonly orgId: KinOrgId;
  readonly gone: { readonly personId: KinPersonId; readonly displayName: string };
  readonly removedAt: number;
}) {
  const { orgId, gone, removedAt } = input;
  const sql = yield* SqlClient.SqlClient;
  const repo = yield* KinChatRepository;
  const hub = yield* KinChatHub;
  const at = DateTime.formatIso(DateTime.makeUnsafe(removedAt));
  const cards = yield* sql<{ widgetId: string }>`SELECT widget_id AS "widgetId" FROM kin_widgets
    WHERE org_id = ${orgId} AND closed_at IS NULL
      AND type IN ('reminder', 'scheduled_task', 'deferral')
      AND json_extract(state_json, '$.askedBy.personId') = ${gone.personId}
    ORDER BY widget_id`;
  for (const { widgetId } of cards) {
    const found = yield* repo.getWidget({ orgId, widgetId: KinWidgetId.make(widgetId) });
    if (Option.isNone(found)) continue;
    const state = found.value.state;
    const asked = decodeAsked(state);
    if (Option.isNone(asked) || typeof state !== "object" || state === null) continue;
    const updated = yield* repo.updateWidget({
      ...found.value,
      audience: "chat",
      state: { ...state, askedBy: { ...asked.value.askedBy, left: true } },
      expectedRevision: found.value.revision,
      updatedAt: at,
    });
    yield* sql.afterCommit(hub.publish({ type: "widget.updated", orgId, widget: updated }));
  }
  const routines = yield* sql<{
    taskId: string;
    chatId: string;
    sourceEvent: string;
    title: string;
  }>`SELECT s.task_id AS "taskId", s.chat_id AS "chatId", s.source_event AS "sourceEvent",
      n.title FROM kin_schedules s JOIN scheduled_tasks n ON n.task_id = s.task_id
    WHERE s.org_id = ${orgId} AND s.said_by = ${gone.personId} AND s.deleted_at IS NULL
      AND s.audience = 'shared' AND COALESCE(s.pending_enabled, n.enabled) = 1
    ORDER BY s.task_id`;
  const paused: Array<string> = [];
  for (const row of routines) {
    const own = yield* sharedChatOf(sql, orgId, {
      chat: KinChatId.make(row.chatId),
      source_event: KinEventId.make(row.sourceEvent),
      for_chat: true,
    });
    if (own === undefined) continue;
    yield* sql`UPDATE kin_schedules SET pending_enabled = 0, updated_at = ${removedAt}
      WHERE org_id = ${orgId} AND task_id = ${row.taskId}`;
    paused.push(`"${row.title}" in ${own.name}`);
  }
  const mailRules = yield* pauseMailRulesFor(orgId, { kind: "left", id: gone.personId }, removedAt);
  if (paused.length === 0 && mailRules.length === 0) return;
  const lead = yield* liveLead(sql, orgId, { prefer: CHIEF_OF_STAFF_DOMAIN });
  if (lead === undefined) return;
  if (mailRules.length > 0) {
    const mailboxes = yield* sql<{ label: string }>`SELECT DISTINCT label FROM kin_connections
      WHERE org_id = ${orgId} AND connection_id IN ${sql.in(mailRules.map((row) => row.connectionId))}
      ORDER BY label`;
    const labels = mailboxes.map(({ label }) => label);
    const on =
      labels.length < 2
        ? (labels[0] ?? "a mailbox")
        : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
    const message = yield* repo.insertMessage({
      orgId,
      chatId: lead.ownerChatId,
      audience: "owner",
      messageId: KinMessageId.make(`kin-leaver-mail-rules:${gone.personId}:${removedAt}`),
      author: { _tag: "system" },
      kind: "system",
      body:
        mailRules.length === 1
          ? `${gone.displayName} left, so the mail rule ${gone.displayName} set up on ${on} is paused. Resume or remove it from its mailbox in Settings → Connections.`
          : `${gone.displayName} left, so ${mailRules.length} mail rules ${gone.displayName} set up on ${on} are paused. Resume or remove each from its mailbox in Settings → Connections.`,
      intent: null,
      mentions: [],
      replyTo: null,
      widgetId: null,
      floorRunId: null,
      status: "posted",
      sentBy: null,
      clientMessageId: null,
      createdAt: at,
      editedAt: null,
    });
    yield* sql.afterCommit(hub.publish({ type: "message.posted", orgId, message }));
  }
  if (paused.length === 0) return;
  const message = yield* repo.insertMessage({
    orgId,
    chatId: lead.ownerChatId,
    audience: "owner",
    messageId: KinMessageId.make(`kin-leaver-routines:${gone.personId}:${removedAt}`),
    author: { _tag: "system" },
    kind: "system",
    body: `${gone.displayName} left, so ${plural(paused.length, "routine", "routines")} they set up ${paused.length === 1 ? "is" : "are"} paused: ${paused.join(", ")}. Resume or delete each from its card.`,
    intent: null,
    mentions: [],
    replyTo: null,
    widgetId: null,
    floorRunId: null,
    status: "posted",
    sentBy: null,
    clientMessageId: null,
    createdAt: at,
    editedAt: null,
  });
  yield* sql.afterCommit(hub.publish({ type: "message.posted", orgId, message }));
});
