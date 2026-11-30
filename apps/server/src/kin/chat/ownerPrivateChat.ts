import { KinChatId, type KinOrgId, type KinPersonId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { CHIEF_OF_STAFF_DOMAIN } from "../lead/orgLeads.ts";
import { chatShared } from "./sharing.ts";

/**
 * A chat only the owner reads: the chief of staff's with them, another live lead's, else their
 * first. Undefined when every one is shared.
 */
export const ownerPrivateChat = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  orgId: KinOrgId,
  ownerPersonId: KinPersonId,
) {
  const leads = yield* sql<{ chatId: string }>`SELECT l.owner_chat_id AS "chatId"
    FROM kin_leads l
    JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id
      AND a.role = 'lead' AND a.retired_at IS NULL AND a.owner_person_id = ${ownerPersonId}
    WHERE l.org_id = ${orgId}
    ORDER BY CASE WHEN l.domain = ${CHIEF_OF_STAFF_DOMAIN} THEN 0 ELSE 1 END, a.created_at,
      l.agent_id`;
  const own = yield* sql<{ chatId: string }>`SELECT c.chat_id AS "chatId" FROM kin_chats c
    JOIN kin_chat_members m ON m.org_id = c.org_id AND m.chat_id = c.chat_id
      AND m.principal_kind = 'person' AND m.person_id = ${ownerPersonId}
      AND m.left_at IS NULL
    WHERE c.org_id = ${orgId} AND c.archived_at IS NULL
    ORDER BY c.created_at, c.chat_id`;
  for (const { chatId } of [...leads, ...own])
    if (!(yield* chatShared(sql, { orgId, chatId }))) return KinChatId.make(chatId);
  return undefined;
});
