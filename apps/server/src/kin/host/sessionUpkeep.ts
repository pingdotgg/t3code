// @effect-diagnostics-next-line nodeBuiltinImport:off -- the provider uses independent native UUIDs.
import * as NodeCrypto from "node:crypto";
import {
  query,
  type HookCallback,
  type Options,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { ClaudeAgentSdkQueryOptions } from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { KinDevClock } from "../DevClock.ts";
import {
  instructionPlacement,
  type InstructionPlacement,
} from "../lead/turn/providers/provider.ts";
import type { CachePart } from "./cacheParts.ts";
import { CACHE_LIFETIME_MS, KinCacheSessions, type LeadingBlock } from "./cacheSessions.ts";

const MINUTE = 60_000;
const EVERY_MS = 5 * MINUTE;
const PING_AT = 50 * MINUTE;
const LOOKBACK = 14 * 24 * 60 * MINUTE;
const UPKEEP_LINE = "Reply with one word: Ready.";

const PingUsage = Schema.Struct({
  read: Schema.Number,
  written: Schema.Number,
  input: Schema.Number,
  output: Schema.Number,
  cost: Schema.Number,
});
type PingUsage = typeof PingUsage.Type;
const UsageJson = Schema.fromJsonString(PingUsage);
const encodeUsage = Schema.encodeEffect(UsageJson);
const decodeUsage = Schema.decodeUnknownOption(UsageJson);

type Ping =
  | { readonly status: "completed" | "failed"; readonly usage: PingUsage | null }
  | { readonly status: "skipped" };

interface Candidate extends CachePart {
  readonly modelsJson: string;
  readonly lastRequestAt: number;
  readonly lastTurnAt: number;
}

interface Due extends Candidate {
  readonly idleMinutes: number;
  readonly share: number;
  readonly coldRead: number;
}

type SendPing = (due: Due, stillDue: Effect.Effect<boolean>) => Effect.Effect<Ping>;

const denyTool: HookCallback = async () => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
});

export const makePingRequest = (
  input: {
    readonly block: LeadingBlock;
    readonly options: ClaudeAgentSdkQueryOptions;
  },
  sessionId: string,
) => {
  const {
    resume: _resume,
    resumeSessionAt: _resumeAt,
    sessionId: _session,
    mcpServers: _servers,
    hooks: _hooks,
    abortController: _abort,
    stderr: _stderr,
    spawnClaudeCodeProcess: _spawn,
    ...options
  } = input.options;
  return {
    message: {
      type: "user",
      message: {
        role: "user",
        content: [input.block, { type: "text", text: UPKEEP_LINE }],
      },
      parent_tool_use_id: null,
      session_id: sessionId,
    } satisfies SDKUserMessage,
    options: {
      ...options,
      sessionId,
      persistSession: false,
      forkSession: false,
      promptSuggestions: false,
      supportedDialogKinds: [],
      canUseTool: async () => ({ behavior: "deny", message: "" }),
      onElicitation: async () => ({ action: "cancel" }),
      onUserDialog: async () => ({ behavior: "cancelled" }),
      hooks: { PreToolUse: [{ onFailure: "block", hooks: [denyTool] }] },
    } satisfies Options,
  };
};

const costUnits = (usage: Omit<PingUsage, "cost">) =>
  usage.read * 0.1 + usage.written * 2 + usage.input + usage.output * 5;

