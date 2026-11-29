import {
  KinCardAsker,
  KinChatId,
  KinMessageId,
  KinWakeupId,
  KinWidgetId,
  ThreadId,
  type KinAgentId,
  type KinOrgId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import type { KinIdentity } from "../chat/KinIdentity.ts";
import type { KinStop } from "./KinStop.ts";
import { KinPresence, syncQueued } from "../reply/KinPresence.ts";
import { KinChatHub } from "../chat/KinChatHub.ts";
import { KinChatRepository } from "../chat/KinChatRepository.ts";
import { historyFloor } from "../chat/sharing.ts";
import { standingReminderBody } from "../triggers/standingReminder.ts";
import { abortChatTurns } from "./Audience.ts";
import { didVisibleWork } from "./KinEventQueue.ts";
import { cardAudience } from "./LeadDelivery.ts";
import { CHIEF_OF_STAFF_DOMAIN, liveLead } from "./orgLeads.ts";

/** Chat events that answer a person's message, tap or reaction in its chat. */
const CHAT_EVENT_TAGS = ["chat.message", "widget.action", "chat.reaction"] as const;

/** What a person asks with, written by them (`stoppedLines`); a reaction asks nothing. */
const PERSON_ASK_TAGS = ["chat.message", "widget.action"] as const;

/**
 * The line a chat hears when a join stopped an agent before it answered a person, on every path
 * that stops it (`onPersonJoined`, `KinReplyBridge`). `partway`: the turn did something visible.
 */
export const stoppedByJoinNotice = (leadName: string, partway: boolean) =>
  partway
    ? `${leadName} didn't finish its reply: someone joined while it was working. What it had already done stays; ask again for the answer.`
    : `${leadName} didn't reply: someone joined before it answered. Send it again.`;

/** The fixed line a delegated task's card in a shared chat shows instead of its own. */
const movedCardTitle = (lead: string) => `Moved to your private chat with ${lead}`;

/**
 * Ends the lead threads of chats matching `where`, in the caller's transaction, so no turn after it
 * resumes a model context from before. Returns them for `KinIdentity.endAgentThread` after commit.
 */
const endChatThreads = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  orgId: KinOrgId,
  where: Statement.Fragment,
) {
  const at = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  const rows = yield* sql<{ threadId: string }>`UPDATE kin_agent_threads SET ended_at = ${at}
    WHERE org_id = ${orgId} AND ended_at IS NULL AND chat_id IS NOT NULL AND ${where}
    RETURNING thread_id AS "threadId"`;
  return rows.map((row) => ThreadId.make(row.threadId));
});

/**
 * In every join's transaction, after `recordJoin`: aborts the running turns there and ends the
 * chat's lead threads; expires waiting events below the history floor; names the tasks agents
 * delegated there, whose cards the caller freezes, as only owner-only turns delegate. Returns what
 * runs after commit, the chat's lines for asks it left unanswered (`tellStopped`) included.
 */
