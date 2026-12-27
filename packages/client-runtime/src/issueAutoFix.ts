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
