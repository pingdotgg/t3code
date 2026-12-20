import type { PullRequestCheck, PullRequestDetail } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it } from "vite-plus/test";

import {
  preferredPullRequestMergeAction,
  resolvePullRequestDetailChecks,
} from "./pullRequestChecks.ts";

const detail = (overrides: Partial<PullRequestDetail> = {}): PullRequestDetail =>
  ({ title: "Cache the title", state: "open", checks: [], ...overrides }) as PullRequestDetail;

describe("preferredPullRequestMergeAction", () => {
  it("prefers auto-merge only while a required Forgejo check is neutral", () => {
    const ci: PullRequestCheck = { name: "ci", status: "success", description: null, url: null };
    const queue: PullRequestCheck = { ...ci, name: "gitea-mq", required: true, status: "neutral" };
    const waiting = detail({
      provider: SourceControlProviderKind.make("forgejo"),
      autoMergeEnabled: false,
      checks: [ci, queue],
    });
    expect(preferredPullRequestMergeAction(waiting, true)).toBe("enable-auto-merge");
    expect(preferredPullRequestMergeAction(waiting, false)).toBe("merge");
    expect(
      preferredPullRequestMergeAction(
        { ...waiting, provider: SourceControlProviderKind.make("github") },
        true,
      ),
    ).toBe("merge");
    expect(
      preferredPullRequestMergeAction(
        { ...waiting, checks: [ci, { ...queue, status: "success" }] },
        true,
      ),
    ).toBe("merge");
  });
});

describe("resolvePullRequestDetailChecks", () => {
  it("uses fresh checks for detail counts without replacing other PR fields", () => {
    const pending = (name: string): PullRequestCheck => ({
      name,
      status: "pending",
      url: null,
      description: null,
    });
    const original = detail({ checks: [pending("build"), pending("test")] });
    const checks = [pending("build"), { ...pending("test"), status: "success" as const }];
    expect(resolvePullRequestDetailChecks(original, { state: "closed", checks }, true)).toEqual({
      ...original,
      state: "closed",
      checks,
    });
    expect(resolvePullRequestDetailChecks(original, { state: "closed", checks }, false)).toBe(
      original,
    );
    expect(resolvePullRequestDetailChecks(original, null, true)).toBe(original);
    expect(resolvePullRequestDetailChecks(null, { state: "closed", checks }, true)).toBeNull();
  });

  it("keeps newer checks when an older cached detail arrives later", () => {
    const pending: PullRequestCheck = {
      name: "build",
      status: "pending",
      url: null,
      description: null,
    };
    const cached = detail({ observedAt: 1_000, checks: [pending], workflowApprovalsRequired: 1 });
    const checks = {
      state: "open" as const,
      checks: [{ ...pending, status: "success" as const }],
      observedAt: 2_000,
      workflowApprovalsRequired: 0,
    };
    const resolved = resolvePullRequestDetailChecks(cached, checks, false);
    expect(resolved?.checks).toEqual(checks.checks);
    expect(resolved?.workflowApprovalsRequired).toBe(0);
    expect(
      resolvePullRequestDetailChecks(cached, { ...checks, workflowApprovalsRequired: 2 }, false)
        ?.workflowApprovalsRequired,
    ).toBe(2);
    expect(resolved?.observedAt).toBe(1_000);
    expect(
      resolvePullRequestDetailChecks(cached, { state: checks.state, checks: checks.checks }, true)
        ?.workflowApprovalsRequired,
    ).toBe(0);
    expect(
      resolvePullRequestDetailChecks(
        cached,
        {
          state: checks.state,
          checks: [{ ...pending, status: "action-required", placeholder: true }],
        },
        true,
      )?.workflowApprovalsRequired,
    ).toBe(1);
    const refreshed = detail({ observedAt: 3_000, checks: [pending] });
    expect(resolvePullRequestDetailChecks(refreshed, checks, true)).toBe(refreshed);
  });
});
