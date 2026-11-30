import {
  KinLevel,
  type KinAgentId,
  KinChatId,
  type KinOrgId,
  type KinPersonId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { toPersistenceDecodeError, toPersistenceSqlError } from "../../persistence/Errors.ts";
import { ownerLevel, ownerLevelSql } from "../people/KinAccess.ts";
import { CHAT_ANSWER_TAGS } from "./Audience.ts";
import { restrictedSql } from "./Reach.ts";

const ORDER: ReadonlyArray<KinLevel> = ["L0", "L1", "L2", "L3"];
export const atLeast = (level: KinLevel, required: KinLevel) =>
  ORDER.indexOf(level) >= ORDER.indexOf(required);

export class KinLevelRefused extends Schema.TaggedError<KinLevelRefused>()("KinLevelRefused", {
  reason: Schema.Literals(["not_a_lead", "conflict", "not_found", "invalid_level"]),
}) {}

const decodeLevel = Schema.decodeUnknownEffect(KinLevel);

/**
 * What a lead may do in a chat its owner placed it in: post, ping and start work. Merges and other
 * privileged actions are not granted by this level.
 */
const OWNER_PLACED_LEVEL: KinLevel = "L2";

/**
 * Whether the lead's owner placed it in `chatId`, from stored rows only: its owner chat (a direct
 * chat whose key binds exactly that person and that lead), a co-owner's own direct chat with it,
 * or a group the lead is in whose owner is the lead's owner or owner-level. Only a chat's owner
 * adds members, so they put the lead there. A chat someone else owns keeps the lead's own level.
 */
const ownerPlacedSql = (sql: SqlClient.SqlClient, chatId: KinChatId | null) => sql`(EXISTS (
    SELECT 1 FROM kin_chats d WHERE d.org_id = l.org_id AND d.chat_id = l.owner_chat_id
      AND d.chat_id = ${chatId} AND d.kind = 'direct'
      AND d.direct_key = a.owner_person_id || ':' || l.agent_id)
  OR EXISTS (
    SELECT 1 FROM kin_chats d JOIN kin_people q ON q.org_id = d.org_id
      AND q.access = 'co_owner' AND d.direct_key = q.person_id || ':' || l.agent_id
    WHERE d.org_id = l.org_id AND d.chat_id = ${chatId} AND d.kind = 'direct')
  OR EXISTS (
    SELECT 1 FROM kin_chats g
    JOIN kin_chat_members o ON o.org_id = g.org_id AND o.chat_id = g.chat_id
      AND o.principal_kind = 'person' AND o.role = 'owner' AND o.left_at IS NULL
      AND (o.person_id = a.owner_person_id
        OR ${sql.literal(ownerLevelSql("o.org_id", "o.person_id"))})
    JOIN kin_chat_members lm ON lm.org_id = g.org_id AND lm.chat_id = g.chat_id
      AND lm.principal_kind = 'agent' AND lm.agent_id = l.agent_id AND lm.left_at IS NULL
    WHERE g.org_id = l.org_id AND g.chat_id = ${chatId} AND g.kind <> 'direct'))`;

/**
 * What a lead does for someone who isn't its owner: it talks. Starting work, opening pull
 * requests and asking for a privileged action stay the owner's to ask for.
 */
const TEAMMATE_LEVEL: KinLevel = "L1";

/**
 * Whether `chatId` is the direct chat of someone other than the lead's owner who may message it
 * (`Reach`): anyone in the company, unless removed or their pair with it is restricted. From
 * stored rows only.
 */
const teammateChatSql = (sql: SqlClient.SqlClient, chatId: KinChatId | null) => sql`(EXISTS (
    SELECT 1 FROM kin_chats t
    JOIN kin_people tp ON tp.org_id = t.org_id AND tp.removed_at IS NULL
      AND t.direct_key = tp.person_id || ':' || l.agent_id
    WHERE t.org_id = l.org_id AND t.chat_id = ${chatId} AND t.kind = 'direct'
      AND tp.person_id IS NOT a.owner_person_id
      AND NOT ${sql.literal(restrictedSql("t.org_id", "l.agent_id", "tp.person_id"))}))`;

/**
 * A chat's level before its cap: the lead's, raised to `OWNER_PLACED_LEVEL` where its owner put
 * it and to `TEAMMATE_LEVEL` in the direct chat of anyone else who may message it.
 */
const chatBase = (lead: KinLevel, ownerPlaced: boolean, teammateChat = false) => {
  const floor = ownerPlaced ? OWNER_PLACED_LEVEL : teammateChat ? TEAMMATE_LEVEL : lead;
  return atLeast(lead, floor) ? lead : floor;
};

/**
 * For a chat target, `min(base, chat cap)`: the base is the lead's level, at least L2 in a chat
 * its owner placed it in and L1 in the direct chat of anyone who may message it (`Reach`).
 * Read from stored rows only; no tool input or model text.
 */
export const effectiveLevel = Effect.fn("KinLevels.effectiveLevel")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly chatId?: KinChatId | undefined;
}) {
  const sql = yield* SqlClient.SqlClient;
  const chatId = input.chatId ?? null;
  const [row] = yield* sql<{
    level: string;
    chatLevel: string | null;
    ownerPlaced: number;
    teammateChat: number;
  }>`
    SELECT l.level, c.level AS "chatLevel", ${ownerPlacedSql(sql, chatId)} AS "ownerPlaced",
      ${teammateChatSql(sql, chatId)} AS "teammateChat"
    FROM kin_leads l
    JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id
    LEFT JOIN kin_chat_levels c ON c.org_id = l.org_id AND c.agent_id = l.agent_id
      AND c.chat_id = ${chatId}
    WHERE l.org_id = ${input.orgId} AND l.agent_id = ${input.agentId}
      AND a.role = 'lead' AND a.retired_at IS NULL
    ORDER BY l.agent_id`.pipe(Effect.mapError(toPersistenceSqlError("KinLevels.effectiveLevel")));
  if (row === undefined) return yield* new KinLevelRefused({ reason: "not_a_lead" });
  const decode = (value: unknown) =>
    decodeLevel(value).pipe(Effect.mapError(toPersistenceDecodeError("KinLevels.effectiveLevel")));
  const base = chatBase(yield* decode(row.level), row.ownerPlaced === 1, row.teammateChat === 1);
  if (row.chatLevel === null) return base;
  const chat = yield* decode(row.chatLevel);
  return atLeast(chat, base) ? base : chat;
});

