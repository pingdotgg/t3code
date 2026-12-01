// @effect-diagnostics-next-line nodeBuiltinImport:off -- same synchronous digest as the wake-up stamp.
import * as NodeCrypto from "node:crypto";
import {
  KinLead,
  KinWakeupId,
  ThreadId,
  type ServerSettings,
  type ServerSettingsError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerSettingsService } from "../../serverSettings.ts";
import { KinRefreshHub } from "../chat/KinRefreshHub.ts";
import { KinBudget } from "../lead/KinBudget.ts";
import { KinLeadPrompt } from "../lead/LeadPrompt.ts";
import { driverOf, turnModel } from "../lead/leadModels.ts";
import {
  carryFacts,
  decideCarry,
  SMALL_CONVERSATION_TOKENS,
  WARM_SESSION_MS,
  warmSession,
} from "../lead/sessionCarry.ts";
import {
  OWNER_CHAT_THREAD_PREFIX,
  OWNER_FORK_THREAD_PREFIX,
  ownerSessionAudience,
  ownerSessionWake,
} from "../lead/sessionAudience.ts";
import { laneFor } from "../reply/replyLane.ts";
import { KinSessionContext, type SeenSession } from "../lead/turn/sessionContext.ts";
import { leadThreadInstructions } from "../lead/turn/session.ts";
import { KinCacheSessions } from "./cacheSessions.ts";
import { recordUse, type CachePart } from "./cacheParts.ts";
import { PingUsage, send, type Ping } from "./sessionUpkeepQuery.ts";

const COMPACT_AT_MS = 50 * 60_000;
const decodeModel = Schema.decodeUnknownOption(Schema.fromJsonString(KinLead.fields.model));
const encodeUsage = Schema.encodeEffect(Schema.fromJsonString(PingUsage));

interface Candidate extends CachePart {
  readonly threadId: ThreadId;
  readonly wakeupId: KinWakeupId;
  readonly modelsJson: string;
  readonly lastRequestAt: number;
  readonly contextTokens: number;
}

type Attempt = Ping & { readonly summary?: string };
type CompactInput = {
  readonly now: Effect.Effect<number>;
  readonly settings: Effect.Effect<ServerSettings, ServerSettingsError>;
  readonly roster: (candidate: Candidate) => string | null;
  readonly request: (
    candidate: Candidate,
    session: SeenSession,
    stillDue: Effect.Effect<boolean>,
  ) => Effect.Effect<Attempt>;
};

const dueTime = (now: number, last: number) =>
  now - last >= COMPACT_AT_MS && warmSession(now - last);

