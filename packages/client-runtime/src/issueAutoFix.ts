import { ISSUE_AUTO_FIX_DEFAULTS } from "@t3tools/contracts/issueAutoFix";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentProject } from "./state/models.ts";
import type { IssueAutoFixRun, IssueAutoFixRule } from "@t3tools/contracts/issueAutoFix";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";
import type { EnvironmentRegistry } from "./connection/registry.ts";
import { createEnvironmentRpcCommand } from "./state/runtime.ts";

export function createIssueAutoFixEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    listRules: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issueAutoFix:listRules",
      tag: WS_METHODS.issueAutoFixListRules,
    }),
    upsertRule: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issueAutoFix:upsertRule",
      tag: WS_METHODS.issueAutoFixUpsertRule,
    }),
    deleteRule: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issueAutoFix:deleteRule",
      tag: WS_METHODS.issueAutoFixDeleteRule,
    }),
    setRuleEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issueAutoFix:setRuleEnabled",
      tag: WS_METHODS.issueAutoFixSetRuleEnabled,
    }),
    listRuns: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issueAutoFix:listRuns",
      tag: WS_METHODS.issueAutoFixListRuns,
    }),
    testMatch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issueAutoFix:testMatch",
      tag: WS_METHODS.issueAutoFixTestMatch,
    }),
    triggerRuleNow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issueAutoFix:triggerRuleNow",
      tag: WS_METHODS.issueAutoFixTriggerRuleNow,
    }),
    enqueueIssues: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issueAutoFix:enqueueIssues",
      tag: WS_METHODS.issueAutoFixEnqueueIssues,
    }),
    cancelRun: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issueAutoFix:cancelRun",
      tag: WS_METHODS.issueAutoFixCancelRun,
    }),
    retryRun: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issueAutoFix:retryRun",
      tag: WS_METHODS.issueAutoFixRetryRun,
    }),
  };
}

export function issueAutoFixRuleSummary(rule: IssueAutoFixRule) {
  return [
    rule.name,
    ...rule.matcher.titlePrefixes,
    ...rule.matcher.requiredLabels.map((label) => "#" + label),
    rule.workflow.baseBranch,
  ].join(" · ");
}

export function issueAutoFixRunSummary(run: IssueAutoFixRun) {
  return [
    run.issue.scope + "#" + run.issue.key,
    run.title,
    run.pullRequest ? "PR #" + run.pullRequest.number : null,
    run.error,
  ]
    .filter(Boolean)
    .join(" · ");
}

export type AutoFixLaunchOptions = Pick<
  IssueAutoFixRule,
  "defaultEnvironmentId" | "fallbackEnvironmentIds" | "modelPolicy" | "workflow"
>;

export function autoFixLaunchOptions({
  defaultEnvironmentId,
  fallbackEnvironmentIds,
  modelPolicy,
  workflow,
}: AutoFixLaunchOptions = ISSUE_AUTO_FIX_DEFAULTS): AutoFixLaunchOptions {
  return { defaultEnvironmentId, fallbackEnvironmentIds, modelPolicy, workflow };
}

// A short queue delay acknowledges the saved run before cross-host Git arbitration.
export function queuedAutoFixOptions(options: AutoFixLaunchOptions, scope: string) {
  return { ...options, scope, debounceSeconds: 5 };
}

export function changeAutoFixDefault(
  options: AutoFixLaunchOptions,
  id: string | null,
  host: string,
) {
  return {
    defaultEnvironmentId: id,
    fallbackEnvironmentIds: options.fallbackEnvironmentIds.filter((item) => item !== (id ?? host)),
  };
}

export function changeAutoFixFallback(ids: readonly string[], id: string, action: "toggle" | "up") {
  const index = ids.indexOf(id);
  if (action === "toggle") return index < 0 ? [...ids, id] : ids.filter((item) => item !== id);
  if (index <= 0) return ids;
  const copy = [...ids];
  copy.splice(index - 1, 2, id, ids[index - 1]!);
  return copy;
}

// Projects have environment-local IDs. Never route a write by display name or by a local path.
export function autoFixTarget(
  source: { environmentId: EnvironmentId; projectId: ProjectId },
  options: Pick<AutoFixLaunchOptions, "defaultEnvironmentId" | "fallbackEnvironmentIds">,
  projects: readonly EnvironmentProject[],
  available: readonly EnvironmentId[],
) {
  const origin = projects.find(
    (p) => p.environmentId === source.environmentId && p.id === source.projectId,
  );
  for (const id of [
    options.defaultEnvironmentId ?? source.environmentId,
    ...options.fallbackEnvironmentIds,
  ]) {
    if (!available.some((item) => item === id)) continue;
    if (id === source.environmentId)
      return { environmentId: source.environmentId, projectId: source.projectId };
    const key = origin?.repositoryIdentity?.canonicalKey;
    if (!key) continue;
    const matches = projects.filter(
      (p) =>
        p.environmentId === id &&
        !p.archivedAt &&
        !p.isScratch &&
        p.repositoryIdentity?.canonicalKey === key,
    );
    if (matches.length === 1)
      return { environmentId: matches[0]!.environmentId, projectId: matches[0]!.id };
  }
  return null;
}
