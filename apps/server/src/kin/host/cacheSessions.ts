// @effect-diagnostics-next-line nodeBuiltinImport:off -- short synchronous hashes for the provider/MCP seam.
import * as NodeCrypto from "node:crypto";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  KinAgentId,
  KinOrgId,
  KinWakeupId,
  ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import type {
  ClaudeAgentSdkQueryOpenInput,
  ClaudeAgentSdkQueryOptions,
  ClaudeAgentSdkQuerySession,
} from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { KinServer } from "../KinServer.ts";
import { OWNER_FORK_THREAD_PREFIX } from "../lead/sessionAudience.ts";
import { instructionVersion } from "../lead/instructions.ts";
import { sdkCostOf, totalsOf, type SessionUsage } from "./sessionUsage.ts";
import { storedRoster } from "./sessionRoster.ts";
import { recordUse, type CachePart, type CacheUsage } from "./cacheParts.ts";

export const CACHE_LIFETIME_MS = 60 * 60_000;
const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const hashJson = (value: unknown) => hash(JSON.stringify(value));

export type LeadingBlock = NonNullable<ClaudeAgentSdkQueryOpenInput["leadingCacheBlock"]>;

interface ObservedList {
  readonly scope: McpThreadInvocationScope;
  readonly sha: string;
}

interface Observation {
  readonly startedAt: number;
  readonly usage: CacheUsage | undefined;
}

type SessionTotals = SessionUsage & { readonly sessionId: string };

interface Prepared {
  readonly options: ClaudeAgentSdkQueryOptions;
  readonly block: LeadingBlock | undefined;
  readonly seat: CachePart["seat"];
  readonly threadId: ThreadId;
  readonly authHash: string;
  readonly configHash: string;
  expiresAt: number;
  model: string;
  replayable: boolean;
  observed: Observation | undefined;
  offeredAt: number | undefined;
  fresh: boolean;
  totals?: SessionTotals;
}

interface Lease extends ObservedList {
  readonly token: string;
  sessionId: string | undefined;
  initializing: boolean;
  readonly ready: Deferred.Deferred<boolean>;
}

interface WarmSession extends ObservedList {
  readonly part: CachePart;
  readonly options: ClaudeAgentSdkQueryOptions;
  readonly block: LeadingBlock;
  readonly modelsJson: string;
  readonly configHash: string;
  readonly expiresAt: number;
  readonly totals?: SessionTotals;
}

const configHash = (settings: ServerSettings) => hash(JSON.stringify(settings.providerInstances));

const slot = ({ orgId, agentId, seat }: Pick<CachePart, "orgId" | "agentId" | "seat">) =>
  JSON.stringify([orgId, agentId, seat]);

const measure = (message: SDKMessage) => {
  if (
    message.type !== "stream_event" ||
    message.parent_tool_use_id !== null ||
    message.event?.type !== "message_start"
  )
    return undefined;
  const usage = message.event.message?.usage;
  if (usage == null) return undefined;
  return {
    read: usage?.cache_read_input_tokens ?? 0,
    written: usage?.cache_creation_input_tokens ?? 0,
    input: usage?.input_tokens ?? 0,
  };
};