export const onPersonJoined = Effect.fn("KinChatSharing.onPersonJoined")(function* (input: {
  readonly orgId: KinOrgId;
  readonly chatId: string;
  readonly personId: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const turns = yield* abortChatTurns(input);
  const threads = yield* endChatThreads(sql, input.orgId, sql`chat_id = ${input.chatId}`);
  const [chat] = yield* sql<{ floor: number | null }>`
    SELECT ${historyFloor(sql, input.orgId, input.chatId)} AS floor`;
  const moved = yield* sql<{ threadId: string; leadName: string }>`
    SELECT DISTINCT json_extract(w.state_json, '$.threadId') AS "threadId",
      a.display_name AS "leadName"
    FROM kin_widgets w JOIN kin_messages m ON m.org_id = w.org_id AND m.message_id = w.message_id
    JOIN kin_agents a ON a.org_id = m.org_id AND a.agent_id = m.author_agent_id
    WHERE w.org_id = ${input.orgId} AND w.chat_id = ${input.chatId} AND w.type = 'task'
      AND json_extract(w.state_json, '$.threadId') IS NOT NULL
    ORDER BY 1`;
  if (chat === undefined || chat.floor === null)
    return { turns, threads, expired: [], moved, stopped: [] };
  const heldByAborted = sql`e.state = 'claimed' AND EXISTS (SELECT 1 FROM kin_wakeups w
    WHERE w.org_id = e.org_id AND w.wakeup_id = e.wakeup_id AND w.aborted_at IS NOT NULL)`;
  const asked = sql`e.org_id = ${input.orgId} AND e.tag IN ${sql.in(CHAT_EVENT_TAGS)}
    AND json_extract(e.json, '$.chatId') = ${input.chatId}
    AND EXISTS (SELECT 1 FROM kin_messages m WHERE m.org_id = e.org_id
      AND m.message_id = json_extract(e.json, '$.messageId') AND m.seq < ${chat.floor})`;
  // Already replied to by a turn this join aborted: answered, so done, never requeued or told.
  yield* sql`UPDATE kin_events AS e SET state = 'done'
    WHERE ${asked} AND ${heldByAborted} AND e.replied_at IS NOT NULL`;
  // Waiting, or held unanswered by such a turn: no fresh turn answers them where others read.
  const expired = yield* sql<{ agentId: KinAgentId; eventId: string }>`
    UPDATE kin_events AS e SET state = 'expired'
    WHERE ${asked} AND (e.state = 'queued' OR (${heldByAborted}))
    RETURNING agent_id AS "agentId", event_id AS "eventId"`;
  return { turns, threads, expired, moved, stopped: yield* stoppedLines(sql, input, expired) };
});

/** Commit the live effects only after the reader and the transcript fence have committed. */
export const finishPersonJoin = Effect.fn("KinChatSharing.finishPersonJoin")(function* (
  chat: { readonly orgId: KinOrgId; readonly chatId: string },
  join: Effect.Success<ReturnType<typeof onPersonJoined>>,
  services: {
    readonly identity?: KinIdentity["Service"];
    readonly stop?: KinStop["Service"];
    readonly presence?: KinPresence["Service"];
    readonly repo: KinChatRepository["Service"];
    readonly hub: KinChatHub["Service"];
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const { identity, stop, presence, repo, hub } = services;
  yield* sql.afterCommit(
    Effect.gen(function* () {
      if (identity !== undefined)
        for (const threadId of join.threads)
          yield* identity.endAgentThread({ orgId: chat.orgId, threadId }).pipe(Effect.ignore);
      if (stop !== undefined && join.turns.length > 0)
        yield* stop.abortTurns(
          chat.orgId,
          join.turns.map((turn) => KinWakeupId.make(turn.wakeupId)),
        );
      if (presence !== undefined)
        for (const agentId of new Set(join.expired.map((row) => row.agentId)))
          yield* syncQueued(presence, chat.orgId, agentId).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
      if (join.stopped.length > 0)
        yield* tellStopped({ ...chat, lines: join.stopped }).pipe(
          Effect.provideService(KinChatRepository, repo),
          Effect.provideService(KinChatHub, hub),
          Effect.ignore({ log: "Warn", message: "KinChatSharing.tellStopped" }),
        );
    }),
  );
});

/**
 * One line per agent whose person's ask this join expired, its id from the join so a retry
 * posts it once. Read in the join's transaction: the aborted turn does nothing after it.
 */
const stoppedLines = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: { readonly orgId: KinOrgId; readonly chatId: string; readonly personId: string },
  expired: ReadonlyArray<{ readonly eventId: string }>,
) {
  if (expired.length === 0) return [];
  const [join] = yield* sql<{ memberId: string; joinedSeq: number | null }>`
    SELECT member_id AS "memberId", joined_seq AS "joinedSeq" FROM kin_chat_members
    WHERE org_id = ${input.orgId} AND chat_id = ${input.chatId} AND principal_kind = 'person'
      AND person_id = ${input.personId} AND left_at IS NULL
    ORDER BY member_id LIMIT 1`;
  if (join === undefined) return [];
  const asked = yield* sql<{ agentId: KinAgentId; leadName: string; wakeupId: string | null }>`
    SELECT DISTINCT e.agent_id AS "agentId", l.name AS "leadName", e.wakeup_id AS "wakeupId"
    FROM kin_events e JOIN kin_leads l ON l.org_id = e.org_id AND l.agent_id = e.agent_id
    JOIN kin_messages m ON m.org_id = e.org_id
      AND m.message_id = json_extract(e.json, '$.messageId')
    WHERE e.org_id = ${input.orgId} AND e.event_id IN ${sql.in(expired.map((row) => row.eventId))}
      AND e.tag IN ${sql.in(PERSON_ASK_TAGS)} AND m.author_kind = 'human'
    ORDER BY 1, 3`;
  const lines = new Map<KinAgentId, { leadName: string; partway: boolean }>();
  for (const row of asked) {
    const partway =
      row.wakeupId !== null &&
      (yield* didVisibleWork({ orgId: input.orgId, wakeupId: KinWakeupId.make(row.wakeupId) }));
    const line = lines.get(row.agentId);
    lines.set(row.agentId, {
      leadName: row.leadName,
      partway: partway || line?.partway === true,
    });
  }
  return [...lines].map(([agentId, line]) => ({
    messageId: KinMessageId.make(
      `kin-join-stopped:${join.memberId}:${join.joinedSeq ?? 0}:${agentId}`,
    ),
    body: stoppedByJoinNotice(line.leadName, line.partway),
  }));
});