export const lowest = (a: KinLevel, b: KinLevel) => (atLeast(a, b) ? b : a);

/**
 * The chat a due deferral or a passed-on request was first asked in, and the lead asked there.
 * `personId` is someone other than that lead's owner who was part of the asking.
 */
export interface KinOrigin {
  readonly agentId: KinAgentId;
  readonly chatId: KinChatId;
  readonly personId?: KinPersonId | undefined;
}

/**
 * `origin`'s level for the lead asked there, and no more than a teammate's when one asked; a
 * lead retired since reads as L0.
 */
export const originLevel = Effect.fn("KinLevels.originLevel")(function* (
  orgId: KinOrgId,
  origin: KinOrigin,
) {
  const level = yield* effectiveLevel({
    orgId,
    agentId: origin.agentId,
    chatId: origin.chatId,
  }).pipe(Effect.catchTags({ KinLevelRefused: () => Effect.succeed<KinLevel>("L0") }));
  if (origin.personId === undefined) return level;
  if (yield* ownerLevel(orgId, origin.personId).pipe(Effect.orElseSucceed(() => false)))
    return level;
  return lowest(level, TEAMMATE_LEVEL);
});

/**
 * The people, other than owner-level ones, whose messages, card taps or reactions the wake-up
 * answers. A message's author is read from its stored row and a reaction's from the event the
 * server wrote, never from tool input or model text.
 */
