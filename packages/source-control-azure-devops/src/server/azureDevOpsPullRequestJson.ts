import {
  trimOptionalString as trimmed,
  normalizeRefName,
  toIsoUtc,
} from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { GitRefName, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestActor,
  PullRequestCheck,
  PullRequestComment,
  PullRequestLabel,
  PullRequestMergeMethod,
  PullRequestMergeability,
  PullRequestState,
} from "@t3tools/contracts/pullRequest";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";

import { azureDevOpsPullRequestWebUrl } from "./azureDevOpsPullRequests.ts";

// CLI fields vary by command; unknown enum values must not fail the payload.
const RawIdentitySchema = Schema.Struct({
  displayName: Schema.optional(Schema.NullOr(Schema.String)),
  uniqueName: Schema.optional(Schema.NullOr(Schema.String)),
  imageUrl: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawLabelSchema = Schema.Struct({ name: Schema.optional(Schema.NullOr(Schema.String)) });

const RawPullRequestSchema = Schema.Struct({
  pullRequestId: Schema.Int,
  title: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  isDraft: Schema.optional(Schema.NullOr(Schema.Boolean)),
  /** This identity's presence indicates auto-complete. */
  autoCompleteSetBy: Schema.optional(Schema.NullOr(RawIdentitySchema)),
  completionOptions: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        mergeStrategy: Schema.optional(Schema.NullOr(Schema.String)),
        squashMerge: Schema.optional(Schema.NullOr(Schema.Boolean)),
      }),
    ),
  ),
  mergeStatus: Schema.optional(Schema.NullOr(Schema.String)),
  createdBy: Schema.optional(Schema.NullOr(RawIdentitySchema)),
  reviewers: Schema.optional(Schema.NullOr(Schema.Array(RawIdentitySchema))),
  /** `az repos pr list` fills this; `az repos pr show` returns null. */
  labels: Schema.optional(Schema.NullOr(Schema.Array(RawLabelSchema))),
  sourceRefName: GitRefName,
  targetRefName: GitRefName,
  creationDate: TrimmedNonEmptyString,
  closedDate: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
  repository: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.optional(Schema.NullOr(Schema.String)),
        url: Schema.optional(Schema.NullOr(Schema.String)),
        webUrl: Schema.optional(Schema.NullOr(Schema.String)),
        project: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              name: Schema.optional(Schema.NullOr(Schema.String)),
              id: Schema.optional(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
      }),
    ),
  ),
  _links: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        web: Schema.optional(
          Schema.NullOr(Schema.Struct({ href: Schema.optional(Schema.String) })),
        ),
      }),
    ),
  ),
});

