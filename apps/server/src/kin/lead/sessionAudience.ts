// @effect-diagnostics-next-line nodeBuiltinImport:off -- only the fingerprint is saved.
import * as NodeCrypto from "node:crypto";
import { KinPersonId, type KinAgentId, type KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { linkAccessStamp } from "../chat/messageLinks.ts";
import { historyFloor, visibleToPeople } from "../chat/sharing.ts";
import { accessSql } from "../people/KinAccess.ts";
import { shellFor } from "../shell/listSections.ts";
import { KIN_OWNER_LEVEL, viewerOfPeople } from "../work/teamView.ts";

const sessionDigest = (data: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(data)).digest("hex");

export const sessionAudience = Effect.fn("KinSessionAudience.read")(
  function* (orgId: KinOrgId, chatId: string) {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [chat] =
          yield* sql`SELECT kind, team_id, direct_key, lead_agent_id, shared_at, shared_from_seq,
    cleared_seq, cleared_change_seq, ${historyFloor(sql, orgId, chatId)} AS floor
    FROM kin_chats WHERE org_id = ${orgId} AND chat_id = ${chatId} AND archived_at IS NULL`;
        if (chat === undefined) return null;
        const members = yield* sql<{ person: string | null; access: string | null }>`
    SELECT m.member_id, m.principal_kind, m.person_id AS person, m.agent_id, m.role, m.joined_at,
      m.joined_seq, CASE WHEN p.person_id IS NULL THEN NULL ELSE ${sql.literal(accessSql("p"))} END AS access,
      p.removed_at, p.sees_clients, p.sees_docs, p.sees_money
    FROM kin_chat_members m LEFT JOIN kin_people p ON p.org_id = m.org_id AND p.person_id = m.person_id
    WHERE m.org_id = ${orgId} AND m.chat_id = ${chatId} AND m.left_at IS NULL ORDER BY m.member_id`;
        const people = members.flatMap(({ person, access }) =>
          person === null ? [] : [{ person, access }],
        );
        if (people.length === 0 || people.some(({ access }) => access === null)) return null;
        const policy = yield* Effect.forEach(people, ({ person, access }) => {
          const id = KinPersonId.make(person);
          const viewer =
            access === "owner" || access === "co_owner" ? KIN_OWNER_LEVEL : viewerOfPeople([id]);
          return Effect.all([
            linkAccessStamp(orgId, id),
            shellFor(orgId, viewer).pipe(
              Effect.map(({ sections }) => sections.map(({ id, on }) => [id, on])),
            ),
          ]);
        });
        return sessionDigest([chat, members, policy]);
      }),
    );
  },
  Effect.orElseSucceed(() => null),
);

export const singleChatWake = Effect.fn("KinSessionAudience.singleChatWake")(function* (
  turn: { readonly orgId: KinOrgId; readonly agentId: KinAgentId; readonly wakeupId: string },
  chatId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [scope] = yield* sql<{ total: number; allowed: number }>`
    SELECT COUNT(*) AS total, SUM(CASE WHEN e.tag IN ('chat.message','widget.action','chat.reaction')
      AND json_extract(e.json, '$.chatId') = ${chatId}
      AND json_extract(e.json, '$.origin.chatId') IS NULL
      AND json_extract(e.json, '$.provenance._tag') = 'human'
      AND EXISTS (SELECT 1 FROM kin_chat_members member
        WHERE member.org_id = e.org_id AND member.chat_id = ${chatId}
          AND member.principal_kind = 'person' AND member.left_at IS NULL
          AND member.person_id = json_extract(e.json, '$.provenance.personId')
          AND member.member_id = json_extract(e.json, '$.provenance.memberId'))
      AND m.chat_id = ${chatId} AND m.origin_json IS NULL AND m.relay_json IS NULL
      AND m.discussion_id IS NULL AND m.status = 'posted'
      AND COALESCE(m.client_message_id, '') NOT LIKE 'send:private:%' AND ${visibleToPeople(sql, "m")}
      AND (e.tag = 'chat.reaction' OR (m.author_kind = 'human'
        AND m.author_person_id = json_extract(e.json, '$.provenance.personId')))
      THEN 1 ELSE 0 END) AS allowed
    FROM kin_events e LEFT JOIN kin_messages m ON m.org_id = e.org_id
      AND m.message_id = json_extract(e.json, '$.messageId')
    WHERE e.org_id = ${turn.orgId} AND e.agent_id = ${turn.agentId} AND e.wakeup_id = ${turn.wakeupId}`;
  return scope !== undefined && scope.total > 0 && scope.total === scope.allowed;
});

export const confinedTranscriptProven = Effect.fn("KinSessionAudience.transcriptProven")(
  function* (turn: {
    readonly orgId: KinOrgId;
    readonly agentId: KinAgentId;
    readonly wakeupId: string;
    readonly threadId: string;
    readonly chatId: string;
    readonly chatChangeSeq: number;
  }) {
    const sql = yield* SqlClient.SqlClient;
    // The fresh composer proves chat/briefing reach; arbitrary tool data can have separate revocable ACLs.
    const [work] = yield* sql`SELECT 1 FROM kin_wakeups w
    JOIN orchestration_v2_projection_turn_items i ON i.thread_id = w.thread_id AND i.run_id = w.run_id
    WHERE w.org_id = ${turn.orgId} AND w.agent_id = ${turn.agentId} AND w.wakeup_id = ${turn.wakeupId}
      AND w.thread_id = ${turn.threadId} AND i.provider_turn_id IS NOT NULL
      AND (i.type IN ('command_execution','file_change','web_search')
        OR (i.type = 'dynamic_tool' AND COALESCE(json_extract(i.payload_json, '$.toolName'), '') <> 'ToolSearch'))
    LIMIT 1`;
    if (work !== undefined) return false;
    const [attached] = yield* sql`SELECT 1 FROM kin_wakeups w
      JOIN orchestration_v2_projection_runs r ON r.thread_id = w.thread_id AND r.run_id = w.run_id
      JOIN orchestration_v2_projection_messages m ON m.thread_id = r.thread_id
        AND m.message_id = json_extract(r.payload_json, '$.userMessageId')
      WHERE w.org_id = ${turn.orgId} AND w.agent_id = ${turn.agentId}
        AND w.wakeup_id = ${turn.wakeupId} AND w.thread_id = ${turn.threadId}
        AND json_array_length(m.payload_json, '$.attachments') > 0 LIMIT 1`;
    if (attached !== undefined) return false;
    const [changed] = yield* sql`SELECT 1 FROM kin_messages m
      WHERE m.org_id = ${turn.orgId} AND m.chat_id = ${turn.chatId}
        AND ((m.change_seq > ${turn.chatChangeSeq}
          AND (m.edited_at IS NOT NULL OR m.withdrawn_json IS NOT NULL))
          OR ((json_array_length(m.attachments_json) > 0 OR json_array_length(m.refs_json) > 0)
            AND EXISTS (SELECT 1 FROM kin_events e
              WHERE e.org_id = m.org_id AND e.agent_id = ${turn.agentId}
                AND e.wakeup_id = ${turn.wakeupId} AND e.tag IN ('chat.message','widget.action')
                AND json_extract(e.json, '$.messageId') = m.message_id)))
      LIMIT 1`;
    return changed === undefined;
  },
);
