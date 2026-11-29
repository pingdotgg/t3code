// @effect-diagnostics-next-line nodeBuiltinImport:off -- the provider uses independent native UUIDs.
import * as NodeCrypto from "node:crypto";
import { KinWakeupId, type ServerSettings } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

import * as Scheduler from "../../scheduling/Scheduler.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { KinBudget } from "../lead/KinBudget.ts";
import { KinDevClock } from "../DevClock.ts";
import { DAY_MS, MINUTE_MS } from "../durations.ts";
import { instructionPlacement } from "../lead/turn/providers/provider.ts";
import type { CachePart } from "./cacheParts.ts";
import { tick as compactIdleSessions } from "./sessionCompaction.ts";
import { PingUsage, send, type Ping } from "./sessionUpkeepQuery.ts";
import { CACHE_LIFETIME_MS, KinCacheSessions } from "./cacheSessions.ts";

const EVERY_MS = 5 * MINUTE_MS;
const PING_AT = 50 * MINUTE_MS;
const LOOKBACK = 14 * DAY_MS;
// At about 1/12 of a cold Opus turn per hit, three windows cover ordinary pauses for about $0.075.
const STARTUP_WINDOWS = 3;

const UsageJson = Schema.fromJsonString(PingUsage);
const encodeUsage = Schema.encodeEffect(UsageJson);
const decodeUsage = Schema.decodeUnknownOption(UsageJson);

interface Candidate extends CachePart {
  readonly modelsJson: string;
  readonly lastRequestAt: number;
  readonly lastTurnAt: number;
}

interface Due extends Candidate {
  readonly idleMinutes: number;
  readonly share: number | null;
  readonly coldRead: number;
}

type SendPing = (due: Due, stillDue: Effect.Effect<boolean>) => Effect.Effect<Ping>;

const costUnits = (usage: Omit<typeof PingUsage.Type, "cost">) =>
  usage.read * 0.1 + usage.written * 2 + usage.input + usage.output * 5;

const oneOpening = Effect.fn("KinSessionUpkeep.oneOpening")(function* (turns: Fragment) {
  const sql = yield* SqlClient.SqlClient;
  const [sample] = yield* sql<{ read: number; written: number; input: number }>`
    WITH turns AS (${turns})
    SELECT json_extract(usage, '$.read') AS read, json_extract(usage, '$.written') AS written,
      COALESCE(json_extract(usage, '$.input'), 0) AS input
    FROM turns WHERE usage IS NOT NULL ORDER BY started DESC, wakeup_id DESC LIMIT 1`;
  if (sample === undefined) return undefined;
  // One opening cannot separate the prefix from its tail; use its larger cache bucket as size.
  return {
    rewrite: Math.max(sample.read, sample.written) * 2,
    warmCost: (sample.read + sample.written) * 0.1 + sample.input,
    coldRead: sample.read <= sample.written ? sample.read : 0,
  };
});

