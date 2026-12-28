import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import {
  ISSUE_AUTO_FIX_DEFAULTS,
  resolveIssueAutoFixRule,
  type IssueAutoFixRun,
} from "@t3tools/contracts/issueAutoFix";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it, vi } from "vite-plus/test";
import { ruleDraft, ruleForm } from "./form.ts";
import { watchAutomation } from "./Management.tsx";
import { autoFixBatches, queueSummary, selectionOptions } from "./selection.ts";

const projectId = ProjectId.make("app");

it("keeps an edited rule on its original project and device and preserves explicit workflow overrides", () => {
  const rule = resolveIssueAutoFixRule(
    {
      name: "Crash reports",
      projectId,
      scope: "acme/app",
      allowedEnvironmentIds: ["workstation"],
      defaultEnvironmentId: "desktop",
      fallbackEnvironmentIds: ["workstation", "other"],
      enabled: false,
      matcher: { titlePrefixes: ["Bug", "Crash"], bodyRegex: "trace", requiredLabels: ["triaged"] },
      modelPolicy: {
        deviceId: "desktop",
        useProviderFallbackTiers: false,
        runtimeMode: "approval-required",
      },
      workflow: { autoMergeOnCiPass: true, mergeMethod: "rebase", deleteWorktreeOnMerge: false },
    },
    "crashes",
  );
  const draft = ruleDraft(rule, ProjectId.make("other"), "phone");
  expect(ruleForm(draft).input).toEqual(rule);
  expect(
    ruleForm({ ...draft, matcher: { ...draft.matcher, bodyRegex: "" } }).input?.matcher?.bodyRegex,
  ).toBeNull();
});

it("blocks unsafe regexes, malformed intervals, and invalid dedupe limits before saving", () => {
  const draft = { ...ruleDraft(null, projectId, null), name: "Bug fixes" };
  for (const patch of [
    { matcher: { ...draft.matcher, titleRegex: "(a+)+" } },
    { matcher: { ...draft.matcher, bodyRegex: "[" } },
    { debounceSeconds: "5.5" },
    { pollIntervalSeconds: "3601" },
    { dedupe: { ...draft.dedupe, cooldownMinutes: "" } },
    { dedupe: { ...draft.dedupe, similarityThreshold: "0.2" } },
    { dedupe: { ...draft.dedupe, maxConcurrentRuns: "11" } },
    { workflow: { ...draft.workflow, baseBranch: "../main" } },
  ])
    expect(ruleForm({ ...draft, ...patch }).input).toBeNull();
});

it("splits large selections by environment, project and tracker scope before sending issue keys", () => {
  const issue = {
    projectId,
    environmentId: EnvironmentId.make("local"),
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    scope: "acme/app",
    key: "1",
  };
  const batches = autoFixBatches(
    [
      ...Array.from({ length: 101 }, (_, i) => ({ ...issue, key: String(i + 1) })),
      { ...issue, scope: "acme/api" },
      { ...issue, projectId: ProjectId.make("other") },
      { ...issue, environmentId: EnvironmentId.make("remote") },
    ],
    selectionOptions(null),
  );
  expect(batches.map((b) => b.target.input.issueKeys.length)).toEqual([100, 1, 1, 1, 1]);
  expect(batches[2]?.target.input).toEqual({
    projectId,
    options: {
      scope: "acme/api",
      debounceSeconds: 5,
      defaultEnvironmentId: null,
      fallbackEnvironmentIds: [],
      modelPolicy: ISSUE_AUTO_FIX_DEFAULTS.modelPolicy,
      workflow: ISSUE_AUTO_FIX_DEFAULTS.workflow,
    },
    issueKeys: ["1"],
  });
  expect(batches[4]?.target.environmentId).toBe("remote");
  expect(
    queueSummary(
      [{ status: "running" }, { status: "queued" }, { status: "duplicate" }, { status: "failed" }],
      mSource,
    ),
  ).toBe("Queued or active: 2 · Duplicates: 1 · Failed or cancelled: 1");
});

it("applies manual merge and cleanup choices to a saved preset without changing the rule", () => {
  const rule = resolveIssueAutoFixRule(
    {
      name: "Release",
      projectId,
      workflow: { baseBranch: "release", mergeMethod: "rebase" },
      dedupe: { maxConcurrentRuns: 1 },
    },
    "release",
  );
  const [batch] = autoFixBatches(
    [
      {
        projectId,
        environmentId: EnvironmentId.make("local"),
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "acme/app",
        key: "42",
      },
    ],
    {
      ...selectionOptions(rule),
      workflow: { ...rule.workflow, autoMergeOnCiPass: true, deleteWorktreeOnMerge: false },
    },
  );
  expect(batch?.target.input).not.toHaveProperty("ruleId");
  expect(batch?.target.input.options).toMatchObject({
    scope: "acme/app",
    dedupe: { maxConcurrentRuns: 1 },
    workflow: {
      baseBranch: "release",
      mergeMethod: "rebase",
      autoMergeOnCiPass: true,
      deleteWorktreeOnMerge: false,
    },
  });
  expect(rule.workflow).toMatchObject({ autoMergeOnCiPass: false, deleteWorktreeOnMerge: true });
});

it("discovers remote rules and runs while idle and refreshes both faster during a run", async () => {
  const registry = AtomRegistry.make();
  const rule = resolveIssueAutoFixRule({ name: "Release", projectId }, "release");
  const date = "2026-10-01T00:00:00Z";
  const run: IssueAutoFixRun = {
    id: "run",
    ruleId: rule.id,
    projectId,
    issue: {
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "acme/app",
      key: "42",
    },
    title: "Login",
    fingerprint: "login",
    status: "running",
    manual: false,
    createdAt: date,
    updatedAt: date,
    dueAt: date,
    branch: "fix/login",
    threadId: null,
    modelSelection: null,
    duplicateOfIssueKey: null,
    duplicateOfThreadId: null,
    pullRequest: null,
    checksState: null,
    error: null,
  };
  let rules = [rule];
  let runs: IssueAutoFixRun[] = [];
  const data = vi.fn();
  vi.useFakeTimers();
  const stop = watchAutomation(
    registry,
    {
      listRules: { label: "rules", run: () => Effect.succeed({ rules }) },
      listRuns: { label: "runs", run: () => Effect.succeed({ runs }) },
    },
    { environmentId: EnvironmentId.make("local"), input: {} },
    mSource,
    data,
    vi.fn(),
  );
  try {
    await vi.advanceTimersByTimeAsync(15_000);
    expect(data).toHaveBeenCalledTimes(1);
    rules = [{ ...rule, name: "Renamed" }];
    runs = [run];
    await vi.advanceTimersByTimeAsync(45_000);
    expect(data).toHaveBeenLastCalledWith({ rules, runs });
    rules = [];
    runs = [{ ...run, status: "completed" }];
    await vi.advanceTimersByTimeAsync(15_000);
    expect(data).toHaveBeenLastCalledWith({ rules, runs });
  } finally {
    stop();
    vi.useRealTimers();
    registry.dispose();
  }
});
