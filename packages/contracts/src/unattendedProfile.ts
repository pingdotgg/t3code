// Unattended-work profiles: least-privilege guardrails for bots that run without a
// person watching. The budget math is pure and measurable - run count, duration,
// concurrency - because providers do not all report reliable dollar cost.
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import type { BotApprovalMode } from "./bot.ts";
import type { RuntimeMode } from "./providerPolicy.ts";

export const UnattendedIntegrationAccess = Schema.Literals([
  "read_only",
  "draft_with_approval",
  "write_with_approval",
]);
export type UnattendedIntegrationAccess = typeof UnattendedIntegrationAccess.Type;

export const UnattendedWorkProfile = Schema.Struct({
  enabled: Schema.Boolean,
  integrationAccess: UnattendedIntegrationAccess,
  identityLabel: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
  maxRunsPerDay: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
  maxDurationMinutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 240 })),
  maxConcurrentRuns: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  requireApprovalForExternalWrites: Schema.Boolean,
});
export type UnattendedWorkProfile = typeof UnattendedWorkProfile.Type;

export const DEFAULT_UNATTENDED_WORK_PROFILE: UnattendedWorkProfile = {
  enabled: false,
  integrationAccess: "read_only",
  maxRunsPerDay: 10,
  maxDurationMinutes: 15,
  maxConcurrentRuns: 1,
  requireApprovalForExternalWrites: true,
};

export const UNATTENDED_ROLLING_WINDOW_MS = 24 * 60 * 60 * 1000;

export type UnattendedBudgetVerdict = {
  readonly allowed: boolean;
  readonly code?: "max_concurrency_reached" | "max_runs_reached";
  readonly message?: string;
  readonly remainingRunsToday: number;
  readonly effectiveRuntimeCeiling: "approval-required" | "auto";
  readonly costBudgetNotice: string | null;
};

/**
 * The broadest runtime mode an unattended-profile run may launch with. Read-only
 * or approval-gated integrations cap at approval-required; anything else caps at
 * auto — never auto-accept-edits-free full access.
 */
export const unattendedRuntimeCeiling = (
  profile: UnattendedWorkProfile,
): Extract<RuntimeMode, "approval-required" | "auto"> =>
  profile.integrationAccess === "read_only" || profile.requireApprovalForExternalWrites
    ? "approval-required"
    : "auto";

/**
 * The measurable-budget check. A run is never promised a dollar cap: when the
 * provider does not report reliable cost, only the count, duration, and
 * concurrency limits below are enforced, and the notice says so.
 */
export const evaluateUnattendedBudget = (input: {
  readonly profile: UnattendedWorkProfile;
  readonly recentRunTimestampsMs: ReadonlyArray<number>;
  readonly activeRunCount: number;
  readonly nowMs: number;
  readonly providerReportsCost: boolean;
}): UnattendedBudgetVerdict => {
  const { profile, nowMs } = input;
  const windowStart = nowMs - UNATTENDED_ROLLING_WINDOW_MS;
  const runsInWindow = input.recentRunTimestampsMs.filter(
    (timestamp) => timestamp >= windowStart && timestamp <= nowMs,
  ).length;
  const effectiveRuntimeCeiling: UnattendedBudgetVerdict["effectiveRuntimeCeiling"] =
    unattendedRuntimeCeiling(profile);
  const costBudgetNotice = input.providerReportsCost
    ? null
    : "This provider does not report reliable dollar cost. Only run count, duration, and concurrency caps are enforced.";
  const remainingRunsToday = Math.max(0, profile.maxRunsPerDay - runsInWindow);

  if (input.activeRunCount >= profile.maxConcurrentRuns) {
    return {
      allowed: false,
      code: "max_concurrency_reached",
      message: `This bot already has ${input.activeRunCount} active run${input.activeRunCount === 1 ? "" : "s"}; its unattended profile allows at most ${profile.maxConcurrentRuns} at once.`,
      remainingRunsToday,
      effectiveRuntimeCeiling,
      costBudgetNotice,
    };
  }
  if (runsInWindow >= profile.maxRunsPerDay) {
    return {
      allowed: false,
      code: "max_runs_reached",
      message: `This bot already ran ${runsInWindow} times in the last 24 hours; its unattended profile allows at most ${profile.maxRunsPerDay} runs per day.`,
      remainingRunsToday: 0,
      effectiveRuntimeCeiling,
      costBudgetNotice,
    };
  }
  return {
    allowed: true,
    remainingRunsToday,
    effectiveRuntimeCeiling,
    costBudgetNotice,
  };
};

const INTEGRATION_LINE: Record<UnattendedIntegrationAccess, string> = {
  read_only:
    "Integrations are read-only: never write, post, merge, delete, or send anything to an external service.",
  draft_with_approval:
    "Integrations are draft-only: you may prepare drafts, but nothing is published or sent without separate human approval.",
  write_with_approval:
    "Integration writes require separate human approval before anything is published or sent.",
};

/** Standing constraints appended to the bot's instructions for unattended runs. */
export const unattendedProfileInstructions = (profile: UnattendedWorkProfile): string => {
  const lines = [
    "You are running unattended under a work profile with these standing constraints:",
    `- ${INTEGRATION_LINE[profile.integrationAccess]}`,
  ];
  if (profile.identityLabel !== undefined) {
    lines.push(
      `- Act only under the least-privilege identity "${profile.identityLabel}"; never use a broader identity or token.`,
    );
  }
  if (profile.requireApprovalForExternalWrites) {
    lines.push(
      "- Every external write requires separate human approval, even if a tool would let you skip it.",
    );
  }
  lines.push(
    `- Measurable limits: at most ${profile.maxRunsPerDay} runs per 24 hours, ${profile.maxDurationMinutes} minutes per run, ${profile.maxConcurrentRuns} concurrent run${profile.maxConcurrentRuns === 1 ? "" : "s"}. Finish within your time budget.`,
  );
  return lines.join("\n");
};

/** Full access is never allowed under an active unattended profile. */
export const validateUnattendedBotApprovalMode = (
  approvalMode: BotApprovalMode,
  profile: UnattendedWorkProfile | undefined,
): string | null =>
  profile?.enabled === true && approvalMode === "full"
    ? "Unattended guardrails cannot be used with Full access. Switch approval mode to Ask or Auto-safe."
    : null;