/** After the join commits: posts its `stoppedLines` where everyone in the chat now reads. */
export const tellStopped = Effect.fn("KinChatSharing.tellStopped")(function* (input: {
  readonly orgId: KinOrgId;
  readonly chatId: string;
  readonly lines: ReadonlyArray<{ readonly messageId: KinMessageId; readonly body: string }>;
}) {
  const repo = yield* KinChatRepository;
  const hub = yield* KinChatHub;
  for (const line of input.lines) {
    if (Option.isSome(yield* repo.getMessage({ orgId: input.orgId, messageId: line.messageId })))
      continue;
    const message = yield* repo.insertMessage({
      orgId: input.orgId,
      chatId: KinChatId.make(input.chatId),
      audience: "chat",
      messageId: line.messageId,
      author: { _tag: "system" },
      kind: "system",
      body: line.body,
      intent: null,
      mentions: [],
      replyTo: null,
      widgetId: null,
      floorRunId: null,
      status: "posted",
      sentBy: null,
      clientMessageId: null,
      createdAt: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
      editedAt: null,
    });
    yield* hub.publish({ type: "message.posted", orgId: input.orgId, message });
  }
});

/**
 * In the org removal transaction: aborts turns holding events for the removed person and ends
 * lead threads for the person's direct chats. Marks replied events in aborted turns done before
 * expiring the remaining queued, failed, or aborted claims. Returns what runs after commit.
 */