const estimate = Effect.fn("KinSessionUpkeep.estimate")(function* (part: Candidate, now: number) {
  const sql = yield* SqlClient.SqlClient;
  // Pings extend cache lifetime but are not demand; they must not reset the observed idle gap.
  const idle = now - part.lastTurnAt;
  const cutoff = now - LOOKBACK;
  const [gaps] = yield* sql<{
    samples: number;
    atRisk: number;
    ended: number;
    warmRead: number | null;
    warmCost: number | null;
    coldRead: number | null;
    coldWrite: number | null;
  }>`
    WITH requests AS (
      SELECT cache_request_started_at AS started, cache_measurement AS usage,
        MAX(last_request_at) OVER (
          ORDER BY cache_request_started_at, wakeup_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ) AS preceding
      FROM kin_wakeups WHERE cache_part = ${part.fingerprint} AND kind = 'turn'
        AND cache_request_started_at BETWEEN ${cutoff} AND ${now}
        AND last_request_at IS NOT NULL
    ), gaps AS (
      SELECT started - preceding AS gap,
        json_extract(usage, '$.read') AS read, json_extract(usage, '$.written') AS written,
        COALESCE(json_extract(usage, '$.input'), 0) AS input
      FROM requests WHERE preceding IS NOT NULL AND started > preceding
    )
    SELECT COUNT(*) AS samples, COUNT(CASE WHEN gap >= ${idle} THEN 1 END) AS "atRisk",
      COUNT(CASE WHEN gap BETWEEN ${idle} AND ${idle + PING_AT} THEN 1 END) AS ended,
      MIN(CASE WHEN gap < ${CACHE_LIFETIME_MS} THEN read END) AS "warmRead",
      MIN(CASE WHEN gap < ${CACHE_LIFETIME_MS} THEN read * 0.1 + written * 2 + input END) AS "warmCost",
      MAX(CASE WHEN gap >= ${CACHE_LIFETIME_MS} THEN read END) AS "coldRead",
      MIN(CASE WHEN gap >= ${CACHE_LIFETIME_MS} THEN written END) AS "coldWrite"
    FROM gaps`;
  if (
    gaps === undefined ||
    gaps.samples < 20 ||
    gaps.atRisk === 0 ||
    gaps.warmRead === null ||
    gaps.warmCost === null ||
    gaps.coldRead === null ||
    gaps.coldWrite === null
  )
    return undefined;
  const rewrite = Math.min(gaps.warmRead - gaps.coldRead, gaps.coldWrite) * 2;
  if (rewrite <= 0) return undefined;
  const [measured] = yield* sql<{ tokens: string }>`SELECT tokens_json AS tokens
    FROM kin_wakeups WHERE cache_part = ${part.fingerprint} AND kind = 'upkeep'
      AND status = 'completed' AND started_at >= ${cutoff}
    ORDER BY cache_request_started_at DESC LIMIT 1`;
  // A warm ordinary opening bounds the ping's shorter input until the ping has its own measurement.
  // A ping that missed and rewrote the block prices the next one, so a prefix that never matches stops.
  const sample = Option.getOrUndefined(decodeUsage(measured?.tokens));
  const ping = sample === undefined ? gaps.warmCost + 5 : costUnits(sample);
  const share = gaps.ended / gaps.atRisk;
  return share >= ping / rewrite ? { share, coldRead: gaps.coldRead } : undefined;
});