const RawPullRequestCompletionSchema = Schema.Struct({
  lastMergeSourceCommit: Schema.optional(
    Schema.NullOr(Schema.Struct({ commitId: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
  completionOptions: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  repository: RawPullRequestSchema.fields.repository,
});

const RawThreadSchema = Schema.Struct({
  id: Schema.Int,
  isDeleted: Schema.optional(Schema.NullOr(Schema.Boolean)),
  threadContext: Schema.optional(
    Schema.NullOr(Schema.Struct({ filePath: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
  comments: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          id: Schema.optional(Schema.NullOr(Schema.Int)),
          content: Schema.optional(Schema.NullOr(Schema.String)),
          author: Schema.optional(Schema.NullOr(RawIdentitySchema)),
          publishedDate: Schema.optional(Schema.NullOr(Schema.String)),
          isDeleted: Schema.optional(Schema.NullOr(Schema.Boolean)),
          commentType: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  ),
});

const RawThreadPageSchema = Schema.Struct({
  value: Schema.Array(Schema.Unknown),
});

const RawViewerSchema = Schema.Struct({
  user: Schema.optional(
    Schema.NullOr(Schema.Struct({ name: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
});

const RawConnectionDataSchema = Schema.Struct({
  authenticatedUser: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        properties: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              Account: Schema.optional(
                Schema.NullOr(
                  Schema.Struct({ $value: Schema.optional(Schema.NullOr(Schema.String)) }),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});

const RawPolicyEvaluationSchema = Schema.Struct({
  status: Schema.String,
  context: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        buildId: Schema.optional(Schema.NullOr(Schema.Int)),
        buildDefinitionName: Schema.optional(Schema.NullOr(Schema.String)),
        isExpired: Schema.optional(Schema.NullOr(Schema.Boolean)),
      }),
    ),
  ),
  configuration: Schema.Struct({
    url: Schema.optional(Schema.NullOr(Schema.String)),
    isBlocking: Schema.optional(Schema.NullOr(Schema.Boolean)),
    isEnabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
    isDeleted: Schema.optional(Schema.NullOr(Schema.Boolean)),
    type: Schema.Struct({
      id: Schema.String,
      displayName: Schema.optional(Schema.NullOr(Schema.String)),
    }),
    settings: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          displayName: Schema.optional(Schema.NullOr(Schema.String)),
          defaultDisplayName: Schema.optional(Schema.NullOr(Schema.String)),
          statusName: Schema.optional(Schema.NullOr(Schema.String)),
          manualQueueOnly: Schema.optional(Schema.NullOr(Schema.Boolean)),
          allowNoFastForward: Schema.optional(Schema.NullOr(Schema.Boolean)),
          allowSquash: Schema.optional(Schema.NullOr(Schema.Boolean)),
          allowRebase: Schema.optional(Schema.NullOr(Schema.Boolean)),
          allowRebaseMerge: Schema.optional(Schema.NullOr(Schema.Boolean)),
        }),
      ),
    ),
  }),
});

export interface AzureDevOpsRepositoryLocation {
  readonly project: string;
  readonly repository: string;
  readonly projectId?: string;
  /** The repository's REST URL, `…/_apis/git/repositories/{id}`, when Azure gave one. */
  readonly apiUrl?: string;
}

export interface AzureDevOpsPullRequest {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly author: PullRequestActor | null;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly mergeability: PullRequestMergeability;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
  readonly body: string;
  readonly reviewRequestLogins: ReadonlyArray<string>;
  readonly reviewers: ReadonlyArray<PullRequestActor>;
  readonly labels: ReadonlyArray<PullRequestLabel>;
  readonly location: AzureDevOpsRepositoryLocation | null;
  readonly autoMergeEnabled: boolean;
  readonly autoMergeMethod?: PullRequestMergeMethod;
}

/** Logins must match the email from `az account show`. */
function toActor(raw: typeof RawIdentitySchema.Type | null | undefined) {
  const login = trimmed(raw?.uniqueName) ?? trimmed(raw?.displayName);
  return login === null
    ? null
    : { login, name: trimmed(raw?.displayName), avatarUrl: trimmed(raw?.imageUrl) };
}

function toLabels(
  raw: ReadonlyArray<typeof RawLabelSchema.Type> | null | undefined,
): ReadonlyArray<PullRequestLabel> {
  return (raw ?? []).flatMap((label) => {
    const name = trimmed(label.name);
    return name === null ? [] : [{ name, color: null }];
  });
}

function toState(raw: typeof RawPullRequestSchema.Type): PullRequestState {
  switch (raw.status?.trim().toLowerCase()) {
    case "completed":
      return "merged";
    case "abandoned":
      return "closed";
    default:
      return "open";
  }
}

function toMergeability(value: string | null | undefined): PullRequestMergeability {
  switch (value?.trim().toLowerCase()) {
    case "succeeded":
      return "mergeable";
    case "conflicts":
    case "failure":
    case "rejectedbypolicy":
      return "conflicting";
    default:
      return "unknown";
  }
}

const isProjectId = Schema.is(Schema.String.check(Schema.isGUID()));

function toLocation(
  raw: Pick<typeof RawPullRequestSchema.Type, "repository">,
): AzureDevOpsRepositoryLocation | null {
  const project = trimmed(raw.repository?.project?.name);
  const repository = trimmed(raw.repository?.name);
  if (project === null || repository === null) return null;
  const apiUrl = repositoryApiUrl(trimmed(raw.repository?.url));
  const projectId = raw.repository?.project?.id;
  return {
    project,
    repository,
    ...(apiUrl === null ? {} : { apiUrl }),
    ...(isProjectId(projectId) ? { projectId } : {}),
  };
}

/**
 * True for an Azure DevOps Services URL: `https://dev.azure.com` or `https://{org}.visualstudio.com`
 * on the default port, without credentials. Only these hosts are sent an Entra token.
 */
export function isAzureDevOpsServicesUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    (host === "dev.azure.com" || /^[a-z0-9][a-z0-9-]*\.visualstudio\.com$/u.test(host))
  );
}

/** The repository's REST URL, kept only when it is a plain Azure DevOps Services API URL. */
function repositoryApiUrl(value: string | null): string | null {
  if (value === null) return null;
  const url = URL.parse(value);
  return url !== null &&
    isAzureDevOpsServicesUrl(url) &&
    url.search === "" &&
    url.hash === "" &&
    /^\/[^?#]+\/_apis\/git\/repositories\/[^/]+$/u.test(url.pathname)
    ? url.href
    : null;
}

function toAutoMergeMethod(
  raw: typeof RawPullRequestSchema.Type,
): PullRequestMergeMethod | undefined {
  if (raw.autoCompleteSetBy == null) return undefined;
  switch (raw.completionOptions?.mergeStrategy?.trim().toLowerCase()) {
    case "squash":
      return "squash";
    case "rebase":
    case "rebasemerge":
      return "rebase";
    case "nofastforward":
      return "merge";
    default:
      return raw.completionOptions?.squashMerge === true ? "squash" : undefined;
  }
}

function toPullRequest(raw: typeof RawPullRequestSchema.Type): AzureDevOpsPullRequest | null {
  const autoMergeMethod = toAutoMergeMethod(raw);
  const reviewers = (raw.reviewers ?? []).flatMap((reviewer) => {
    const actor = toActor(reviewer);
    return actor === null ? [] : [actor];
  });
  // REST and az spell one moment differently, and readings are ordered by comparing these as text.
  const createdAt = toIsoUtc(raw.creationDate);
  const closedDate = trimmed(raw.closedDate);
  const closedAt = closedDate === null ? null : toIsoUtc(closedDate);
  const url = trimmed(
    azureDevOpsPullRequestWebUrl({
      pullRequestId: raw.pullRequestId,
      webLink: raw._links?.web?.href,
      repositoryWebUrl: raw.repository?.webUrl,
      restApiUrl: raw.url,
      projectName: raw.repository?.project?.name,
      repositoryName: raw.repository?.name,
    }),
  );
  const headBranch = normalizeRefName(raw.sourceRefName) || null;
  const baseBranch = normalizeRefName(raw.targetRefName) || null;
  if (url === null || headBranch === null || baseBranch === null) return null;
  return {
    number: raw.pullRequestId,
    title: raw.title,
    url,
    author: toActor(raw.createdBy),
    headBranch,
    baseBranch,
    state: toState(raw),
    isDraft: raw.isDraft ?? false,
    mergeability: toMergeability(raw.mergeStatus),
    createdAt,
    updatedAt: closedAt ?? createdAt,
    closedAt,
    body: raw.description ?? "",
    reviewRequestLogins: reviewers.map((reviewer) => reviewer.login),
    reviewers,
    labels: toLabels(raw.labels),
    location: toLocation(raw),
    autoMergeEnabled: (raw.autoCompleteSetBy ?? null) !== null,
    ...(autoMergeMethod === undefined ? {} : { autoMergeMethod }),
  };
}

const decodeUnknownList = decodeJsonResult(Schema.Array(Schema.Unknown));
const decodePullRequestEntry = Schema.decodeUnknownExit(RawPullRequestSchema);
const decodePullRequest = decodeJsonResult(RawPullRequestSchema);
const decodePullRequestCompletion = decodeJsonResult(RawPullRequestCompletionSchema);
const decodeThreadPage = decodeJsonResult(RawThreadPageSchema);
const decodeThreadEntry = Schema.decodeUnknownExit(RawThreadSchema);
const decodeViewer = decodeJsonResult(RawViewerSchema);
const decodeConnectionData = decodeJsonResult(RawConnectionDataSchema);
const decodeLabelPage = decodeJsonResult(Schema.Struct({ value: Schema.Array(Schema.Unknown) }));
const decodeLabelEntry = Schema.decodeUnknownExit(RawLabelSchema);
const PolicyEvaluations = Schema.Array(RawPolicyEvaluationSchema);
const decodePolicyEvaluations = decodeJsonResult(PolicyEvaluations);
const decodeRestPolicyEvaluations = decodeJsonResult(Schema.Struct({ value: PolicyEvaluations }));

type DecodeFailure = Cause.Cause<Schema.SchemaError>;

export interface AzureDevOpsPullRequestBatch {
  readonly items: ReadonlyArray<AzureDevOpsPullRequest>;
  readonly rawIndexes: ReadonlyArray<number>;
  /** Count before decoding to avoid ending pagination on skipped rows. */
  readonly rawCount: number;
}

export function decodePullRequestListJson(
  raw: string,
): Result.Result<AzureDevOpsPullRequestBatch, DecodeFailure> {
  const decoded = decodeUnknownList(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const items: AzureDevOpsPullRequest[] = [];
  const rawIndexes: number[] = [];
  for (const [rawIndex, entry] of decoded.success.entries()) {
    const item = decodePullRequestEntry(entry);
    if (Exit.isFailure(item)) continue;
    const pullRequest = toPullRequest(item.value);
    if (pullRequest !== null) {
      items.push(pullRequest);
      rawIndexes.push(rawIndex);
    }
  }
  return Result.succeed({ items, rawIndexes, rawCount: decoded.success.length });
}

/** Null means Azure returned insufficient data. */
export function decodePullRequestJson(
  raw: string,
): Result.Result<AzureDevOpsPullRequest | null, DecodeFailure> {
  const decoded = decodePullRequest(raw);
  return Result.isSuccess(decoded)
    ? Result.succeed(toPullRequest(decoded.success))
    : Result.fail(decoded.failure);
}

export interface AzureDevOpsPullRequestCompletion {
  readonly location: AzureDevOpsRepositoryLocation | null;
  readonly headCommit: string | null;
  /** The options already set, which an update replaces as a whole. */
  readonly options: Readonly<Record<string, unknown>>;
}

export function decodePullRequestCompletionJson(
  raw: string,
): Result.Result<AzureDevOpsPullRequestCompletion, DecodeFailure> {
  return Result.map(decodePullRequestCompletion(raw), (pullRequest) => ({
    location: toLocation(pullRequest),
    headCommit: trimmed(pullRequest.lastMergeSourceCommit?.commitId),
    options: Object.fromEntries(
      Object.entries(pullRequest.completionOptions ?? {}).filter(([, value]) => value !== null),
    ),
  }));
}

export function decodeViewerJson(raw: string): Result.Result<string | null, DecodeFailure> {
  const decoded = decodeViewer(raw);
  return Result.isSuccess(decoded)
    ? Result.succeed(trimmed(decoded.success.user?.name))
    : Result.fail(decoded.failure);
}

/**
 * The sign-in name of the account a token belongs to, from `_apis/connectionData`. It is the
 * `uniqueName` pull requests name their author and reviewers by.
 */
export function decodeConnectionAccountJson(
  raw: string,
): Result.Result<string | null, DecodeFailure> {
  const decoded = decodeConnectionData(raw);
  return Result.isSuccess(decoded)
    ? Result.succeed(trimmed(decoded.success.authenticatedUser?.properties?.Account?.$value))
    : Result.fail(decoded.failure);
}

export function decodeLabelsJson(
  raw: string,
): Result.Result<ReadonlyArray<PullRequestLabel>, DecodeFailure> {
  const decoded = decodeLabelPage(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  return Result.succeed(
    toLabels(
      decoded.success.value.flatMap((entry) => {
        const label = decodeLabelEntry(entry);
        return Exit.isFailure(label) ? [] : [label.value];
      }),
    ),
  );
}

export function decodeThreadsJson(
  raw: string,
): Result.Result<ReadonlyArray<PullRequestComment>, DecodeFailure> {
  const decoded = decodeThreadPage(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const comments: PullRequestComment[] = [];
  for (const entry of decoded.success.value) {
    const decodedThread = decodeThreadEntry(entry);
    if (Exit.isFailure(decodedThread)) continue;
    const thread = decodedThread.value;
    if (thread.isDeleted === true) continue;
    const path = toRepositoryPath(thread.threadContext?.filePath);
    for (const comment of thread.comments ?? []) {
      const publishedDate = trimmed(comment.publishedDate);
      if (
        comment.isDeleted === true ||
        comment.commentType?.trim().toLowerCase() === "system" ||
        (comment.content ?? "").trim().length === 0 ||
        publishedDate === null
      ) {
        continue;
      }
      comments.push({
        id: `${thread.id}:${comment.id ?? 0}`,
        kind: path === null ? "issue-comment" : "review-comment",
        author: toActor(comment.author),
        body: comment.content ?? "",
        createdAt: publishedDate,
        url: null,
        path,
        reviewState: null,
      });
    }
  }
  return Result.succeed(
    comments.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt)),
  );
}

type RawPolicyEvaluation = typeof RawPolicyEvaluationSchema.Type;

const BUILD_POLICY_TYPE = "0609b952-1397-4640-95ec-e00a01b2c241";
const STATUS_POLICY_TYPE = "cbdc66da-9728-4af8-aada-9a5a32e4a226";
// Other policy types wait on people or restrict pushes, so they would read as checks that never end.
const CHECK_POLICY_TYPES = new Set([BUILD_POLICY_TYPE, STATUS_POLICY_TYPE]);
const MERGE_STRATEGY_POLICY_TYPE = "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab";

export type AzureDevOpsMergeStrategy = "noFastForward" | "squash" | "rebase" | "rebaseMerge";

/** Azure reports `queued` for a build that will never start on its own, so name those apart. */
function toPolicyCheckProgress(
  raw: RawPolicyEvaluation,
): Pick<PullRequestCheck, "status" | "description"> {
  const settled = (status: PullRequestCheck["status"]) => ({ status, description: null });
  switch (raw.status.trim().toLowerCase()) {
    case "approved":
      return settled("success");
    case "rejected":
    case "broken":
      return settled("failure");
    case "running":
      return settled("pending");
    case "notapplicable":
      return settled("skipped");
    case "queued":
      break;
    default:
      // A watch counts anything settled as passed, so an unknown status cannot be.
      return settled("pending");
  }
  const expired = raw.context?.isExpired === true;
  if (!expired && raw.configuration.settings?.manualQueueOnly !== true) return settled("pending");
  // Only a blocking build holds the pull request; an optional one nobody queues never runs.
  return {
    status: raw.configuration.isBlocking === true ? "action-required" : "skipped",
    description: expired ? "Expired. Queue it again on Azure DevOps." : "Queue it on Azure DevOps.",
  };
}

/** The evaluation's configuration URL opens at the project the policy belongs to. */
function toPolicyCheckUrl(raw: RawPolicyEvaluation): string | null {
  const buildId = raw.context?.buildId;
  const [projectUrl, rest] = (raw.configuration.url ?? "").split("/_apis/", 2);
  return buildId == null || rest === undefined
    ? null
    : `${projectUrl}/_build/results?buildId=${buildId}`;
}

function toPolicyCheck(raw: RawPolicyEvaluation, isDraft: boolean): PullRequestCheck | null {
  const { configuration, context } = raw;
  if (
    !CHECK_POLICY_TYPES.has(configuration.type.id.toLowerCase()) ||
    configuration.isEnabled === false ||
    configuration.isDeleted === true
  ) {
    return null;
  }
  // A build Azure holds back on a draft stays out, as nothing would ever finish it.
  if (isDraft && raw.status.trim().toLowerCase() === "queued" && context?.buildId == null) {
    return null;
  }
  return {
    name:
      trimmed(configuration.settings?.displayName) ??
      trimmed(configuration.settings?.defaultDisplayName) ??
      trimmed(context?.buildDefinitionName) ??
      trimmed(configuration.settings?.statusName) ??
      trimmed(configuration.type.displayName) ??
      "Policy",
    ...toPolicyCheckProgress(raw),
    url: toPolicyCheckUrl(raw),
    required: configuration.isBlocking === true,
  };
}

/** Azure leaves out the settings a policy does not allow. */
function toForbiddenMergeStrategies(
  configuration: RawPolicyEvaluation["configuration"],
): ReadonlyArray<AzureDevOpsMergeStrategy> {
  if (
    configuration.type.id.toLowerCase() !== MERGE_STRATEGY_POLICY_TYPE ||
    configuration.isBlocking !== true ||
    configuration.isEnabled === false ||
    configuration.isDeleted === true
  ) {
    return [];
  }
  const settings = configuration.settings;
  const allowed: Record<AzureDevOpsMergeStrategy, boolean> = {
    noFastForward: settings?.allowNoFastForward === true,
    squash: settings?.allowSquash === true,
    rebase: settings?.allowRebase === true,
    rebaseMerge: settings?.allowRebaseMerge === true,
  };
  const strategies = ["noFastForward", "squash", "rebase", "rebaseMerge"] as const;
  const forbidden = strategies.filter((strategy) => !allowed[strategy]);
  // A policy that allows nothing is in a form not known here, so it cannot say what it forbids.
  return forbidden.length === strategies.length ? [] : forbidden;
}

export interface AzureDevOpsPolicyCheckPage {
  readonly checks: ReadonlyArray<PullRequestCheck>;
  readonly forbiddenMergeStrategies: ReadonlyArray<AzureDevOpsMergeStrategy>;
  /** Evaluations of every policy type, so filtered rows cannot hide a next page. */
  readonly rawCount: number;
}

/** Unlike the tolerant decoders above, one bad row fails the page: a lost required check reads as passed. */
export function decodePolicyChecksJson(
  raw: string,
  input: { readonly isDraft: boolean; readonly rest?: boolean },
): Result.Result<AzureDevOpsPolicyCheckPage, DecodeFailure> {
  const decoded = input.rest
    ? Result.map(decodeRestPolicyEvaluations(raw), (page) => page.value)
    : decodePolicyEvaluations(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  return Result.succeed({
    checks: decoded.success.flatMap((evaluation) => {
      const check = toPolicyCheck(evaluation, input.isDraft);
      return check === null ? [] : [check];
    }),
    forbiddenMergeStrategies: decoded.success.flatMap((evaluation) =>
      toForbiddenMergeStrategies(evaluation.configuration),
    ),
    rawCount: decoded.success.length,
  });
}

const RawIterationSchema = Schema.Struct({
  id: Schema.Int,
  sourceRefCommit: Schema.optional(
    Schema.NullOr(Schema.Struct({ commitId: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
  commonRefCommit: Schema.optional(
    Schema.NullOr(Schema.Struct({ commitId: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
});

const RawIterationPageSchema = Schema.Struct({ value: Schema.Array(Schema.Unknown) });

const RawChangeEntrySchema = Schema.Struct({
  changeType: Schema.optional(Schema.NullOr(Schema.String)),
  sourceServerItem: Schema.optional(Schema.NullOr(Schema.String)),
  originalPath: Schema.optional(Schema.NullOr(Schema.String)),
  item: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        path: Schema.optional(Schema.NullOr(Schema.String)),
        objectId: Schema.optional(Schema.NullOr(Schema.String)),
        originalObjectId: Schema.optional(Schema.NullOr(Schema.String)),
        isFolder: Schema.optional(Schema.NullOr(Schema.Boolean)),
        gitObjectType: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

const RawChangePageSchema = Schema.Struct({
  changeEntries: Schema.Array(Schema.Unknown),
  nextSkip: Schema.optional(Schema.NullOr(Schema.Number)),
});

const RawItemContentSchema = Schema.Struct({
  content: Schema.optional(Schema.NullOr(Schema.String)),
  contentMetadata: Schema.optional(
    Schema.NullOr(Schema.Struct({ isBinary: Schema.optional(Schema.NullOr(Schema.Boolean)) })),
  ),
});

export interface AzureDevOpsIteration {
  readonly id: number;
  readonly headCommit: string;
  readonly mergeBaseCommit: string;
}

export interface AzureDevOpsChangeEntry {
  readonly path: string;
  readonly oldPath: string;
  readonly changeKind: "new" | "deleted" | "change" | "rename-pure" | "rename-changed";
  readonly objectId: string | null;
  readonly originalObjectId: string | null;
}

export interface AzureDevOpsChangePage {
  readonly changes: ReadonlyArray<AzureDevOpsChangeEntry>;
  readonly nextSkip: number | null;
}

export interface AzureDevOpsItemContent {
  readonly contents: string;
  readonly isBinary: boolean;
}

const decodeIterationPage = decodeJsonResult(RawIterationPageSchema);
const decodeIterationEntry = Schema.decodeUnknownExit(RawIterationSchema);
const decodeChangePage = decodeJsonResult(RawChangePageSchema);
const decodeChangeEntry = Schema.decodeUnknownExit(RawChangeEntrySchema);
const decodeItemContent = decodeJsonResult(RawItemContentSchema);

/** Preserve whitespace to match patch paths and viewed marks. */
function toRepositoryPath(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const path = value.replace(/^\/+/, "");
  return path.length === 0 ? null : path;
}

function toChangeKind(
  raw: string | null | undefined,
  renamed: boolean,
): AzureDevOpsChangeEntry["changeKind"] {
  const parts = new Set(
    (raw ?? "")
      .toLowerCase()
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
  );
  if (parts.has("delete")) return "deleted";
  if (renamed || parts.has("rename")) return parts.has("edit") ? "rename-changed" : "rename-pure";
  if (parts.has("add")) return "new";
  return "change";
}

export function decodeIterationsJson(
  raw: string,
): Result.Result<ReadonlyArray<AzureDevOpsIteration>, DecodeFailure> {
  const decoded = decodeIterationPage(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  const iterations: AzureDevOpsIteration[] = [];
  for (const entry of decoded.success.value) {
    const decodedIteration = decodeIterationEntry(entry);
    if (Exit.isFailure(decodedIteration)) continue;
    const iteration = decodedIteration.value;
    const headCommit = trimmed(iteration.sourceRefCommit?.commitId);
    const mergeBaseCommit = trimmed(iteration.commonRefCommit?.commitId);
    if (headCommit === null || mergeBaseCommit === null) continue;
    iterations.push({ id: iteration.id, headCommit, mergeBaseCommit });
  }
  return Result.succeed(iterations.toSorted((left, right) => left.id - right.id));
}

export function decodeIterationChangesJson(
  raw: string,
): Result.Result<AzureDevOpsChangePage, DecodeFailure> {
  const decoded = decodeChangePage(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  const changes: AzureDevOpsChangeEntry[] = [];
  for (const entry of decoded.success.changeEntries) {
    const decodedChange = decodeChangeEntry(entry);
    if (Exit.isFailure(decodedChange)) continue;
    const change = decodedChange.value;
    // Azure uses either field for renames, depending on route/version.
    const sourcePath =
      toRepositoryPath(change.sourceServerItem) ?? toRepositoryPath(change.originalPath);
    const deleted = toChangeKind(change.changeType, false) === "deleted";
    // A deleted file has no `item.path`; only the source fields name it.
    const path = toRepositoryPath(change.item?.path) ?? (deleted ? sourcePath : null);
    if (path === null) continue;
    if (change.item?.isFolder === true) continue;
    if ((change.item?.gitObjectType ?? "blob").toLowerCase() !== "blob") continue;
    const oldPath = sourcePath ?? path;
    changes.push({
      path,
      oldPath,
      changeKind: toChangeKind(change.changeType, oldPath !== path),
      // Viewed marks read a deleted file at the empty revision, not a blob id.
      objectId: deleted ? null : trimmed(change.item?.objectId),
      originalObjectId: trimmed(change.item?.originalObjectId),
    });
  }
  const nextSkip = decoded.success.nextSkip ?? null;
  return Result.succeed({
    changes,
    nextSkip: nextSkip !== null && Number.isSafeInteger(nextSkip) && nextSkip > 0 ? nextSkip : null,
  });
}

/** Azure returns an empty body for absent files. Binary status comes from its metadata. */
export function decodeItemContentJson(
  raw: string,
): Result.Result<AzureDevOpsItemContent, DecodeFailure> {
  const decoded = decodeItemContent(raw);
  return Result.isSuccess(decoded)
    ? Result.succeed({
        contents: decoded.success.content ?? "",
        isBinary: decoded.success.contentMetadata?.isBinary === true,
      })
    : Result.fail(decoded.failure);
}