export const askers = Effect.fn("KinLevels.askers")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly wakeupId: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ personId: KinPersonId }>`
    SELECT DISTINCT COALESCE(m.author_person_id,
      CASE WHEN e.tag = 'chat.reaction' THEN json_extract(e.json, '$.provenance.personId') END)
      AS "personId"
    FROM kin_events e
    JOIN kin_agents a ON a.org_id = e.org_id AND a.agent_id = e.agent_id
    LEFT JOIN kin_messages m ON m.org_id = e.org_id AND e.tag IN ('chat.message', 'widget.action')
      AND m.message_id = json_extract(e.json, '$.messageId') AND m.author_kind = 'human'
      AND (m.kind = 'widget_action') = (e.tag = 'widget.action')
    WHERE e.org_id = ${input.orgId} AND e.agent_id = ${input.agentId}
      AND e.wakeup_id = ${input.wakeupId}
      AND e.tag IN ('chat.message', 'widget.action', 'chat.reaction')
      AND COALESCE(m.author_person_id,
        CASE WHEN e.tag = 'chat.reaction' THEN json_extract(e.json, '$.provenance.personId') END)
        <> a.owner_person_id
      AND NOT EXISTS (SELECT 1 FROM kin_people q WHERE q.org_id = e.org_id
        AND q.person_id = COALESCE(m.author_person_id,
          CASE WHEN e.tag = 'chat.reaction' THEN json_extract(e.json, '$.provenance.personId') END)
        AND ${sql.literal(ownerLevelSql("q.org_id", "q.person_id"))})
    ORDER BY 1`.pipe(Effect.mapError(toPersistenceSqlError("KinLevels.askers")));
  return rows.map((row) => row.personId);
});

/**
 * The chats the wake-up's due deferrals, passed-on requests and teammates' tasks were first
 * asked in, read from the stored events only. The level cap reads this, so it can't drop one.
 */
const origins = Effect.fn("KinLevels.origins")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly wakeupId: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    agentId: KinAgentId;
    chatId: KinChatId;
    personId: KinPersonId | null;
  }>`
    SELECT DISTINCT json_extract(json, '$.origin.agentId') AS "agentId",
      json_extract(json, '$.origin.chatId') AS "chatId",
      json_extract(json, '$.origin.personId') AS "personId" FROM kin_events
    WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId} AND wakeup_id = ${input.wakeupId}
      AND tag IN ('deferral.due', 'chat.message', 'record.changed')
      AND json_extract(json, '$.origin.chatId') IS NOT NULL
    ORDER BY 1, 2, 3`.pipe(Effect.mapError(toPersistenceSqlError("KinLevels.origins")));
  return rows.map(({ personId, ...origin }): KinOrigin =>
    personId === null ? origin : { ...origin, personId },
  );
});

/**
 * Whether only the lead's owner asked for what the wake-up does: no teammate's message woke it,
 * and none stands behind a due deferral or passed-on request in it.
 */
export const ownerAlone = Effect.fn("KinLevels.ownerAlone")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly wakeupId: string;
}) {
  if ((yield* askers(input)).length > 0) return false;
  for (const origin of yield* origins(input))
    if (
      origin.personId !== undefined &&
      !(yield* ownerLevel(input.orgId, origin.personId).pipe(Effect.orElseSucceed(() => false)))
    )
      return false;
  return true;
});

/**
 * The lowest level of the chats the wake-up's due deferrals and passed-on requests were first
 * asked in, and a teammate's when one of them asked for any of it: a wake-up that batches the
 * owner's message with a teammate's works as the teammate's. Undefined when the owner alone
 * asked, in the lead's own chats.
 */
export const originCap = Effect.fn("KinLevels.originCap")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly wakeupId: string;
}) {
  let cap: KinLevel | undefined;
  for (const origin of yield* origins(input)) {
    const level = yield* originLevel(input.orgId, origin);
    cap = cap === undefined ? level : lowest(cap, level);
  }
  if ((yield* askers(input)).length > 0)
    cap = cap === undefined ? TEAMMATE_LEVEL : lowest(cap, TEAMMATE_LEVEL);
  return cap;
});