const estimate = Effect.fn("KinSessionUpkeep.estimate")(function* (part: Candidate, now: number) {
  const sql = yield* SqlClient.SqlClient;
  // Pings extend cache lifetime but are not demand; they must not reset the observed idle gap.
  const idle = now - part.lastTurnAt;
  const cutoff = now - LOOKBACK;
  const turns = sql`
    SELECT w.cache_part AS fingerprint, w.wakeup_id, w.cache_request_started_at AS started,
      w.last_request_at AS last, w.cache_measurement AS usage
    FROM kin_cache_parts p JOIN kin_wakeups w
      ON w.cache_part = p.fingerprint AND w.org_id = p.org_id AND w.agent_id = p.agent_id
    WHERE p.org_id = ${part.orgId} AND p.agent_id = ${part.agentId} AND p.seat = ${part.seat}
      AND w.kind = 'turn' AND w.cache_request_started_at BETWEEN ${cutoff} AND ${now}
      AND w.last_request_at IS NOT NULL`;
  const [demand] = yield* sql<{ atRisk: number; ended: number }>`
    WITH turns AS (${turns}), requests AS (
      SELECT started, MAX(last) OVER (
        ORDER BY started, wakeup_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ) AS preceding FROM turns
    )
    SELECT COUNT(CASE WHEN started - preceding >= ${idle} THEN 1 END) AS "atRisk",
      COUNT(CASE WHEN started - preceding BETWEEN ${idle} AND ${idle + PING_AT} THEN 1 END) AS ended
    FROM requests WHERE started > preceding`;
  if (demand === undefined) return undefined;
  const share = demand.atRisk < 20 ? null : demand.ended / demand.atRisk;
  // Leave room for the scheduler's jitter; another upkeep action cannot extend these windows.
  if (share === null && idle >= STARTUP_WINDOWS * CACHE_LIFETIME_MS) return undefined;
  const [paired] = yield* sql<{
    warmRead: number;
    warmCost: number;
    coldRead: number;
    coldWrite: number;
  }>`
    WITH turns AS (${turns}), requests AS (
      SELECT fingerprint, started, usage, MAX(last) OVER (
        PARTITION BY fingerprint ORDER BY started, wakeup_id
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ) AS preceding FROM turns
    ), gaps AS (
      SELECT fingerprint, started, started - preceding AS gap,
        json_extract(usage, '$.read') AS read, json_extract(usage, '$.written') AS written,
        COALESCE(json_extract(usage, '$.input'), 0) AS input
      FROM requests WHERE usage IS NOT NULL AND started > preceding
    ), prices AS (
      SELECT fingerprint, MAX(started) AS latest,
        MIN(CASE WHEN gap < ${CACHE_LIFETIME_MS} THEN read END) AS "warmRead",
        MIN(CASE WHEN gap < ${CACHE_LIFETIME_MS} THEN read * 0.1 + written * 2 + input END) AS "warmCost",
        MAX(CASE WHEN gap >= ${CACHE_LIFETIME_MS} THEN read END) AS "coldRead",
        MIN(CASE WHEN gap >= ${CACHE_LIFETIME_MS} THEN written END) AS "coldWrite"
      FROM gaps GROUP BY fingerprint
    )
    SELECT "warmRead", "warmCost", "coldRead", "coldWrite" FROM prices
    WHERE "warmRead" IS NOT NULL AND "warmCost" IS NOT NULL
      AND "coldRead" IS NOT NULL AND "coldWrite" IS NOT NULL
    ORDER BY (fingerprint = ${part.fingerprint}) DESC, latest DESC, fingerprint LIMIT 1`;
  const prices =
    paired === undefined
      ? yield* oneOpening(turns)
      : {
          rewrite: Math.min(paired.warmRead - paired.coldRead, paired.coldWrite) * 2,
          warmCost: paired.warmCost,
          coldRead: paired.coldRead,
        };
  if (prices === undefined || prices.rewrite <= 0) return undefined;
  const { rewrite, warmCost, coldRead } = prices;
  const [measured] = yield* sql<{
    tokens: string | null;
    endedAt: number;
    requestAt: number;
    wakeupId: KinWakeupId;
    status: "failed" | "completed";
  }>`SELECT tokens_json AS tokens, ended_at AS "endedAt", cache_request_started_at AS "requestAt",
      wakeup_id AS "wakeupId", status
    FROM kin_wakeups WHERE cache_part = ${part.fingerprint} AND kind = 'upkeep'
      AND COALESCE(json_extract(carry_json, '$.action'), 'ping') = 'ping'
      AND status IN ('completed', 'failed') AND cache_request_started_at BETWEEN ${cutoff} AND ${now}
    ORDER BY cache_request_started_at DESC, wakeup_id DESC LIMIT 1`;
  const sample = Option.getOrUndefined(decodeUsage(measured?.tokens));
  let price =
    sample !== undefined && (sample.cost !== null || measured?.status === "completed")
      ? costUnits(sample)
      : undefined;
  // One opening counts its first message as prefix, so a full miss can cost under `rewrite`.
  const missed = (usage: typeof PingUsage.Type) =>
    costUnits(usage) > rewrite || usage.read <= coldRead;
  if (measured?.status === "completed" && sample !== undefined && missed(sample)) {
    // A real turn permits the retry; only another upkeep request can break its miss streak.
    const [previous] = yield* sql<{ status: string; tokens: string | null }>`
      SELECT status, tokens_json AS tokens FROM kin_wakeups
      WHERE cache_part = ${part.fingerprint} AND kind = 'upkeep' AND cache_request_started_at >= ${cutoff}
        AND COALESCE(json_extract(carry_json, '$.action'), 'ping') = 'ping'
        AND (cache_request_started_at, wakeup_id) < (${measured.requestAt}, ${measured.wakeupId})
      ORDER BY cache_request_started_at DESC, wakeup_id DESC LIMIT 1`;
    const prior =
      previous?.status === "completed"
        ? Option.getOrUndefined(decodeUsage(previous.tokens))
        : undefined;
    if (prior !== undefined && missed(prior)) return undefined;
    price = undefined;
  }
  // A lone miss or unpriced failure waits for a newer turn before using the warm-opening estimate.
  if (price === undefined && measured !== undefined && measured.endedAt >= part.lastTurnAt)
    return undefined;
  const ping = price ?? warmCost + 5;
  return ping <= rewrite && (share === null || share >= ping / rewrite)
    ? { share, coldRead }
    : undefined;
});

