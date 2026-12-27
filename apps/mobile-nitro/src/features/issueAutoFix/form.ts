import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ISSUE_AUTO_FIX_DEFAULTS,
  IssueAutoFixRule,
  IssueAutoFixUpsertRuleInput,
} from "@t3tools/contracts/issueAutoFix";
import { validateSafeRegex } from "@t3tools/shared/issueAutoFix";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

export function ruleDraft(
  rule: IssueAutoFixRule | null,
  projectId: ProjectId | null,
  deviceId: string | null,
) {
  const source: Omit<IssueAutoFixRule, "id" | "name" | "projectId"> =
    rule ?? ISSUE_AUTO_FIX_DEFAULTS;
  const { matcher, dedupe } = source;
  return {
    id: rule?.id,
    name: rule?.name ?? "",
    projectId: rule?.projectId ?? projectId,
    scope: source.scope ?? "",
    enabled: source.enabled,
    allowedEnvironmentIds: source.allowedEnvironmentIds,
    defaultEnvironmentId: source.defaultEnvironmentId,
    fallbackEnvironmentIds: source.fallbackEnvironmentIds,
    debounceSeconds: String(source.debounceSeconds),
    pollIntervalSeconds: String(source.pollIntervalSeconds),
    matcher: {
      ...matcher,
      titlePrefixes: matcher.titlePrefixes.join(", "),
      titleRegex: matcher.titleRegex ?? "",
      bodyRegex: matcher.bodyRegex ?? "",
      requiredLabels: matcher.requiredLabels.join(", "),
      excludedLabels: matcher.excludedLabels.join(", "),
      authors: matcher.authors.join(", "),
    },
    dedupe: {
      ...dedupe,
      similarityThreshold: String(dedupe.similarityThreshold),
      cooldownMinutes: String(dedupe.cooldownMinutes),
      maxConcurrentRuns: String(dedupe.maxConcurrentRuns),
    },
    modelPolicy: rule?.modelPolicy ?? { ...source.modelPolicy, deviceId },
    workflow: source.workflow,
  };
}

export type Draft = ReturnType<typeof ruleDraft>;

const names = (value: string) =>
  value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
const number = (value: string) => (/^\d*\.?\d+$/.test(value.trim()) ? Number(value) : NaN);
const validDebounceSeconds = Schema.is(IssueAutoFixRule.fields.debounceSeconds);
const validPollIntervalSeconds = Schema.is(IssueAutoFixRule.fields.pollIntervalSeconds);
const validWorkflow = Schema.is(IssueAutoFixRule.fields.workflow);
const validDedupe = Schema.is(IssueAutoFixRule.fields.dedupe);
const validRule = Schema.is(IssueAutoFixUpsertRuleInput);

export function ruleForm(draft: Draft): {
  input: IssueAutoFixUpsertRuleInput | null;
  problem: string | null;
  regex?: boolean;
} {
  const { id, projectId, matcher, dedupe, workflow, ...basics } = draft;
  const invalid = (problem: string, regex = false) => ({ input: null, problem, regex });
  if (!validateSafeRegex(matcher.titleRegex))
    return invalid(msg("Use a valid, safe RE2 expression for the title."), true);
  if (!validateSafeRegex(matcher.bodyRegex))
    return invalid(msg("Use a valid, safe RE2 expression for the body."), true);
  if (!draft.name.trim()) return invalid(msg("Enter a rule name."));
  if (!projectId) return invalid(msg("Choose a project."));
  const input = {
    ...basics,
    ...(id === undefined ? {} : { id }),
    projectId,
    scope: draft.scope.trim() || null,
    name: draft.name.trim(),
    debounceSeconds: number(draft.debounceSeconds),
    pollIntervalSeconds: number(draft.pollIntervalSeconds),
    matcher: {
      ...matcher,
      titlePrefixes: names(matcher.titlePrefixes),
      titleRegex: matcher.titleRegex || null,
      bodyRegex: matcher.bodyRegex || null,
      requiredLabels: names(matcher.requiredLabels),
      excludedLabels: names(matcher.excludedLabels),
      authors: names(matcher.authors),
    },
    dedupe: {
      ...dedupe,
      similarityThreshold: number(dedupe.similarityThreshold.replace(",", ".")),
      cooldownMinutes: number(dedupe.cooldownMinutes),
      maxConcurrentRuns: number(dedupe.maxConcurrentRuns),
    },
    workflow: {
      ...workflow,
      baseBranch: workflow.baseBranch.trim(),
      branchPrefix: workflow.branchPrefix.trim(),
    },
  };
  if (!validDebounceSeconds(input.debounceSeconds))
    return invalid(msg("Debounce must be 5–600 whole seconds."));
  if (!validPollIntervalSeconds(input.pollIntervalSeconds))
    return invalid(msg("Poll every 10–3600 whole seconds."));
  if (!validDedupe(input.dedupe))
    return invalid(msg("Check the similarity threshold, cooldown and concurrent run limits."));
  if (!validWorkflow(input.workflow))
    return invalid(
      msg("Check the branch names and limit extra instructions to 16,000 characters."),
    );
  if (!validRule(input))
    return invalid(msg("Use at most 100 entries per list and 256 characters per name."));
  return { input, problem: null };
}