/**
 * The level a running wake-up works at: its lead's level in the chat it answers, which is the
 * reply bridge's lane (its first chat event's or reported work's chat, else the lead's owner chat), capped by
 * `originCap`. Memory follows it: a wake-up in a chat its owner placed it in writes the default
 * branch, an L0 one the shadow branch.
 */
export const wakeupLevel = Effect.fn("KinLevels.wakeupLevel")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly wakeupId: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const [lane] = yield* sql<{ chatId: string | null }>`
    SELECT COALESCE((SELECT json_extract(e.json, '$.chatId') FROM kin_events e
        WHERE e.org_id = l.org_id AND e.agent_id = l.agent_id AND e.wakeup_id = ${input.wakeupId}
          AND e.tag IN ${sql.in(CHAT_ANSWER_TAGS)}
          AND json_extract(e.json, '$.chatId') IS NOT NULL
        ORDER BY e.priority, e.received_at, e.event_id LIMIT 1), l.owner_chat_id) AS "chatId"
    FROM kin_leads l WHERE l.org_id = ${input.orgId} AND l.agent_id = ${input.agentId}
    ORDER BY l.agent_id`.pipe(Effect.mapError(toPersistenceSqlError("KinLevels.wakeupLevel")));
  const level = yield* effectiveLevel({
    orgId: input.orgId,
    agentId: input.agentId,
    chatId: lane?.chatId == null ? undefined : KinChatId.make(lane.chatId),
  });
  const cap = yield* originCap(input);
  return cap === undefined ? level : lowest(level, cap);
});

/**
 * Records a new lead at L0, its level in chats its owner didn't place it in; where the owner did,
 * it works at `OWNER_PLACED_LEVEL`. The owner chat must be a direct chat in the same org. False
 * when the agent already has a lead row.
 */
