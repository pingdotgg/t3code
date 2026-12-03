import {
  type KinAgentId,
  KinChatError,
  KinChatId,
  KinLevel,
  type KinLevelsGetInput,
  type KinLevelsSetInput,
  type KinLevelsView,
  type KinOrgId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { ownerLevelSql } from "../people/KinAccess.ts";
import type { PersonIdentity } from "../chat/KinIdentity.ts";
import * as KinLevels from "../lead/KinLevels.ts";

type Lead = { readonly orgId: KinOrgId; readonly agentId: KinAgentId };

export class KinLevelControl extends Context.Service<
  KinLevelControl,
  {
    readonly view: (
      people: ReadonlyArray<PersonIdentity>,
      input: KinLevelsGetInput,
    ) => Effect.Effect<KinLevelsView, KinChatError>;
    readonly lower: (
      people: ReadonlyArray<PersonIdentity>,
      input: KinLevelsSetInput,
    ) => Effect.Effect<KinLevelsView, KinChatError>;
  }
>()("t3/kin/levels/LevelControl/KinLevelControl") {}

const decodeLevel = Schema.decodeUnknownEffect(KinLevel);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const refused = (reason: KinChatError["reason"], message: string) =>
  new KinChatError({ reason, message });
const notAllowed = refused("not_allowed", "Only the agent's owner can change what it may do.");
const notFound = refused("not_found", "Avalon Flow record not found.");
const unavailable = refused("unavailable", "Avalon Flow is unavailable.");
const LEVEL_REFUSALS: Record<KinLevels.KinLevelRefused["reason"], KinChatError> = {
  not_a_lead: notFound,
  not_found: notFound,
  conflict: refused("invalid_state", "The agent's permission changed meanwhile; try again."),
  invalid_level: refused(
    "invalid_state",
    "Lower goes down; raise goes up, and a chat at most back to the agent's own.",
  ),
};

const isKinChatError = Schema.is(KinChatError);
const isLevelRefused = Schema.is(KinLevels.KinLevelRefused);
const toChatError = (error: unknown) =>
  isKinChatError(error)
    ? Effect.fail(error)
    : isLevelRefused(error)
      ? Effect.fail(LEVEL_REFUSALS[error.reason])
      : Effect.logWarning("Kin levels failed", error).pipe(
          Effect.andThen(Effect.fail(unavailable)),
        );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const withSql = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, SqlClient.SqlClient, sql);
  const run = <A>(operation: string, effect: Effect.Effect<A, SqlError.SqlError>) =>
    effect.pipe(Effect.mapError(toPersistenceSqlError(operation)));

  /** The caller is the lead's own owner, read from stored rows in the caller's org. */
  const asOwner = Effect.fn("KinLevelControl.asOwner")(function* (
    people: ReadonlyArray<PersonIdentity>,
    lead: Lead,
  ) {
    const person = people.find((candidate) => candidate.orgId === lead.orgId);
    if (person === undefined) return yield* notFound;
    const rows = yield* run(
      "KinLevelControl.asOwner",
      sql`SELECT 1 FROM kin_leads l
        JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id
        JOIN kin_people p ON p.org_id = a.org_id AND p.person_id = a.owner_person_id
        JOIN kin_people p2 ON p2.org_id = l.org_id AND p2.person_id = ${person.personId}
        WHERE l.org_id = ${lead.orgId} AND l.agent_id = ${lead.agentId}
          AND a.role = 'lead' AND a.retired_at IS NULL
          AND (a.owner_person_id = ${person.personId}
            OR ${sql.literal(ownerLevelSql("l.org_id", "p2.person_id"))})
        ORDER BY l.agent_id`,
    );
    if (rows.length === 0) return yield* notAllowed;
  });

  const leadRow = Effect.fn("KinLevelControl.leadRow")(function* (lead: Lead) {
    const [row] = yield* run(
      "KinLevelControl.leadRow",
      sql<{ level: string; since: number; ownerChatId: string }>`
        SELECT level, level_since AS since, owner_chat_id AS "ownerChatId" FROM kin_leads
        WHERE org_id = ${lead.orgId} AND agent_id = ${lead.agentId} ORDER BY agent_id`,
    );
    if (row === undefined) return yield* notFound;
    return row;
  });

  const view = Effect.fn("KinLevelControl.view")(function* (lead: Lead) {
    const row = yield* leadRow(lead);
    const level = yield* decodeLevel(row.level);
    const chats = yield* run(
      "KinLevelControl.chatLevels",
      sql<{ chatId: string; level: string; since: number }>`
        SELECT chat_id AS "chatId", level, level_since AS since FROM kin_chat_levels
        WHERE org_id = ${lead.orgId} AND agent_id = ${lead.agentId}
        ORDER BY chat_id`,
    );
    // The owner's DM works at L2 without a row of its own; show it when that is above the lead.
    const dmChatId = KinChatId.make(row.ownerChatId);
    const dmLevel = chats.some((chat) => chat.chatId === row.ownerChatId)
      ? undefined
      : yield* withSql(KinLevels.effectiveLevel({ ...lead, chatId: dmChatId })).pipe(
          Effect.catchTags({ KinLevelRefused: () => Effect.undefined }),
        );
    return {
      orgId: lead.orgId,
      agentId: lead.agentId,
      level,
      levelSince: iso(row.since),
      chats: [
        ...(yield* Effect.forEach(chats, (chat) =>
          decodeLevel(chat.level).pipe(
            Effect.map((chatLevel) => ({
              chatId: KinChatId.make(chat.chatId),
              level: chatLevel,
              levelSince: iso(chat.since),
            })),
          ),
        )),
        ...(dmLevel === undefined || dmLevel === level
          ? []
          : [{ chatId: dmChatId, level: dmLevel, levelSince: iso(row.since) }]),
      ],
      pendingRaises: [],
    } satisfies KinLevelsView;
  });

  return KinLevelControl.of({
    view: Effect.fn("KinLevelControl.get")(function* (people, input) {
      yield* asOwner(people, input);
      return yield* view(input);
    }, Effect.catch(toChatError)),

    lower: Effect.fn("KinLevelControl.lower")(function* (people, input) {
      yield* asOwner(people, input);
      yield* withSql(KinLevels.lower(input));
      return yield* view(input);
    }, Effect.catch(toChatError)),
  });
});

export const layer = Layer.effect(KinLevelControl, make);
