import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ThreadIssueKey } from "./issue.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import { PullRequestChecksState, PullRequestRef } from "./pullRequest.ts";

const name = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const names = Schema.Array(name).check(Schema.isMaxLength(100));
const pattern = Schema.NullOr(Schema.String.check(Schema.isMaxLength(512)));
const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));
const branch = name.check(
  Schema.isPattern(/^(?![-./])(?!.*(?:\.\.|\/\.|\/\/|\.lock(?:\/|$)))[\w./-]+$/),
);

export const IssueAutoFixMatcher = Schema.Struct({
  titlePrefixes: names,
  caseSensitive: Schema.Boolean,
  titleRegex: pattern,
  bodyRegex: pattern,
  requiredLabels: names,
  excludedLabels: names,
  authors: names,
  excludePullRequests: Schema.Boolean,
});
export type IssueAutoFixMatcher = typeof IssueAutoFixMatcher.Type;

export const IssueAutoFixDedupe = Schema.Struct({
  checkOpenThreads: Schema.Boolean,
  checkOpenIssues: Schema.Boolean,
  similarityThreshold: Schema.Number.check(Schema.isBetween({ minimum: 0.3, maximum: 1 })),
  commentOnDuplicate: Schema.Boolean,
  cooldownMinutes: integer(0, 10080),
  maxConcurrentRuns: integer(1, 10),
});
export type IssueAutoFixDedupe = typeof IssueAutoFixDedupe.Type;

