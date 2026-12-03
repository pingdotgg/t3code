import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_UNATTENDED_WORK_PROFILE,
  evaluateUnattendedBudget,
  UNATTENDED_ROLLING_WINDOW_MS,
  unattendedProfileInstructions,
  validateUnattendedBotApprovalMode,
  type UnattendedWorkProfile,
} from "./unattendedProfile.ts";

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-01-05T12:00:00.000Z");

const profile = (over: Partial<UnattendedWorkProfile> = {}): UnattendedWorkProfile => ({
  ...DEFAULT_UNATTENDED_WORK_PROFILE,
  enabled: true,
  ...over,
});

describe("DEFAULT_UNATTENDED_WORK_PROFILE", () => {
  it("defaults to read-only with external-write approval required", () => {
    expect(DEFAULT_UNATTENDED_WORK_PROFILE.integrationAccess).toBe("read_only");
    expect(DEFAULT_UNATTENDED_WORK_PROFILE.requireApprovalForExternalWrites).toBe(true);
    expect(DEFAULT_UNATTENDED_WORK_PROFILE.enabled).toBe(false);
  });
});

describe("evaluateUnattendedBudget", () => {
  it("allows a run within every limit", () => {
    const verdict = evaluateUnattendedBudget({
      profile: profile(),
      recentRunTimestampsMs: [NOW - HOUR],
      activeRunCount: 0,
      nowMs: NOW,
      providerReportsCost: true,
    });
    expect(verdict.allowed).toBe(true);
    expect(verdict.remainingRunsToday).toBe(9);
    expect(verdict.costBudgetNotice).toBeNull();
  });

  it("rejects when the rolling 24h count reaches maxRunsPerDay", () => {
    const verdict = evaluateUnattendedBudget({
      profile: profile({ maxRunsPerDay: 2 }),
      recentRunTimestampsMs: [NOW - HOUR, NOW - 2 * HOUR],
      activeRunCount: 0,
      nowMs: NOW,
      providerReportsCost: true,
    });
    expect(verdict.allowed).toBe(false);
    expect(verdict.code).toBe("max_runs_reached");
    expect(verdict.remainingRunsToday).toBe(0);
  });

  it("prunes timestamps older than 24 hours", () => {
    const verdict = evaluateUnattendedBudget({
      profile: profile({ maxRunsPerDay: 1 }),
      recentRunTimestampsMs: [NOW - UNATTENDED_ROLLING_WINDOW_MS - 1000],
      activeRunCount: 0,
      nowMs: NOW,
      providerReportsCost: true,
    });
    expect(verdict.allowed).toBe(true);
    expect(verdict.remainingRunsToday).toBe(1);
  });

  it("rejects when active runs reach maxConcurrentRuns", () => {
    const verdict = evaluateUnattendedBudget({
      profile: profile({ maxConcurrentRuns: 1 }),
      recentRunTimestampsMs: [],
      activeRunCount: 1,
      nowMs: NOW,
      providerReportsCost: true,
    });
    expect(verdict.allowed).toBe(false);
    expect(verdict.code).toBe("max_concurrency_reached");
    expect(verdict.message).toContain("at most 1 at once");
  });

  it("caps the runtime ceiling at approval-required for read-only or external-write approval", () => {
    for (const candidate of [
      profile({ integrationAccess: "read_only", requireApprovalForExternalWrites: false }),
      profile({ integrationAccess: "write_with_approval", requireApprovalForExternalWrites: true }),
    ]) {
      const verdict = evaluateUnattendedBudget({
        profile: candidate,
        recentRunTimestampsMs: [],
        activeRunCount: 0,
        nowMs: NOW,
        providerReportsCost: true,
      });
      expect(verdict.effectiveRuntimeCeiling).toBe("approval-required");
    }
    const auto = evaluateUnattendedBudget({
      profile: profile({
        integrationAccess: "write_with_approval",
        requireApprovalForExternalWrites: false,
      }),
      recentRunTimestampsMs: [],
      activeRunCount: 0,
      nowMs: NOW,
      providerReportsCost: true,
    });
    expect(auto.effectiveRuntimeCeiling).toBe("auto");
    expect(auto.effectiveRuntimeCeiling).not.toBe("full-access");
  });

  it("states honestly when the provider reports no reliable cost", () => {
    const verdict = evaluateUnattendedBudget({
      profile: profile(),
      recentRunTimestampsMs: [],
      activeRunCount: 0,
      nowMs: NOW,
      providerReportsCost: false,
    });
    expect(verdict.costBudgetNotice).toContain("does not report reliable dollar cost");
    expect(verdict.costBudgetNotice).toContain("run count, duration, and concurrency");
  });
});

describe("validateUnattendedBotApprovalMode", () => {
  it("rejects full access under an active profile", () => {
    expect(validateUnattendedBotApprovalMode("full", profile())).toContain("Full access");
  });

  it("allows ask and auto-safe under an active profile", () => {
    expect(validateUnattendedBotApprovalMode("ask", profile())).toBeNull();
    expect(validateUnattendedBotApprovalMode("auto-safe", profile())).toBeNull();
  });

  it("allows full access when the profile is disabled or absent", () => {
    expect(validateUnattendedBotApprovalMode("full", profile({ enabled: false }))).toBeNull();
    expect(validateUnattendedBotApprovalMode("full", undefined)).toBeNull();
  });
});

describe("unattendedProfileInstructions", () => {
  it("mentions read-only, the identity label, and the measurable limits", () => {
    const text = unattendedProfileInstructions(
      profile({ identityLabel: "github-triage-readonly" as never, maxRunsPerDay: 4 }),
    );
    expect(text).toContain("read-only");
    expect(text).toContain("github-triage-readonly");
    expect(text).toContain("4 runs per 24 hours");
    expect(text).toContain("separate human approval");
  });
});
