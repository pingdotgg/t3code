import type { StretchInitiator } from "@t3tools/contracts";

export type StretchPauseReason =
  | "max_total_delegates"
  | "stretch_uncached_token_budget"
  | "max_runs";

export type StretchBudgetFsmState =
  | {
      readonly status: "active";
      readonly initiator: StretchInitiator;
      readonly liveDelegates: number;
      readonly totalDelegates: number;
      readonly runsCount: number;
      readonly uncachedTokensUsed: number;
      readonly recordedRunIds: ReadonlySet<string>;
    }
  | {
      readonly status: "paused";
      readonly initiator: StretchInitiator;
      readonly liveDelegates: number;
      readonly totalDelegates: number;
      readonly runsCount: number;
      readonly uncachedTokensUsed: number;
      readonly recordedRunIds: ReadonlySet<string>;
      readonly pauseReason: StretchPauseReason;
      readonly pauseToken: string;
    }
  | {
      readonly status: "continued";
      readonly initiator: StretchInitiator;
      readonly liveDelegates: number;
      readonly totalDelegates: number;
      readonly runsCount: number;
      readonly uncachedTokensUsed: number;
      readonly recordedRunIds: ReadonlySet<string>;
      readonly pauseReason: StretchPauseReason;
    };

export interface StretchAcquireDecisionInput {
  readonly paused: boolean;
  readonly depth: number;
  readonly maxDepth: number;
  readonly liveDelegates: number;
  readonly maxLiveDelegates: number;
  readonly totalDelegates: number;
  readonly maxTotalDelegates: number;
}

export type StretchAcquireDecision =
  | { readonly action: "acquire" }
  | { readonly action: "refuse_max_depth" }
  | { readonly action: "refuse_paused" }
  | { readonly action: "pause_max_total_delegates" }
  | { readonly action: "refuse_max_live_delegates" };

export function evaluateAcquireDelegateLease(
  input: StretchAcquireDecisionInput,
): StretchAcquireDecision {
  if (input.depth >= input.maxDepth) return { action: "refuse_max_depth" };
  if (input.paused) return { action: "refuse_paused" };
  if (input.totalDelegates >= input.maxTotalDelegates) {
    return { action: "pause_max_total_delegates" };
  }
  if (input.liveDelegates >= input.maxLiveDelegates) {
    return { action: "refuse_max_live_delegates" };
  }
  return { action: "acquire" };
}

function effectiveMaxRunsForInitiator(
  initiator: StretchInitiator,
  maxRunsPerStretch: number,
  maxUnattendedRunsPerStretch?: number,
): number {
  return initiator === "user"
    ? maxRunsPerStretch
    : Math.min(maxRunsPerStretch, maxUnattendedRunsPerStretch ?? maxRunsPerStretch);
}

export function evaluateTurnUsagePause(input: {
  readonly initiator: StretchInitiator;
  readonly alreadyPaused: boolean;
  readonly runsCount: number;
  readonly uncachedTokensUsed: number;
  readonly maxRunsPerStretch: number;
  readonly maxUnattendedRunsPerStretch?: number;
  readonly stretchUncachedTokenBudget?: number;
}): StretchPauseReason | null {
  if (input.alreadyPaused) return null;
  if (
    input.stretchUncachedTokenBudget !== undefined &&
    input.uncachedTokensUsed >= input.stretchUncachedTokenBudget
  ) {
    return "stretch_uncached_token_budget";
  }
  const maxRuns = effectiveMaxRunsForInitiator(
    input.initiator,
    input.maxRunsPerStretch,
    input.maxUnattendedRunsPerStretch,
  );
  if (input.runsCount >= maxRuns) {
    return "max_runs";
  }
  return null;
}

