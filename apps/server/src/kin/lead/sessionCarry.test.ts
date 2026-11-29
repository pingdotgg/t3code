import { KinWakeupId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vite-plus/test";

import {
  CARRY_LIFETIME_MS,
  type CarryFacts,
  carryFacts,
  decideCarry,
  fingerprintPrompt,
} from "./sessionCarry.ts";
import { agentId, harness, orgId, seedCarry, selection, wake } from "./WakeupRunner.testkit.ts";
import { provideDeterministicTestRuntime } from "../../orchestration-v2/testkit/DeterministicRuntime.ts";

const clean: CarryFacts = {
  enabled: true,
  provider: "claudeAgent",
  ownerThread: true,
  sameChat: true,
  previousCompleted: true,
  marked: false,
  foreignRun: false,
  gapMs: CARRY_LIFETIME_MS,
  companyGapMs: CARRY_LIFETIME_MS,
  sameBoot: true,
  sameModel: true,
  sameInstructions: true,
  sameToolList: true,
  sameLead: true,
  sameMembers: true,
  sameLists: true,
  sameBudgets: true,
  sameRecipes: true,
  sameZone: true,
  paused: false,
  sameStanding: true,
  indexLinesChanged: 40,
  missed: false,
};

describe("decides carry only when every condition holds", () => {
  it.each([
    ["off", { enabled: false, provider: "codex" }],
    ["provider", { provider: "codex", ownerThread: false }],
    ["thread", { ownerThread: false, sameChat: false }],
    ["chat", { sameChat: false, previousCompleted: false }],
    ["marked", { marked: true, previousCompleted: false }],
    ["ended", { previousCompleted: false, foreignRun: true }],
    ["foreign_run", { foreignRun: true, gapMs: null }],
    ["expired", { gapMs: CARRY_LIFETIME_MS + 1, companyGapMs: 1_000, sameBoot: false }],
    ["expired", { companyGapMs: CARRY_LIFETIME_MS + 1, gapMs: 1_000 }],
    ["expired", { companyGapMs: -1 }],
    ["expired", { companyGapMs: null }],
    ["boot", { sameBoot: false, sameModel: false }],
    ["model", { sameModel: false, sameInstructions: false }],
    ["instructions", { sameInstructions: false, sameToolList: false }],
    ["tool_list", { sameToolList: false, sameLead: false }],
    ["lead", { sameLead: false, sameMembers: false }],
    ["members", { sameMembers: false, sameLists: false }],
    ["lists", { sameLists: false, paused: true }],
    ["paused", { paused: true, sameStanding: false }],
    ["standing", { sameStanding: false, indexLinesChanged: 41 }],
    ["index", { indexLinesChanged: 41, missed: true }],
    ["missed", { missed: true }],
  ] satisfies ReadonlyArray<readonly [string, Partial<CarryFacts>]>)(
    "%s wins over later failures",
    (reason, patch) => {
      expect(decideCarry({ ...clean, ...patch })).toEqual({ carry: false, reason });
    },
  );

  it("a session started under the system layout starts fresh for instructions under the block layout", () => {
    const systemStamp = { instructions: "a".repeat(64) };
    const blockStamp = { instructions: "b".repeat(64) };
    const nextWake = (previous: { instructions: string }) =>
      decideCarry({
        ...clean,
        sameInstructions: previous.instructions === blockStamp.instructions,
      });

    expect(nextWake(systemStamp)).toEqual({ carry: false, reason: "instructions" });
    expect(nextWake(blockStamp)).toEqual({ carry: true });
  });

  const limit = CARRY_LIFETIME_MS;
  it.each([
    ["wall time over", limit + 1, limit - 1, { carry: false, reason: "expired" }],
    ["company time over", limit - 1, limit + 1, { carry: false, reason: "expired" }],
    ["both under", limit - 1, limit - 1, { carry: true }],
  ] as const)(
    "a session idle past the limit by either clock starts fresh for expired (%s)",
    (_, gapMs, companyGapMs, expected) => {
      const facts = { ...clean, gapMs, companyGapMs };
      expect(decideCarry(facts)).toEqual(expected);
      expect(decideCarry({ ...facts, compactedSince: true })).toEqual(
        expected.carry ? { carry: true, refill: true } : expected,
      );
    },
  );

  it("carries at both inclusive limits", () => {
    expect(decideCarry(clean)).toEqual({ carry: true });
  });
});

effectIt.effect("starts fresh when budgets, recipes or the owner time zone changes", () =>
  Effect.sync(() => {
    const unchanged = { ...clean, sameBudgets: true, sameRecipes: true, sameZone: true };
    for (const [key, reason] of [
      ["sameBudgets", "budgets"],
      ["sameRecipes", "recipes"],
      ["sameZone", "zone"],
    ] as const) {
      expect(decideCarry({ ...unchanged, [key]: false })).toEqual({ carry: false, reason });
    }
  }),
);

effectIt.effect("size wins over boot and accepts the inclusive limit", () =>
  Effect.sync(() => {
    const atLimit = { ...clean, contextTokens: 100_000, compactAtTokens: 100_000 };
    expect(decideCarry(atLimit)).toEqual({ carry: true });
    expect(
      decideCarry({
        ...atLimit,
        contextTokens: 100_001,
        sameBoot: false,
      }),
    ).toEqual({
      carry: false,
      reason: "size",
    });
  }),
);

effectIt.effect("refills the session after compaction", () =>
  Effect.sync(() => {
    const compacted = { ...clean, compactedSince: true };
    expect(decideCarry(compacted)).toEqual({ carry: true, refill: true });
    expect(decideCarry({ ...compacted, missed: true })).toEqual({
      carry: false,
      reason: "missed",
    });
  }),
);

effectIt.effect("names the lane, mark source and ending behind a refusal", () =>
  Effect.gen(function* () {
    yield* seedCarry;
    yield* wake("tidewater-first");
    const sql = yield* SqlClient.SqlClient;
    const [prior] = yield* sql<{ threadId: ThreadId; wakeupId: KinWakeupId }>`
      SELECT thread_id AS "threadId", wakeup_id AS "wakeupId" FROM kin_wakeups`;
    const wakeupId = KinWakeupId.make("tidewater-next");
    const now = yield* Clock.currentTimeMillis;
    const input = {
      threadId: prior!.threadId,
      ownerThread: true,
      driver: "claudeAgent",
      model: selection,
      instructionsSha: null,
      bootId: "fixture",
      toolListSha: null,
      prompt: fingerprintPrompt([], undefined),
      enabled: false,
      now,
      wallNow: now,
      stopRevision: 0,
    };
    const wakeup = { orgId, agentId, wakeupId };
    const compare = carryFacts(wakeup, input);
    const withoutUpkeep = yield* compare;
    yield* sql`INSERT INTO kin_wakeups (org_id, agent_id, wakeup_id, model, kind,
      started_at, ended_at, last_request_at, last_request_kin_at, status, event_ids)
      VALUES (${orgId}, ${agentId}, 'tidewater-upkeep', ${selection.model}, 'upkeep',
        ${now}, ${now}, ${now}, ${now}, 'completed', '[]')`;
    const withUpkeep = yield* compare;
    expect(withUpkeep.previousWakeupId).toBe(prior!.wakeupId);
    expect(withUpkeep.facts.gapMs).toBe(withoutUpkeep.facts.gapMs);
    expect(withUpkeep.facts.companyGapMs).toBe(withoutUpkeep.facts.companyGapMs);
    for (const lane of ["bills", "review", "triage"] as const) {
      const confined = yield* carryFacts(wakeup, {
        ...input,
        threadId: ThreadId.make(`kin-shared:${lane}:fixture`),
        ownerThread: false,
      });
      expect(confined.diagnostics).toMatchObject({ lane, endedDetail: "no_stamp" });
    }
    yield* sql`INSERT INTO kin_wakeup_outside_reads (org_id, wakeup_id, read_at, source)
      VALUES (${orgId}, ${wakeupId}, 1, 'mail')`;
    const marked = yield* compare;
    expect(marked.diagnostics).toEqual({
      lane: "owner",
      markSource: undefined,
      endedDetail: undefined,
    });
    expect(marked.facts.marked).toBe(false);
    yield* sql`UPDATE kin_events SET json = json_set(json, '$.subject', json('{"approved":true}'))
      WHERE org_id = ${orgId} AND wakeup_id = ${prior!.wakeupId}`;
    expect((yield* compare).diagnostics.markSource).toBe("approved_draft");
    yield* sql`UPDATE kin_wakeups SET status = 'failed' WHERE wakeup_id = ${prior!.wakeupId}`;
    const failed = yield* compare;
    expect(failed.diagnostics.endedDetail).toBe("failed");
    expect(failed.diagnostics.markSource).toBe("approved_draft");
    expect(decideCarry({ ...failed.facts, enabled: true })).toEqual({
      carry: false,
      reason: "marked",
    });
    yield* sql`UPDATE kin_wakeups SET status = 'completed',
      carry_json = json_set(carry_json, '$.sessionStart', 'missing-session')
      WHERE wakeup_id = ${prior!.wakeupId}`;
    const missing = yield* compare;
    expect(missing.diagnostics.endedDetail).toBe("session_missing");
    expect(missing.facts.previousCompleted).toBe(false);
  }).pipe(Effect.provide(harness()), provideDeterministicTestRuntime),
);
