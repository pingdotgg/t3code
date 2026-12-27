import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ISSUE_AUTO_FIX_DEFAULTS,
  IssueAutoFixUpsertRuleInput,
  IssueAutoFixOptions,
  type IssueAutoFixRule,
  type IssueAutoFixRun,
  type IssueAutoFixRunStatus,
  type IssueAutoFixTestMatchResult,
} from "@t3tools/contracts/issueAutoFix";
import { matchIssueAgainstRule, validateSafeRegex } from "@t3tools/shared/issueAutoFix";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

export function ruleDraft(projectId: ProjectId, rule?: IssueAutoFixRule) {
  const source: Omit<IssueAutoFixRule, "id" | "name" | "projectId"> =
    rule ?? ISSUE_AUTO_FIX_DEFAULTS;
  const { matcher, dedupe, debounceSeconds, pollIntervalSeconds } = source;
  return {
    ...(rule && { id: rule.id }),
    enabled: source.enabled,
    scope: source.scope,
    allowedEnvironmentIds: source.allowedEnvironmentIds,
    defaultEnvironmentId: source.defaultEnvironmentId,
    fallbackEnvironmentIds: source.fallbackEnvironmentIds,
    modelPolicy: source.modelPolicy,
    workflow: source.workflow,
    projectId,
    name: rule?.name ?? "",
    debounceSeconds: String(debounceSeconds),
    pollIntervalSeconds: String(pollIntervalSeconds),
    matcher: {
      ...matcher,
      titlePrefixes: matcher.titlePrefixes.join(", "),
      requiredLabels: matcher.requiredLabels.join(", "),
      excludedLabels: matcher.excludedLabels.join(", "),
      authors: matcher.authors.join(", "),
      titleRegex: matcher.titleRegex ?? "",
      bodyRegex: matcher.bodyRegex ?? "",
    },
    dedupe: {
      ...dedupe,
      similarityThreshold: String(dedupe.similarityThreshold),
      cooldownMinutes: String(dedupe.cooldownMinutes),
      maxConcurrentRuns: String(dedupe.maxConcurrentRuns),
    },
  };
}

export type RuleDraft = ReturnType<typeof ruleDraft>;

export function toggleDevice(ids: readonly string[], id: string) {
  return ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id];
}

const names = (value: string) => [
  ...new Set(
    value
      .split(/[,\n]/)
      .map((item) => item.trim())
      .filter(Boolean),
  ),
];
const number = (value: string) => (value.trim() ? Number(value) : Number.NaN);
const validOptionsShape = Schema.is(IssueAutoFixOptions);
const validName = Schema.is(IssueAutoFixUpsertRuleInput.fields.name);

export function serializeRule(draft: RuleDraft) {
  const { matcher, dedupe, workflow, projectId, name, id, enabled } = draft;
  const options = {
    scope: draft.scope,
    allowedEnvironmentIds: draft.allowedEnvironmentIds,
    defaultEnvironmentId: draft.defaultEnvironmentId,
    fallbackEnvironmentIds: draft.fallbackEnvironmentIds,
    debounceSeconds: number(draft.debounceSeconds),
    pollIntervalSeconds: number(draft.pollIntervalSeconds),
    matcher: {
      ...matcher,
      titlePrefixes: names(matcher.titlePrefixes),
      requiredLabels: names(matcher.requiredLabels),
      excludedLabels: names(matcher.excludedLabels),
      authors: names(matcher.authors),
      titleRegex: matcher.titleRegex || null,
      bodyRegex: matcher.bodyRegex || null,
    },
    dedupe: {
      ...dedupe,
      similarityThreshold: number(dedupe.similarityThreshold),
      cooldownMinutes: number(dedupe.cooldownMinutes),
      maxConcurrentRuns: number(dedupe.maxConcurrentRuns),
    },
    modelPolicy: draft.modelPolicy,
    workflow: {
      ...workflow,
      baseBranch: workflow.baseBranch.trim(),
      branchPrefix: workflow.branchPrefix.trim(),
    },
  };
  const input = {
    ...(id && { id }),
    enabled,
    projectId,
    name: name.trim(),
    ...options,
  } satisfies IssueAutoFixUpsertRuleInput;
  const invalidTitle = !!matcher.titleRegex && !validateSafeRegex(matcher.titleRegex);
  const invalidBody = !!matcher.bodyRegex && !validateSafeRegex(matcher.bodyRegex);
  const validOptions = !invalidTitle && !invalidBody && validOptionsShape(options);
  const filters = options.matcher;
  const matchesAll =
    !filters.titlePrefixes.length &&
    !filters.titleRegex &&
    !filters.bodyRegex &&
    !filters.requiredLabels.length &&
    !filters.excludedLabels.length &&
    !filters.authors.length;
  return {
    matchesAll,
    input,
    preview: { projectId, options },
    invalidTitle,
    invalidBody,
    validOptions,
    canSave: validOptions && validName(input.name),
  };
}

const statusLabels = {
  queued: msg("Queued"),
  launching: msg("Launching"),
  linking: msg("Linking issue"),
  running: msg("Fixing"),
  pr_open: msg("PR open"),
  ci_watching: msg("Watching CI"),
  duplicate: msg("Duplicate"),
  completed: msg("Completed"),
  merged: msg("Merged"),
  closed: msg("Closed"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
} satisfies Record<IssueAutoFixRunStatus, string>;

export function displayIssueKey(key: string) {
  return /^\d+$/.test(key) ? "#" + key : key;
}

export function runStatusLabel(
  run: Pick<IssueAutoFixRun, "status" | "duplicateOfIssueKey" | "dueAt">,
  nowMs: number,
) {
  if (run.status === "queued" && Date.parse(run.dueAt) > nowMs) return msg("Waiting for debounce");
  if (run.status === "duplicate" && run.duplicateOfIssueKey) {
    return msg`Duplicate of ${{ issue: displayIssueKey(run.duplicateOfIssueKey) }}`;
  }
  return statusLabels[run.status];
}

export function matchReason(
  result: IssueAutoFixTestMatchResult,
  matcher: IssueAutoFixRule["matcher"],
) {
  if (result.matched) return msg("Matched");
  // Only the title is present in a preview. Don't guess which hidden field failed.
  const titleOnly = { ...ISSUE_AUTO_FIX_DEFAULTS.matcher, caseSensitive: matcher.caseSensitive };
  const issue = { title: result.title, labels: [], author: null, url: "" };
  if (!matchIssueAgainstRule(issue, { ...titleOnly, titlePrefixes: matcher.titlePrefixes }))
    return msg("Prefix mismatch");
  if (!matchIssueAgainstRule(issue, { ...titleOnly, titleRegex: matcher.titleRegex }))
    return msg("Title regex mismatch");
  return msg("Other filters did not match");
}