export function transitionStretchBudget(
  state: StretchBudgetFsmState,
  event:
    | {
        readonly type: "acquire";
        readonly depth: number;
        readonly maxDepth: number;
        readonly maxLiveDelegates: number;
        readonly maxTotalDelegates: number;
        readonly pauseToken: string;
      }
    | { readonly type: "release" }
    | {
        readonly type: "record_usage";
        readonly runId?: string;
        readonly uncachedTokens: number;
        readonly maxRunsPerStretch: number;
        readonly maxUnattendedRunsPerStretch?: number;
        readonly stretchUncachedTokenBudget?: number;
        readonly pauseToken: string;
      }
    | { readonly type: "continue"; readonly pauseToken: string },
): {
  readonly state: StretchBudgetFsmState;
  readonly outcome:
    | "acquired"
    | "released"
    | "usage_recorded"
    | "usage_deduped"
    | "paused"
    | "continued"
    | "refused";
} {
  switch (event.type) {
    case "acquire": {
      const decision = evaluateAcquireDelegateLease({
        paused: state.status !== "active",
        depth: event.depth,
        maxDepth: event.maxDepth,
        liveDelegates: state.liveDelegates,
        maxLiveDelegates: event.maxLiveDelegates,
        totalDelegates: state.totalDelegates,
        maxTotalDelegates: event.maxTotalDelegates,
      });
      if (decision.action === "acquire") {
        return {
          outcome: "acquired",
          state: {
            ...state,
            liveDelegates: state.liveDelegates + 1,
            totalDelegates: state.totalDelegates + 1,
          },
        };
      }
      if (decision.action === "pause_max_total_delegates" && state.status === "active") {
        return {
          outcome: "paused",
          state: {
            ...state,
            status: "paused",
            pauseReason: "max_total_delegates",
            pauseToken: event.pauseToken,
          },
        };
      }
      return { outcome: "refused", state };
    }
    case "release":
      return {
        outcome: "released",
        state: { ...state, liveDelegates: Math.max(0, state.liveDelegates - 1) },
      };
    case "record_usage": {
      if (event.runId !== undefined && state.recordedRunIds.has(event.runId)) {
        return { outcome: "usage_deduped", state };
      }
      const nextRuns = state.runsCount + 1;
      const nextTokens = state.uncachedTokensUsed + Math.max(0, Math.trunc(event.uncachedTokens));
      const nextIds =
        event.runId === undefined
          ? state.recordedRunIds
          : new Set([...state.recordedRunIds, event.runId]);
      const base = {
        ...state,
        runsCount: nextRuns,
        uncachedTokensUsed: nextTokens,
        recordedRunIds: nextIds,
      };
      if (state.status !== "active") {
        return { outcome: "paused", state: base };
      }
      const reason = evaluateTurnUsagePause({
        initiator: state.initiator,
        alreadyPaused: false,
        runsCount: nextRuns,
        uncachedTokensUsed: nextTokens,
        maxRunsPerStretch: event.maxRunsPerStretch,
        ...(event.maxUnattendedRunsPerStretch === undefined
          ? {}
          : { maxUnattendedRunsPerStretch: event.maxUnattendedRunsPerStretch }),
        ...(event.stretchUncachedTokenBudget === undefined
          ? {}
          : { stretchUncachedTokenBudget: event.stretchUncachedTokenBudget }),
      });
      if (reason !== null) {
        return {
          outcome: "paused",
          state: { ...base, status: "paused", pauseReason: reason, pauseToken: event.pauseToken },
        };
      }
      return { outcome: "usage_recorded", state: base };
    }
    case "continue": {
      if (
        state.status !== "paused" ||
        event.pauseToken.trim().length === 0 ||
        event.pauseToken !== state.pauseToken
      ) {
        return { outcome: "refused", state };
      }
      return {
        outcome: "continued",
        state: {
          status: "continued",
          initiator: state.initiator,
          liveDelegates: state.liveDelegates,
          totalDelegates: state.totalDelegates,
          runsCount: state.runsCount,
          uncachedTokensUsed: state.uncachedTokensUsed,
          recordedRunIds: state.recordedRunIds,
          pauseReason: state.pauseReason,
        },
      };
    }
  }
}
