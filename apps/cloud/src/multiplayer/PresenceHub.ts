import {
  CabriCodeNotFoundError,
  type CabriCodeOrgId,
  type CabriCodePresenceInput,
  type CabriCodePresenceList,
  type CabriCodePresenceParticipant,
  type CabriCodePresenceThread,
} from "@t3tools/contracts/cabricodeCloud";
import { and, eq, gt, inArray } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { isActiveUser } from "../auth/organizations.ts";
import * as CloudDb from "../db.ts";
import {
  findEnvironmentAccess,
  findOrgEnvironmentAccess,
} from "../environments/EnvironmentGrants.ts";
import * as IssueAccess from "../issues/IssueAccess.ts";
import { member, session, user } from "../persistence/auth-schema.ts";
import { displayNameOf } from "./displayName.ts";
import { type PresenceEntry, PresenceStore } from "./presenceStore.ts";

export interface Present {
  readonly userId: string;
  readonly sessionId: string;
}

type AccessError = CabriCodeNotFoundError | CloudDb.CloudDbError;

/** The most active of what someone has open stands for them. */
const ACTIVITY = { idle: 0, viewing: 1, typing: 2 } as const;

/**
 * Who has a conversation open right now. Kept in memory alone: a heartbeat reads the database, as
 * every request does, and never writes to it.
 */
export class PresenceHub extends Context.Service<
  PresenceHub,
  {
    /** The org a machine is linked in, for whoever may reach it. */
    readonly locate: (
      userId: string,
      environmentId: string,
    ) => Effect.Effect<{ readonly orgId: CabriCodeOrgId }, AccessError>;
    readonly heartbeat: (
      who: Present,
      orgId: CabriCodeOrgId,
      input: CabriCodePresenceInput,
    ) => Effect.Effect<CabriCodePresenceList, AccessError>;
    readonly list: (
      who: Present,
      orgId: CabriCodeOrgId,
      thread: CabriCodePresenceThread,
    ) => Effect.Effect<CabriCodePresenceList, AccessError>;
    /** Only ever removes the caller's own entry, so it also works for someone who just left. */
    readonly leave: (
      who: Present,
      orgId: CabriCodeOrgId,
      thread: CabriCodePresenceThread,
    ) => Effect.Effect<void>;
    readonly sweep: Effect.Effect<void>;
  }
>()("@cabricode/cloud/multiplayer/PresenceHub") {}

export const layer = Layer.effect(
  PresenceHub,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const access = yield* IssueAccess.IssueAccess;
    const store = new PresenceStore();
    const noEnvironment = () => new CabriCodeNotFoundError({ detail: "Environment not found." });

    const authorize = Effect.fnUntraced(function* (
      { userId }: Present,
      orgId: CabriCodeOrgId,
      { environmentId }: CabriCodePresenceThread,
    ) {
      yield* access
        .requireOrg({ userId, environment: null, viaApiKey: false }, orgId, "read")
        .pipe(IssueAccess.neverForbidden);
      const reached = yield* db.run("authorize-presence", (tx) =>
        findOrgEnvironmentAccess(tx, { userId, orgId, environmentId }),
      );
      if (reached === null) return yield* noEnvironment();
    });

    /**
     * Drops whoever signed out, was banned, or left the org since their last heartbeat. Checked on
     * every read instead of told by each of the many ways to lose access.
     */
    const present = Effect.fnUntraced(function* (
      orgId: CabriCodeOrgId,
      thread: CabriCodePresenceThread,
    ) {
      const entries = store.ofThread({ orgId, ...thread }, yield* Clock.currentTimeMillis);
      if (entries.length === 0) return { participants: [] };
      const people = yield* db.run("find-present-people", (tx) =>
        tx
          .select({ sessionId: session.id, name: user.name })
          .from(session)
          .innerJoin(user, eq(user.id, session.userId))
          .innerJoin(member, and(eq(member.userId, user.id), eq(member.organizationId, orgId)))
          .where(
            and(
              inArray(
                session.id,
                entries.map(({ sessionId }) => sessionId),
              ),
              gt(session.expiresAt, CloudDb.utcNow),
              isActiveUser,
            ),
          ),
      );
      const names = new Map(people.map(({ sessionId, name }) => [sessionId, name]));
      const byUser = new Map<string, PresenceEntry>();
      for (const entry of entries) {
        if (!names.has(entry.sessionId)) {
          store.remove(entry, entry.sessionId);
          continue;
        }
        const held = byUser.get(entry.userId);
        if (!held || ACTIVITY[entry.state] >= ACTIVITY[held.state]) byUser.set(entry.userId, entry);
      }
      const participants = [...byUser.values()].map((entry): CabriCodePresenceParticipant => ({
        userId: entry.userId,
        displayName: displayNameOf(names.get(entry.sessionId)!),
        state: entry.state,
        ...(entry.deviceLabel !== undefined && { deviceLabel: entry.deviceLabel }),
        updatedAt: DateTime.formatIso(DateTime.makeUnsafe(entry.updatedAt)),
      }));
      // In an order that heartbeats do not change, or faces would trade places on screen.
      return { participants: participants.sort((a, b) => (a.userId < b.userId ? -1 : 1)) };
    });

    return PresenceHub.of({
      locate: Effect.fn("PresenceHub.locate")(function* (userId, environmentId) {
        const reached = yield* db.run("locate-environment", (tx) =>
          findEnvironmentAccess(tx, userId, environmentId),
        );
        if (reached === null) return yield* noEnvironment();
        return { orgId: reached.link.orgId as CabriCodeOrgId };
      }),
      heartbeat: Effect.fn("PresenceHub.heartbeat")(function* (who, orgId, input) {
        yield* authorize(who, orgId, input);
        const { environmentId, threadId, state, deviceLabel } = input;
        const updatedAt = yield* Clock.currentTimeMillis;
        store.put({ ...who, orgId, environmentId, threadId, state, deviceLabel, updatedAt });
        return yield* present(orgId, { environmentId, threadId });
      }),
      list: Effect.fn("PresenceHub.list")(function* (who, orgId, thread) {
        yield* authorize(who, orgId, thread);
        return yield* present(orgId, thread);
      }),
      leave: Effect.fn("PresenceHub.leave")((who, orgId, thread) =>
        Effect.sync(() => store.remove({ orgId, ...thread }, who.sessionId)),
      ),
      sweep: Clock.currentTimeMillis.pipe(Effect.map((now) => store.sweep(now))),
    });
  }),
);
