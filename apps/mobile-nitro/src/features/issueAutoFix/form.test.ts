import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { resolveIssueAutoFixRule } from "@t3tools/contracts/issueAutoFix";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";
import { ruleDraft, ruleForm } from "./form.ts";
import { autoFixBatches, queueSummary } from "./selection.ts";

const projectId = ProjectId.make("app");

it("keeps an edited rule on its original project and device and preserves explicit workflow overrides", () => {
  const rule = resolveIssueAutoFixRule(
    {
      name: "Crash reports",
      projectId,
      scope: "acme/app",
      allowedEnvironmentIds: ["workstation"],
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
  const batches = autoFixBatches([
    ...Array.from({ length: 101 }, (_, i) => ({ ...issue, key: String(i + 1) })),
    { ...issue, scope: "acme/api" },
    { ...issue, projectId: ProjectId.make("other") },
    { ...issue, environmentId: EnvironmentId.make("remote") },
  ]);
  expect(batches.map((b) => b.target.input.issueKeys.length)).toEqual([100, 1, 1, 1, 1]);
  expect(batches[2]?.target.input).toEqual({
    projectId,
    options: { scope: "acme/api" },
    issueKeys: ["1"],
    skipDebounce: true,
  });
  expect(batches[4]?.target.environmentId).toBe("remote");
  expect(
    queueSummary(
      [{ status: "running" }, { status: "queued" }, { status: "duplicate" }, { status: "failed" }],
      mSource,
    ),
  ).toBe("Queued or active: 2 · Duplicates: 1 · Failed or cancelled: 1");
});
