import type { PullRequestCheck, PullRequestDetail } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isFailingPullRequestCheck,
  pullRequestCheckCapabilities,
  resolveLivePullRequestCheck,
  resolvePullRequestDetailChecks,
} from "./pullRequestChecks.ts";

const detail = (overrides: Partial<PullRequestDetail> = {}): PullRequestDetail =>
  ({ title: "Cache the title", state: "open", checks: [], ...overrides }) as PullRequestDetail;

describe("isFailingPullRequestCheck", () => {
  it("matches non-placeholder failure and cancelled checks only", () => {
    expect(isFailingPullRequestCheck({ status: "failure" })).toBe(true);
    expect(isFailingPullRequestCheck({ status: "cancelled" })).toBe(true);
    expect(isFailingPullRequestCheck({ status: "failure", placeholder: true })).toBe(false);
    expect(isFailingPullRequestCheck({ status: "pending" })).toBe(false);
    expect(isFailingPullRequestCheck({ status: "success" })).toBe(false);
  });
});

describe("pullRequestCheckCapabilities", () => {
  const openDetail = {
    state: "open" as const,
    capabilities: { checkLogs: true, rerunChecks: true } as PullRequestDetail["capabilities"],
    viewerPermissions: { rerunChecks: true } as PullRequestDetail["viewerPermissions"],
  };
  const supportedServer = { pullRequestCheckLogs: true, pullRequestRerunChecks: true };

  it("fails closed when server capabilities are missing or disabled", () => {
    expect(
      pullRequestCheckCapabilities({
        detail: openDetail,
        serverCapabilities: undefined,
        canRerunScope: true,
      }),
    ).toEqual({ canReadCheckLogs: false, canRerunChecks: false });
    expect(
      pullRequestCheckCapabilities({
        detail: openDetail,
        serverCapabilities: { pullRequestCheckLogs: false, pullRequestRerunChecks: false },
        canRerunScope: true,
      }),
    ).toEqual({ canReadCheckLogs: false, canRerunChecks: false });
  });

  it("gates check logs and reruns on state, host capabilities, viewer permissions, scope, and connection", () => {
    expect(
      pullRequestCheckCapabilities({
        detail: openDetail,
        serverCapabilities: supportedServer,
        canRerunScope: true,
      }),
    ).toEqual({ canReadCheckLogs: true, canRerunChecks: true });

    // Unknown viewer rerun permission (e.g. GitLab / TanStack Source) remains allowed.
    expect(
      pullRequestCheckCapabilities({
        detail: {
          ...openDetail,
          viewerPermissions: {} as PullRequestDetail["viewerPermissions"],
        },
        serverCapabilities: supportedServer,
        canRerunScope: true,
      }),
    ).toEqual({ canReadCheckLogs: true, canRerunChecks: true });

    expect(
      pullRequestCheckCapabilities({
        detail: {
          ...openDetail,
          viewerPermissions: { rerunChecks: false } as PullRequestDetail["viewerPermissions"],
        },
        serverCapabilities: supportedServer,
        canRerunScope: true,
      }),
    ).toEqual({ canReadCheckLogs: true, canRerunChecks: false });

    expect(
      pullRequestCheckCapabilities({
        detail: { ...openDetail, state: "closed" },
        serverCapabilities: supportedServer,
        canRerunScope: true,
      }),
    ).toEqual({ canReadCheckLogs: true, canRerunChecks: false });

    expect(
      pullRequestCheckCapabilities({
        detail: openDetail,
        serverCapabilities: supportedServer,
        canRerunScope: false,
      }),
    ).toEqual({ canReadCheckLogs: true, canRerunChecks: false });

    expect(
      pullRequestCheckCapabilities({
        detail: openDetail,
        serverCapabilities: supportedServer,
        canRerunScope: true,
        connected: false,
      }),
    ).toEqual({ canReadCheckLogs: true, canRerunChecks: false });
  });
});

describe("resolveLivePullRequestCheck", () => {
  const mk = (
    name: string,
    status: PullRequestCheck["status"],
    url: string | null,
  ): PullRequestCheck => ({ name, status, description: null, url });

  it("returns loading fallback when checks have not loaded, matches exact url first, and follows unique-name re-run urls", () => {
    const initial = mk("Test", "failure", "https://github.com/acme/web/runs/1");
    expect(
      resolveLivePullRequestCheck(null, { name: initial.name, url: initial.url }, initial),
    ).toEqual({ kind: "loading", check: initial });

    const duplicateA = mk("Test", "pending", "https://github.com/acme/web/runs/1");
    const duplicateB = mk("Test", "success", "https://github.com/acme/web/runs/2");
    expect(
      resolveLivePullRequestCheck(
        [duplicateA, duplicateB],
        { name: "Test", url: "https://github.com/acme/web/runs/1" },
        initial,
      ),
    ).toEqual({ kind: "live", check: duplicateA });

    // Re-running a uniquely named check mints a new job URL.
    const rerunJob = mk("Test", "pending", "https://github.com/acme/web/runs/99");
    expect(
      resolveLivePullRequestCheck(
        [rerunJob, mk("Lint", "success", "https://github.com/acme/web/runs/3")],
        { name: "Test", url: "https://github.com/acme/web/runs/1" },
        initial,
      ),
    ).toEqual({ kind: "live", check: rerunJob });

    // Duplicate matrix names without matching URL are marked superseded rather than mis-bound.
    const matrixNew = mk("Test", "pending", "https://github.com/acme/web/runs/100");
    expect(
      resolveLivePullRequestCheck(
        [matrixNew, duplicateB],
        { name: "Test", url: "https://github.com/acme/web/runs/1" },
        initial,
      ),
    ).toEqual({ kind: "superseded", check: initial });

    // Missing check is marked superseded.
    expect(
      resolveLivePullRequestCheck(
        [mk("Lint", "success", null)],
        { name: "Test", url: "https://github.com/acme/web/runs/1" },
        initial,
      ),
    ).toEqual({ kind: "superseded", check: initial });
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