export const onPersonRemoved = Effect.fn("KinChatSharing.onPersonRemoved")(function* (input: {
  readonly orgId: KinOrgId;
  readonly personId: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const theirs = sql`(
    (json_extract(e.json, '$.provenance._tag') = 'human'
      AND json_extract(e.json, '$.provenance.personId') = ${input.personId})
    OR json_extract(e.json, '$.origin.personId') = ${input.personId}
    OR (e.tag = 'github' AND json_extract(e.json, '$.askedBy') = ${input.personId})
    OR EXISTS (SELECT 1 FROM kin_messages m WHERE m.org_id = e.org_id
      AND e.tag IN ('chat.message', 'widget.action')
      AND m.message_id = json_extract(e.json, '$.messageId') AND m.author_kind = 'human'
      AND m.author_person_id = ${input.personId})
    OR EXISTS (SELECT 1 FROM kin_chats c JOIN kin_chat_members cm ON cm.org_id = c.org_id
      AND cm.chat_id = c.chat_id
      WHERE c.org_id = e.org_id AND c.kind = 'direct' AND cm.principal_kind = 'person'
        AND cm.person_id = ${input.personId} AND c.chat_id = json_extract(e.json, '$.chatId')))`;
  const turns = yield* sql<{ agentId: KinAgentId; wakeupId: string }>`
    UPDATE kin_wakeups AS w SET aborted_at = ${now}, shared_since = COALESCE(shared_since, ${now})
    WHERE w.org_id = ${input.orgId} AND w.status = 'running' AND w.aborted_at IS NULL
      AND w.settled_at IS NULL
      AND EXISTS (SELECT 1 FROM kin_events e WHERE e.org_id = w.org_id
        AND e.agent_id = w.agent_id AND e.wakeup_id = w.wakeup_id AND ${theirs})
    RETURNING agent_id AS "agentId", wakeup_id AS "wakeupId"`;
  const heldByAborted = sql`e.state = 'claimed' AND EXISTS (SELECT 1 FROM kin_wakeups w
    WHERE w.org_id = e.org_id AND w.wakeup_id = e.wakeup_id AND w.aborted_at IS NOT NULL)`;
  yield* sql`UPDATE kin_events AS e SET state = 'done'
    WHERE e.org_id = ${input.orgId} AND ${theirs} AND ${heldByAborted} AND e.replied_at IS NOT NULL`;
  const expired = yield* sql<{ agentId: KinAgentId; heldBy: string | null }>`
    UPDATE kin_events AS e SET state = 'expired'
    WHERE e.org_id = ${input.orgId} AND ${theirs} AND (e.state IN ('queued', 'failed')
      OR (${heldByAborted}))
    RETURNING agent_id AS "agentId", held_by AS "heldBy"`;
  const threads = yield* endChatThreads(
    sql,
    input.orgId,
    sql`chat_id IN (SELECT c.chat_id FROM kin_chats c JOIN kin_chat_members cm
      ON cm.org_id = c.org_id AND cm.chat_id = c.chat_id
      WHERE c.org_id = ${input.orgId} AND c.kind = 'direct' AND cm.principal_kind = 'person'
        AND cm.person_id = ${input.personId})`,
  );
  return { turns, threads, expired };
});

/**
 * A moved task's card in the chat it left keeps no words of its own: the fixed line, no model,
 * pull request or error, and closed, so nothing updates it there again.
 */
export const freezeMovedCard = Effect.fn("KinChatSharing.freezeMovedCard")(function* (input: {
  readonly orgId: KinOrgId;
  readonly chatId: string;
  readonly threadId: string;
  readonly leadName: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const repo = yield* KinChatRepository;
  const hub = yield* KinChatHub;
  const title = movedCardTitle(input.leadName);
  const rows = yield* sql<{ widgetId: string }>`SELECT widget_id AS "widgetId" FROM kin_widgets
    WHERE org_id = ${input.orgId} AND chat_id = ${input.chatId} AND type = 'task'
      AND json_extract(state_json, '$.threadId') = ${input.threadId}
      AND (closed_at IS NULL OR json_extract(state_json, '$.title') IS NOT ${title})
    ORDER BY widget_id`;
  for (const row of rows) {
    const found = yield* repo.getWidget({
      orgId: input.orgId,
      widgetId: KinWidgetId.make(row.widgetId),
    });
    if (Option.isNone(found)) continue;
    const widget = found.value;
    const at = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    const state = typeof widget.state === "object" && widget.state !== null ? widget.state : {};
    const frozen = yield* repo.updateWidget({
      ...widget,
      // The fixed line replaces the card's own words.
      audience: "chat",
      state: { ...state, title, model: null, pullRequests: [], lastError: null, updatedAt: at },
      awaiting: [],
      expectedRevision: widget.revision,
      closedAt: widget.closedAt ?? at,
      updatedAt: at,
    });
    yield* hub.publish({ type: "widget.updated", orgId: input.orgId, widget: frozen });
  }
});

const decodeAsked = Schema.decodeUnknownOption(Schema.Struct({ askedBy: KinCardAsker }));

/**
 * What of a room's own standing card a join may show: that it exists, who asked, and when it
 * next fires; no title, words or earlier run. Undefined for a reminder already fired.
 */
const standingCard = (type: string, state: unknown) => {
  const asked = Option.getOrUndefined(decodeAsked(state))?.askedBy;
  if (asked === undefined || typeof state !== "object" || state === null) return undefined;
  const who = asked.left === true ? "someone who has left" : asked.name;
  if (type === "deferral")
    return {
      state: { ...state, title: "", text: "" },
      body: standingReminderBody(who),
    };
  if (type === "scheduled_task")
    return {
      state: { ...state, title: "", lastRun: null },
      body: `A routine ${who} set runs here.`,
    };
  return undefined;
};

/** Cards of reminders, deferrals and scheduled tasks: the owner's, or a shared chat's own. */
const OWNER_CARDS = ["deferral", "reminder", "scheduled_task"];

/**
 * After a join, the chat's open cards from below its history floor stop taking taps there: the
 * owner's reminder, deferral and scheduled-task cards move to the owner chat of the lead they fire
 * with, on a new line there, and the rest close. Approval cards stay with their signed flow; task
 * cards freeze and follow their task (`freezeMovedCard`).
 */
export const settleCards = Effect.fn("KinChatSharing.settleCards")(function* (input: {
  readonly orgId: KinOrgId;
  readonly chatId: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const repo = yield* KinChatRepository;
  const hub = yield* KinChatHub;
  const [chat] = yield* sql<{ from: number | null }>`
    SELECT ${historyFloor(sql, input.orgId, input.chatId)} AS "from"`;
  if (chat === undefined || chat.from === null) return;
  const rows = yield* sql<{ widgetId: string; type: string; body: string; beforeSharing: number }>`
    SELECT w.widget_id AS "widgetId", w.type, m.body,
      m.seq < c.shared_from_seq AS "beforeSharing"
    FROM kin_widgets w
    JOIN kin_messages m ON m.org_id = w.org_id AND m.message_id = w.message_id
    JOIN kin_chats c ON c.org_id = m.org_id AND c.chat_id = m.chat_id
    WHERE w.org_id = ${input.orgId} AND w.chat_id = ${input.chatId} AND w.closed_at IS NULL
      AND m.seq < ${chat.from} AND w.type NOT IN ('approval', 'task')
    ORDER BY m.seq, w.widget_id`;
  if (rows.length === 0) return;
  const lead = yield* liveLead(sql, input.orgId, {
    chatId: input.chatId,
    prefer: CHIEF_OF_STAFF_DOMAIN,
  });
  const at = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  for (const row of rows) {
    const widgetId = KinWidgetId.make(row.widgetId);
    const found = yield* repo.getWidget({ orgId: input.orgId, widgetId });
    if (Option.isNone(found)) continue;
    const widget = found.value;
    const audience = cardAudience(widget.state);
    // A room's own standing reminder or routine is everyone's there; one already fired is past.
    const standing = audience === "chat" ? standingCard(row.type, widget.state) : undefined;
    if (
      lead !== undefined &&
      OWNER_CARDS.includes(row.type) &&
      (audience === "owner" || standing !== undefined)
    ) {
      const to = standing === undefined ? lead.ownerChatId : KinChatId.make(input.chatId);
      // A fresh line per floor: a later join re-anchors it again.
      const messageId = KinMessageId.make(`${row.widgetId}:moved:${chat.from}`);
      // The original reminder stays behind the first join's history floor.
      const bareReminder =
        standing !== undefined && row.type === "deferral" && row.beforeSharing === 1;
      if (bareReminder && Option.isSome(yield* repo.getMessage({ orgId: input.orgId, messageId })))
        continue;
      const line = yield* repo.insertMessage({
        orgId: input.orgId,
        chatId: to,
        audience,
        messageId,
        author: { _tag: "system" },
        kind: "system",
        body: standing?.body ?? row.body,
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
      if (bareReminder) {
        yield* hub.publish({ type: "message.posted", orgId: input.orgId, message: line });
        continue;
      }
      yield* sql`UPDATE kin_widgets SET chat_id = ${to}, message_id = ${line.messageId}
        WHERE org_id = ${input.orgId} AND widget_id = ${widgetId}`;
      yield* sql`UPDATE kin_waiting SET chat_id = ${to}
        WHERE org_id = ${input.orgId} AND widget_id = ${widgetId} AND resolved_at IS NULL`;
      const found = yield* repo.getWidget({ orgId: input.orgId, widgetId });
      // Its words and earlier results stay behind the floor they were written under.
      const moved =
        standing === undefined || Option.isNone(found)
          ? found
          : Option.some(
              yield* repo.updateWidget({
                ...found.value,
                audience: "chat",
                state: standing.state,
                expectedRevision: found.value.revision,
                updatedAt: at,
              }),
            );
      yield* hub.publish({ type: "message.posted", orgId: input.orgId, message: line });
      if (Option.isSome(moved))
        yield* hub.publish({ type: "widget.updated", orgId: input.orgId, widget: moved.value });
      continue;
    }
    const closed = yield* repo.updateWidget({
      ...widget,
      // Closing writes no words.
      audience: "chat",
      awaiting: [],
      expectedRevision: widget.revision,
      closedAt: at,
      updatedAt: at,
    });
    for (const item of yield* repo.waitingForWidget(closed))
      if (yield* repo.resolveWaiting({ ...item, resolution: "closed", resolvedAt: at })) {
        const resolved = yield* repo.getWaiting(item);
        if (Option.isSome(resolved))
          yield* hub.publish({ type: "waiting.updated", orgId: input.orgId, item: resolved.value });
      }
    yield* hub.publish({ type: "widget.updated", orgId: input.orgId, widget: closed });
  }
});