export const check = Effect.fn("KinSessionCompaction.check")(function* (input: CompactInput) {
  const env = yield* Effect.context<ServerSettingsService | SqlClient.SqlClient>();
  const sql = yield* SqlClient.SqlClient;
  const context = Option.getOrUndefined(yield* Effect.serviceOption(KinSessionContext));
  if (context === undefined) return;
  const budget = yield* KinBudget;
  const prompt = yield* KinLeadPrompt;
  const refresh = Option.getOrUndefined(yield* Effect.serviceOption(KinRefreshHub));
  const settings = yield* input.settings;
  if (!settings.kinSessionUpkeep || !settings.kinSessionCarry) return;
  const now = yield* input.now;
  const candidates = yield* sql<Candidate>`
    SELECT s.org_id AS "orgId", s.agent_id AS "agentId", s.thread_id AS "threadId",
      w.wakeup_id AS "wakeupId", p.fingerprint, p.seat, p.model, l.models_json AS "modelsJson",
      w.last_request_at AS "lastRequestAt", w.context_tokens AS "contextTokens"
    FROM kin_session_seen s
    JOIN kin_wakeups w ON w.org_id = s.org_id AND w.wakeup_id = s.wakeup_id AND w.kind = 'turn'
    JOIN kin_cache_parts p ON p.fingerprint = w.cache_part AND p.org_id = s.org_id AND p.agent_id = s.agent_id
    JOIN kin_leads l ON l.org_id = s.org_id AND l.agent_id = s.agent_id
    WHERE substr(s.thread_id, 1, ${OWNER_CHAT_THREAD_PREFIX.length}) = ${OWNER_CHAT_THREAD_PREFIX}
      AND s.compaction_started_at IS NULL AND p.seat = 'owner'  AND w.status = 'completed'
      AND w.last_request_at > ${now - WARM_SESSION_MS} AND w.last_request_at <= ${now - COMPACT_AT_MS}
      AND w.context_tokens > ${SMALL_CONVERSATION_TOKENS}
    ORDER BY w.last_request_at, s.thread_id`;
  for (const candidate of candidates) {
    const { orgId, agentId, threadId } = candidate;
    yield* context.withMaintenance(
      threadId,
      Effect.gen(function* () {
        const prior = yield* context.previous(candidate);
        const wakeupId = KinWakeupId.make(`kin-compaction:${candidate.wakeupId}`);
        if (
          prior?.seen === undefined ||
          prior.standing === undefined ||
          prior.wakeupId !== candidate.wakeupId ||
          prior.compactionStartedAt !== null ||
          !(yield* context.present(prior))
        )
          return;
        const eligible = Effect.fn("KinSessionCompaction.eligible")(function* () {
          const time = yield* input.now;
          const settings = yield* input.settings;
          if (
            !settings.kinSessionUpkeep ||
            !settings.kinSessionCarry ||
            !dueTime(time, candidate.lastRequestAt)
          )
            return false;
          const [idle] =
            yield* sql`SELECT 1 FROM kin_agents a JOIN kin_agent_threads t USING (org_id, agent_id)
          JOIN kin_leads l USING (org_id, agent_id)
          LEFT JOIN kin_org_state o USING (org_id)
          WHERE a.org_id = ${orgId} AND a.agent_id = ${agentId} AND t.thread_id = ${threadId}
            AND a.paused_at IS NULL AND a.retired_at IS NULL AND t.ended_at IS NULL AND t.chat_id = ${prior.chatId}
            AND l.models_json = ${candidate.modelsJson} AND COALESCE(o.paused, 0) = 0
            AND NOT EXISTS (SELECT 1 FROM kin_wakeups WHERE org_id = ${orgId} AND agent_id = ${agentId}
              AND kind = 'turn' AND status = 'running')
            -- An outside wake on a copy that sent its request left this session clean; today's
            -- road would have marked it. With copying off, no copy row is read.
            AND (${settings.kinSessionFork ? 1 : 0} = 0 OR NOT EXISTS (SELECT 1 FROM kin_wakeups f
              JOIN kin_agent_threads ft ON ft.org_id = f.org_id AND ft.thread_id = f.thread_id
              WHERE f.org_id = ${orgId} AND f.agent_id = ${agentId} AND f.kind = 'turn'
                AND json_extract(f.carry_json, '$.sent') = 'fork' AND f.last_request_at IS NOT NULL
                AND substr(f.thread_id, 1, ${OWNER_FORK_THREAD_PREFIX.length}) = ${OWNER_FORK_THREAD_PREFIX}
                AND ft.chat_id = ${prior.chatId}
                AND f.started_at > (SELECT started_at FROM kin_wakeups
                  WHERE org_id = ${orgId} AND wakeup_id = ${prior.wakeupId})))`;
          if (idle === undefined || (yield* budget.admit(orgId, "P1")).atLimit) return false;
          const previousTurn = { orgId, agentId, wakeupId: prior.wakeupId };
          const scope = yield* ownerSessionAudience(previousTurn, prior.chatId);
          if (
            scope === undefined ||
            scope.audience !== (prior.audience ?? null) ||
            !(yield* ownerSessionWake(previousTurn, prior.chatId, scope))
          )
            return false;
          const own = Option.getOrUndefined(decodeModel(candidate.modelsJson));
          if (own === undefined || prior.standing === undefined) return false;
          const model = (yield* turnModel(orgId, own)).model;
          const driver = driverOf(settings, model);
          const toolListSha = input.roster(candidate);
          if (driver !== "claudeAgent" || toolListSha === null) return false;
          const facts = yield* carryFacts(
            { orgId, agentId, wakeupId },
            {
              threadId,
              ownerThread: true,
              copies: settings.kinSessionFork,
              driver,
              model,
              toolListSha,
              standing: prior.standing,
              seenStanding: { wakeupId: prior.wakeupId, key: prior.standing },
              enabled: true,
              ownerChat: {
                chatId: prior.chatId,
                audience: scope.audience,
                ...(prior.audience === undefined ? {} : { seenAudience: prior.audience }),
                authorized: true,
              },
              now: time,
              wallNow: time,
              stopRevision: refresh?.stopRevision(orgId) ?? 0,
              compactAtTokens: settings.kinSessionCompactAtTokens,
              instructionsSha: NodeCrypto.createHash("sha256")
                .update(leadThreadInstructions(threadId, driver, settings.kinInstructionPlacement))
                .digest("hex"),
            },
          );
          if (
            !decideCarry(facts.facts).carry ||
            facts.previousWakeupId !== prior.wakeupId ||
            facts.providerThreadId !== prior.providerThreadId ||
            facts.previousCursor === undefined ||
            (facts.facts.conversationTokens ?? 0) <= SMALL_CONVERSATION_TOKENS
          )
            return false;
          const memoryHead = facts.previousCursor.memoryHead;
          if (memoryHead === null) return false;
          const lane = Option.getOrUndefined(yield* laneFor(previousTurn));
          if (lane?.chatId !== prior.chatId) return false;
          const standing = yield* prompt
            .inspectStanding({
              orgId,
              agentId,
              wakeupId: prior.wakeupId,
              memoryHead,
              lane,
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (standing !== prior.standing) return false;
          const wakes = facts.sessionWakeupIds.filter((id) => id !== wakeupId);
          if (wakes.length === 0) return false;
          const [worked] = yield* sql`
          WITH items AS (
            SELECT i.type, i.ordinal, i.payload_json, w.started_at, w.wakeup_id
              FROM kin_wakeups w JOIN orchestration_v2_projection_turn_items i
                ON i.thread_id = w.thread_id AND i.run_id = w.run_id
              WHERE w.org_id = ${orgId} AND w.wakeup_id IN ${sql.in(wakes)} AND w.kind = 'turn'
                AND i.provider_turn_id IS NOT NULL
          )
          SELECT 1 FROM items i
          WHERE i.type IN ('dynamic_tool', 'command_execution', 'file_change', 'web_search')
            AND (json_extract(i.payload_json, '$.output') IS NOT NULL
              OR json_extract(i.payload_json, '$.results') IS NOT NULL
              OR json_extract(i.payload_json, '$.diffStr') IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM items c WHERE c.type = 'compaction'
              AND (c.started_at,c.wakeup_id,c.ordinal) >= (i.started_at,i.wakeup_id,i.ordinal))
          LIMIT 1`;
          return worked !== undefined;
        });
        if (!(yield* eligible())) return;
        const startedAt = yield* input.now;
        const [claimed] =
          yield* sql`UPDATE kin_session_seen SET compaction_started_at = ${startedAt}
        WHERE org_id = ${orgId} AND agent_id = ${agentId} AND thread_id = ${threadId}
          AND wakeup_id = ${prior.wakeupId} AND compaction_started_at IS NULL RETURNING 1`;
        if (claimed === undefined) return;
        const sent = yield* input.request(
          candidate,
          prior,
          eligible().pipe(
            Effect.provideContext(env),
            Effect.orElseSucceed(() => false),
          ),
        );
        if (sent.status === "skipped") return;
        const endedAt = yield* input.now;
        const summary = sent.status === "completed" && sent.summary ? sent.summary : null;
        const usage = sent.usage === null ? null : yield* encodeUsage(sent.usage);
        const result = summary === null ? "failed" : "completed";
        yield* sql.withTransaction(
          Effect.gen(function* () {
            // The deployed kind constraint admits only turn/upkeep. Distinguish compaction within upkeep.
            yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at,
          status, event_ids, kind, carry_json, tokens_json, last_request_at, cache_request_started_at)
          VALUES (${wakeupId}, ${orgId}, ${agentId}, ${candidate.model}, ${startedAt}, ${endedAt},
            ${result}, '[]', 'upkeep', json_object('action', 'compaction', 'cachePart', ${candidate.fingerprint}), ${usage},
            ${sent.usage === null ? null : endedAt}, ${startedAt})`;
            if (sent.usage !== null) {
              const { input, read, written, output } = sent.usage;
              yield* budget.charge({
                orgId,
                wakeupId,
                usage: [
                  {
                    providerTurnId: wakeupId,
                    turnTokenUsage: {
                      usageScope: "main_agent",
                      usageStatus: "complete",
                      hasSubagents: false,
                      inputTokens: input + read + written,
                      cachedInputTokens: read,
                      cacheCreationTokens: written,
                      outputTokens: output,
                    },
                  },
                ],
              });
              yield* recordUse(candidate, {
                wakeupId,
                startedAt,
                lastRequestAt: endedAt,
                maintenance: true,
              });
            }
            yield* sql`UPDATE kin_session_seen SET summary = ${summary}, summary_at = ${summary === null ? null : endedAt},
          compaction_usage = ${usage} WHERE org_id = ${orgId} AND agent_id = ${agentId}
          AND thread_id = ${threadId} AND chat_id = ${prior.chatId} AND wakeup_id = ${prior.wakeupId}
          AND compaction_started_at = ${startedAt}`;
          }),
        );
        yield* (result === "failed" ? Effect.logWarning : Effect.logInfo)(
          "kin.session.compaction",
          {
            chatId: prior.chatId,
            contextBefore: candidate.contextTokens,
            summaryCharacters: summary?.length ?? 0,
            tokensRead: sent.usage?.read ?? null,
            tokensWritten: sent.usage?.written ?? null,
            tokensOutput: sent.usage?.output ?? null,
            cost: sent.usage?.cost ?? null,
          },
        );
      }).pipe(
        Effect.catch(() => Effect.logWarning("Kin session compaction check failed", { threadId })),
      ),
    );
  }
});

export const tick = Effect.fn("KinSessionCompaction.tick")(
  function* (
    settings: CompactInput["settings"],
    now: CompactInput["now"] = Clock.currentTimeMillis,
  ) {
    const cache = yield* KinCacheSessions;
    yield* check({
      now,
      settings,
      roster: ({ threadId }) => cache.roster(threadId)?.sha ?? null,
      request: Effect.fn("KinSessionCompaction.send")(
        function* (candidate, prior, stillDue) {
          const host = yield* settings;
          const session = cache.current(candidate, candidate.modelsJson, host);
          if (
            session?.part.fingerprint !== candidate.fingerprint ||
            session.scope.thread.threadId !== candidate.threadId
          )
            return { status: "skipped" } as const;
          let summary: string | undefined;
          const result = yield* send(cache, session, stillDue, {
            nativeSessionId: prior.nativeSessionId,
            receive: (text) => void (summary = text),
          }).pipe(Effect.scoped);
          if (result.status === "completed" && result.usage !== null)
            cache.keep(session, yield* now);
          return { ...result, ...(summary === undefined ? {} : { summary }) };
        },
        Effect.orElseSucceed(() => ({ status: "failed", usage: null }) as const),
      ),
    });
  },
  Effect.catch(() => Effect.logWarning("Kin session compaction tick failed")),
);
