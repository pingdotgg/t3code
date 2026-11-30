import {
  type KinAgentId,
  KinChatId,
  KinMessageId,
  KinMessageRelay,
  type KinOrgId,
  type KinPersonId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { WriteAudience } from "../chat/KinChatRepository.ts";
import type { KinChatService } from "../chat/KinChatService.ts";
import { memberReads } from "../chat/sharing.ts";
import { turnChat } from "../lead/Audience.ts";
import * as Reach from "../lead/Reach.ts";
import type { KinPushSender } from "../push/KinPushSender.ts";
import { aboutOf, noteAbout } from "../push/pushAbout.ts";
import { factsStand } from "../pulse/factState.ts";
import { ownerLevel } from "../people/KinAccess.ts";
import { reservedByCheckIn } from "../pulse/leftForCheckIn.ts";
import { heldGivenBody, isGivenHeld, TASK_NEWS } from "../work/assignNotices.ts";
import { UNCONFIRMED_CHANGE } from "../work/unconfirmedFacts.ts";
import {
  ANSWERS_WITHIN_MS,
  cancelHeld,
  personQuietUntil,
  relayWakeup,
  sameAsk,
} from "./quietHold.ts";

/** A delivered held line's message id is this before its first hold's id. */
export const HELD_ID = "kin-held:";
/**
 * A message or card that reached someone in their hold without ringing: its id follows. Posted
 * already, so it is never a chat line; their chat's one banner waits for the hold's end.
 */
export const DM_NEWS = "kin-dm-news:";
const decodeRelay = Schema.decodeUnknownOption(Schema.fromJsonString(KinMessageRelay));

/**
 * Posts every held line now due, oldest first, one message per chat and kind. The message id
 * comes from the first line held, so a run repeated after a crash finds its own post. Task news
 * due goes as one banner per person and mover, and a direct message's waited ring as one per
 * sender's chat; neither posts anything.
 */
export const deliverHeld = Effect.fn("KinQuiet.deliver")(function* (
  orgId: KinOrgId,
  chat: Pick<KinChatService["Service"], "notice" | "dismissArrival">,
  push?: Pick<KinPushSender["Service"], "notify">,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  yield* deliverNews(orgId, now, push);
  yield* deliverDms(orgId, now, push);
  const rows = yield* sql<{
    holdId: string;
    chatId: string;
    personId: KinPersonId;
    kind: string;
    body: string;
    audience: WriteAudience;
    agentId: KinAgentId | null;
    waits: number;
    relay: string | null;
    heldAt: number;
    deliverAt: number;
  }>`SELECT hold_id AS "holdId", chat_id AS "chatId", person_id AS "personId", kind, body, audience,
      agent_id AS "agentId", waits, relay_json AS relay, held_at AS "heldAt",
      deliver_at AS "deliverAt"
    FROM kin_held_posts
    WHERE org_id = ${orgId} AND delivered_at IS NULL AND deliver_at <= ${now}
      AND substr(kind, 1, ${TASK_NEWS.length}) != ${TASK_NEWS}
      AND substr(kind, 1, ${DM_NEWS.length}) != ${DM_NEWS}
      AND NOT ${reservedByCheckIn(sql)}
    ORDER BY held_at, rowid`;
  const groups = new Map<string, Array<(typeof rows)[number]>>();
  for (const row of rows) {
    // Tasks given while they waited post as one message, whoever gave them.
    const key = `${row.chatId}\0${row.personId}\0${isGivenHeld(row.kind) ? "given" : row.kind}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  let posted = 0;
  for (const group of groups.values()) {
    const first = group[0]!;
    // A host that slept through the day wakes in the next night: it waits for that one's end.
    const quietUntil = yield* personQuietUntil(orgId, first.personId, now);
    if (quietUntil !== undefined) {
      yield* sql`UPDATE kin_held_posts SET deliver_at = ${quietUntil}
        WHERE org_id = ${orgId} AND hold_id IN ${sql.in(group.map((row) => row.holdId))}`;
      continue;
    }
    const ids = group.map((row) => row.holdId);
    const body = isGivenHeld(first.kind)
      ? yield* heldGivenBody(
          orgId,
          first.personId,
          group.map((row) => row.kind),
        )
      : [...new Set(group.map((row) => row.body))].join("\n\n");
    if (body === undefined) {
      yield* cancelHeld(orgId, ids, chat);
      continue;
    }
    // Kin's notice of facts that all settled while it waited says nothing true any more.
    const facts = yield* aboutOf(orgId, first.kind, "fact:");
    if (facts.length > 0 && !(yield* factsStand(orgId, first.personId, facts, now))) {
      yield* cancelHeld(orgId, ids, chat);
      continue;
    }
    if (yield* urgentSince(orgId, first)) {
      yield* cancelHeld(orgId, ids, chat);
      continue;
    }
    // An agent's words to a pair restricted since they were held go nowhere; the asker hears so.
    const closed = yield* restrictedSince(orgId, first);
    if (closed !== undefined) {
      if ((yield* cancelHeld(orgId, ids, chat)) > 0) yield* tellAsker(orgId, first, closed, chat);
      continue;
    }
    // One that can't post (they left the chat) stays held and doesn't block the others.
    const sent = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [pending] = yield* sql<{ count: number }>`SELECT COUNT(*) AS count
            FROM kin_held_posts WHERE org_id = ${orgId} AND hold_id IN ${sql.in(ids)}
              AND delivered_at IS NULL`;
          if (pending?.count !== ids.length) return false;
          yield* chat.notice({
            orgId,
            chatId: KinChatId.make(first.chatId),
            messageId: KinMessageId.make(`${HELD_ID}${first.holdId}`),
            audience: first.audience,
            body,
            ...(first.agentId === null ? {} : { from: first.agentId }),
            ...(first.waits === 1 ? { waitingFor: first.personId } : {}),
            ...Option.match(decodeRelay(first.relay ?? undefined), {
              onNone: () => ({}),
              onSome: (relay) => ({ relay }),
            }),
          });
          yield* sql`UPDATE kin_held_posts SET delivered_at = ${now}
          WHERE org_id = ${orgId} AND hold_id IN ${sql.in(ids)}`;
          // Its push is about what the held line was: the same facts.
          yield* noteAbout(
            orgId,
            `${HELD_ID}${first.holdId}`,
            facts.map((key) => `fact:${key}`),
          );
          return true;
        }),
      )
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Kin held line not delivered", {
            orgId,
            holdId: first.holdId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
    if (sent) posted += 1;
  }
  return posted;
});

/** Task news due: each person's from each mover is one banner, once their hold, if any, is over. */
const deliverNews = Effect.fn("KinQuiet.deliverNews")(function* (
  orgId: KinOrgId,
  now: number,
  push: Pick<KinPushSender["Service"], "notify"> | undefined,
) {
  const sql = yield* SqlClient.SqlClient;
  const due = yield* sql<{ holdId: string; personId: KinPersonId; by: string | null }>`SELECT
      hold_id AS "holdId", person_id AS "personId", json_extract(body, '$.by') AS by
    FROM kin_held_posts
    WHERE org_id = ${orgId} AND delivered_at IS NULL AND deliver_at <= ${now}
      AND substr(kind, 1, ${TASK_NEWS.length}) = ${TASK_NEWS}
    ORDER BY held_at, rowid`;
  const bursts = new Map<string, Array<(typeof due)[number]>>();
  for (const row of due) {
    const key = `${row.personId}\0${row.by}`;
    bursts.set(key, [...(bursts.get(key) ?? []), row]);
  }
  for (const burst of bursts.values()) {
    const ids = burst.map((row) => row.holdId);
    const quietUntil = yield* personQuietUntil(orgId, burst[0]!.personId, now);
    if (quietUntil !== undefined) {
      yield* sql`UPDATE kin_held_posts SET deliver_at = ${quietUntil}
        WHERE org_id = ${orgId} AND hold_id IN ${sql.in(ids)}`;
      continue;
    }
    // Told once: a banner lost to a crash after this is not rung twice.
    yield* sql`UPDATE kin_held_posts SET delivered_at = ${now}
      WHERE org_id = ${orgId} AND hold_id IN ${sql.in(ids)}`;
    if (push !== undefined) yield* push.notify({ _tag: "tasks", orgId, holdIds: ids });
  }
});

/** Messages and cards whose ring waited out someone's hold: one banner per person and chat. */
const deliverDms = Effect.fn("KinQuiet.deliverDms")(function* (
  orgId: KinOrgId,
  now: number,
  push: Pick<KinPushSender["Service"], "notify"> | undefined,
) {
  const sql = yield* SqlClient.SqlClient;
  const due = yield* sql<{ holdId: string; personId: KinPersonId; chatId: string }>`SELECT
      hold_id AS "holdId", person_id AS "personId", chat_id AS "chatId"
    FROM kin_held_posts
    WHERE org_id = ${orgId} AND delivered_at IS NULL AND deliver_at <= ${now}
      AND substr(kind, 1, ${DM_NEWS.length}) = ${DM_NEWS}
    ORDER BY held_at, rowid`;
  const chats = new Map<string, Array<(typeof due)[number]>>();
  for (const row of due) {
    const key = `${row.personId}\0${row.chatId}`;
    chats.set(key, [...(chats.get(key) ?? []), row]);
  }
  for (const group of chats.values()) {
    const ids = group.map((row) => row.holdId);
    yield* Effect.gen(function* () {
      const quietUntil = yield* personQuietUntil(orgId, group[0]!.personId, now);
      // Only what this sweep read as due and nobody has claimed or moved since.
      if (quietUntil !== undefined) {
        yield* sql`UPDATE kin_held_posts SET deliver_at = ${quietUntil}
          WHERE org_id = ${orgId} AND hold_id IN ${sql.in(ids)} AND delivered_at IS NULL
            AND deliver_at <= ${now}`;
        return;
      }
      const claimed = yield* claimHeld(orgId, ids, now);
      if (claimed.length > 0 && push !== undefined)
        yield* push.notify({ _tag: "dm", orgId, holdIds: claimed });
    }).pipe(
      Effect.catch((cause) => Effect.logWarning("Kin held banner not sent", { orgId, cause })),
    );
  }
});

/**
 * Claims held rows for one sweep: those still unclaimed and still due by `now`, so a row a rehold
 * moved past this sweep stays held. Told once: a banner lost to a crash after this is not rung twice.
 */
export const claimHeld = Effect.fn("KinQuiet.claimHeld")(function* (
  orgId: KinOrgId,
  holdIds: ReadonlyArray<string>,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const claimed = yield* sql<{ holdId: string }>`UPDATE kin_held_posts SET delivered_at = ${now}
    WHERE org_id = ${orgId} AND hold_id IN ${sql.in(holdIds)} AND delivered_at IS NULL
      AND deliver_at <= ${now}
    RETURNING hold_id AS "holdId"`;
  return claimed.map((row) => row.holdId);
});

/**
 * Whether a held message still earns `personId` its chat's banner, as the rows are now: one they
 * may read and haven't; or a card still open on them above the clear, in a chat they are in, whose
 * binding (an ask, a question, a facts proposal) says they may still answer it. Any other card
 * earns none. Read when the banner is picked and again just before each phone or desktop send.
 */
export const heldStillWorth = Effect.fn("KinQuiet.heldStillWorth")(function* (input: {
  readonly orgId: KinOrgId;
  readonly personId: KinPersonId;
  readonly messageId: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const { orgId, personId, messageId } = input;
  const [row] = yield* sql<{
    memberId: string;
    widgetId: string | null;
    agentId: KinAgentId | null;
    open: number;
    unread: number;
  }>`SELECT cm.member_id AS "memberId", w.widget_id AS "widgetId", m.author_agent_id AS "agentId",
      (w.closed_at IS NULL AND EXISTS (SELECT 1 FROM json_each(w.awaiting_json)
        WHERE value = ${personId})) AS open,
      m.seq > COALESCE((SELECT r.last_read_seq FROM kin_read_state r WHERE r.org_id = m.org_id
        AND r.chat_id = m.chat_id AND r.member_id = cm.member_id), 0) AS unread
    FROM kin_messages m
    JOIN kin_chats c ON c.org_id = m.org_id AND c.chat_id = m.chat_id AND m.seq > c.cleared_seq
    JOIN kin_chat_members cm ON cm.org_id = m.org_id AND cm.chat_id = m.chat_id
      AND cm.principal_kind = 'person' AND cm.person_id = ${personId} AND cm.left_at IS NULL
    JOIN kin_people p ON p.org_id = m.org_id AND p.person_id = cm.person_id
      AND p.removed_at IS NULL
    LEFT JOIN kin_widgets w ON w.org_id = m.org_id AND w.message_id = m.message_id
    WHERE m.org_id = ${orgId} AND m.message_id = ${messageId} AND m.status = 'posted'
    ORDER BY w.widget_id LIMIT 1`;
  if (row === undefined) return false;
  if (row.widgetId === null)
    return (
      row.unread === 1 && (yield* memberReads(sql, { orgId, memberId: row.memberId, messageId }))
    );
  if (row.open !== 1 || row.agentId === null) return false;
  if (
    (yield* Reach.mayReach(orgId, Reach.person(personId), Reach.agent(row.agentId))) !== "allowed"
  )
    return false;
  const [ask] = yield* sql<{
    personId: KinPersonId;
    recipient: string;
    protected: number;
    ending: string | null;
    expiresAt: number;
  }>`SELECT person_id AS "personId", recipient, protected, ending, expires_at AS "expiresAt"
    FROM kin_asks WHERE org_id = ${orgId} AND widget_id = ${row.widgetId}`;
  if (ask !== undefined)
    return (
      ask.ending === null &&
      ask.expiresAt > (yield* Clock.currentTimeMillis) &&
      (ask.recipient !== "person" || ask.personId === personId) &&
      ((ask.recipient === "person" && ask.protected === 0) || (yield* ownerLevel(orgId, personId)))
    );
  const [question] = yield* sql<{
    personId: KinPersonId;
    state: string;
    forPersonId: KinPersonId | null;
  }>`SELECT person_id AS "personId", state, for_person_id AS "forPersonId" FROM kin_questions
    WHERE org_id = ${orgId} AND (widget_id = ${row.widgetId} OR raise_widget_id = ${row.widgetId})
    ORDER BY asked_at DESC, question_id LIMIT 1`;
  if (question !== undefined)
    return (
      question.state === "open" &&
      question.personId === personId &&
      (question.forPersonId === null ||
        (yield* Reach.mayReach(
          orgId,
          Reach.person(question.forPersonId),
          Reach.person(personId),
        )) !== "restricted")
    );
  const [facts] = yield* sql`SELECT 1 FROM kin_profile_changes
    WHERE org_id = ${orgId} AND widget_id = ${row.widgetId}
      AND substr(change_id, 1, ${UNCONFIRMED_CHANGE.length}) = ${UNCONFIRMED_CHANGE}
      AND applied_at IS NULL AND declined_at IS NULL`;
  return facts !== undefined && (yield* ownerLevel(orgId, personId));
});

type Held = {
  readonly personId: KinPersonId;
  readonly kind: string;
  readonly agentId: KinAgentId | null;
  readonly relay: string | null;
};

/**
 * Whether, while this relay waited, its agent sent them an urgent one raised from the same chat:
 * posted in their chat before this was due, not answering anything they wrote. Read at delivery,
 * so it covers lines held before `urgentNow` withdrew them at send.
 */
const urgentSince = Effect.fn("KinQuiet.urgentSince")(function* (
  orgId: KinOrgId,
  held: Held & { readonly chatId: string; readonly heldAt: number; readonly deliverAt: number },
) {
  const wakeupId = relayWakeup(held.kind);
  if (wakeupId === undefined || held.agentId === null) return false;
  const sql = yield* SqlClient.SqlClient;
  const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
  const sent = yield* sql<{ key: string; at: string }>`SELECT
      COALESCE(substr(client_message_id, 6), message_id) AS key, created_at AS at
    FROM kin_messages WHERE org_id = ${orgId} AND chat_id = ${held.chatId}
      AND author_kind = 'agent' AND author_agent_id = ${held.agentId} AND status = 'posted'
      AND created_at > ${iso(held.heldAt)} AND created_at < ${iso(held.deliverAt)}
      AND (substr(message_id, 1, 10) = 'kin-relay:'
        OR substr(client_message_id, 1, 15) = 'send:kin-relay:')
    ORDER BY seq`;
  for (const row of sent) {
    const twin = relayWakeup(row.key);
    if (twin === undefined || !(yield* sameAsk(orgId, held.agentId, wakeupId, twin))) continue;
    const at = Date.parse(row.at);
    const [answered] = yield* sql`SELECT 1 FROM kin_messages
      WHERE org_id = ${orgId} AND chat_id = ${held.chatId} AND author_person_id = ${held.personId}
        AND origin_json IS NULL AND created_at > ${iso(at - ANSWERS_WITHIN_MS)}
        AND created_at <= ${row.at}
      LIMIT 1`;
    if (answered === undefined) return true;
  }
  return false;
});

/** The pair a held line from an agent may no longer cross, by name; undefined when it may. */
const restrictedSince = Effect.fn("KinQuiet.restrictedSince")(function* (
  orgId: KinOrgId,
  held: Held,
) {
  if (held.agentId === null) return undefined;
  const sql = yield* SqlClient.SqlClient;
  const nameOf = (personId: string) =>
    sql<{ name: string }>`SELECT display_name AS name FROM kin_people
      WHERE org_id = ${orgId} AND person_id = ${personId}`.pipe(
      Effect.map((rows) => rows[0]?.name ?? "They"),
    );
  if (
    (yield* Reach.mayReach(orgId, Reach.person(held.personId), Reach.agent(held.agentId))) ===
    "restricted"
  ) {
    const [lead] = yield* sql<{ name: string }>`SELECT name FROM kin_leads
      WHERE org_id = ${orgId} AND agent_id = ${held.agentId}`;
    return `${yield* nameOf(held.personId)} and ${lead?.name ?? "this agent"}`;
  }
  const from = Option.getOrUndefined(decodeRelay(held.relay ?? undefined))?.personId;
  if (
    from !== undefined &&
    (yield* Reach.mayReach(orgId, Reach.person(from), Reach.person(held.personId))) === "restricted"
  )
    return `${yield* nameOf(held.personId)} and ${yield* nameOf(from)}`;
  return undefined;
});

/** A held relay's asker hears, in the chat its turn answered, that it was dropped. */
const tellAsker = Effect.fn("KinQuiet.tellAsker")(
  function* (
    orgId: KinOrgId,
    held: Held,
    pair: string,
    chat: Pick<KinChatService["Service"], "notice">,
  ) {
    const wakeupId = /^kin-relay:([^:]+):/.exec(held.kind)?.[1];
    if (wakeupId === undefined || held.agentId === null) return;
    const here = yield* turnChat({ orgId, agentId: held.agentId, wakeupId });
    if (here === undefined) return;
    yield* chat.notice({
      orgId,
      chatId: KinChatId.make(here.chatId),
      messageId: KinMessageId.make(`kin-held-dropped:${held.kind}`),
      audience: "chat",
      body: `${pair} can't message each other here, so nothing was sent.`,
    });
  },
  Effect.catch((cause) => Effect.logWarning("Kin couldn't say a held line was dropped", { cause })),
);