const make = () => {
  const prepared = new Map<ThreadId, Prepared>();
  const lists = new Map<ThreadId, ObservedList & { authHash: string; expiresAt: number }>();
  const sessions = new Map<string, WarmSession>();
  // A copy's own launch, kept from its turn's record until its request counts on the parent part.
  const copies = new Map<
    ThreadId,
    Omit<WarmSession, "part" | "modelsJson" | "totals" | keyof ObservedList> & {
      /** A throwaway launched fresh wrote its own opening, under the tool list it listed. */
      readonly own: { readonly part: CachePart; readonly sha: string } | undefined;
    }
  >();
  const leases = new Map<string, Lease>();

  const prune = (now: number) => {
    const expire = <K>(map: Map<K, { expiresAt: number }>) => {
      for (const [key, value] of map) if (now >= value.expiresAt) map.delete(key);
    };
    expire(prepared);
    expire(lists);
    expire(sessions);
    expire(copies);
  };

  return {
    prune,
    observeQuery: Effect.fn("KinCacheSessions.observeQuery")(function* (
      input: Omit<
        Prepared,
        | "authHash"
        | "configHash"
        | "expiresAt"
        | "observed"
        | "offeredAt"
        | "fresh"
        | "model"
        | "replayable"
      >,
      settings: ServerSettings,
      query: ClaudeAgentSdkQuerySession,
    ) {
      const servers = Object.entries(input.options.mcpServers ?? {});
      const server = servers[0]?.[1];
      const auth = server?.type === "http" ? server.headers?.Authorization : undefined;
      if (
        servers.length !== 1 ||
        servers[0]?.[0] !== "t3-code" ||
        server?.type !== "http" ||
        auth === undefined
      )
        return query;
      const now = yield* Clock.currentTimeMillis;
      prune(now);
      const disposable = input.threadId.startsWith(OWNER_FORK_THREAD_PREFIX);
      const entry: Prepared = {
        ...input,
        options: { ...input.options, mcpServers: { "t3-code": { ...server, headers: {} } } },
        authHash: hash(auth),
        configHash: configHash(settings),
        model: input.options.model,
        replayable: !disposable,
        expiresAt: now + CACHE_LIFETIME_MS,
        observed: disposable ? prepared.get(input.threadId)?.observed : undefined,
        offeredAt: undefined,
        fresh: input.options.resume === undefined || disposable,
      };
      prepared.set(input.threadId, entry);
      const invalidate = Effect.sync(() => {
        entry.replayable = false;
        for (const [key, session] of sessions)
          if (session.scope.thread.threadId === entry.threadId) sessions.delete(key);
      });
      return {
        ...query,
        setModel: (model) =>
          (model === entry.model ? Effect.void : invalidate).pipe(
            Effect.andThen(query.setModel(model)),
            Effect.tap(() =>
              Effect.sync(() => {
                entry.model = model;
              }),
            ),
          ),
        // In-place flags cannot safely be reconstructed as the original launch options.
        applyFlagSettings: (flags) =>
          invalidate.pipe(Effect.andThen(query.applyFlagSettings(flags))),
        offer: (message, onQueued) =>
          Clock.currentTimeMillis.pipe(
            Effect.tap((at) =>
              Effect.sync(() => {
                if (disposable && entry.offeredAt !== undefined) return;
                entry.offeredAt = at;
                entry.expiresAt = at + CACHE_LIFETIME_MS;
                if (!disposable) entry.observed = undefined;
                prepared.set(input.threadId, entry);
              }),
            ),
            Effect.andThen(query.offer(message, onQueued)),
          ),
        messages: query.messages.pipe(
          Stream.tap((message) =>
            Effect.sync(() => {
              if (message.type === "result")
                entry.totals = {
                  sessionId: message.session_id,
                  counts: totalsOf(message),
                  cost: sdkCostOf(message.total_cost_usd),
                };
              if (entry.offeredAt === undefined || entry.observed !== undefined) return;
              const usage = measure(message);
              if (usage === undefined) return;
              entry.observed = {
                startedAt: entry.offeredAt,
                usage: entry.fresh ? usage : undefined,
              };
              entry.fresh = false;
            }),
          ),
        ),
      } satisfies ClaudeAgentSdkQuerySession;
    }),
    observeList: (scope: McpThreadInvocationScope, auth: string, sha: string) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          prune(now);
          lists.set(scope.thread.threadId, {
            scope,
            sha,
            authHash: hash(auth),
            expiresAt: now + CACHE_LIFETIME_MS,
          });
        }),
      ),
    recordTurn: Effect.fn("KinCacheSessions.recordTurn")(function* (row: {
      readonly orgId: KinOrgId;
      readonly agentId: KinAgentId;
      readonly wakeupId: KinWakeupId;
      readonly threadId: ThreadId;
      readonly lastRequestAt: number | null;
    }) {
      const entry = prepared.get(row.threadId);
      const partOf = (launch: Prepared, block: LeadingBlock, sha: string) =>
        ({
          orgId: row.orgId,
          agentId: row.agentId,
          seat: launch.seat,
          model: launch.model,
          fingerprint: hashJson([
            row.orgId,
            row.agentId,
            launch.seat,
            sha,
            instructionVersion,
            launch.model,
            "leadingBlock",
            block,
          ]),
        }) satisfies CachePart;
      if (row.threadId.startsWith(OWNER_FORK_THREAD_PREFIX)) {
        const roster = lists.get(row.threadId);
        // The copy opened with its parent's opening: its launch can stand in for the parent's.
        if (
          row.lastRequestAt !== null &&
          entry?.block !== undefined &&
          roster !== undefined &&
          roster.authHash === entry.authHash
        )
          copies.set(row.threadId, {
            own:
              entry.options.resume === undefined
                ? { part: partOf(entry, entry.block, roster.sha), sha: roster.sha }
                : undefined,
            options: entry.options,
            block: entry.block,
            configHash: entry.configHash,
            expiresAt: row.lastRequestAt + CACHE_LIFETIME_MS,
          });
        prepared.delete(row.threadId);
        lists.delete(row.threadId);
        return entry?.observed?.usage?.read;
      }
      const roster = lists.get(row.threadId);
      if (
        row.lastRequestAt === null ||
        entry?.block === undefined ||
        entry.observed === undefined ||
        roster?.authHash !== entry.authHash
      )
        return;
      const observation = entry.observed;
      entry.observed = undefined;
      roster.expiresAt = Math.max(roster.expiresAt, row.lastRequestAt + CACHE_LIFETIME_MS);
      const sql = yield* SqlClient.SqlClient;
      const [lead] = yield* sql<{ modelsJson: string }>`SELECT models_json AS "modelsJson"
        FROM kin_leads WHERE org_id = ${row.orgId} AND agent_id = ${row.agentId}`;
      if (lead === undefined) return;
      const part = partOf(entry, entry.block, roster.sha);
      yield* recordUse(part, {
        wakeupId: row.wakeupId,
        startedAt: observation.startedAt,
        lastRequestAt: row.lastRequestAt,
        ...(observation.usage === undefined ? {} : { freshUsage: observation.usage }),
      });
      if (!entry.replayable) return;
      sessions.set(slot(part), {
        part,
        scope: roster.scope,
        sha: roster.sha,
        options: entry.options,
        block: entry.block,
        modelsJson: lead.modelsJson,
        configHash: entry.configHash,
        ...(entry.totals === undefined ? {} : { totals: entry.totals }),
        expiresAt: row.lastRequestAt + CACHE_LIFETIME_MS,
      });
    }),
    roster: (threadId: ThreadId) => {
      const launch = prepared.get(threadId);
      const list = lists.get(threadId);
      const mcp = launch?.options.mcpServers?.["t3-code"];
      return list?.authHash === launch?.authHash && list !== undefined && mcp?.type === "http"
        ? storedRoster(list.scope, mcp.url, list.sha)
        : undefined;
    },
    current: (part: CachePart, modelsJson: string, settings: ServerSettings) => {
      const current = sessions.get(slot(part));
      return current?.modelsJson === modelsJson && current.configHash === configHash(settings)
        ? current
        : undefined;
    },
    keep: (session: WarmSession, at: number) => {
      const key = slot(session.part);
      if (sessions.get(key) === session)
        sessions.set(key, { ...session, expiresAt: at + CACHE_LIFETIME_MS });
    },
    /**
     * An answered copy read this part's opening, as the same wake on the parent would today. With
     * no template, its launch stands in under the parent's saved roster: the copy's thread ends
     * with its wake, so keep-warm could never lease it. A throwaway launched fresh wrote its own
     * opening instead: that part is kept warm, under the parent's scope and its own tool list.
     */
    recordCopy: Effect.fn("KinCacheSessions.recordCopy")(function* (
      part: CachePart,
      turn: {
        readonly wakeupId: KinWakeupId;
        readonly startedAt: number;
        readonly lastRequestAt: number;
      },
      copyThread: ThreadId,
      parent: ObservedList | undefined,
    ) {
      const launch = copies.get(copyThread);
      copies.delete(copyThread);
      const own = parent === undefined ? undefined : launch?.own;
      const read = own?.part ?? part;
      yield* recordUse(read, turn);
      const key = slot(read);
      const current = sessions.get(key);
      const expiresAt = turn.lastRequestAt + CACHE_LIFETIME_MS;
      if (current?.part.fingerprint === read.fingerprint) {
        sessions.set(key, { ...current, expiresAt: Math.max(current.expiresAt, expiresAt) });
        return;
      }
      if (launch === undefined || parent === undefined) return;
      const sql = yield* SqlClient.SqlClient;
      const [lead] = yield* sql<{ modelsJson: string }>`SELECT models_json AS "modelsJson"
        FROM kin_leads WHERE org_id = ${part.orgId} AND agent_id = ${part.agentId}`;
      if (lead !== undefined)
        sessions.set(key, {
          options: launch.options,
          block: launch.block,
          configHash: launch.configHash,
          scope: parent.scope,
          sha: own?.sha ?? parent.sha,
          part: read,
          modelsJson: lead.modelsJson,
          expiresAt,
        });
    }),
    lease: (session: ObservedList) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const token = NodeCrypto.randomBytes(32).toString("hex");
          const lease: Lease = {
            token,
            sessionId: undefined,
            initializing: false,
            scope: session.scope,
            sha: session.sha,
            ready: Deferred.makeUnsafe<boolean>(),
          };
          leases.set(token, lease);
          return lease;
        }),
        ({ token }) =>
          Effect.sync(() => {
            leases.delete(token);
          }),
      ),
    lookup: (token: string) => leases.get(token),
  };
};