export const insertLeadAtL0 = Effect.fn("KinLevels.insertLeadAtL0")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly name: string;
  readonly since: number;
  readonly modelsJson: string;
  readonly workerProjectsJson: string;
  readonly ownerChatId: KinChatId;
  readonly domain: string;
  readonly charter: string;
  readonly createdByPersonId: KinPersonId;
}) {
  const sql = yield* SqlClient.SqlClient;
  // The creator must be a person of the same org.
  const inserted = yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since,
      models_json, worker_projects_json, owner_chat_id, domain, charter, created_by_person_id)
    SELECT ${input.agentId}, ${input.orgId}, ${input.name}, 'L0', ${input.since}, ${input.modelsJson},
      ${input.workerProjectsJson}, c.chat_id, ${input.domain}, ${input.charter}, p.person_id
    FROM kin_chats c JOIN kin_people p ON p.org_id = c.org_id AND p.person_id = ${input.createdByPersonId}
    WHERE c.org_id = ${input.orgId} AND c.chat_id = ${input.ownerChatId} AND c.kind = 'direct'
    ON CONFLICT (agent_id) DO NOTHING RETURNING agent_id`.pipe(
    Effect.mapError(toPersistenceSqlError("KinLevels.insertLeadAtL0")),
  );
  return inserted.length > 0;
});

const query =
  (operation: string) =>
  <A>(effect: Effect.Effect<A, SqlError.SqlError>) =>
    effect.pipe(Effect.mapError(toPersistenceSqlError(operation)));
const decode = (operation: string) => (value: unknown) =>
  decodeLevel(value).pipe(Effect.mapError(toPersistenceDecodeError(operation)));
// Statements map their own errors; this catches a transaction's begin and commit.
const inTransaction =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql
        .withTransaction(effect)
        .pipe(
          Effect.mapError((error) =>
            SqlError.isSqlError(error) ? toPersistenceSqlError(operation)(error) : error,
          ),
        );
    });

const activeLead = Effect.fn("KinLevels.activeLead")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
}) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* query("KinLevels.activeLead")(sql<{
    level: string;
  }>`SELECT l.level FROM kin_leads l
    JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id
    WHERE l.org_id = ${input.orgId} AND l.agent_id = ${input.agentId}
      AND a.role = 'lead' AND a.retired_at IS NULL
    ORDER BY l.agent_id`);
  if (row === undefined) return yield* new KinLevelRefused({ reason: "not_a_lead" });
  return {
    level: yield* decode("KinLevels.activeLead")(row.level),
  };
});

/**
 * The chat's stored cap, or undefined, and whether the lead's owner placed it there; the chat
 * must be one the lead is an active member of.
 */
const chatCap = Effect.fn("KinLevels.chatCap")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly chatId: KinChatId;
}) {
  const sql = yield* SqlClient.SqlClient;
  const [chat] = yield* query("KinLevels.chatCap")(sql<{
    level: string | null;
    ownerPlaced: number;
  }>`SELECT c.level, ${ownerPlacedSql(sql, input.chatId)} AS "ownerPlaced" FROM kin_chat_members m
    JOIN kin_leads l ON l.org_id = m.org_id AND l.agent_id = m.agent_id
    JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id
    LEFT JOIN kin_chat_levels c ON c.org_id = m.org_id AND c.agent_id = m.agent_id
      AND c.chat_id = m.chat_id
    WHERE m.org_id = ${input.orgId} AND m.chat_id = ${input.chatId}
      AND m.agent_id = ${input.agentId} AND m.left_at IS NULL
    ORDER BY m.chat_id`);
  if (chat === undefined) return yield* new KinLevelRefused({ reason: "not_found" });
  return {
    cap: chat.level === null ? undefined : yield* decode("KinLevels.chatCap")(chat.level),
    ownerPlaced: chat.ownerPlaced === 1,
  };
});

/**
 * Lowers the lead's level, or one chat's cap, at once and without a grant (lead spec,
 * Permissions). The owner's RPC is the only caller.
 */
export const lower = Effect.fn("KinLevels.lower")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly chatId?: KinChatId | undefined;
  readonly level: KinLevel;
}) {
  const sql = yield* SqlClient.SqlClient;
  const run = query("KinLevels.lower");
  return yield* inTransaction("KinLevels.lower")(
    Effect.gen(function* () {
      const lead = yield* activeLead(input);
      const now = yield* Clock.currentTimeMillis;
      if (input.chatId === undefined) {
        if (atLeast(input.level, lead.level))
          return yield* new KinLevelRefused({ reason: "invalid_level" });
        const updated = yield* run(sql`UPDATE kin_leads SET level = ${input.level},
            level_since = ${now}
          WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId} AND level = ${lead.level}
          RETURNING agent_id`);
        if (updated.length === 0) return yield* new KinLevelRefused({ reason: "conflict" });
        return { from: lead.level, to: input.level };
      }
      const chatId = input.chatId;
      const { cap, ownerPlaced } = yield* chatCap({ ...input, chatId });
      const base = chatBase(lead.level, ownerPlaced);
      const current = cap === undefined || atLeast(cap, base) ? base : cap;
      if (atLeast(input.level, current))
        return yield* new KinLevelRefused({ reason: "invalid_level" });
      const inserted = yield* run(sql`INSERT INTO kin_chat_levels
          (org_id, agent_id, chat_id, level, level_since)
        VALUES (${input.orgId}, ${input.agentId}, ${chatId}, ${input.level}, ${now})
        ON CONFLICT DO NOTHING RETURNING chat_id`);
      if (inserted.length === 0) {
        const updated = yield* run(sql`UPDATE kin_chat_levels SET level = ${input.level},
            level_since = ${now}
          WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId} AND chat_id = ${chatId}
            AND level = ${cap ?? null}
          RETURNING chat_id`);
        if (updated.length === 0) return yield* new KinLevelRefused({ reason: "conflict" });
      }
      return { from: current, to: input.level };
    }),
  );
});
