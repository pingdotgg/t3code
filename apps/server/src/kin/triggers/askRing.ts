import type {
  KinAgentId,
  KinChatId,
  KinMessageId,
  KinOrgId,
  KinPersonId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as Reach from "../lead/Reach.ts";
import { ownerLevel } from "../people/KinAccess.ts";

/**
 * An ask's card posted in someone's quiet hours, off hours or away days: its one ring waits for
 * their hold's end (`deliverHeld`), on its own, never batched with anything else. Its message id
 * follows. Posted already, so it is never a chat line.
 */
export const ASK_RING = "kin-ask-ring:";

/** Holds the one ring for the ask card `messageId` to `personId` until `at`; a retry holds no more. */
export const ringLater = Effect.fn("KinAskRing.later")(function* (input: {
  readonly orgId: KinOrgId;
  readonly personId: KinPersonId;
  readonly chatId: KinChatId;
  readonly messageId: KinMessageId;
  readonly at: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const kind = `${ASK_RING}${input.messageId}`;
  yield* sql`INSERT INTO kin_held_posts (hold_id, org_id, chat_id, person_id, kind, body,
      audience, held_at, deliver_at)
    SELECT ${SecureRandom.uuidV4Unsafe()}, ${input.orgId}, ${input.chatId}, ${input.personId},
      ${kind}, ${input.messageId}, 'chat', ${yield* Clock.currentTimeMillis}, ${input.at}
    WHERE NOT EXISTS (SELECT 1 FROM kin_held_posts WHERE org_id = ${input.orgId}
      AND person_id = ${input.personId} AND kind = ${kind})`;
});

/**
 * Whether the ask card `messageId` still warrants its waited ring to `personId`, as the rows are
 * now: card open on them above the clear, they still in its chat at its level, its ask live and
 * not past its end, no pair kept apart. Read at the pick and before each phone or desktop send.
 */
export const askRingStands = Effect.fn("KinAskRing.stands")(function* (input: {
  readonly orgId: KinOrgId;
  readonly personId: KinPersonId;
  readonly messageId: KinMessageId;
}) {
  const sql = yield* SqlClient.SqlClient;
  const { orgId, personId } = input;
  const [card] = yield* sql<{ widgetId: string; agentId: KinAgentId | null }>`SELECT
      w.widget_id AS "widgetId", m.author_agent_id AS "agentId"
    FROM kin_messages m
    JOIN kin_chats c ON c.org_id = m.org_id AND c.chat_id = m.chat_id AND m.seq > c.cleared_seq
    JOIN kin_widgets w ON w.org_id = m.org_id AND w.message_id = m.message_id
      AND w.closed_at IS NULL
    JOIN kin_chat_members cm ON cm.org_id = m.org_id AND cm.chat_id = m.chat_id
      AND cm.principal_kind = 'person' AND cm.person_id = ${personId} AND cm.left_at IS NULL
    JOIN kin_people p ON p.org_id = m.org_id AND p.person_id = cm.person_id
      AND p.removed_at IS NULL
    WHERE m.org_id = ${orgId} AND m.message_id = ${input.messageId} AND m.status = 'posted'
      AND EXISTS (SELECT 1 FROM json_each(w.awaiting_json) WHERE value = ${personId})
    ORDER BY w.widget_id LIMIT 1`;
  if (card === undefined || card.agentId === null) return false;
  if (
    (yield* Reach.mayReach(orgId, Reach.person(personId), Reach.agent(card.agentId))) !== "allowed"
  )
    return false;
  const [ask] = yield* sql<{
    recipient: string;
    protected: number;
    ending: string | null;
    expiresAt: number;
  }>`SELECT recipient, protected, ending, expires_at AS "expiresAt" FROM kin_asks
    WHERE org_id = ${orgId} AND widget_id = ${card.widgetId}`;
  if (ask !== undefined)
    return (
      ask.ending === null &&
      ask.expiresAt > (yield* Clock.currentTimeMillis) &&
      ((ask.recipient === "person" && ask.protected === 0) || (yield* ownerLevel(orgId, personId)))
    );
  const [question] = yield* sql<{ state: string; forPersonId: KinPersonId | null }>`SELECT state,
      for_person_id AS "forPersonId" FROM kin_questions
    WHERE org_id = ${orgId} AND (widget_id = ${card.widgetId} OR raise_widget_id = ${card.widgetId})
    ORDER BY asked_at DESC, question_id LIMIT 1`;
  if (question === undefined) return true;
  return (
    question.state === "open" &&
    (question.forPersonId === null ||
      (yield* Reach.mayReach(orgId, Reach.person(question.forPersonId), Reach.person(personId))) !==
        "restricted")
  );
});