export const check = Effect.fn("KinSessionUpkeep.check")(function* (input: {
  readonly enabled: boolean;
  /** The host's setting: under "system" nothing is shared between sessions, so a ping only spends. */
  readonly placement: ServerSettings["kinInstructionPlacement"];
  readonly current: (part: Candidate) => string | undefined;
  readonly ping: SendPing;
  readonly wallMillis?: Effect.Effect<number>;
}) {
  if (!input.enabled || instructionPlacement("claudeAgent", input.placement) === "system") return;
  const sql = yield* SqlClient.SqlClient;
  const budget = yield* KinBudget;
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
      return (
        active !== undefined &&
        input.current(part) === part.fingerprint &&
        (yield* budget.admit(part.orgId, "P4")).allowed
      );
    });
    if (!(yield* stillDue)) continue;
    const result = yield* estimate(part, now);
    if (result === undefined) continue;
    const idleMinutes = (now - part.lastRequestAt) / MINUTE_MS;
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
    const wakeupId = KinWakeupId.make(`kin-upkeep:${NodeCrypto.randomUUID()}`);
    const tokens = sent.usage === null ? null : yield* encodeUsage(sent.usage);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at,
        status, event_ids, kind, tokens_json, last_request_at, cache_part, cache_request_started_at)
        VALUES (${wakeupId}, ${part.orgId}, ${part.agentId}, ${part.model}, ${startedAt}, ${endedAt},
          ${sent.status}, '[]', 'upkeep', ${tokens},
          ${requested ? endedAt : null}, ${fingerprint}, ${startedAt})`;
        if (sent.usage !== null) {
          const { input, read, written, output } = sent.usage;
          yield* budget.charge({
            orgId: part.orgId,
            wakeupId,
            usage: [
              {
                providerTurnId: wakeupId,
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus:
                    sent.status === "failed" && sent.usage.cost === null ? "partial" : "complete",
                  hasSubagents: false,
                  inputTokens: input + read + written,
                  cachedInputTokens: read,
                  cacheCreationTokens: written,
                  outputTokens: output,
                },
              },
            ],
          });
        }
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
        yield* compactIdleSessions(server.getSettings, clock?.wallMillis).pipe(
          Effect.provideService(KinCacheSessions, cache),
        );
        const settings = yield* server.getSettings;
        const current = (part: Candidate) => cache.current(part, part.modelsJson, settings);
        yield* check({
          enabled: settings.kinSessionUpkeep,
          placement: settings.kinInstructionPlacement,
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
                      value.kinInstructionPlacement !== "system" &&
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
