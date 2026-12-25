import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestCheck,
  PullRequestCheckLog,
  PullRequestDetail,
  PullRequestRerunChecksResult,
} from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  isRerunningCheck,
  pullRequestCheckCapabilities,
  pullRequestCheckLogText,
  pullRequestRerunAtom,
  rerunPullRequestChecks,
  resolveLivePullRequestCheck,
  resolvePullRequestDetailChecks,
  selectPullRequestCheckLogEntry,
} from "./pullRequestChecks.ts";

const detail = (overrides: Partial<PullRequestDetail> = {}): PullRequestDetail =>
  ({ title: "Cache the title", state: "open", checks: [], ...overrides }) as PullRequestDetail;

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

    // Shared URL on another check must not hijack selection when the opened check moves or disappears.
    const sharedUrl = "https://ci.example.com/status/shared";
    const buildInitial = mk("Build", "failure", sharedUrl);
    const buildRerun = mk("Build", "pending", "https://ci.example.com/status/new");
    const lintShared = mk("Lint", "success", sharedUrl);
    expect(
      resolveLivePullRequestCheck(
        [lintShared, buildRerun],
        { name: "Build", url: sharedUrl },
        buildInitial,
      ),
    ).toEqual({ kind: "live", check: buildRerun });
    expect(
      resolveLivePullRequestCheck([lintShared], { name: "Build", url: sharedUrl }, buildInitial),
    ).toEqual({ kind: "superseded", check: buildInitial });

    // URL-less check resolves uniquely even when a URL-bearing check has the same name.
    const urlLessTest = mk("Test", "failure", null);
    expect(
      resolveLivePullRequestCheck(
        [duplicateA, urlLessTest],
        { name: "Test", url: null },
        urlLessTest,
      ),
    ).toEqual({ kind: "live", check: urlLessTest });
  });
});

describe("selectPullRequestCheckLogEntry", () => {
  const entry = (name: string, url: string | null, log: string | null): PullRequestCheckLog => ({
    name,
    url,
    log,
    truncated: false,
    detail: null,
  });

  it("matches exact name and nullable url without falling back to an unrelated entry", () => {
    const actionsLog = entry("Test", "https://github.com/acme/web/runs/1", "actions output");
    const statusLog = entry("test", null, null);
    const sharedUrl = "https://ci.example.com/shared";
    const lintLog = entry("Lint", sharedUrl, "lint output");
    const buildLog = entry("Build", sharedUrl, "build output");

    // Case-colliding URL-less check matches its exact entry, not the Actions entry.
    expect(
      selectPullRequestCheckLogEntry([actionsLog, statusLog], { name: "test", url: null }),
    ).toBe(statusLog);

    // When no exact match exists for a URL-less check, return null instead of entries[0].
    expect(selectPullRequestCheckLogEntry([actionsLog], { name: "test", url: null })).toBeNull();

    // Shared URL across distinct check names selects only the matching check name.
    expect(
      selectPullRequestCheckLogEntry([lintLog, buildLog], { name: "Build", url: sharedUrl }),
    ).toBe(buildLog);
    expect(selectPullRequestCheckLogEntry([lintLog], { name: "Build", url: sharedUrl })).toBeNull();
  });
});

describe("rerunPullRequestChecks", () => {
  it("opens one re-run per pull request, whichever view asks, and closes it when it settles", async () => {
    const registry = AtomRegistry.make();
    const reply = Promise.withResolvers<PullRequestRerunChecksResult>();
    const asked: unknown[] = [];
    const command = {
      label: "rerun",
      run: (_registry: unknown, { input }: { readonly input: unknown }) => {
        asked.push(input);
        return Effect.promise(() => reply.promise);
      },
    };
    const target = (number: number) => ({
      environmentId: EnvironmentId.make("environment"),
      input: { projectId: ProjectId.make("project"), repository: "acme/web", number },
    });
    const check = { name: "Test", url: "https://github.com/acme/web/runs/1" };
    const run = (number: number, one: typeof check | null) =>
      rerunPullRequestChecks(registry, command, target(number), one);

    const first = run(1, check);
    const open = registry.get(pullRequestRerunAtom(target(1)));
    expect([isRerunningCheck(open, check), isRerunningCheck(open, null)]).toEqual([true, false]);
    expect(await run(1, null)).toBeNull();
    const other = run(2, null);
    expect(asked).toEqual([{ ...target(1).input, check: "Test", url: check.url }, target(2).input]);

    reply.resolve({ checks: [{ name: "Test", rerun: false, detail: "Too old" }] });
    expect(await first).toMatchObject({ rerunCount: 0, refusals: "Test: Too old" });
    await other;
    expect(registry.get(pullRequestRerunAtom(target(1)))).toBeNull();
  });
});

describe("pullRequestCheckLogText", () => {
  it("keeps lines recorded before a screen clear", () => {
    expect(pullRequestCheckLogText("FAIL: test\n\u001b[2Jcleanup complete\n")).toBe(
      "FAIL: test\ncleanup complete\n",
    );
    expect(pullRequestCheckLogText("FAIL: test\n\u001b[H\u001b[2J\u001b[3Jdone")).toBe(
      "FAIL: test\ndone",
    );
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
