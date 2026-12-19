import { describe, expect, it } from "@effect/vitest";
import type { McpApprovalStatus, StretchInitiator } from "@t3tools/contracts";

import {
  canTransitionMcpApprovalStatus,
  evaluateMcpApprovalDecision,
  evaluateMcpExecutionClaim,
  isTerminalMcpApprovalStatus,
} from "../mcpGovernance/McpApprovalStateMachine.ts";
import {
  transitionStretchBudget,
  type StretchBudgetFsmState,
} from "../stretchBudgets/StretchBudgetStateMachine.ts";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Control-plane FSM property invariants", () => {
  it("enforces StretchBudget lease bounds, runId idempotency, and single-use pauseToken over 500 seeded sequences", () => {
    const rng = mulberry32(0x572e7c4);
    const initiators: ReadonlyArray<StretchInitiator> = [
      "user",
      "scheduled",
      "workflow",
      "delegated",
      "peer",
      "outside_client",
    ];
    const runPool = ["r1", "r2", "r3", "r4", "r5"] as const;

    for (let trial = 0; trial < 500; trial++) {
      const maxLive = 1 + Math.floor(rng() * 3);
      const maxTotal = maxLive + Math.floor(rng() * 4);
      const maxRuns = 1 + Math.floor(rng() * 4);
      const maxDepth = 1 + Math.floor(rng() * 3);
      const tokenBudget = 100 + Math.floor(rng() * 400);
      let state: StretchBudgetFsmState = {
        status: "active",
        initiator: initiators[Math.floor(rng() * initiators.length)]!,
        liveDelegates: 0,
        totalDelegates: 0,
        runsCount: 0,
        uncachedTokensUsed: 0,
        recordedRunIds: new Set(),
      };
      let issuedToken: string | null = null;
      let consumedToken = false;

      for (let step = 0; step < 30; step++) {
        const pick = rng();
        const prev = state;
        let result;
        if (pick < 0.35) {
          result = transitionStretchBudget(state, {
            type: "acquire",
            depth: Math.floor(rng() * (maxDepth + 1)),
            maxDepth,
            maxLiveDelegates: maxLive,
            maxTotalDelegates: maxTotal,
            pauseToken: `tok-${trial}-${step}`,
          });
          if (result.outcome === "acquired") {
            expect(prev.status).toBe("active");
          }
        } else if (pick < 0.55) {
          result = transitionStretchBudget(state, { type: "release" });
        } else if (pick < 0.85) {
          const runId = runPool[Math.floor(rng() * runPool.length)]!;
          const alreadySeen = prev.recordedRunIds.has(runId);
          result = transitionStretchBudget(state, {
            type: "record_usage",
            runId,
            uncachedTokens: Math.floor(rng() * 150),
            maxRunsPerStretch: maxRuns,
            stretchUncachedTokenBudget: tokenBudget,
            pauseToken: `tok-${trial}-${step}`,
          });
          if (alreadySeen) {
            expect(result.outcome).toBe("usage_deduped");
            expect(result.state.runsCount).toBe(prev.runsCount);
          }
        } else {
          const useToken =
            issuedToken !== null && rng() > 0.25 ? issuedToken : `wrong-${trial}-${step}`;
          result = transitionStretchBudget(state, { type: "continue", pauseToken: useToken });
          if (result.outcome === "continued") {
            expect(consumedToken).toBe(false);
            expect(prev.status).toBe("paused");
            consumedToken = true;
          }
        }

        state = result.state;
        if (state.status === "paused" && issuedToken === null) {
          issuedToken = state.pauseToken;
        }
        expect(state.liveDelegates).toBeGreaterThanOrEqual(0);
        expect(state.liveDelegates).toBeLessThanOrEqual(maxLive);
        expect(state.totalDelegates).toBeLessThanOrEqual(maxTotal);
        expect(state.runsCount).toBe(state.recordedRunIds.size);
      }
    }
  });

  it("enforces McpApproval terminal absorption, hash/scope binding, and at-most-once execution over 500 seeded sequences", () => {
    const rng = mulberry32(0xa99207a1);
    const allStatuses: ReadonlyArray<McpApprovalStatus> = [
      "pending",
      "approved",
      "denied",
      "expired",
      "refused_at_execution",
      "executed",
    ];

    for (const from of allStatuses) {
      if (isTerminalMcpApprovalStatus(from)) {
        for (const to of allStatuses) {
          expect(canTransitionMcpApprovalStatus(from, to)).toBe(false);
        }
      }
    }

    for (let trial = 0; trial < 500; trial++) {
      let status: McpApprovalStatus = "pending";
      let executedAt: string | null = null;
      let execCount = 0;
      const expiresAtMs = 1_000;
      let nowMs = 500;
      let storedHashMatches = true;
      let expectedHashMatches = true;
      let scopeValid = true;

      for (let step = 0; step < 25; step++) {
        const pick = rng();
        if (pick < 0.2) nowMs += 300;
        else if (pick < 0.3) storedHashMatches = false;
        else if (pick < 0.4) expectedHashMatches = false;
        else if (pick < 0.5) scopeValid = false;
        else if (pick < 0.72) {
          const decision = evaluateMcpApprovalDecision({
            status,
            decision: rng() > 0.3 ? "approve" : "deny",
            nowMs,
            expiresAtMs,
          });
          if (decision.ok) {
            expect(status).toBe("pending");
            expect(nowMs).toBeLessThanOrEqual(expiresAtMs);
            status = decision.nextStatus;
          } else if (decision.expire) {
            status = "expired";
          }
        } else {
          const claim = evaluateMcpExecutionClaim({
            status,
            executedAt,
            nowMs,
            expiresAtMs,
            storedHashMatches,
            expectedHashMatches,
            scopeValid,
          });
          if (claim.ok) {
            expect(status).toBe("approved");
            expect(execCount).toBe(0);
            expect(nowMs).toBeLessThanOrEqual(expiresAtMs);
            expect(storedHashMatches).toBe(true);
            expect(expectedHashMatches).toBe(true);
            expect(scopeValid).toBe(true);
            status = "executed";
            executedAt = String(nowMs);
            execCount += 1;
          } else if (claim.nextStatus !== null) {
            status = claim.nextStatus;
          }
        }
        expect(execCount).toBeLessThanOrEqual(1);
        if (status === "expired") expect(execCount).toBe(0);
      }
    }
  });
});
