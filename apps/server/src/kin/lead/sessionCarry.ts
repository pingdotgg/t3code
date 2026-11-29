// @effect-diagnostics-next-line nodeBuiltinImport:off -- synchronous hashes keep raw prompt text out of shadow storage.
import * as NodeCrypto from "node:crypto";
import {
  KinWakeupId,
  type KinAgentId,
  type KinOrgId,
  type ModelSelection,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { SHARED_THREAD_PREFIX, turnChat } from "./Audience.ts";
import { outsideRead } from "./OutsideContent.ts";
import { BILLS_THREAD_PREFIX } from "./billsOnly.ts";
import { REVIEW_THREAD_PREFIX } from "./outsideReview.ts";
import { TRIAGE_THREAD_PREFIX } from "./outsideTriage.ts";

import { confinedTranscriptProven, singleChatWake } from "./sessionAudience.ts";

export interface CarryFacts {
  readonly enabled: boolean;
  readonly provider: string | undefined;
  readonly ownerThread: boolean;
  readonly confined?: boolean;
  readonly otherChatText?: boolean;
  readonly audienceChanged?: boolean;
  readonly sameChat: boolean;
  readonly previousCompleted: boolean;
  readonly marked: boolean;
  readonly foreignRun: boolean;
  readonly gapMs: number | null;
  readonly companyGapMs: number | null;
  readonly contextTokens?: number | null;
  readonly compactAtTokens?: number;
  readonly compactedSince?: boolean;
  readonly conversationTokens?: number | null;
  readonly summaryAvailable?: boolean;
  readonly sameModel: boolean;
  readonly sameInstructions: boolean;
  readonly sameToolList: boolean;
  readonly sameLead: boolean;
  readonly sameMembers: boolean;
  readonly paused: boolean;
  readonly sameStanding: boolean | undefined;
  readonly missed: boolean;
}

// Leave five minutes of the one-hour cache for launching the request.
export const WARM_SESSION_MS = 55 * 60_000;
// Measured past the first briefing: a cold resume rewrites that briefing as a fresh start writes
// its own, so 5,000 more tokens cap continuity at about $0.04 over a fresh start, at $8 per million.
export const SMALL_CONVERSATION_TOKENS = 5_000;
export const warmSession = (gap: number | null) =>
  gap !== null && Number.isFinite(gap) && gap >= 0 && gap < WARM_SESSION_MS;

export function decideCarry(facts: CarryFacts) {
  const reason = !facts.enabled
    ? "off"
    : facts.provider !== "claudeAgent"
      ? "provider"
      : !facts.ownerThread && !facts.confined
        ? "thread"
        : !facts.sameChat
          ? "chat"
          : facts.marked
            ? "marked"
            : facts.audienceChanged
              ? "members"
              : facts.otherChatText
                ? "other_chat"
                : !facts.previousCompleted
                  ? "ended"
                  : facts.foreignRun
                    ? "foreign_run"
                    : facts.contextTokens != null &&
                        facts.compactAtTokens !== undefined &&
                        facts.contextTokens > facts.compactAtTokens
                      ? "size"
                      : !facts.sameModel
                        ? "model"
                        : !facts.sameInstructions
                          ? "instructions"
                          : !facts.sameToolList
                            ? "tool_list"
                            : !facts.sameLead
                              ? "lead"
                              : !facts.sameMembers
                                ? "members"
                                : facts.paused
                                  ? "paused"
                                  : facts.sameStanding === false
                                    ? "standing"
                                    : facts.missed
                                      ? "missed"
                                      : facts.sameStanding === undefined
                                        ? "unseen"
                                        : undefined;
  if (reason !== undefined) return { carry: false as const, reason };
  if (facts.summaryAvailable) return { carry: false as const, reason: "summary" as const };
  if (
    !warmSession(facts.gapMs) &&
    (facts.conversationTokens ?? Infinity) > SMALL_CONVERSATION_TOKENS
  )
    return { carry: false as const, reason: "cold_large" as const };
  return facts.compactedSince
    ? { carry: true as const, refill: true as const }
    : { carry: true as const };
}

const bootId = Effect.gen(function* () {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let timestamp = yield* Clock.currentTimeMillis;
  let value = "";
  for (let i = 0; i < 10; i++) {
    value = alphabet.charAt(timestamp % 32) + value;
    timestamp = Math.floor(timestamp / 32);
  }
  for (let i = 0; i < 16; i++) value += alphabet.charAt(yield* Random.nextIntBetween(0, 31));
  return value;
});
export { bootId as ulid };

export class KinBoot extends Context.Service<KinBoot, string>()(
  "t3/kin/lead/sessionCarry/KinBoot",
) {}
export const layer = Layer.effect(KinBoot, bootId);

const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const fingerprintJson = (value: unknown) => digest(JSON.stringify(value));

const Fingerprint = Schema.Struct({
  chat: Schema.NullOr(Schema.String),
  model: Schema.String,
  instructions: Schema.NullOr(Schema.String),
  lead: Schema.String,
  members: Schema.String,
  standing: Schema.optional(Schema.NullOr(Schema.String)),
  stop: Schema.Number,
});
const decodeFingerprint = Schema.decodeUnknownOption(Schema.fromJsonString(Fingerprint));
const CarryStamp = Schema.Struct({
  ageClock: Schema.optional(Schema.Number),
  bootId: Schema.String,
  sessionStart: KinWakeupId,
  toolListSha: Schema.NullOr(Schema.String),
  missed: Schema.Boolean,
  compacted: Schema.optional(Schema.Boolean),
  cursor: Schema.optional(Schema.Unknown),
  cursorCaptured: Schema.optional(Schema.Unknown),
});
const CapturedCursor = Schema.Struct({
  changeSeq: Schema.Finite,
  at: Schema.Finite,
  memoryHead: Schema.NonEmptyString,
  chatSeq: Schema.Finite,
  chatId: Schema.NonEmptyString,
  chatChangeSeq: Schema.Finite,
  chatVersions: Schema.Array(
    Schema.Struct({
      id: Schema.NonEmptyString,
      seq: Schema.Finite,
      changeSeq: Schema.Finite,
    }),
  ),
  heldChatChanges: Schema.Array(Schema.Finite),
});
const decodeCursor = Schema.decodeUnknownOption(CapturedCursor);
const decodeStamp = Schema.decodeUnknownOption(Schema.fromJsonString(CarryStamp));

export interface PromptFingerprint {
  readonly standing: string | null;
  readonly index: ReadonlyArray<string> | null;
}

export const fingerprintPrompt = (
  standing: ReadonlyArray<unknown>,
  index: string | undefined,
): PromptFingerprint => ({
  standing: fingerprintJson(standing),
  index:
    index === undefined
      ? null
      : index
          .split("\n")
          .filter((line) => line !== "")
          .map(digest),
});

interface Wakeup {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly wakeupId: KinWakeupId;
  readonly runId?: RunId | null;
}

const FINGERPRINT_ROWS_LIMIT = 1_000;
const SESSION_HISTORY_LIMIT = 1_000;

export const carryFacts = Effect.fn("KinSessionCarry.facts")(function* (
  wakeup: Wakeup,
  input: {
    readonly threadId: ThreadId;
    readonly ownerThread: boolean;
    readonly driver: string | undefined;
    readonly model: ModelSelection;
    readonly instructionsSha: string | null;
    readonly idleChat?: string;
    readonly confined?: {
      readonly chatId: string;
      readonly audience: string | null;
      readonly seenAudience?: string;
    };
    readonly summaryAvailable?: boolean;
    readonly toolListSha: string | null;
    /** The briefing's standing parts besides the rulebook, whose edits arrive as a note. */
    readonly standing: string | null;
    readonly seenStanding?: { readonly wakeupId: KinWakeupId; readonly key: string };
    readonly enabled: boolean;
    readonly now: number;
    readonly wallNow: number;
    readonly stopRevision: number;
    readonly compactAtTokens?: number;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const { orgId, agentId, wakeupId } = wakeup;
  const { threadId } = input;
  const [lead] = yield* sql<{
    ownerChat: string;
    owner: string;
    name: string;
    domain: string;
    charter: string;
    intro: string;
    level: string;
    levelSince: number;
  }>`
    SELECT l.owner_chat_id AS "ownerChat", a.owner_person_id AS owner, l.name, l.domain, l.charter,
      l.public_intro AS intro, l.level, l.level_since AS "levelSince"
    FROM kin_leads l LEFT JOIN kin_agents a USING (org_id, agent_id)
    WHERE l.org_id = ${orgId} AND l.agent_id = ${agentId} LIMIT 1`;
  const chat =
    input.confined?.chatId ?? input.idleChat ?? (yield* turnChat(wakeup))?.chatId ?? null;
  const members =
    chat === null
      ? []
      : yield* sql`
    SELECT member_id, principal_kind, person_id, agent_id, role, joined_at
    FROM kin_chat_members WHERE org_id = ${orgId} AND chat_id = ${chat} AND left_at IS NULL
    ORDER BY member_id LIMIT ${FINGERPRINT_ROWS_LIMIT + 1}`;
  const [stop] = yield* sql<{ paused: number }>`
    SELECT paused FROM kin_org_state WHERE org_id = ${orgId} LIMIT 1`;
  const fingerprint = {
    chat,
    model: fingerprintJson(input.model),
    instructions: input.instructionsSha,
    lead: fingerprintJson(lead ?? null),
    members: input.confined?.audience ?? fingerprintJson(members),
    standing: input.standing,
    stop: input.stopRevision,
  };
  // Even a released or unstamped wake may already have sent text to the provider.
  const [previous] = yield* sql<{
    wakeupId: KinWakeupId;
    status: string;
    contextTokens: number | null;
    startedAt: number;
    stamp: string | null;
    fingerprint: string | null;
    providerThreadId: string | null;
    cachePart: string | null;
    aborted: number;
    ended: number;
  }>`
    SELECT w.wakeup_id AS "wakeupId", w.status, w.carry_json AS stamp,
      w.standing_key AS fingerprint, w.started_at AS "startedAt",
      w.context_tokens AS "contextTokens", r.provider_thread_id AS "providerThreadId", w.cache_part AS "cachePart",
      w.aborted_at IS NOT NULL AS aborted,
      CASE WHEN t.ended_at IS NOT NULL OR t.thread_id IS NULL OR t.chat_id IS NOT ${input.confined?.chatId ?? null}
        THEN 1 ELSE 0 END AS ended
    FROM kin_wakeups w
    LEFT JOIN kin_agent_threads t USING (org_id, agent_id, thread_id)
    LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = w.run_id AND r.thread_id = w.thread_id
    WHERE w.org_id = ${orgId} AND w.agent_id = ${agentId} AND w.thread_id = ${threadId}
      AND w.wakeup_id <> ${wakeupId} AND w.kind = 'turn'
    ORDER BY w.started_at DESC, w.wakeup_id DESC LIMIT 1`;
  const prior = Option.getOrUndefined(decodeStamp(previous?.stamp));
  const cursor =
    prior?.cursorCaptured === true ? Option.getOrUndefined(decodeCursor(prior.cursor)) : undefined;
  const previousCursor =
    cursor !== undefined &&
    cursor.chatId === chat &&
    cursor.chatVersions.length <= 1_000 &&
    cursor.chatVersions.some(({ id }) => id === chat)
      ? cursor
      : undefined;
  const priorFingerprint = Option.getOrUndefined(decodeFingerprint(previous?.fingerprint));
  const sessionStart = prior?.sessionStart;
  const [adoptedInSession] =
    wakeup.runId == null || previous?.providerThreadId == null
      ? []
      : yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND run_id = ${wakeup.runId}
        AND provider_thread_id = ${previous.providerThreadId} LIMIT 1`;
  // Provider run history can still identify a member whose carry stamp was never recorded.
  const history =
    previous === undefined || (prior === undefined && previous.providerThreadId === null)
      ? []
      : yield* sql<{
          wakeupId: KinWakeupId;
          lastRequest: number | null;
          lastRequestKin: number | null;
          contextTokens: number | null;
          draft: number;
          compactedAfterPrevious: number;
        }>`
      SELECT w.wakeup_id AS "wakeupId", w.last_request_at AS "lastRequest",
        w.last_request_kin_at AS "lastRequestKin",
        w.context_tokens AS "contextTokens",
        CASE WHEN w.kind = 'upkeep' AND (w.started_at, w.wakeup_id) > (${previous.startedAt}, ${previous.wakeupId})
          AND json_extract(w.carry_json, '$.compacted') = 1 THEN 1 ELSE 0 END AS "compactedAfterPrevious",
        CASE WHEN json_extract(w.carry_json, '$.approvedDraft') = 1
          OR EXISTS (SELECT 1 FROM kin_events e WHERE e.org_id = w.org_id AND e.agent_id = w.agent_id
            AND e.wakeup_id = w.wakeup_id AND json_type(e.json, '$.subject.approved') IS NOT NULL)
          THEN 1 ELSE 0 END AS draft
      FROM kin_wakeups w
      LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = w.run_id AND r.thread_id = w.thread_id
      WHERE w.org_id = ${orgId} AND w.agent_id = ${agentId} AND w.thread_id = ${threadId}
        AND w.wakeup_id <> ${wakeupId}
        AND (json_extract(w.carry_json, '$.sessionStart') = ${sessionStart ?? null}
          OR r.provider_thread_id = ${previous.providerThreadId})
      ORDER BY w.last_request_at DESC NULLS LAST, w.started_at DESC, w.wakeup_id DESC
      LIMIT ${SESSION_HISTORY_LIMIT + 1}`;
  let markSource: "earlier_outside" | "approved_draft" | undefined;
  for (const member of history) {
    if (member.draft === 1) {
      markSource = "approved_draft";
      break;
    }
    if (yield* outsideRead({ orgId, wakeupId: member.wakeupId })) {
      markSource = "earlier_outside";
      break;
    }
  }
  const [approved] = yield* sql`SELECT 1 FROM kin_events WHERE org_id = ${orgId}
    AND agent_id = ${agentId} AND wakeup_id = ${wakeupId}
    AND json_type(json, '$.subject.approved') IS NOT NULL LIMIT 1`;
  const approvedDraft = approved !== undefined;
  if (approvedDraft) markSource = "approved_draft";
  const [foreign] =
    previous?.providerThreadId == null
      ? []
      : yield* sql`
    SELECT 1 FROM orchestration_v2_projection_runs r
    WHERE r.thread_id = ${threadId} AND r.provider_thread_id = ${previous.providerThreadId}
      AND r.run_id IS NOT ${wakeup.runId ?? null}
      AND NOT EXISTS (SELECT 1 FROM kin_wakeups w WHERE w.org_id = ${orgId} AND w.agent_id = ${agentId}
        AND w.thread_id = r.thread_id AND w.run_id = r.run_id AND w.wakeup_id <> ${wakeupId})
    LIMIT 1`;
  const last = history[0];
  const [usage] =
    sessionStart === undefined
      ? []
      : yield* sql<{ size: number | null; fixed: number | null }>`
        SELECT COALESCE(
          json_extract(w.cache_measurement, '$.read') + json_extract(w.cache_measurement, '$.written')
            + COALESCE(json_extract(w.cache_measurement, '$.input'), 0),
          w.context_tokens) AS size,
          (SELECT MIN(json_extract(f.cache_measurement, '$.read')) FROM kin_wakeups f
            WHERE f.org_id = w.org_id AND f.cache_part = ${previous?.cachePart ?? null}
            AND f.kind = 'turn' AND json_extract(f.cache_measurement, '$.read') > 0
            AND json_extract(f.cache_measurement, '$.read') >
              COALESCE(json_extract(w.cache_measurement, '$.read'), 0)) AS fixed
        FROM kin_wakeups w WHERE w.org_id = ${orgId} AND w.wakeup_id = ${sessionStart}`;
  // The first read may be only the provider prefix, before Kin's marked block is warm.
  const base = usage?.size == null ? usage?.fixed : Math.min(usage.size, usage.fixed ?? usage.size);
  const conversationTokens =
    last?.contextTokens == null || base == null ? null : Math.max(0, last.contextTokens - base);
  const gapMs = last?.lastRequest == null ? null : input.wallNow - last.lastRequest;
  const companyGapMs =
    prior?.ageClock !== 2 || last?.lastRequestKin == null ? null : input.now - last.lastRequestKin;
  const ownerThread = input.ownerThread && threadId.startsWith("kin:");
  const lane = threadId.startsWith(TRIAGE_THREAD_PREFIX)
    ? "triage"
    : threadId.startsWith(REVIEW_THREAD_PREFIX)
      ? "review"
      : threadId.startsWith(BILLS_THREAD_PREFIX)
        ? "bills"
        : threadId.startsWith(SHARED_THREAD_PREFIX)
          ? "shared"
          : !ownerThread
            ? "co_owner"
            : chat !== lead?.ownerChat
              ? "owner_other_chat"
              : "owner";
  const sessionExists =
    sessionStart !== undefined && history.some((member) => member.wakeupId === sessionStart);
  const endedDetail =
    previous === undefined
      ? "no_stamp"
      : previous.aborted === 1
        ? "aborted"
        : previous.status === "released"
          ? "released"
          : previous.status === "interrupted"
            ? "stopped"
            : previous.status !== "completed"
              ? "failed"
              : previous.ended !== 0
                ? "thread_ended"
                : previous.providerThreadId === null
                  ? "no_provider_thread"
                  : prior === undefined
                    ? "no_stamp"
                    : !sessionExists
                      ? "session_missing"
                      : undefined;
  // Shadow mode never opens a stored session; its predecessor stamp is enough to price the decision.
  const seenStanding = !input.enabled
    ? priorFingerprint?.standing
    : input.seenStanding?.wakeupId === previous?.wakeupId
      ? input.seenStanding?.key
      : undefined;
  const confined = input.confined;
  const otherChatText =
    confined !== undefined &&
    (!(yield* singleChatWake(wakeup, confined.chatId)) ||
      (previous !== undefined &&
        !(yield* singleChatWake(
          { orgId, agentId, wakeupId: previous.wakeupId },
          confined.chatId,
        ))));
  const confinedProof =
    confined === undefined ||
    previous === undefined ||
    (previousCursor !== undefined &&
      (yield* confinedTranscriptProven({
        orgId,
        agentId,
        wakeupId: previous.wakeupId,
        threadId,
        chatId: confined.chatId,
        chatChangeSeq: previousCursor.chatChangeSeq,
      })));
  const facts = {
    enabled: input.enabled,
    provider: input.driver,
    ownerThread,
    confined: confined !== undefined,
    otherChatText,
    audienceChanged:
      confined?.seenAudience !== undefined && confined.seenAudience !== confined.audience,
    sameChat:
      chat !== null &&
      (confined !== undefined || chat === lead?.ownerChat) &&
      (priorFingerprint === undefined || chat === priorFingerprint.chat),
    previousCompleted:
      previous?.status === "completed" &&
      previous.aborted === 0 &&
      previous.ended === 0 &&
      previous.providerThreadId !== null &&
      sessionExists,
    marked: markSource !== undefined,
    foreignRun:
      foreign !== undefined ||
      history.length > SESSION_HISTORY_LIMIT ||
      (wakeup.runId != null && adoptedInSession === undefined),
    gapMs,
    companyGapMs,
    contextTokens: last?.contextTokens ?? null,
    ...(input.compactAtTokens === undefined ? {} : { compactAtTokens: input.compactAtTokens }),
    compactedSince:
      prior?.compacted === true || history.some((member) => member.compactedAfterPrevious === 1),
    conversationTokens,
    ...(input.summaryAvailable === undefined ? {} : { summaryAvailable: input.summaryAvailable }),
    sameModel: fingerprint.model === priorFingerprint?.model,
    sameInstructions:
      fingerprint.instructions !== null &&
      fingerprint.instructions === priorFingerprint?.instructions,
    sameToolList: input.toolListSha !== null && input.toolListSha === prior?.toolListSha,
    sameLead: lead !== undefined && fingerprint.lead === priorFingerprint?.lead,
    sameMembers:
      confined === undefined
        ? members.length <= FINGERPRINT_ROWS_LIMIT &&
          fingerprint.members === priorFingerprint?.members
        : confined.audience !== null &&
          confined.audience === confined.seenAudience &&
          confined.audience === priorFingerprint?.members,
    paused: stop?.paused === 1 || fingerprint.stop !== priorFingerprint?.stop,
    sameStanding:
      seenStanding == null || priorFingerprint?.standing == null
        ? undefined
        : confinedProof &&
          fingerprint.standing === priorFingerprint.standing &&
          fingerprint.standing === seenStanding,
    missed: prior?.missed === true,
  } satisfies CarryFacts;
  return {
    facts,
    approvedDraft,
    diagnostics: {
      lane,
      markSource,
      endedDetail,
    },
    fingerprint,
    sessionStart: adoptedInSession === undefined ? wakeupId : (sessionStart ?? wakeupId),
    carriedFrom: sessionStart ?? null,
    sessionWakeupIds: [...history.map((member) => member.wakeupId), wakeupId],
    contextTokens: facts.contextTokens,
    previousWakeupId: previous?.wakeupId,
    providerThreadId: previous?.providerThreadId,
    previousCursor,
  };
});