export const check = Effect.fn("KinSessionUpkeep.check")(function* (input: {
  readonly enabled: boolean;
  readonly placement: InstructionPlacement;
  readonly current: (part: Candidate) => string | undefined;
  readonly ping: SendPing;
  readonly wallMillis?: Effect.Effect<number>;
}) {
  if (!input.enabled || input.placement === "system") return;
  const sql = yield* SqlClient.SqlClient;
  const time = input.wallMillis ?? Clock.currentTimeMillis;
  const now = yield* time;
  const parts = yield* sql<Candidate>`
    SELECT p.fingerprint, p.seat, p.model, p.org_id AS "orgId", p.agent_id AS "agentId",
      p.last_request_at AS "lastRequestAt", p.last_turn_at AS "lastTurnAt", l.models_json AS "modelsJson"
    FROM kin_cache_parts p JOIN kin_leads l USING (org_id, agent_id)
    WHERE p.last_request_at > ${now - CACHE_LIFETIME_MS} AND p.last_request_at <= ${now - PING_AT}
    ORDER BY p.last_request_at, p.fingerprint`;
  for (const part of parts) {
    if (input.current(part) !== part.fingerprint) continue;
    const stillDue = Effect.gen(function* () {
      const currentTime = yield* time;
      if (currentTime - part.lastRequestAt >= CACHE_LIFETIME_MS) return false;
      const [active] = yield* sql`SELECT 1 FROM kin_cache_parts p
        JOIN kin_agents a USING (org_id, agent_id)
        JOIN kin_leads l USING (org_id, agent_id)
        LEFT JOIN kin_org_state s USING (org_id)
        WHERE p.fingerprint = ${part.fingerprint} AND p.last_request_at = ${part.lastRequestAt}
          AND l.models_json = ${part.modelsJson}
          AND COALESCE(s.paused, 0) = 0 AND a.retired_at IS NULL AND a.paused_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM kin_wakeups w WHERE w.org_id = p.org_id AND w.status = 'running')`;
      return active !== undefined && input.current(part) === part.fingerprint;
    });
    if (!(yield* stillDue)) continue;
    const result = yield* estimate(part, now);
    if (result === undefined) continue;
    const idleMinutes = (now - part.lastRequestAt) / MINUTE;
    const startedAt = yield* time;
    const sent = yield* input.ping(
      { ...part, ...result, idleMinutes },
      stillDue.pipe(Effect.orElseSucceed(() => false)),
    );
    const { fingerprint } = part;
    if (sent.status === "skipped") {
      yield* Effect.logInfo("kin.session.upkeep", {
        action: "skipped",
        fingerprint,
        idleMinutes,
        share: result.share,
      });
      continue;
    }
    const endedAt = yield* time;
    const requested = sent.status === "completed" && sent.usage !== null;
    const warmed = requested && (sent.usage?.read ?? 0) > result.coldRead;
    const wakeupId = `kin-upkeep:${NodeCrypto.randomUUID()}`;
    const tokens = sent.usage === null ? null : yield* encodeUsage(sent.usage);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at,
        status, event_ids, kind, tokens_json, last_request_at, cache_part, cache_request_started_at)
        VALUES (${wakeupId}, ${part.orgId}, ${part.agentId}, ${part.model}, ${startedAt}, ${endedAt},
          ${sent.status}, '[]', 'upkeep', ${tokens},
          ${requested ? endedAt : null}, ${fingerprint}, ${startedAt})`;
        if (requested)
          yield* sql`UPDATE kin_cache_parts SET last_request_at = MAX(last_request_at, ${endedAt})
        WHERE fingerprint = ${fingerprint}`;
      }),
    );
    yield* (sent.status === "failed" ? Effect.logWarning : Effect.logInfo)("kin.session.upkeep", {
      action: sent.status === "failed" ? "failed" : warmed ? "ping" : "miss",
      fingerprint,
      idleMinutes,
      share: result.share,
      tokensRead: sent.usage?.read ?? null,
      tokensWritten: sent.usage?.written ?? null,
      cost: sent.usage?.cost ?? null,
    });
  }
});

const safeOptions = (options: ClaudeAgentSdkQueryOptions) =>
  options.settingSources?.length === 0 &&
  options.strictMcpConfig === true &&
  typeof options.settings === "object" &&
  options.settings.hooks === undefined &&
  options.settings.enabledPlugins === undefined &&
  options.managedSettings === undefined &&
  (options.plugins?.length ?? 0) === 0 &&
  options.agent === undefined &&
  options.agents === undefined &&
  Object.keys(options.extraArgs ?? {}).every((name) => name === "thinking-display");

const send = Effect.fn("KinSessionUpkeep.send")(function* (
  cache: KinCacheSessions["Service"],
  session: NonNullable<ReturnType<KinCacheSessions["Service"]["current"]>>,
  stillDue: Effect.Effect<boolean>,
) {
  const source = session.options.mcpServers?.["t3-code"];
  if (
    session.block.cache_control.ttl !== "1h" ||
    !safeOptions(session.options) ||
    source?.type !== "http" ||
    !URL.canParse(source.url)
  )
    return { status: "skipped" } as const;
  const url = new URL(source.url);
  if (url.pathname !== "/kin/mcp" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    return { status: "skipped" } as const;
  const lease = yield* cache.lease(session);
  const request = makePingRequest(session, NodeCrypto.randomUUID());
  const answer = Promise.withResolvers<SDKUserMessage | undefined>();
  async function* prompt() {
    const message = await answer.promise;
    if (message !== undefined) yield message;
  }
  const runtime = yield* Effect.acquireRelease(
    Effect.try({
      try: () => query({ prompt: prompt(), options: request.options }),
      catch: () => "query",
    }),
    (runtime) =>
      Effect.sync(() => {
        answer.resolve(undefined);
        runtime.close();
      }),
  );
  const setup = yield* Effect.tryPromise({
    try: async () => {
      await runtime.initializationResult();
      const registration = await runtime.setMcpServers({
        "t3-code": { ...source, headers: { Authorization: `Bearer ${lease.token}` } },
      });
      return Object.keys(registration.errors).length === 0;
    },
    catch: () => "setup",
  }).pipe(Effect.timeoutOption("90 seconds"));
  if (Option.getOrUndefined(setup) !== true) return { status: "failed", usage: null } as const;
  const rosterMatches = yield* Deferred.await(lease.ready).pipe(Effect.timeoutOption("5 seconds"));
  if (Option.getOrUndefined(rosterMatches) !== true || !(yield* stillDue))
    return { status: "skipped" } as const;
  answer.resolve(request.message);
  return yield* Effect.tryPromise({
    try: async () => {
      for await (const message of runtime) {
        if (message.type !== "result") continue;
        const usage = {
          read: message.usage.cache_read_input_tokens ?? 0,
          written: message.usage.cache_creation_input_tokens ?? 0,
          input: message.usage.input_tokens,
          output: message.usage.output_tokens,
          cost: message.total_cost_usd,
        };
        return {
          status: message.subtype === "success" && !message.is_error ? "completed" : "failed",
          usage,
        } as const;
      }
      return { status: "failed", usage: null } as const;
    },
    catch: () => "result",
  }).pipe(Effect.timeout("90 seconds"));
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const cache = Option.getOrUndefined(yield* Effect.serviceOption(KinCacheSessions));
    if (cache === undefined) return;
    const server = yield* ServerSettingsService;
    const clock = Option.getOrUndefined(yield* Effect.serviceOption(KinDevClock));
    let nextAt = 0;
    yield* (yield* Scheduler.Scheduler).register(
      "kin-session-upkeep",
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (now < nextAt) return;
        nextAt = now + EVERY_MS;
        cache.prune(yield* clock?.wallMillis ?? Clock.currentTimeMillis);
        const settings = yield* server.getSettings;
        const current = (part: Candidate) => cache.current(part, part.modelsJson, settings);
        yield* check({
          enabled: settings.kinSessionUpkeep,
          placement: instructionPlacement("claudeAgent"),
          current: (part) => current(part)?.part.fingerprint,
          ...(clock === undefined ? {} : { wallMillis: clock.wallMillis }),
          ping: Effect.fn("KinSessionUpkeep.ping")(function* (part, stillDue) {
            const session = current(part);
            if (session === undefined) return { status: "skipped" } as const;
            const result = yield* send(
              cache,
              session,
              Effect.gen(function* () {
                const latest = yield* server.getSettings.pipe(Effect.option);
                return (
                  Option.exists(
                    latest,
                    (value) =>
                      value.kinSessionUpkeep &&
                      cache.current(part, part.modelsJson, value)?.part.fingerprint ===
                        part.fingerprint,
                  ) && (yield* stillDue)
                );
              }),
            ).pipe(
              Effect.scoped,
              Effect.orElseSucceed(() => ({ status: "failed", usage: null }) as const),
            );
            if (result.status === "completed" && result.usage !== null)
              cache.keep(session, yield* clock?.wallMillis ?? Clock.currentTimeMillis);
            return result;
          }),
        });
      }).pipe(Effect.catch(() => Effect.logWarning("Kin session upkeep check failed"))),
    );
  }),
);
