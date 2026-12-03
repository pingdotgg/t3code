import {
  AuthStandardClientScopes,
  AuthKinChatScope,
  type AuthSessionId,
  KinChatError,
  TrimmedNonEmptyString,
  KinAgentId,
  KinPersonId,
  ThreadId,
  type KinOrgId,
  type KinWakeupId,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import type { McpThreadCaller, McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { newCompanyProfileJson } from "../work/companyProfile.ts";
import * as KinChatRepository from "./KinChatRepository.ts";
import { KIN_NUDGE_MESSAGE_PREFIX } from "./wakeupRuns.ts";

export class KinIdentityConfig extends Context.Service<
  KinIdentityConfig,
  {
    readonly orgName: typeof TrimmedNonEmptyString.Type;
    readonly ownerHandle: typeof TrimmedNonEmptyString.Type;
    readonly ownerDisplayName: typeof TrimmedNonEmptyString.Type;
  }
>()("t3/kin/chat/KinIdentity/KinIdentityConfig") {
  static readonly layer = Layer.effect(
    KinIdentityConfig,
    Config.all({
      orgName: Config.schema(TrimmedNonEmptyString, "KIN_ORG_NAME").pipe(
        Config.withDefault("Avalon Flow"),
      ),
      ownerHandle: Config.schema(TrimmedNonEmptyString, "KIN_OWNER_HANDLE").pipe(
        Config.withDefault("owner"),
      ),
      ownerDisplayName: Config.schema(TrimmedNonEmptyString, "KIN_OWNER_DISPLAY_NAME").pipe(
        Config.withDefault("Owner"),
      ),
    }),
  );
}

/** Whether a company created now starts with its country not chosen. The running server's does. */
export const KinNewCompanyCountryUnset = Context.Reference<boolean>(
  "t3/kin/chat/KinIdentity/KinNewCompanyCountryUnset",
  { defaultValue: () => false },
);

type IdentityError = KinChatRepository.RepositoryError;

/**
 * Lead-thread message ids only Kin's server sends, always as `system`/`server`. A wake-up owns
 * its root run and adopts the later runs its runner or reply bridge started: a steer that
 * landed after the turn ended, and the rescue or nudge (see `hasRunningWakeup`).
 */
export const wakeupMessageId = (wakeupId: KinWakeupId) => `kin-wakeup-msg:${wakeupId}`;
export const steerMessagePrefix = (wakeupId: KinWakeupId) => `kin-steer-msg:${wakeupId}:`;
export const steerMessageId = (wakeupId: KinWakeupId, n: number) =>
  `${steerMessagePrefix(wakeupId)}${n}`;
export const rescueMessageId = (wakeupId: KinWakeupId) => `kin-rescue-msg:${wakeupId}`;
export const nudgeMessageId = (wakeupId: KinWakeupId) => `${KIN_NUDGE_MESSAGE_PREFIX}${wakeupId}`;
export const isSteerMessage = (wakeupId: KinWakeupId, messageId: string) =>
  messageId.startsWith(steerMessagePrefix(wakeupId));
export const isAdoptedRunMessage = (wakeupId: KinWakeupId, messageId: string) =>
  messageId === rescueMessageId(wakeupId) ||
  messageId === nudgeMessageId(wakeupId) ||
  isSteerMessage(wakeupId, messageId);
// A host holds one company: bootstrap makes org `kin-default` and refuses any other. `orgId`
// stays on every identity and row as a seam; new code needs no per-org loops or maps.
export type PersonIdentity = {
  readonly _tag: "person";
  readonly orgId: KinOrgId;
  readonly personId: KinPersonId;
};
export type AgentIdentity = {
  // Absent on the reply bridge's identity, whose authority is `wakeupId`'s running row instead.
  readonly caller?: McpThreadCaller;
  readonly wakeupId?: KinWakeupId;
  /** Kin itself posts for the agent outside a turn, as when a failed send's mail comes back. */
  readonly hostPosted?: true;
  readonly _tag: "agent";
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly ownerPersonId: KinPersonId;
  readonly threadId: ThreadId;
};
type AgentThreadInput = {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly threadId: ThreadId;
  /** The chat a shared turn's thread answers in; none for the owner's thread. */
  readonly chatId?: string;
};

// Build once and share between WS handlers and the /kin/mcp toolkit; the visibility set is instance-local.
export class KinIdentity extends Context.Service<
  KinIdentity,
  {
    /** The org owner bootstrapped at startup; the only person allowed owner-only actions. */
    readonly owner: PersonIdentity;
    /** The owner, for a session with the standard scopes that a pairing credential was exchanged for. */
    readonly resolve: (
      session: AuthenticatedSession,
    ) => Effect.Effect<ReadonlyArray<PersonIdentity>>;
    readonly resolveAgent: (
      scope: McpInvocationScope,
    ) => Effect.Effect<AgentIdentity, IdentityError>;
    /** Only the MCP roster lease can use an idle thread, never a tool caller. */
    readonly admitUpkeep: (scope: McpInvocationScope) => Effect.Effect<void, IdentityError>;
    /**
     * The server's own identity for a running wake-up's lead, read from stored rows only: the
     * running `kin_wakeups` row, its active agent thread and an unretired agent.
     */
    readonly agentForWakeup: (input: {
      readonly orgId: KinOrgId;
      readonly wakeupId: KinWakeupId;
    }) => Effect.Effect<Option.Option<AgentIdentity>, IdentityError>;
    readonly registerAgentThread: (input: AgentThreadInput) => Effect.Effect<void, IdentityError>;
    readonly endAgentThread: (input: {
      readonly orgId: KinOrgId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<boolean, IdentityError>;
    readonly isAgentThread: (threadId: ThreadId) => boolean;
    /** Whether the thread is an active agent thread whose agent is a lead. */
    readonly isLeadThread: (threadId: ThreadId) => boolean;
  }
>()("t3/kin/chat/KinIdentity") {
  static readonly layer = Layer.effect(
    KinIdentity,
    Effect.gen(function* () {
      const repository = yield* KinChatRepository.KinChatRepository;
      const config = yield* KinIdentityConfig;
      const sql = yield* SqlClient.SqlClient;
      const owner = yield* repository.bootstrapIdentity({
        ...config,
        createdAt: DateTime.formatIso(yield* DateTime.now),
        ...((yield* KinNewCompanyCountryUnset)
          ? { companyProfileJson: yield* newCompanyProfileJson.pipe(Effect.orDie) }
          : {}),
      });
      const rows = yield* repository.listActiveAgentThreads();
      const active = new Set(rows.map((row) => row.threadId));
      const leads = new Set(rows.filter((row) => row.role === "lead").map((row) => row.threadId));
      const lock = yield* Semaphore.make(1);
      // A session stays paired for its whole life, so a hit never needs reading again.
      const paired = new Set<AuthSessionId>();
      const isPaired = (sessionId: AuthSessionId) =>
        paired.has(sessionId)
          ? Effect.succeed(true)
          : sql`SELECT 1 FROM kin_auth_paired_sessions WHERE session_id = ${sessionId}`.pipe(
              Effect.map((rows) => rows.length > 0),
              Effect.tap((found) =>
                Effect.sync(() => {
                  if (found) paired.add(sessionId);
                }),
              ),
              Effect.catch((cause) =>
                Effect.logWarning(
                  "Kin couldn't read paired sessions; treating the session as no person.",
                  toPersistenceSqlError("KinIdentity.isPaired")(cause),
                ).pipe(Effect.as(false)),
              ),
            );
      const activeAgent = Effect.fn("KinIdentity.activeAgent")(function* (
        scope: McpInvocationScope,
      ) {
        const caller = scope.thread;
        if (caller === undefined || caller.subagent === true)
          return yield* new KinChatError({
            reason: "not_allowed",
            message: "Avalon Flow agent identity required.",
          });
        const row = yield* repository.findAgentThread(caller.threadId);
        if (Option.isNone(row) || row.value.endedAt !== null)
          return yield* new KinChatError({
            reason: "not_allowed",
            message: "Avalon Flow agent thread is not active.",
          });
        const agent = yield* repository.getAgent(row.value);
        if (Option.isNone(agent) || agent.value.retiredAt !== null)
          return yield* new KinChatError({
            reason: "not_allowed",
            message: "Avalon Flow agent identity required.",
          });
        return { caller, thread: row.value, agent: agent.value };
      });
      return KinIdentity.of({
        owner: { _tag: "person", orgId: owner.orgId, personId: owner.personId },
        resolve: Effect.fn("KinIdentity.resolve")(function* (session) {
          // Read on every call: a connection opened before a sign-out (here, from Sharing &
          // access, or from the CLI in another process) acts as no one once its session ends.
          const signedOut = sql`SELECT 1 FROM auth_sessions
            WHERE session_id = ${session.sessionId} AND revoked_at IS NOT NULL`;
          if (session.scopes.includes(AuthKinChatScope)) {
            const bindings = yield* sql<{
              person_id: string;
            }>`SELECT b.person_id FROM kin_session_bindings b
              JOIN kin_people p ON p.org_id = b.org_id AND p.person_id = b.person_id
              WHERE b.org_id = ${owner.orgId} AND b.session_id = ${session.sessionId}
              AND b.revoked_at IS NULL AND p.removed_at IS NULL AND NOT EXISTS (${signedOut})
              ORDER BY b.person_id`.pipe(
              Effect.catch((cause) =>
                Effect.logWarning(
                  "Kin could not read member bindings; treating the session as no person.",
                  toPersistenceSqlError("KinIdentity.resolve")(cause),
                ).pipe(Effect.as([])),
              ),
            );
            if (bindings.length > 0)
              return bindings.map((b) => ({
                _tag: "person" as const,
                orgId: owner.orgId,
                personId: KinPersonId.make(b.person_id),
              }));
            return [];
          }
          if (!AuthStandardClientScopes.every((scope) => session.scopes.includes(scope))) return [];
          if (!(yield* isPaired(session.sessionId))) return [];
          const ended = yield* signedOut.pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.catch((cause) =>
              Effect.logWarning(
                "Kin couldn't read the session; treating it as no person.",
                toPersistenceSqlError("KinIdentity.live")(cause),
              ).pipe(Effect.as(true)),
            ),
          );
          if (ended) return [];
          return [{ _tag: "person", orgId: owner.orgId, personId: owner.personId }];
        }),
        resolveAgent: Effect.fn("KinIdentity.resolveAgent")(function* (scope) {
          const { caller, thread, agent } = yield* activeAgent(scope);
          if (!(yield* repository.hasRunningWakeup({ ...thread, caller })))
            return yield* new KinChatError({
              reason: "not_allowed",
              message: "Avalon Flow wake-up is not running.",
            });
          return {
            _tag: "agent",
            caller,
            orgId: thread.orgId,
            agentId: agent.agentId,
            ownerPersonId: agent.ownerPersonId,
            threadId: caller.threadId,
          };
        }),
        admitUpkeep: Effect.fn("KinIdentity.admitUpkeep")(function* (scope) {
          const { agent } = yield* activeAgent(scope);
          if (agent.pausedAt !== null)
            return yield* new KinChatError({
              reason: "not_allowed",
              message: "Avalon Flow agent is paused.",
            });
        }),
        agentForWakeup: Effect.fn("KinIdentity.agentForWakeup")(
          function* (input) {
            const rows = yield* sql<{
              agentId: string;
              threadId: string;
              ownerPersonId: string;
            }>`SELECT w.agent_id AS "agentId", w.thread_id AS "threadId", a.owner_person_id AS "ownerPersonId"
              FROM kin_wakeups w
              JOIN kin_agent_threads t ON t.org_id = w.org_id AND t.agent_id = w.agent_id
                AND t.thread_id = w.thread_id AND t.ended_at IS NULL
              JOIN kin_agents a ON a.org_id = w.org_id AND a.agent_id = w.agent_id AND a.retired_at IS NULL
              WHERE w.org_id = ${input.orgId} AND w.wakeup_id = ${input.wakeupId} AND w.status = 'running'
              ORDER BY w.wakeup_id LIMIT 1`;
            const row = rows[0];
            return row === undefined
              ? Option.none()
              : Option.some<AgentIdentity>({
                  _tag: "agent",
                  orgId: input.orgId,
                  agentId: KinAgentId.make(row.agentId),
                  ownerPersonId: KinPersonId.make(row.ownerPersonId),
                  threadId: ThreadId.make(row.threadId),
                  wakeupId: input.wakeupId,
                });
          },
          Effect.mapError(toPersistenceSqlError("KinIdentity.agentForWakeup")),
        ),
        registerAgentThread: Effect.fn("KinIdentity.registerAgentThread")(
          function* (input) {
            const row = yield* repository.registerAgentThread({
              ...input,
              startedAt: DateTime.formatIso(yield* DateTime.now),
              endedAt: null,
            });
            const agent = yield* repository.getAgent(row);
            const lead = Option.exists(agent, (found) => found.role === "lead");
            yield* sql.afterCommit(
              Effect.sync(() => {
                active.add(row.threadId);
                if (lead) leads.add(row.threadId);
              }),
            );
          },
          Effect.uninterruptible,
          lock.withPermits(1),
        ),
        endAgentThread: Effect.fn("KinIdentity.endAgentThread")(
          function* (input) {
            const row = yield* repository.getAgentThread(input);
            if (Option.isNone(row))
              return yield* new KinChatError({
                reason: "not_found",
                message: "Avalon Flow record not found.",
              });
            const ended = yield* repository.endAgentThread({
              ...input,
              endedAt: DateTime.formatIso(yield* DateTime.now),
            });
            yield* sql.afterCommit(
              Effect.sync(() => {
                active.delete(input.threadId);
                leads.delete(input.threadId);
              }),
            );
            return ended;
          },
          Effect.uninterruptible,
          lock.withPermits(1),
        ),
        isAgentThread: (threadId) => active.has(threadId),
        isLeadThread: (threadId) => leads.has(threadId),
      });
    }),
  );
}