export const IssueAutoFixModelPolicy = Schema.Struct({
  useProviderFallbackTiers: Schema.Boolean,
  deviceId: Schema.NullOr(name),
  fallbackModelSelection: Schema.NullOr(ModelSelection),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
export type IssueAutoFixModelPolicy = typeof IssueAutoFixModelPolicy.Type;

const workflowFields = {
  goalMode: Schema.Boolean,
  yoloMode: Schema.Boolean,
  settleThreadOnDone: Schema.Boolean,
  baseBranch: branch.check(Schema.isPattern(/[^./]$/)),
  branchPrefix: branch.check(Schema.isMaxLength(100)),
  openPr: Schema.Boolean,
  enablePrAutoFixCi: Schema.Boolean,
  autoMergeOnCiPass: Schema.Boolean,
  mergeMethod: Schema.Literals(["squash", "merge", "rebase"]),
  deleteBranchOnMerge: Schema.Boolean,
  deleteWorktreeOnMerge: Schema.Boolean,
  closeIssueOnMerge: Schema.Boolean,
  extraInstructions: Schema.String.check(Schema.isMaxLength(16000)),
};
export const IssueAutoFixWorkflow = Schema.Struct({
  ...workflowFields,
  goalMode: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  yoloMode: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  settleThreadOnDone: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});
export type IssueAutoFixWorkflow = typeof IssueAutoFixWorkflow.Type;

const options = {
  scope: Schema.NullOr(name),
  allowedEnvironmentIds: names,
  defaultEnvironmentId: Schema.NullOr(name),
  fallbackEnvironmentIds: names,
  debounceSeconds: integer(5, 600),
  pollIntervalSeconds: integer(10, 3600),
};
export const IssueAutoFixRule = Schema.Struct({
  id: name,
  name,
  enabled: Schema.Boolean,
  projectId: ProjectId,
  ...options,
  defaultEnvironmentId: options.defaultEnvironmentId.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  fallbackEnvironmentIds: names.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  matcher: IssueAutoFixMatcher,
  dedupe: IssueAutoFixDedupe,
  modelPolicy: IssueAutoFixModelPolicy,
  workflow: IssueAutoFixWorkflow,
});
export type IssueAutoFixRule = typeof IssueAutoFixRule.Type;

export const ISSUE_AUTO_FIX_DEFAULTS = {
  enabled: true,
  scope: null,
  allowedEnvironmentIds: [],
  defaultEnvironmentId: null,
  fallbackEnvironmentIds: [],
  debounceSeconds: 15,
  pollIntervalSeconds: 30,
  matcher: {
    titlePrefixes: [],
    caseSensitive: false,
    titleRegex: null,
    bodyRegex: null,
    requiredLabels: [],
    excludedLabels: [],
    authors: [],
    excludePullRequests: true,
  },
  dedupe: {
    checkOpenThreads: true,
    checkOpenIssues: true,
    similarityThreshold: 0.78,
    commentOnDuplicate: false,
    cooldownMinutes: 60,
    maxConcurrentRuns: 2,
  },
  modelPolicy: {
    useProviderFallbackTiers: true,
    deviceId: null,
    fallbackModelSelection: null,
    runtimeMode: "auto",
    interactionMode: "default",
  },
  workflow: {
    goalMode: true,
    yoloMode: false,
    settleThreadOnDone: false,
    baseBranch: "main",
    branchPrefix: "autofix/issue-",
    openPr: true,
    enablePrAutoFixCi: true,
    autoMergeOnCiPass: false,
    mergeMethod: "squash",
    deleteBranchOnMerge: true,
    deleteWorktreeOnMerge: true,
    closeIssueOnMerge: true,
    extraInstructions: "",
  },
} satisfies Omit<IssueAutoFixRule, "id" | "projectId" | "name">;

export const IssueAutoFixOptions = Schema.Struct({
  ...Struct.map(options, Schema.optionalKey),
  matcher: Schema.optionalKey(IssueAutoFixMatcher.mapFields(Struct.map(Schema.optionalKey))),
  dedupe: Schema.optionalKey(IssueAutoFixDedupe.mapFields(Struct.map(Schema.optionalKey))),
  modelPolicy: Schema.optionalKey(
    IssueAutoFixModelPolicy.mapFields(Struct.map(Schema.optionalKey)),
  ),
  workflow: Schema.optionalKey(Schema.Struct(Struct.map(workflowFields, Schema.optionalKey))),
});
export const IssueAutoFixUpsertRuleInput = Schema.Struct({
  id: Schema.optionalKey(name),
  name,
  projectId: ProjectId,
  enabled: Schema.optionalKey(Schema.Boolean),
  ...IssueAutoFixOptions.fields,
});
export type IssueAutoFixUpsertRuleInput = typeof IssueAutoFixUpsertRuleInput.Type;
export function resolveIssueAutoFixRule(
  input: IssueAutoFixUpsertRuleInput,
  id: string,
  previous: Omit<IssueAutoFixRule, "id" | "projectId" | "name"> = ISSUE_AUTO_FIX_DEFAULTS,
): IssueAutoFixRule {
  const workflow = { ...previous.workflow, ...input.workflow };
  if (workflow.yoloMode) workflow.settleThreadOnDone = true;
  const defaultEnvironmentId =
    input.defaultEnvironmentId === undefined
      ? previous.defaultEnvironmentId
      : input.defaultEnvironmentId;
  return {
    ...previous,
    ...input,
    id,
    matcher: { ...previous.matcher, ...input.matcher },
    dedupe: { ...previous.dedupe, ...input.dedupe },
    modelPolicy: { ...previous.modelPolicy, ...input.modelPolicy },
    defaultEnvironmentId,
    fallbackEnvironmentIds: [
      ...new Set(input.fallbackEnvironmentIds ?? previous.fallbackEnvironmentIds),
    ].filter((id) => id !== defaultEnvironmentId),
    workflow,
  };
}

export function issueAutoFixDevices(
  rule: Pick<
    IssueAutoFixRule,
    "defaultEnvironmentId" | "fallbackEnvironmentIds" | "allowedEnvironmentIds"
  >,
  host: string,
) {
  return rule.defaultEnvironmentId || rule.fallbackEnvironmentIds.length
    ? [...new Set([rule.defaultEnvironmentId ?? host, ...rule.fallbackEnvironmentIds])]
    : rule.allowedEnvironmentIds;
}

export const IssueAutoFixRunStatus = Schema.Literals([
  "queued",
  "launching",
  "linking",
  "running",
  "pr_open",
  "ci_watching",
  "duplicate",
  "failed",
  "cancelled",
  "completed",
  "merged",
  "closed",
]);
export type IssueAutoFixRunStatus = typeof IssueAutoFixRunStatus.Type;
export const IssueAutoFixRun = Schema.Struct({
  id: name,
  ruleId: Schema.NullOr(name),
  projectId: ProjectId,
  issue: ThreadIssueKey,
  title: Schema.String,
  fingerprint: Schema.String,
  status: IssueAutoFixRunStatus,
  manual: Schema.Boolean,
  createdAt: IsoDateTime,
  dueAt: IsoDateTime,
  updatedAt: IsoDateTime,
  branch: Schema.String,
  threadId: Schema.NullOr(ThreadId),
  modelSelection: Schema.NullOr(ModelSelection),
  duplicateOfIssueKey: Schema.NullOr(Schema.String),
  duplicateOfThreadId: Schema.NullOr(ThreadId),
  pullRequest: Schema.NullOr(PullRequestRef),
  checksState: Schema.NullOr(PullRequestChecksState),
  observedChecksHeadShas: Schema.optionalKey(Schema.Array(Schema.String)),
  claimRef: Schema.optionalKey(Schema.NullOr(Schema.String)),
  claimCommitSha: Schema.optionalKey(Schema.NullOr(Schema.String)),
  error: Schema.NullOr(Schema.String),
});
export type IssueAutoFixRun = typeof IssueAutoFixRun.Type;
export const IssueAutoFixTestMatchResult = Schema.Struct({
  issue: ThreadIssueKey,
  title: Schema.String,
  matched: Schema.Boolean,
  duplicateOfIssueKey: Schema.NullOr(Schema.String),
  duplicateOfThreadId: Schema.NullOr(ThreadId),
  cooldown: Schema.Boolean,
});
export type IssueAutoFixTestMatchResult = typeof IssueAutoFixTestMatchResult.Type;
export const IssueAutoFixListRulesInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
});
export const IssueAutoFixRuleInput = Schema.Struct({ ruleId: name });
export const IssueAutoFixSetRuleEnabledInput = Schema.Struct({
  ruleId: name,
  enabled: Schema.Boolean,
});
export const IssueAutoFixListRunsInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  ruleId: Schema.optionalKey(name),
  limit: Schema.optionalKey(integer(1, 500)),
});
export const IssueAutoFixRunInput = Schema.Struct({ runId: name });
const selection = {
  ruleId: Schema.optionalKey(name),
  projectId: Schema.optionalKey(ProjectId),
  options: Schema.optionalKey(IssueAutoFixOptions),
};
const keys = Schema.Array(Schema.Union([name, Schema.Int.check(Schema.isGreaterThan(0))])).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100),
);
export const IssueAutoFixTestMatchInput = Schema.Struct({
  ...selection,
  issueKeys: Schema.optionalKey(keys),
});
export const IssueAutoFixEnqueueIssuesInput = Schema.Struct({
  ...selection,
  issueKeys: keys,
  skipDebounce: Schema.optionalKey(Schema.Boolean),
});
export const IssueAutoFixRulesResult = Schema.Struct({ rules: Schema.Array(IssueAutoFixRule) });
export const IssueAutoFixRunsResult = Schema.Struct({ runs: Schema.Array(IssueAutoFixRun) });
export const IssueAutoFixMatchesResult = Schema.Struct({
  matches: Schema.Array(IssueAutoFixTestMatchResult),
  environmentAllowed: Schema.Boolean,
});
export const IssueAutoFixDeleteResult = Schema.Struct({ deleted: Schema.Boolean });
export class IssueAutoFixError extends Schema.TaggedError<IssueAutoFixError>()(
  "IssueAutoFixError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const issueAutoFixOperations = {
  listRules: [IssueAutoFixListRulesInput, IssueAutoFixRulesResult],
  upsertRule: [IssueAutoFixUpsertRuleInput, IssueAutoFixRule],
  deleteRule: [IssueAutoFixRuleInput, IssueAutoFixDeleteResult],
  setRuleEnabled: [IssueAutoFixSetRuleEnabledInput, IssueAutoFixRule],
  listRuns: [IssueAutoFixListRunsInput, IssueAutoFixRunsResult],
  testMatch: [IssueAutoFixTestMatchInput, IssueAutoFixMatchesResult],
  triggerRuleNow: [IssueAutoFixRuleInput, IssueAutoFixRunsResult],
  enqueueIssues: [IssueAutoFixEnqueueIssuesInput, IssueAutoFixRunsResult],
  cancelRun: [IssueAutoFixRunInput, IssueAutoFixRun],
  retryRun: [IssueAutoFixRunInput, IssueAutoFixRun],
} as const;