export class KinCacheSessions extends Context.Service<KinCacheSessions, ReturnType<typeof make>>()(
  "t3/kin/host/cacheSessions/KinCacheSessions",
) {
  static readonly layer = Layer.sync(KinCacheSessions, make);
}

export const cacheSessionsOf = (kin: KinServer["Service"] | undefined) =>
  Option.getOrUndefined(
    Option.flatMap(kin?.services ?? Option.none(), (services) =>
      Context.getOption(services, KinCacheSessions),
    ),
  );

/**
 * A copy's request that went out opened with its parent chat's opening, as the same wake on the
 * parent would today: it counts on the parent's part and keeps that part's template warm as long.
 */
export const recordCopyRequest = Effect.fn("KinSessionUpkeep.recordCopyRequest")(function* (
  part: CachePart,
  turn: {
    readonly wakeupId: KinWakeupId;
    readonly startedAt: number;
    readonly lastRequestAt: number;
    /** The copy's first measured read; none means no frame came back, so it read nothing. */
    readonly read: number | undefined;
  },
  copyThread: ThreadId,
  parent: ObservedList | undefined,
) {
  if (turn.read === undefined) return;
  const service = Option.getOrUndefined(yield* Effect.serviceOption(KinCacheSessions));
  if (service === undefined) yield* recordUse(part, turn);
  else yield* service.recordCopy(part, turn, copyThread, parent);
});

export const recordTurn = Effect.fn("KinSessionUpkeep.recordTurn")(
  function* (
    row: { readonly orgId: KinOrgId; readonly agentId: KinAgentId; readonly wakeupId: KinWakeupId },
    threadId: ThreadId,
    lastRequestAt: number | null,
  ) {
    const service = Option.getOrUndefined(yield* Effect.serviceOption(KinCacheSessions));
    return yield* service?.recordTurn({ ...row, threadId, lastRequestAt }) ?? Effect.undefined;
  },
  Effect.catch(() =>
    Effect.logWarning("Kin could not record cache-part use").pipe(Effect.as(undefined)),
  ),
);
