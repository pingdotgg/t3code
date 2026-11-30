import { KinChatError, type KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { storedClientId } from "../chat/KinChatRepository.ts";
import { keySentSql } from "../chat/keySent.ts";
import { outsideStamp } from "../lead/OutsideContent.ts";

export const OUTSIDE_WORDS_REFUSAL =
  "This turn read outside text, so it can't take an answer from words: leave the card for them to tap.";

/**
 * SQL over a trusted alias: a message its person typed and posted themselves. Never what their
 * coding agent sent through its key (`chat/keySent.ts`), a copy from elsewhere, or a tap.
 */
export const ownTypingSql = (m: string) =>
  `${m}.author_kind = 'human' AND ${m}.kind = 'text' AND ${m}.status = 'posted'
    AND ${m}.origin_json IS NULL AND trim(${m}.body) <> ''
    AND NOT ${keySentSql(`${m}.client_message_id`)}
    AND NOT EXISTS (SELECT 1 FROM kin_handoffs h WHERE h.org_id = ${m}.org_id
      AND ${m}.client_message_id = '${storedClientId("send", "")}' || h.message_id)`;

/** A turn that read outside text takes no answer from words, by any route. */
export const refuseOutsideWords = Effect.fn("KinQuestions.refuseOutsideWords")(function* (turn: {
  readonly orgId: KinOrgId;
  readonly wakeupId: string;
}) {
  if ((yield* outsideStamp(turn)) !== undefined)
    return yield* new KinChatError({ reason: "not_allowed", message: OUTSIDE_WORDS_REFUSAL });
});

/**
 * The only way a question or ask is answered from words; its callers authorise the asker and the
 * wake. Refuses a turn that read outside text, then picks one message the person typed after the
 * card open now: their reply to that card anywhere in its chat, else their latest, unless that
 * latest replies to something else. Undefined when there is none to take.
 */
export const answerFromWords = Effect.fn("KinQuestions.answerFromWords")(function* (input: {
  readonly turn: { readonly orgId: KinOrgId; readonly wakeupId: string };
  readonly chatId: string;
  readonly personId: string;
  /** The card open now; while none is posted, the time it was asked. */
  readonly since:
    | { readonly messageId: string; readonly seq: number }
    | { readonly askedAt: string };
  /** A later point the answer must follow, as a last Undo's message. */
  readonly afterSeq?: number | undefined;
}) {
  yield* refuseOutsideWords(input.turn);
  const sql = yield* SqlClient.SqlClient;
  const card = "messageId" in input.since ? input.since : undefined;
  const after =
    "messageId" in input.since
      ? sql`m.seq > ${input.since.seq}`
      : sql`m.created_at > ${input.since.askedAt}`;
  const [picked] = yield* sql<{ messageId: string; body: string; replyTo: string | null }>`SELECT
      m.message_id AS "messageId", m.body, m.reply_to AS "replyTo" FROM kin_messages m
    WHERE m.org_id = ${input.turn.orgId} AND m.chat_id = ${input.chatId}
      AND m.author_person_id = ${input.personId} AND ${sql.literal(ownTypingSql("m"))}
      AND ${after}
      AND m.seq > ${input.afterSeq ?? -1}
    ORDER BY CASE WHEN m.reply_to = ${card?.messageId ?? ""} THEN 0 ELSE 1 END, m.seq DESC
    LIMIT 1`;
  if (picked === undefined || (picked.replyTo !== null && picked.replyTo !== card?.messageId))
    return undefined;
  return { messageId: picked.messageId, body: picked.body.trim() };
});
