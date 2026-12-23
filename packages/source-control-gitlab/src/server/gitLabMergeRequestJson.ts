import { trimOptionalString as trimmed } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestActor,
  PullRequestCheck,
  PullRequestCheckStatus,
  PullRequestChecksState,
  PullRequestComment,
  PullRequestCommit,
  PullRequestLabel,
  PullRequestMergeability,
  PullRequestMergeCapabilities,
  PullRequestMergeMethod,
  PullRequestMergeQueueEntry,
  PullRequestReaction,
  PullRequestReactionContent,
  PullRequestReferenceCandidate,
  PullRequestReviewDecision,
  PullRequestReviewStatus,
  PullRequestConversationThread,
  PullRequestReviewerCandidate,
  PullRequestState,
} from "@t3tools/contracts/pullRequest";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import type {
  ProviderCheck,
  ProviderChangeRequestWatchFingerprint,
} from "@t3tools/source-control-core/server/PullRequestProvider";

/** Unknown pipeline or merge status values must not fail the whole payload. */
const RawUserSchema = Schema.Struct({
  id: Schema.optional(Schema.Int),
  username: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  avatar_url: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawPipelineSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Int)),
  project_id: Schema.optional(Schema.NullOr(Schema.Int)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  web_url: Schema.optional(Schema.NullOr(Schema.String)),
  source: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawTriggerJobSchema = Schema.Struct({
  name: Schema.String,
  allow_failure: Schema.optional(Schema.NullOr(Schema.Boolean)),
  downstream_pipeline: Schema.optional(Schema.NullOr(RawPipelineSchema)),
});

const RawDiffRefs = Schema.Struct({
  base_sha: Schema.String,
  head_sha: Schema.String,
  start_sha: Schema.String,
});

const RawMergeRequestDiffRefs = Schema.Struct({
  base_sha: Schema.NullOr(Schema.String),
  head_sha: Schema.NullOr(Schema.String),
  start_sha: Schema.NullOr(Schema.String),
});

/** `with_labels_details=true` returns label objects; hosts that ignore it still send names. */
const RawLabelRefSchema = Schema.Union([
  Schema.String,
  Schema.Struct({
    name: Schema.String,
    color: Schema.optional(Schema.NullOr(Schema.String)),
    description: Schema.optional(Schema.NullOr(Schema.String)),
  }),
]);

const RawMergeRequestSchema = Schema.Struct({
  iid: Schema.Int,
  title: Schema.String,
  web_url: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(RawUserSchema)),
  source_branch: Schema.String,
  target_branch: Schema.String,
  sha: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  draft: Schema.optional(Schema.Boolean),
  work_in_progress: Schema.optional(Schema.Boolean),
  detailed_merge_status: Schema.optional(Schema.NullOr(Schema.String)),
  merge_status: Schema.optional(Schema.NullOr(Schema.String)),
  has_conflicts: Schema.optional(Schema.NullOr(Schema.Boolean)),
  created_at: Schema.String,
  updated_at: Schema.String,
  merged_at: Schema.optional(Schema.NullOr(Schema.String)),
  closed_at: Schema.optional(Schema.NullOr(Schema.String)),
  reviewers: Schema.optional(Schema.NullOr(Schema.Array(RawUserSchema))),
  labels: Schema.optional(Schema.NullOr(Schema.Array(RawLabelRefSchema))),
  // GitLab reports "1000+" past its counting limit.
  changes_count: Schema.optional(Schema.NullOr(Schema.String)),
  head_pipeline: Schema.optional(Schema.NullOr(RawPipelineSchema)),
  user: Schema.optional(
    Schema.NullOr(Schema.Struct({ can_merge: Schema.optional(Schema.Boolean) })),
  ),
  merge_when_pipeline_succeeds: Schema.optional(Schema.NullOr(Schema.Boolean)),
  auto_merge_enabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
  squash_on_merge: Schema.optional(Schema.NullOr(Schema.Boolean)),
  squash: Schema.optional(Schema.NullOr(Schema.Boolean)),
  /** Only detail reads with include_diverged_commits_count return this expensive count. */
  diverged_commits_count: Schema.optional(Schema.NullOr(Schema.Int)),
  source_project_id: Schema.optional(Schema.NullOr(Schema.Int)),
  target_project_id: Schema.optional(Schema.NullOr(Schema.Int)),
  /** Null on merge requests from the same project, where it means nothing. */
  allow_collaboration: Schema.optional(Schema.NullOr(Schema.Boolean)),
  diff_refs: Schema.optional(Schema.NullOr(RawMergeRequestDiffRefs)),
});

const RawNoteSchema = Schema.Struct({
  id: Schema.Int,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(RawUserSchema)),
  created_at: Schema.String,
  system: Schema.optional(Schema.Boolean),
  type: Schema.optional(Schema.NullOr(Schema.String)),
  position: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        new_path: Schema.optional(Schema.NullOr(Schema.String)),
        old_path: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

const RawDiscussionNoteSchema = Schema.Struct({
  id: Schema.Int,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(RawUserSchema)),
  created_at: Schema.String,
  system: Schema.optional(Schema.Boolean),
  resolvable: Schema.optional(Schema.Boolean),
  resolved: Schema.optional(Schema.NullOr(Schema.Boolean)),
  position: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        position_type: Schema.optional(Schema.NullOr(Schema.String)),
        new_path: Schema.optional(Schema.NullOr(Schema.String)),
        old_path: Schema.optional(Schema.NullOr(Schema.String)),
        new_line: Schema.optional(Schema.NullOr(Schema.Int)),
        old_line: Schema.optional(Schema.NullOr(Schema.Int)),
        base_sha: Schema.optional(Schema.NullOr(Schema.String)),
        start_sha: Schema.optional(Schema.NullOr(Schema.String)),
        head_sha: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

const RawDiscussionSchema = Schema.Struct({
  id: Schema.String,
  notes: Schema.optional(Schema.NullOr(Schema.Array(RawDiscussionNoteSchema))),
});

const RawDiffRefsSchema = Schema.Struct({
  diff_refs: Schema.optional(Schema.NullOr(RawDiffRefs)),
});

const RawRevertTargetSchema = Schema.Struct({
  title: Schema.String,
  state: Schema.String,
  target_branch: Schema.String,
  merge_commit_sha: Schema.optional(Schema.NullOr(Schema.String)),
  squash_commit_sha: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawCommitSchema = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: Schema.optional(Schema.NullOr(Schema.String)),
  committed_date: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  parent_ids: Schema.optional(Schema.Array(Schema.String)),
  author_name: Schema.optional(Schema.NullOr(Schema.String)),
  author_email: Schema.optional(Schema.NullOr(Schema.String)),
  stats: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        additions: Schema.optional(Schema.Int),
        deletions: Schema.optional(Schema.Int),
      }),
    ),
  ),
});

const RawDiffSchema = Schema.Struct({
  old_path: Schema.String,
  new_path: Schema.String,
  a_mode: Schema.optional(Schema.NullOr(Schema.String)),
  b_mode: Schema.optional(Schema.NullOr(Schema.String)),
  new_file: Schema.optional(Schema.Boolean),
  renamed_file: Schema.optional(Schema.Boolean),
  deleted_file: Schema.optional(Schema.Boolean),
  diff: Schema.optional(Schema.NullOr(Schema.String)),
  too_large: Schema.optional(Schema.NullOr(Schema.Boolean)),
  collapsed: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const RawViewerSchema = Schema.Struct({
  username: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawProjectMergeSettingsSchema = Schema.Struct({
  merge_method: Schema.optional(Schema.NullOr(Schema.String)),
  squash_option: Schema.optional(Schema.NullOr(Schema.String)),
  merge_trains_enabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const RawMergeTrainCarSchema = Schema.Struct({
  merge_request: Schema.optional(Schema.NullOr(Schema.Struct({ iid: Schema.Int }))),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  pipeline: Schema.optional(
    Schema.NullOr(Schema.Struct({ status: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
});

export interface GitLabMergeRequestListItem {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly author: PullRequestActor | null;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly mergeability: PullRequestMergeability;
  readonly rebaseRequired?: boolean | undefined;
  readonly additions: number;
  readonly deletions: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly reviewRequestLogins: ReadonlyArray<string>;
  readonly labels: ReadonlyArray<PullRequestLabel>;
}

export interface GitLabMergeRequestDetail extends GitLabMergeRequestListItem {
  readonly body: string;
  readonly changedFiles: number;
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
  readonly reviewers: ReadonlyArray<PullRequestActor>;
  readonly checks: ReadonlyArray<ProviderCheck>;
  readonly viewerCanMerge: boolean;
  /** GitLab is still working out whether this conflicts, so a later read can answer it. */
  readonly mergeabilityPending?: boolean;
  readonly unresolvedThreadsBlockMerge?: boolean;
  /** Read only for a closed or merged merge request; absent on an open one. */
  readonly viewerCanDeleteBranch?: boolean;
  /** Set by the detail read, which asks GraphQL; REST carries no label permission. */
  readonly viewerCanEditLabels?: boolean;
  /** Every reviewer id, even one without a username to show, since writes replace the set. */
  readonly reviewerIds: ReadonlyArray<number>;
  /** The candidate list leads with these, since one page of project users need not reach them. */
  readonly reviewerUsers: ReadonlyArray<PullRequestActor & { readonly id: number }>;
  readonly autoMergeEnabled?: boolean;
  readonly autoMergeMethod?: PullRequestMergeMethod;
  /** Absent means not counted, not up to date. */
  readonly divergedCommits?: number;
  readonly headSha?: string;
  readonly diffRefs?: GitLabDiffRefs;
  /** On a fork the pipeline often belongs to the source project, not the target. */
  readonly headPipeline?: { readonly id: number; readonly projectId: number };
  /** Whether target maintainers may push to the source branch. Only set on merge requests from forks. */
  readonly maintainerCanModify?: boolean;
  readonly viewerCanEditMaintainerEdits?: boolean;
}

function toActor(raw: typeof RawUserSchema.Type | null | undefined) {
  const login = trimmed(raw?.username);
  return login === null
    ? null
    : { login, name: trimmed(raw?.name), avatarUrl: trimmed(raw?.avatar_url) };
}

export const REVIEW_STATUS_GRAPHQL_QUERY = `query(
  $fullPath: ID!, $iid: String!, $approverCursor: String, $reviewerCursor: String,
  $readApprovers: Boolean!, $readReviewers: Boolean!
) {
  project(fullPath: $fullPath) {
    mergeRequest(iid: $iid) {
      webUrl
      approvedBy(first: 100, after: $approverCursor) @include(if: $readApprovers) {
        pageInfo { hasNextPage endCursor }
        nodes { username name avatarUrl }
      }
      reviewers(first: 100, after: $reviewerCursor) @include(if: $readReviewers) {
        pageInfo { hasNextPage endCursor }
        nodes { username name avatarUrl mergeRequestInteraction { reviewState } }
      }
    }
  }
}`;

const ReviewUserSchema = Schema.Struct({
  username: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  avatarUrl: Schema.optional(Schema.NullOr(Schema.String)),
});

const ReviewPageInfo = Schema.Struct({
  hasNextPage: Schema.Boolean,
  endCursor: Schema.NullOr(Schema.String),
});

const ReviewPage = Schema.Struct({
  webUrl: Schema.String,
  approvedBy: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        pageInfo: ReviewPageInfo,
        nodes: Schema.Array(Schema.NullOr(ReviewUserSchema)),
      }),
    ),
  ),
  reviewers: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        pageInfo: ReviewPageInfo,
        nodes: Schema.Array(
          Schema.NullOr(
            Schema.Struct({
              ...ReviewUserSchema.fields,
              mergeRequestInteraction: Schema.NullOr(
                Schema.Struct({ reviewState: Schema.NullOr(Schema.String) }),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});

export type GitLabReviewPage = typeof ReviewPage.Type;

const decodeReviewStatus = decodeJsonResult(
  Schema.Struct({
    data: Schema.Struct({
      project: Schema.NullOr(Schema.Struct({ mergeRequest: Schema.NullOr(ReviewPage) })),
    }),
  }),
);

function toReviewerState(state: string | null | undefined) {
  switch (state) {
    case "REQUESTED_CHANGES":
      return "changes-requested";
    case "REVIEWED":
      return "reviewed";
    case "REVIEW_STARTED":
      return "in-progress";
    case "REVIEW_FAILED":
      return "failed";
    case "UNAPPROVED":
      return "withdrawn";
    default:
      return "pending";
  }
}

export function decodeReviewStatusPageJson(raw: string) {
  return Result.map(decodeReviewStatus(raw), ({ data }) => data.project?.mergeRequest);
}

export function reviewStatusFromPages(pages: readonly GitLabReviewPage[]): PullRequestReviewStatus {
  const entries = new Map<string, PullRequestReviewStatus["reviewers"][number]>();
  const add = (
    user: typeof ReviewUserSchema.Type,
    state: PullRequestReviewStatus["reviewers"][number]["state"],
    webUrl: string,
  ) => {
    const avatarUrl = trimmed(user.avatarUrl);
    const actor = toActor({
      username: user.username,
      name: user.name,
      // GraphQL returns uploaded avatars as host-relative paths.
      avatar_url: avatarUrl && URL.parse(avatarUrl, webUrl)?.toString(),
    });
    if (actor) entries.set(actor.login.toLowerCase(), { actor, state });
  };
  for (const { reviewers, webUrl } of pages) {
    for (const user of reviewers?.nodes ?? []) {
      if (!user) continue;
      const state = user.mergeRequestInteraction?.reviewState;
      // A push can reset an approval without changing the last reviewer interaction.
      if (state === "APPROVED" && !pages[0]?.approvedBy) continue;
      add(user, toReviewerState(state), webUrl);
    }
  }
  // Apply current approvals last, even when the matching reviewer was on a later page.
  for (const { approvedBy, webUrl } of pages) {
    for (const user of approvedBy?.nodes ?? []) if (user) add(user, "approved", webUrl);
  }
  return { reviewers: [...entries.values()] };
}

function toState(
  raw: Pick<typeof RawMergeRequestSchema.Type, "state" | "merged_at">,
): PullRequestState {
  if (trimmed(raw.merged_at) !== null) return "merged";
  switch (raw.state?.trim().toLowerCase()) {
    case "merged":
      return "merged";
    case "closed":
      return "closed";
    default:
      return "open";
  }
}

const PENDING_MERGE_STATUSES: ReadonlySet<string> = new Set([
  "unchecked",
  "checking",
  "cannot_be_merged_recheck",
  "cannot_be_merged_rechecking",
]);

function toMergeability(
  raw: Pick<typeof RawMergeRequestSchema.Type, "has_conflicts" | "merge_status">,
): PullRequestMergeability {
  if (raw.has_conflicts === true) return "conflicting";
  switch (raw.merge_status?.trim().toLowerCase()) {
    case "can_be_merged":
      return "mergeable";
    case "cannot_be_merged":
      return "conflicting";
    default:
      return "unknown";
  }
}

function toLabels(
  raw: ReadonlyArray<typeof RawLabelRefSchema.Type> | null | undefined,
): ReadonlyArray<PullRequestLabel> {
  return (raw ?? []).flatMap((label): ReadonlyArray<PullRequestLabel> => {
    if (typeof label === "string") {
      const name = trimmed(label);
      return name === null ? [] : [{ name, color: null }];
    }
    const name = trimmed(label.name);
    return name === null
      ? []
      : [{ name, color: trimmed(label.color), description: trimmed(label.description) }];
  });
}

function toChangedFiles(value: string | null | undefined): number {
  const parsed = Number.parseInt(value?.trim() ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function toPipelineStatus(value: string | null | undefined): PullRequestCheckStatus {
  switch (value?.trim().toLowerCase()) {
    case "success":
      return "success";
    case "failed":
      return "failure";
    case "canceled":
    case "canceling":
      return "cancelled";
    case "skipped":
      return "skipped";
    case "manual":
      return "neutral";
    default:
      return "pending";
  }
}

// GitLab passes a pipeline "with warnings" when an allowed-to-fail job failed or was cancelled,
// so both read like `manual`.
function withAllowedFailure(
  status: PullRequestCheckStatus,
  allowFailure: boolean | null | undefined,
): PullRequestCheckStatus {
  return allowFailure === true && (status === "failure" || status === "cancelled")
    ? "neutral"
    : status;
}

function toChecks(raw: typeof RawMergeRequestSchema.Type): ReadonlyArray<PullRequestCheck> {
  const pipeline = raw.head_pipeline;
  if (!pipeline) return [];
  return [
    {
      name: "Pipeline",
      status: toPipelineStatus(pipeline.status),
      description: trimmed(pipeline.source),
      url: trimmed(pipeline.web_url),
    },
  ];
}

export const PIPELINE_STAGES_GRAPHQL_QUERY = `query($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) {
    mergeRequest(iid: $iid) {
      headPipeline {
        path
        project { id }
        stages(first: 100) {
          nodes {
            name
            status
            detailedStatus { label detailsPath }
            jobs(first: 100) {
              nodes {
                id name status allowFailure retried webPath detailedStatus { label detailsPath }
                downstreamPipeline { status path }
              }
              pageInfo { hasNextPage }
            }
          }
          pageInfo { hasNextPage }
        }
      }
    }
  }
}`;

const OptionalString = Schema.optional(Schema.NullOr(Schema.String));

const RawStageJobSchema = Schema.Struct({
  id: OptionalString,
  name: OptionalString,
  status: OptionalString,
  allowFailure: Schema.optional(Schema.NullOr(Schema.Boolean)),
  retried: Schema.optional(Schema.NullOr(Schema.Boolean)),
  webPath: OptionalString,
  detailedStatus: Schema.optional(
    Schema.NullOr(Schema.Struct({ label: OptionalString, detailsPath: OptionalString })),
  ),
  downstreamPipeline: Schema.optional(
    Schema.NullOr(Schema.Struct({ status: OptionalString, path: OptionalString })),
  ),
});

const RawStageSchema = Schema.Struct({
  name: OptionalString,
  status: OptionalString,
  detailedStatus: Schema.optional(
    Schema.NullOr(Schema.Struct({ label: OptionalString, detailsPath: OptionalString })),
  ),
  jobs: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.Array(Schema.NullOr(RawStageJobSchema)),
        pageInfo: Schema.optional(
          Schema.NullOr(
            Schema.Struct({ hasNextPage: Schema.optional(Schema.NullOr(Schema.Boolean)) }),
          ),
        ),
      }),
    ),
  ),
});

const RawPipelineStagesSchema = Schema.Struct({
  errors: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  data: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        project: Schema.NullOr(
          Schema.Struct({
            mergeRequest: Schema.NullOr(
              Schema.Struct({
                headPipeline: Schema.NullOr(
                  Schema.Struct({
                    path: OptionalString,
                    project: Schema.optional(Schema.NullOr(Schema.Struct({ id: OptionalString }))),
                    stages: Schema.optional(
                      Schema.NullOr(
                        Schema.Struct({
                          nodes: Schema.Array(Schema.NullOr(RawStageSchema)),
                          pageInfo: Schema.optional(
                            Schema.NullOr(
                              Schema.Struct({
                                hasNextPage: Schema.optional(Schema.NullOr(Schema.Boolean)),
                              }),
                            ),
                          ),
                        }),
                      ),
                    ),
                  }),
                ),
              }),
            ),
          }),
        ),
      }),
    ),
  ),
});

const decodePipelineStages = decodeJsonResult(RawPipelineStagesSchema);

/**
 * The head pipeline as one check per job, named after its stage. A stage whose jobs GitLab did
 * not list whole stays one check with GitLab's stage status. Null where there are no stages to
 * show, or GitLab returned only some of them, so the caller keeps the single pipeline check.
 */
export function decodePipelineStageChecksJson(
  raw: string,
  origin: string,
): Result.Result<ReadonlyArray<ProviderCheck> | null, DecodeFailure> {
  const decoded = decodePipelineStages(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const pipeline = decoded.success.data?.project?.mergeRequest?.headPipeline;
  // Any stage left out could be the failed one, so a partial list is no list.
  if (
    (decoded.success.errors?.length ?? 0) > 0 ||
    pipeline?.stages?.pageInfo?.hasNextPage === true ||
    pipeline?.stages?.nodes.some((stage) => stage === null || trimmed(stage.name) === null) === true
  ) {
    return Result.succeed(null);
  }
  // GitLab job pages are relative (`/group/project/-/jobs/1`). External commit statuses
  // put the other system's URL on detailedStatus.detailsPath as an absolute http(s) link.
  const link = (path: string | null) => {
    if (path === null) return null;
    if (path.startsWith("https://") || path.startsWith("http://")) return path;
    return path.startsWith("/") ? `${origin}${path}` : null;
  };
  const projectId = /^gid:\/\/gitlab\/Project\/([1-9]\d*)$/.exec(pipeline?.project?.id ?? "")?.[1];
  const checks: Array<ProviderCheck> = [];
  for (const stage of pipeline?.stages?.nodes ?? []) {
    const name = trimmed(stage?.name);
    if (stage === null || name === null) continue;
    const jobs = stage.jobs?.nodes ?? [];
    const listedWhole =
      jobs.length > 0 &&
      stage.jobs?.pageInfo?.hasNextPage !== true &&
      jobs.every((job) => job !== null && trimmed(job.name) !== null);
    if (!listedWhole) {
      checks.push({
        name,
        status: toPipelineStatus(stage.status),
        description: trimmed(stage.detailedStatus?.label),
        url: link(trimmed(stage.detailedStatus?.detailsPath) ?? trimmed(pipeline?.path)),
      });
      continue;
    }
    for (const job of jobs) {
      if (job === null || job.retried === true) continue;
      // A trigger job reads as its downstream pipeline, as `decodeTriggerJobChecksJson` explains.
      const downstream = job.downstreamPipeline;
      const status = toPipelineStatus(downstream ? downstream.status : job.status);
      // Stage jobs also include external commit statuses and bridges with job-shaped URLs.
      // Only a native build has a trace and retry endpoint on the pipeline's project (possibly a fork).
      const jobId = /^gid:\/\/gitlab\/Ci::Build\/([1-9]\d*)$/.exec(job.id ?? "")?.[1];
      checks.push({
        name: `${name} / ${trimmed(job.name)}`,
        status: withAllowedFailure(status, job.allowFailure),
        description: downstream ? "Downstream pipeline" : trimmed(job.detailedStatus?.label),
        url: link(
          downstream
            ? trimmed(downstream.path)
            : (trimmed(job.detailedStatus?.detailsPath) ?? trimmed(job.webPath)),
        ),
        ...(downstream || projectId === undefined || jobId === undefined
          ? {}
          : { nativeId: `${projectId}/${jobId}` }),
      });
    }
  }
  return Result.succeed(checks.length === 0 ? null : checks);
}

function toListItem(raw: typeof RawMergeRequestSchema.Type): GitLabMergeRequestListItem {
  const detailedMergeStatus = raw.detailed_merge_status?.trim().toLowerCase();
  return {
    number: raw.iid,
    title: raw.title,
    url: raw.web_url,
    author: toActor(raw.author),
    headBranch: raw.source_branch,
    baseBranch: raw.target_branch,
    state: toState(raw),
    isDraft: raw.draft ?? raw.work_in_progress ?? false,
    mergeability: toMergeability(raw),
    rebaseRequired:
      detailedMergeStatus === "need_rebase"
        ? true
        : detailedMergeStatus === "mergeable"
          ? false
          : undefined,
    additions: 0,
    deletions: 0,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    reviewRequestLogins: (raw.reviewers ?? []).flatMap((reviewer) => {
      const login = trimmed(reviewer.username);
      return login === null ? [] : [login];
    }),
    labels: toLabels(raw.labels),
  };
}

function toDetail(raw: typeof RawMergeRequestSchema.Type): GitLabMergeRequestDetail {
  const listItem = toListItem(raw);
  const headSha = trimmed(raw.sha);
  const refs = raw.diff_refs;
  const diffRefs =
    refs && refs.base_sha !== null && refs.head_sha !== null && refs.start_sha !== null
      ? toDiffRefs({ base_sha: refs.base_sha, head_sha: refs.head_sha, start_sha: refs.start_sha })
      : null;
  const autoMerge =
    raw.merge_when_pipeline_succeeds == null && raw.auto_merge_enabled == null
      ? undefined
      : raw.merge_when_pipeline_succeeds === true || raw.auto_merge_enabled === true;
  return {
    ...listItem,
    body: raw.description ?? "",
    changedFiles: toChangedFiles(raw.changes_count),
    mergedAt: trimmed(raw.merged_at),
    closedAt: trimmed(raw.closed_at),
    reviewers: (raw.reviewers ?? []).flatMap((reviewer) => {
      const actor = toActor(reviewer);
      return actor === null ? [] : [actor];
    }),
    checks: toChecks(raw),
    viewerCanMerge: raw.user?.can_merge !== false,
    ...(listItem.state === "open" &&
    listItem.mergeability === "unknown" &&
    PENDING_MERGE_STATUSES.has(raw.merge_status?.trim().toLowerCase() ?? "")
      ? { mergeabilityPending: true }
      : {}),
    ...(raw.detailed_merge_status?.trim().toLowerCase() === "discussions_not_resolved"
      ? { unresolvedThreadsBlockMerge: true }
      : {}),
    reviewerIds: (raw.reviewers ?? []).flatMap((reviewer) =>
      reviewer.id === undefined ? [] : [reviewer.id],
    ),
    reviewerUsers: (raw.reviewers ?? []).flatMap((reviewer) => {
      const actor = toActor(reviewer);
      return actor === null || reviewer.id === undefined ? [] : [{ ...actor, id: reviewer.id }];
    }),
    ...(autoMerge === undefined ? {} : { autoMergeEnabled: autoMerge }),
    ...(autoMerge === true && raw.squash_on_merge === true
      ? { autoMergeMethod: "squash" as const }
      : {}),
    ...(raw.diverged_commits_count == null ? {} : { divergedCommits: raw.diverged_commits_count }),
    ...(headSha === null ? {} : { headSha }),
    ...(diffRefs === null ? {} : { diffRefs }),
    ...(raw.head_pipeline?.id == null || raw.head_pipeline.project_id == null
      ? {}
      : { headPipeline: { id: raw.head_pipeline.id, projectId: raw.head_pipeline.project_id } }),
    ...(raw.source_project_id != null &&
    raw.target_project_id != null &&
    raw.source_project_id !== raw.target_project_id
      ? { maintainerCanModify: raw.allow_collaboration === true }
      : {}),
  };
}

const decodeUnknownList = decodeJsonResult(Schema.Array(Schema.Unknown));
const decodeMergeRequestEntry = Schema.decodeUnknownExit(RawMergeRequestSchema);
const decodeMergeRequest = decodeJsonResult(RawMergeRequestSchema);
const decodeTriggerJobEntry = Schema.decodeUnknownExit(RawTriggerJobSchema);
const decodeNoteEntry = Schema.decodeUnknownExit(RawNoteSchema);
const decodeUserEntry = Schema.decodeUnknownExit(RawUserSchema);
const decodeCommitEntry = Schema.decodeUnknownExit(RawCommitSchema);
const decodeCommit = decodeJsonResult(RawCommitSchema);
const decodeMergeRequestChanges = decodeJsonResult(
  Schema.Struct({
    changes: Schema.Array(Schema.Unknown),
    overflow: Schema.optional(Schema.Boolean),
    changes_count: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeDiffEntry = Schema.decodeUnknownExit(RawDiffSchema);
const decodeDiscussionEntry = Schema.decodeUnknownExit(RawDiscussionSchema);
const decodeDiffRefs = decodeJsonResult(RawDiffRefsSchema);
const decodeRevertTarget = decodeJsonResult(RawRevertTargetSchema);
const decodeViewer = decodeJsonResult(RawViewerSchema);
const decodeProjectMergeSettings = decodeJsonResult(RawProjectMergeSettingsSchema);
const decodeMergeTrainCarEntry = Schema.decodeUnknownExit(RawMergeTrainCarSchema);

type DecodeFailure = Cause.Cause<Schema.SchemaError>;

export interface GitLabProjectUsers {
  readonly candidates: ReadonlyArray<PullRequestReviewerCandidate>;
  /** Count before decoding to avoid ending pagination on skipped rows. */
  readonly rawCount: number;
}

export interface GitLabMergeRequestListBatch {
  readonly items: ReadonlyArray<GitLabMergeRequestListItem>;
  readonly rawIndexes: ReadonlyArray<number>;
  readonly rawCount: number;
}

export function decodeMergeRequestListJson(
  raw: string,
): Result.Result<GitLabMergeRequestListBatch, DecodeFailure> {
  const decoded = decodeUnknownList(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const items: GitLabMergeRequestListItem[] = [];
  const rawIndexes: number[] = [];
  for (const [rawIndex, entry] of decoded.success.entries()) {
    const item = decodeMergeRequestEntry(entry);
    if (Exit.isSuccess(item)) {
      items.push(toListItem(item.value));
      rawIndexes.push(rawIndex);
    }
  }
  return Result.succeed({ items, rawIndexes, rawCount: decoded.success.length });
}

export function decodeMergeRequestDetailJson(
  raw: string,
): Result.Result<GitLabMergeRequestDetail, DecodeFailure> {
  const decoded = decodeMergeRequest(raw);
  return Result.isSuccess(decoded)
    ? Result.succeed(toDetail(decoded.success))
    : Result.fail(decoded.failure);
}

/** `detailed_merge_status` values that name a rule the merge request has yet to meet. */
const MERGE_BLOCKERS: ReadonlyMap<string, string> = new Map([
  ["ci_must_pass", "the pipeline must succeed first"],
  ["ci_still_running", "the pipeline is still running"],
  ["conflict", "it has merge conflicts"],
  ["discussions_not_resolved", "all threads must be resolved first"],
  ["draft_status", "it is still a draft"],
  ["jira_association_missing", "the title or description must mention a Jira issue"],
  ["locked_lfs_files", "it changes LFS files that someone else locked"],
  ["locked_paths", "it changes paths that someone else locked"],
  ["merge_request_blocked", "another merge request must be merged first"],
  ["merge_time", "it is scheduled to merge later"],
  ["need_rebase", "it must be rebased first"],
  ["not_approved", "it still needs approval"],
  ["requested_changes", "a reviewer requested changes"],
  ["security_policy_pipeline_check", "the pipelines a security policy requires must succeed first"],
  ["security_policy_violations", "it violates a security policy"],
  ["status_checks_must_pass", "the external status checks must pass first"],
  ["title_regex", "the title does not match the project's required format"],
]);

/** Why GitLab won't merge it, or null when it names no rule we know. */
export function decodeMergeBlockerJson(raw: string): Result.Result<string | null, DecodeFailure> {
  return Result.map(
    decodeMergeRequest(raw),
    (mergeRequest) =>
      MERGE_BLOCKERS.get(mergeRequest.detailed_merge_status?.trim().toLowerCase() ?? "") ?? null,
  );
}

export interface GitLabTriggerJobChecks {
  readonly checks: ReadonlyArray<PullRequestCheck>;
  readonly rawCount: number;
}

/**
 * Without `strategy: depend` a trigger job succeeds as soon as it starts its downstream
 * pipeline, so the head pipeline stays green when that pipeline fails. Each row carries the
 * downstream pipeline's own status instead of the trigger job's.
 */
export function decodeTriggerJobChecksJson(
  raw: string,
): Result.Result<GitLabTriggerJobChecks, DecodeFailure> {
  const decoded = decodeUnknownList(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const checks: PullRequestCheck[] = [];
  for (const entry of decoded.success) {
    const job = decodeTriggerJobEntry(entry);
    if (Exit.isFailure(job)) continue;
    const name = trimmed(job.value.name);
    const downstream = job.value.downstream_pipeline;
    if (name === null || !downstream) continue;
    const status = toPipelineStatus(downstream.status);
    checks.push({
      name,
      status: withAllowedFailure(status, job.value.allow_failure),
      description: "Downstream pipeline",
      url: trimmed(downstream.web_url),
    });
  }
  return Result.succeed({ checks, rawCount: decoded.success.length });
}

export function decodeViewerJson(raw: string): Result.Result<string | null, DecodeFailure> {
  const decoded = decodeViewer(raw);
  return Result.isSuccess(decoded)
    ? Result.succeed(trimmed(decoded.success.username))
    : Result.fail(decoded.failure);
}

export function decodeProjectUsersJson(
  raw: string,
): Result.Result<GitLabProjectUsers, DecodeFailure> {
  const decoded = decodeUnknownList(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const candidates: PullRequestReviewerCandidate[] = [];
  for (const entry of decoded.success) {
    const user = decodeUserEntry(entry);
    if (Exit.isFailure(user) || user.value.id === undefined) continue;
    const actor = toActor(user.value);
    if (actor === null) continue;
    candidates.push({
      ...actor,
      id: String(user.value.id),
      kind: "user",
      isRequested: false,
    });
  }
  return Result.succeed({ candidates, rawCount: decoded.success.length });
}

const RawReferenceSchema = Schema.Struct({
  iid: Schema.Number,
  title: Schema.String,
  state: Schema.String,
});
const decodeReferenceEntry = Schema.decodeUnknownExit(RawReferenceSchema);

/** A list of issues (`#`) or merge requests (`!`), as composers reference them. */
export function decodeReferenceCandidatesJson(
  raw: string,
  kind: PullRequestReferenceCandidate["kind"],
): Result.Result<
  { readonly items: ReadonlyArray<PullRequestReferenceCandidate>; readonly rawCount: number },
  DecodeFailure
> {
  const decoded = decodeUnknownList(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  const items: PullRequestReferenceCandidate[] = [];
  for (const entry of decoded.success) {
    const reference = decodeReferenceEntry(entry);
    if (Exit.isFailure(reference) || !Number.isInteger(reference.value.iid)) continue;
    if (reference.value.iid < 1) continue;
    const { iid, title, state } = reference.value;
    items.push({
      reference: `${kind === "issue" ? "#" : "!"}${iid}`,
      kind,
      number: iid,
      title,
      state: state === "merged" ? "merged" : state === "opened" ? "open" : "closed",
    });
  }
  return Result.succeed({ items, rawCount: decoded.success.length });
}

const RawLabelSchema = Schema.Struct({
  name: Schema.String,
  color: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  archived: Schema.optional(Schema.Boolean),
});
const decodeLabelEntry = Schema.decodeUnknownExit(RawLabelSchema);
const decodeLabel = decodeJsonResult(RawLabelSchema);

export function decodeLabelNameJson(raw: string): Result.Result<string | null, DecodeFailure> {
  return Result.map(decodeLabel(raw), (label) => trimmed(label.name));
}

export interface GitLabProjectLabel extends PullRequestLabel {
  readonly description: string | null;
  readonly archived: boolean;
}

export interface GitLabProjectLabels {
  readonly labels: ReadonlyArray<GitLabProjectLabel>;
  readonly rawCount: number;
}

export function decodeProjectLabelsJson(
  raw: string,
): Result.Result<GitLabProjectLabels, DecodeFailure> {
  const decoded = decodeUnknownList(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const labels: GitLabProjectLabel[] = [];
  for (const entry of decoded.success) {
    const label = decodeLabelEntry(entry);
    if (Exit.isFailure(label)) continue;
    const name = trimmed(label.value.name);
    if (name !== null) {
      labels.push({
        name,
        color: trimmed(label.value.color),
        description: trimmed(label.value.description),
        archived: label.value.archived === true,
      });
    }
  }
  return Result.succeed({ labels, rawCount: decoded.success.length });
}

export interface GitLabProjectMergeCapabilities extends PullRequestMergeCapabilities {
  readonly mergeTrainsEnabled?: boolean;
}

export function decodeProjectMergeCapabilitiesJson(
  raw: string,
): Result.Result<GitLabProjectMergeCapabilities, DecodeFailure> {
  const decoded = decodeProjectMergeSettings(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const mergeMethod = decoded.success.merge_method?.trim().toLowerCase();
  const squashOption = decoded.success.squash_option?.trim().toLowerCase();
  return Result.succeed({
    merge: mergeMethod === "merge",
    rebase: mergeMethod === "rebase_merge" || mergeMethod === "ff",
    squash:
      squashOption === "always" || squashOption === "default_on" || squashOption === "default_off",
    ...(decoded.success.merge_trains_enabled === true ? { mergeTrainsEnabled: true } : {}),
  });
}

function toMergeTrainQueueState(
  car: typeof RawMergeTrainCarSchema.Type,
): PullRequestMergeQueueEntry["state"] | null {
  const status = car.status?.trim().toLowerCase();
  if (status === "merged" || status === "skip_merged") return null;
  if (status === "merging") return "locked";
  if (status === "idle" || status === "stale") return "queued";
  if (status === "fresh") {
    const pipeline = car.pipeline?.status?.trim().toLowerCase();
    if (pipeline === "success") return "mergeable";
    if (pipeline === "failed" || pipeline === "canceled" || pipeline === "canceling") {
      return "unmergeable";
    }
  }
  return "awaiting-checks";
}

export function decodeMergeTrainEntryJson(
  raw: string,
  number: number,
  offset = 0,
): Result.Result<
  {
    readonly entry: PullRequestMergeQueueEntry | undefined;
    readonly matched: boolean;
    readonly rawCount: number;
  },
  DecodeFailure
> {
  const decoded = decodeUnknownList(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  const rawCount = decoded.success.length;
  for (const [index, entry] of decoded.success.entries()) {
    const car = decodeMergeTrainCarEntry(entry);
    if (Exit.isFailure(car) || car.value.merge_request?.iid !== number) continue;
    const state = toMergeTrainQueueState(car.value);
    return Result.succeed({
      entry: state === null ? undefined : { state, position: offset + index + 1 },
      matched: true,
      rawCount,
    });
  }
  return Result.succeed({ entry: undefined, matched: false, rawCount });
}

export interface GitLabDiffRefs {
  readonly baseSha: string;
  readonly headSha: string;
  readonly startSha: string;
}

export interface GitLabDiscussions {
  readonly threads: ReadonlyArray<PullRequestConversationThread>;
  /** GitLab moves a thread onto each new diff that still has its line; this is the last one. */
  readonly diffRefsByThreadId: ReadonlyMap<string, GitLabDiffRefs>;
  /** First notes of unresolved discussions on the MR itself rather than a diff line. */
  readonly overviewFindingIds: ReadonlyArray<string>;
  readonly rawCount: number;
}

function toDiffRefs(raw: typeof RawDiffRefs.Type): GitLabDiffRefs {
  return { baseSha: raw.base_sha, headSha: raw.head_sha, startSha: raw.start_sha };
}

export function decodeDiscussionsJson(
  raw: string,
): Result.Result<GitLabDiscussions, DecodeFailure> {
  const decoded = decodeUnknownList(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const threads: PullRequestConversationThread[] = [];
  const diffRefsByThreadId = new Map<string, GitLabDiffRefs>();
  const overviewFindingIds: string[] = [];
  for (const entry of decoded.success) {
    const discussion = decodeDiscussionEntry(entry);
    if (!Exit.isSuccess(discussion)) continue;
    const notes = (discussion.value.notes ?? []).filter((note) => note.system !== true);
    const root = notes[0];
    if (root === undefined) continue;
    const comments = notes.map((note) => ({
      id: String(note.id),
      author: toActor(note.author),
      body: note.body ?? "",
      createdAt: note.created_at,
      url: null,
    }));
    const position = root.position;
    if (!position) {
      // A thread started on the overview: resolvable, unlike a single comment.
      if (root.resolvable !== true) continue;
      if (root.resolved !== true) overviewFindingIds.push(String(root.id));
      threads.push({
        id: discussion.value.id,
        path: null,
        line: null,
        side: "right",
        isResolved: root.resolved === true,
        isOutdated: false,
        comments,
      });
      continue;
    }
    let side: "left" | "right";
    let path: string | null;
    let line: number | null | undefined;
    if (position.position_type === "text") {
      side = position.new_line === null || position.new_line === undefined ? "left" : "right";
      path = (side === "left" ? position.old_path : position.new_path) || null;
      line = side === "left" ? position.old_line : position.new_line;
    } else if (position.position_type === "file" || position.position_type === "image") {
      side = "right";
      path = position.new_path || position.old_path || null;
      line = null;
    } else {
      continue;
    }
    if (path === null) continue;
    if (position.base_sha && position.start_sha && position.head_sha) {
      diffRefsByThreadId.set(discussion.value.id, {
        baseSha: position.base_sha,
        startSha: position.start_sha,
        headSha: position.head_sha,
      });
    }
    threads.push({
      id: discussion.value.id,
      path,
      line: typeof line === "number" && line > 0 ? line : null,
      side,
      isResolved: root.resolved === true,
      isOutdated: false,
      comments,
    });
  }
  return Result.succeed({
    threads,
    diffRefsByThreadId,
    overviewFindingIds,
    rawCount: decoded.success.length,
  });
}

export function decodeDiffRefsJson(
  raw: string,
): Result.Result<GitLabDiffRefs | null, DecodeFailure> {
  const decoded = decodeDiffRefs(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  const refs = decoded.success.diff_refs;
  return Result.succeed(refs ? toDiffRefs(refs) : null);
}

export interface GitLabRevertTarget {
  readonly merged: boolean;
  readonly title: string;
  readonly targetBranch: string;
  /** Null for a fast-forward merge without squash, which records neither SHA. */
  readonly commitSha: string | null;
}

export function decodeRevertTargetJson(
  raw: string,
): Result.Result<GitLabRevertTarget, DecodeFailure> {
  const decoded = decodeRevertTarget(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  const mr = decoded.success;
  return Result.succeed({
    merged: mr.state === "merged",
    title: mr.title,
    targetBranch: mr.target_branch,
    commitSha: trimmed(mr.merge_commit_sha) ?? trimmed(mr.squash_commit_sha),
  });
}

// Other system notes (labels, assignments, pushes) would wake agents watching for remarks.
const APPROVAL_NOTE_REVIEW_STATES: ReadonlyMap<string, string> = new Map([
  ["approved this merge request", "APPROVED"],
  ["unapproved this merge request", "DISMISSED"],
]);

export function decodeNotesJson(
  raw: string,
): Result.Result<
  { readonly comments: ReadonlyArray<PullRequestComment>; readonly rawCount: number },
  DecodeFailure
> {
  const decoded = decodeUnknownList(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const comments: PullRequestComment[] = [];
  for (const entry of decoded.success) {
    const note = decodeNoteEntry(entry);
    if (Exit.isFailure(note)) continue;
    const value = note.value;
    if (value.system === true) {
      const reviewState = APPROVAL_NOTE_REVIEW_STATES.get(value.body?.trim() ?? "");
      if (reviewState === undefined) continue;
      comments.push({
        id: String(value.id),
        kind: "review",
        author: toActor(value.author),
        body: "",
        createdAt: value.created_at,
        url: null,
        path: null,
        reviewState,
      });
      continue;
    }
    const body = value.body ?? "";
    if (body.trim().length === 0) continue;
    const isDiffNote = value.type?.trim() === "DiffNote";
    comments.push({
      id: String(value.id),
      kind: isDiffNote ? "review-comment" : "issue-comment",
      author: toActor(value.author),
      body,
      createdAt: value.created_at,
      url: null,
      path: value.position?.new_path || value.position?.old_path || null,
      reviewState: null,
    });
  }
  return Result.succeed({ comments, rawCount: decoded.success.length });
}

export function decodeCommitsJson(
  raw: string,
): Result.Result<ReadonlyArray<PullRequestCommit>, DecodeFailure> {
  const decoded = decodeUnknownList(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const commits: PullRequestCommit[] = [];
  for (const entry of decoded.success) {
    const commit = decodeCommitEntry(entry);
    if (Exit.isFailure(commit)) continue;
    const committedDate = trimmed(commit.value.committed_date) ?? trimmed(commit.value.created_at);
    if (committedDate === null) continue;
    commits.push({
      oid: commit.value.id,
      messageHeadline: commit.value.title ?? "",
      committedDate,
      ...(commit.value.stats === null || commit.value.stats === undefined
        ? {}
        : {
            additions: Math.max(0, commit.value.stats.additions ?? 0),
            deletions: Math.max(0, commit.value.stats.deletions ?? 0),
          }),
      authors: (() => {
        const login = trimmed(commit.value.author_name) ?? trimmed(commit.value.author_email);
        return login === null
          ? []
          : [{ login, name: trimmed(commit.value.author_name), avatarUrl: null }];
      })(),
    });
  }
  return Result.succeed(commits.toReversed());
}

export function decodeCommitDiffRefsJson(
  raw: string,
): Result.Result<GitLabDiffRefs | null, DecodeFailure> {
  const decoded = decodeCommit(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  const baseSha = trimmed(decoded.success.parent_ids?.[0]);
  const headSha = trimmed(decoded.success.id);
  return Result.succeed(
    baseSha === null || headSha === null ? null : { baseSha, headSha, startSha: baseSha },
  );
}

function diffHeaderPaths(raw: typeof RawDiffSchema.Type): {
  readonly from: string;
  readonly to: string;
} {
  return {
    from: raw.new_file === true ? "/dev/null" : quoteGitPatchPath(`a/${raw.old_path}`),
    to: raw.deleted_file === true ? "/dev/null" : quoteGitPatchPath(`b/${raw.new_path}`),
  };
}

export interface GitLabMergeRequestPatch {
  readonly patch: string;
  readonly truncated: boolean;
  readonly rawCount: number;
  /** Files GitLab sent without their diff because they are too large or collapsed. */
  readonly withheldPaths: ReadonlyArray<string>;
}

export function decodeMergeRequestDiffsJson(
  raw: string,
): Result.Result<GitLabMergeRequestPatch, DecodeFailure> {
  const decoded = decodeUnknownList(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  return Result.succeed(mergeRequestPatch(decoded.success));
}

/** Older GitLab instances return all files in a non-paginated merge request wrapper. */
export function decodeMergeRequestChangesJson(
  raw: string,
): Result.Result<GitLabMergeRequestPatch, DecodeFailure> {
  const decoded = decodeMergeRequestChanges(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  const patch = mergeRequestPatch(decoded.success.changes);
  return Result.succeed({
    ...patch,
    truncated:
      patch.truncated ||
      decoded.success.overflow === true ||
      decoded.success.changes_count?.endsWith("+") === true,
  });
}

function mergeRequestPatch(entries: ReadonlyArray<unknown>): GitLabMergeRequestPatch {
  const sections: string[] = [];
  const withheldPaths: string[] = [];
  let truncated = false;
  for (const entry of entries) {
    const file = decodeDiffEntry(entry);
    if (Exit.isFailure(file)) {
      truncated = true;
      continue;
    }
    const value = file.value;
    const hunks = value.diff ?? "";
    if (hunks.length === 0 && (value.too_large === true || value.collapsed === true)) {
      truncated = true;
      withheldPaths.push(value.new_path);
    }
    const { from, to } = diffHeaderPaths(value);
    const header = [
      `diff --git ${quoteGitPatchPath(`a/${value.old_path}`)} ${quoteGitPatchPath(`b/${value.new_path}`)}`,
      ...(value.new_file === true ? [`new file mode ${value.b_mode ?? "100644"}`] : []),
      ...(value.deleted_file === true ? [`deleted file mode ${value.a_mode ?? "100644"}`] : []),
      ...(value.new_file !== true &&
      value.deleted_file !== true &&
      value.a_mode &&
      value.b_mode &&
      value.a_mode !== value.b_mode
        ? [`old mode ${value.a_mode}`, `new mode ${value.b_mode}`]
        : []),
      ...(value.renamed_file === true
        ? [
            // GitLab has no similarity score; Pierre needs this header to keep the rename.
            `similarity index ${hunks.length > 0 || value.too_large === true || value.collapsed === true ? 0 : 100}%`,
            `rename from ${quoteGitPatchPath(value.old_path)}`,
            `rename to ${quoteGitPatchPath(value.new_path)}`,
          ]
        : []),
      `--- ${from}`,
      `+++ ${to}`,
    ].join("\n");
    sections.push(hunks.length === 0 ? header : `${header}\n${hunks.replace(/\n?$/, "\n")}`);
  }
  return {
    patch: sections.join("\n"),
    truncated,
    rawCount: entries.length,
    withheldPaths,
  };
}

const GITLAB_AWARD_BY_CONTENT: Readonly<Record<PullRequestReactionContent, string>> = {
  "thumbs-up": "thumbsup",
  "thumbs-down": "thumbsdown",
  laugh: "laughing",
  hooray: "tada",
  confused: "confused",
  heart: "heart",
  rocket: "rocket",
  eyes: "eyes",
};

const CONTENT_BY_GITLAB_AWARD: Readonly<Record<string, PullRequestReactionContent>> =
  Object.fromEntries(
    Object.entries(GITLAB_AWARD_BY_CONTENT).map(([content, name]) => [name, content]),
  ) as Readonly<Record<string, PullRequestReactionContent>>;

export function gitLabAwardName(content: PullRequestReactionContent): string {
  return GITLAB_AWARD_BY_CONTENT[content];
}

export const AWARD_EMOJI_GRAPHQL_QUERY = `query($fullPath: ID!, $iid: String!, $cursor: String, $approverCursor: String, $readNotes: Boolean!, $readApprovers: Boolean!) {
  currentUser { username }
  project(fullPath: $fullPath) {
    mergeRequest(iid: $iid) {
      diffHeadSha
      approvedBy(first: 100, after: $approverCursor) @include(if: $readApprovers) {
        pageInfo { hasNextPage endCursor }
        nodes { username }
      }
      awardEmoji { nodes { name user { username } } }
      notes(first: 100, after: $cursor) @include(if: $readNotes) {
        pageInfo { hasNextPage endCursor }
        nodes { id author { username bot } lastEditedAt lastEditedBy { username } resolved awardEmoji { nodes { name user { username } } } }
      }
    }
  }
}`;

const RawAwardEmojiNodesSchema = Schema.optional(
  Schema.NullOr(
    Schema.Struct({
      nodes: Schema.optional(
        Schema.NullOr(
          Schema.Array(
            Schema.NullOr(
              Schema.Struct({
                name: Schema.optional(Schema.NullOr(Schema.String)),
                user: Schema.optional(
                  Schema.NullOr(
                    Schema.Struct({ username: Schema.optional(Schema.NullOr(Schema.String)) }),
                  ),
                ),
              }),
            ),
          ),
        ),
      ),
    }),
  ),
);

const ActivityPageInfo = Schema.optional(
  Schema.Struct({
    hasNextPage: Schema.optional(Schema.Boolean),
    endCursor: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);

function nextActivityCursor(info: typeof ActivityPageInfo.Type) {
  return info?.hasNextPage ? trimmed(info.endCursor) : null;
}

const RawAwardEmojiPageSchema = Schema.Struct({
  data: Schema.Struct({
    currentUser: Schema.optional(
      Schema.NullOr(Schema.Struct({ username: Schema.optional(Schema.NullOr(Schema.String)) })),
    ),
    project: Schema.NullOr(
      Schema.Struct({
        mergeRequest: Schema.NullOr(
          Schema.Struct({
            diffHeadSha: Schema.optional(Schema.NullOr(Schema.String)),
            approvedBy: Schema.optional(
              Schema.NullOr(
                Schema.Struct({
                  pageInfo: ActivityPageInfo,
                  nodes: Schema.NullOr(Schema.Array(Schema.NullOr(RawUserSchema))),
                }),
              ),
            ),
            awardEmoji: RawAwardEmojiNodesSchema,
            notes: Schema.optional(
              Schema.NullOr(
                Schema.Struct({
                  pageInfo: ActivityPageInfo,
                  nodes: Schema.Array(
                    Schema.NullOr(
                      Schema.Struct({
                        id: Schema.optional(Schema.NullOr(Schema.String)),
                        lastEditedAt: Schema.optional(Schema.NullOr(Schema.String)),
                        lastEditedBy: Schema.optional(
                          Schema.NullOr(
                            Schema.Struct({
                              username: Schema.optional(Schema.NullOr(Schema.String)),
                            }),
                          ),
                        ),
                        resolved: Schema.optional(Schema.NullOr(Schema.Boolean)),
                        // REST note authors carry no bot flag; GraphQL's does.
                        author: Schema.optional(
                          Schema.NullOr(
                            Schema.Struct({
                              username: Schema.optional(Schema.NullOr(Schema.String)),
                              bot: Schema.optional(Schema.NullOr(Schema.Boolean)),
                            }),
                          ),
                        ),
                        awardEmoji: RawAwardEmojiNodesSchema,
                      }),
                    ),
                  ),
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  }),
});

const decodeAwardEmojiPage = decodeJsonResult(RawAwardEmojiPageSchema);

function toReactions(
  nodes: typeof RawAwardEmojiNodesSchema.Type,
  viewer: string | null,
): ReadonlyArray<PullRequestReaction> {
  const normalizedViewer = viewer?.toLowerCase() ?? null;
  const groups = new Map<
    PullRequestReactionContent,
    { count: number; actors: string[]; viewer: boolean }
  >();
  for (const node of nodes?.nodes ?? []) {
    const content = CONTENT_BY_GITLAB_AWARD[trimmed(node?.name)?.toLowerCase() ?? ""];
    if (content === undefined) continue;
    const username = trimmed(node?.user?.username);
    if (username === null) continue;
    const group = groups.get(content) ?? { count: 0, actors: [], viewer: false };
    group.count++;
    if (normalizedViewer !== null && username.toLowerCase() === normalizedViewer) {
      group.viewer = true;
    } else {
      group.actors.push(username);
    }
    groups.set(content, group);
  }
  return [...groups].flatMap(([content, group]) =>
    group.count === 0
      ? []
      : [{ content, count: group.count, actors: group.actors, viewerHasReacted: group.viewer }],
  );
}

/**
 * Resolving a thread moves lastEditedAt on every note in it; only lastEditedBy marks a text
 * edit, and a resolved note's stamp may be the resolve rather than that edit.
 */
function textEditedAt(
  note: {
    readonly lastEditedAt?: string | null | undefined;
    readonly lastEditedBy?: { readonly username?: string | null | undefined } | null | undefined;
    readonly resolved?: boolean | null | undefined;
  } | null,
): string | null {
  const editedAt = trimmed(note?.lastEditedAt);
  return editedAt !== null &&
    trimmed(note?.lastEditedBy?.username) !== null &&
    note?.resolved !== true
    ? editedAt
    : null;
}

function noteIdOf(gid: string | null | undefined): string | null {
  const id = trimmed(gid)?.split("/").at(-1);
  return id !== undefined && /^\d+$/.test(id) ? id : null;
}

export interface GitLabAwardEmojiPage {
  readonly reactions: ReadonlyArray<PullRequestReaction>;
  readonly reactionsByNoteId: ReadonlyMap<string, ReadonlyArray<PullRequestReaction>>;
  readonly editedAtByNoteId: ReadonlyMap<string, string>;
  readonly botLogins: ReadonlySet<string>;
  readonly approvers: ReadonlyMap<string, PullRequestActor>;
  readonly approvalHeadSha: string | null;
  readonly nextApproverCursor: string | null;
  readonly nextCursor: string | null;
}

export function decodeAwardEmojiJson(
  raw: string,
): Result.Result<GitLabAwardEmojiPage, DecodeFailure> {
  const decoded = decodeAwardEmojiPage(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const data = decoded.success.data;
  const viewer = trimmed(data.currentUser?.username);
  const mergeRequest = data.project?.mergeRequest;
  const reactionsByNoteId = new Map<string, ReadonlyArray<PullRequestReaction>>();
  const editedAtByNoteId = new Map<string, string>();
  const approvers = new Map<string, PullRequestActor>();
  for (const user of mergeRequest?.approvedBy?.nodes ?? []) {
    const actor = toActor(user);
    if (actor) approvers.set(actor.login.toLowerCase(), actor);
  }
  const botLogins = new Set<string>();
  for (const node of mergeRequest?.notes?.nodes ?? []) {
    const author = trimmed(node?.author?.username);
    if (author !== null && node?.author?.bot === true) botLogins.add(author);
    const id = noteIdOf(node?.id);
    if (id === null) continue;
    const reactions = toReactions(node?.awardEmoji, viewer);
    if (reactions.length > 0) reactionsByNoteId.set(id, reactions);
    const editedAt = textEditedAt(node);
    if (editedAt !== null) editedAtByNoteId.set(id, editedAt);
  }
  return Result.succeed({
    reactions: toReactions(mergeRequest?.awardEmoji, viewer),
    reactionsByNoteId,
    editedAtByNoteId,
    botLogins,
    approvers,
    approvalHeadSha: trimmed(mergeRequest?.diffHeadSha),
    nextApproverCursor: nextActivityCursor(mergeRequest?.approvedBy?.pageInfo),
    nextCursor: nextActivityCursor(mergeRequest?.notes?.pageInfo),
  });
}

const RawAwardSchema = Schema.Struct({
  id: Schema.Int,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  user: Schema.optional(
    Schema.NullOr(Schema.Struct({ username: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
});

const decodeAward = Schema.decodeUnknownExit(RawAwardSchema);

type GitLabAward = typeof RawAwardSchema.Type;

/** A page of REST `award_emoji`; a row that cannot be read is skipped. */
export function decodeAwardListJson(
  raw: string,
): Result.Result<ReadonlyArray<GitLabAward>, DecodeFailure> {
  return Result.map(decodeUnknownList(raw), (rows) =>
    rows.flatMap((entry) => {
      const award = decodeAward(entry);
      return Exit.isSuccess(award) ? [award.value] : [];
    }),
  );
}

export function awardReactions(
  awards: ReadonlyArray<GitLabAward>,
  viewer: string | null,
): ReadonlyArray<PullRequestReaction> {
  return toReactions({ nodes: awards }, viewer);
}

export function decodeOwnAwardIdJson(
  raw: string,
  input: { readonly content: PullRequestReactionContent; readonly viewer: string },
): Result.Result<{ readonly id: number | null; readonly empty: boolean }, DecodeFailure> {
  const decoded = decodeUnknownList(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const name = gitLabAwardName(input.content);
  for (const entry of decoded.success) {
    const award = decodeAward(entry);
    if (Exit.isFailure(award)) continue;
    const value = award.value;
    if (trimmed(value.name)?.toLowerCase() !== name) continue;
    if (trimmed(value.user?.username) !== input.viewer) continue;
    return Result.succeed({ id: value.id, empty: false });
  }
  return Result.succeed({ id: null, empty: decoded.success.length === 0 });
}

export const REPOSITORY_BLOBS_GRAPHQL_QUERY = `query($fullPath: ID!, $ref: String!, $paths: [String!]!) {
  project(fullPath: $fullPath) {
    repository {
      blobs(ref: $ref, paths: $paths) {
        nodes { path oid }
      }
    }
  }
}`;

const RawRepositoryBlobsSchema = Schema.Struct({
  data: Schema.Struct({
    project: Schema.NullOr(
      Schema.Struct({
        repository: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              blobs: Schema.optional(
                Schema.NullOr(
                  Schema.Struct({
                    nodes: Schema.optional(
                      Schema.NullOr(
                        Schema.Array(
                          Schema.NullOr(
                            Schema.Struct({
                              path: Schema.optional(Schema.NullOr(Schema.String)),
                              oid: Schema.optional(Schema.NullOr(Schema.String)),
                            }),
                          ),
                        ),
                      ),
                    ),
                  }),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  }),
});

const decodeRepositoryBlobs = decodeJsonResult(RawRepositoryBlobsSchema);

/** Null means unknown, not deleted; preserve viewed marks. */
export function decodeRepositoryBlobsJson(
  raw: string,
): Result.Result<ReadonlyMap<string, string> | null, DecodeFailure> {
  const decoded = decodeRepositoryBlobs(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const nodes = decoded.success.data.project?.repository?.blobs?.nodes;
  if (nodes === undefined || nodes === null) return Result.succeed(null);
  const blobs = new Map<string, string>();
  for (const node of nodes) {
    // Preserve path whitespace so blob-map keys match the caller's exact filenames.
    const path = node?.path;
    const oid = trimmed(node?.oid);
    if (path === undefined || path === null || path.length === 0 || oid === null) continue;
    blobs.set(path, oid);
  }
  return Result.succeed(blobs);
}

export const SOURCE_BRANCH_GRAPHQL_QUERY = `query($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) {
    mergeRequest(iid: $iid) {
      state sourceBranch diffHeadSha
      sourceProject { fullPath }
      userPermissions { removeSourceBranch }
    }
  }
}`;

const RawSourceBranchSchema = Schema.Struct({
  data: Schema.Struct({
    project: Schema.NullOr(
      Schema.Struct({
        mergeRequest: Schema.NullOr(
          Schema.Struct({
            state: Schema.String,
            sourceBranch: Schema.String,
            diffHeadSha: Schema.optional(Schema.NullOr(Schema.String)),
            sourceProject: Schema.optional(
              Schema.NullOr(Schema.Struct({ fullPath: Schema.String })),
            ),
            userPermissions: Schema.optional(
              Schema.NullOr(
                Schema.Struct({
                  removeSourceBranch: Schema.optional(Schema.NullOr(Schema.Boolean)),
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  }),
});

const decodeSourceBranch = decodeJsonResult(RawSourceBranchSchema);

export interface GitLabSourceBranch {
  readonly open: boolean;
  readonly branch: string;
  readonly headSha: string | null;
  /** Null when the source project is gone or hidden from the viewer, as a deleted fork is. */
  readonly sourceProject: string | null;
  /** GitLab's own answer: false once the branch is gone, protected, or out of the viewer's reach. */
  readonly canDelete: boolean;
}

export function decodeSourceBranchJson(
  raw: string,
): Result.Result<GitLabSourceBranch | null, DecodeFailure> {
  return Result.map(decodeSourceBranch(raw), (decoded) => {
    const mergeRequest = decoded.data.project?.mergeRequest;
    if (mergeRequest == null) return null;
    return {
      // `locked` is GitLab's transient state while a merge runs, so only these two are settled.
      open: mergeRequest.state !== "merged" && mergeRequest.state !== "closed",
      branch: mergeRequest.sourceBranch,
      headSha: trimmed(mergeRequest.diffHeadSha),
      sourceProject: mergeRequest.sourceProject?.fullPath ?? null,
      canDelete: mergeRequest.userPermissions?.removeSourceBranch === true,
    };
  });
}

const decodeBranch = decodeJsonResult(
  Schema.Struct({
    default: Schema.optional(Schema.NullOr(Schema.Boolean)),
    commit: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          id: Schema.String,
          authored_date: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  }),
);

export function decodeBranchJson(raw: string): Result.Result<
  {
    readonly isDefault: boolean;
    readonly headSha: string | null;
    readonly headAuthoredDate: string | null;
  },
  DecodeFailure
> {
  return Result.map(decodeBranch(raw), (branch) => ({
    isDefault: branch.default === true,
    headSha: trimmed(branch.commit?.id),
    headAuthoredDate: trimmed(branch.commit?.authored_date),
  }));
}

export const MERGE_MESSAGES_GRAPHQL_QUERY = `query($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) {
    mergeRequest(iid: $iid) { title squashOnMerge defaultMergeCommitMessage defaultSquashCommitMessage }
  }
}`;

const RawMergeMessagesSchema = Schema.Struct({
  // A field that errored reads as null, which must not pass for an absent template.
  errors: Schema.optionalKey(Schema.Never),
  data: Schema.Struct({
    project: Schema.NullOr(
      Schema.Struct({
        mergeRequest: Schema.NullOr(
          Schema.Struct({
            title: Schema.optional(Schema.NullOr(Schema.String)),
            squashOnMerge: Schema.optional(Schema.NullOr(Schema.Boolean)),
            defaultMergeCommitMessage: Schema.optional(Schema.NullOr(Schema.String)),
            defaultSquashCommitMessage: Schema.optional(Schema.NullOr(Schema.String)),
          }),
        ),
      }),
    ),
  }),
});

const decodeMergeMessages = decodeJsonResult(RawMergeMessagesSchema);

export interface GitLabMergeMessages {
  readonly title: string | null;
  readonly merge: string | null;
  readonly squash: string | null;
  /** GitLab squashes when the project always does or the merge request asks to. */
  readonly squashOnMerge: boolean;
}

/** The messages GitLab would write from the project's merge and squash templates. */
export function decodeMergeMessagesJson(
  raw: string,
): Result.Result<GitLabMergeMessages, DecodeFailure> {
  return Result.map(decodeMergeMessages(raw), (decoded) => {
    const mergeRequest = decoded.data.project?.mergeRequest;
    return {
      title: mergeRequest?.title ?? null,
      merge: mergeRequest?.defaultMergeCommitMessage ?? null,
      squash: mergeRequest?.defaultSquashCommitMessage ?? null,
      squashOnMerge: mergeRequest?.squashOnMerge === true,
    };
  });
}

/** What a listed merge request needs beyond REST: its approval, reviewer and pipeline state. */
const LIST_STATE_GRAPHQL_FIELDS = `iid approved approvedBy(first: 1) { nodes { username } }
  reviewers(first: 20) { nodes { username mergeRequestInteraction { reviewState } } }
  headPipeline { status }`;

export const LIST_STATES_GRAPHQL_QUERY = `query($fullPath: ID!, $iids: [String!]) {
  metadata { enterprise }
  project(fullPath: $fullPath) {
    mergeRequests(iids: $iids, first: 100) {
      nodes { ${LIST_STATE_GRAPHQL_FIELDS} }
    }
  }
}`;

const RawMetadataSchema = Schema.optional(
  Schema.NullOr(Schema.Struct({ enterprise: Schema.optional(Schema.NullOr(Schema.Boolean)) })),
);

const RawListStateFields = {
  iid: Schema.String,
  approved: Schema.optional(Schema.NullOr(Schema.Boolean)),
  approvedBy: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
      }),
    ),
  ),
  reviewers: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.optional(
          Schema.NullOr(
            Schema.Array(
              Schema.NullOr(
                Schema.Struct({
                  username: Schema.optional(Schema.NullOr(Schema.String)),
                  mergeRequestInteraction: Schema.optional(
                    Schema.NullOr(
                      Schema.Struct({ reviewState: Schema.optional(Schema.NullOr(Schema.String)) }),
                    ),
                  ),
                }),
              ),
            ),
          ),
        ),
      }),
    ),
  ),
  headPipeline: Schema.optional(
    Schema.NullOr(Schema.Struct({ status: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
};

const RawListStateNodeSchema = Schema.Struct(RawListStateFields);

const RawListStatesSchema = Schema.Struct({
  data: Schema.Struct({
    metadata: RawMetadataSchema,
    project: Schema.NullOr(
      Schema.Struct({
        mergeRequests: Schema.optional(
          Schema.NullOr(
            Schema.Struct({ nodes: Schema.Array(Schema.NullOr(RawListStateNodeSchema)) }),
          ),
        ),
      }),
    ),
  }),
});

const decodeListStates = decodeJsonResult(RawListStatesSchema);

export interface GitLabMergeRequestListState {
  /** Absent when the approval state can't be judged. */
  readonly reviewDecision?: PullRequestReviewDecision | null;
  readonly checksState: PullRequestChecksState | null;
  /** Reviewers whose review is in. GitLab keeps them in `reviewers`. Absent when there are none. */
  readonly reviewedLogins?: ReadonlyArray<string>;
}

// A new review request resets the reviewer to `UNREVIEWED`.
const ANSWERED_REVIEW_STATES: ReadonlySet<string> = new Set([
  "APPROVED",
  "REQUESTED_CHANGES",
  "REVIEWED",
]);

function toChecksState(pipelineStatus: string | null | undefined): PullRequestChecksState | null {
  if (pipelineStatus == null) return null;
  switch (toPipelineStatus(pipelineStatus)) {
    case "success":
      return "passing";
    case "failure":
    case "cancelled":
      return "failing";
    case "pending":
      return "pending";
    default:
      return null;
  }
}

/**
 * Only Enterprise Edition holds `approved` to the project's approval rules, so an unapproved
 * merge request there still needs review even when someone, such as a bot, approved it.
 * Community Edition reports `approved` once anyone approves and requires no review.
 * A reviewer asking for changes outranks both, as it does on GitHub.
 */
function toListState(
  node: typeof RawListStateNodeSchema.Type,
  enterprise: boolean | null | undefined,
): GitLabMergeRequestListState {
  const reviewedLogins = (node.reviewers?.nodes ?? []).flatMap((reviewer) => {
    const login = trimmed(reviewer?.username);
    const state = reviewer?.mergeRequestInteraction?.reviewState ?? "";
    return login !== null && ANSWERED_REVIEW_STATES.has(state) ? [login] : [];
  });
  const shared = {
    checksState: toChecksState(node.headPipeline?.status),
    ...(reviewedLogins.length === 0 ? {} : { reviewedLogins }),
  };
  if (
    node.reviewers?.nodes?.some(
      (reviewer) => reviewer?.mergeRequestInteraction?.reviewState === "REQUESTED_CHANGES",
    )
  ) {
    return { reviewDecision: "changes-requested", ...shared };
  }
  const approvals = node.approvedBy?.nodes?.length;
  if (
    node.approved == null ||
    approvals === undefined ||
    (node.approved === false && approvals === 0 && enterprise == null)
  ) {
    return shared;
  }
  return {
    reviewDecision:
      node.approved === false && (enterprise || approvals > 0)
        ? "review-required"
        : approvals > 0
          ? "approved"
          : null,
    ...shared,
  };
}

export function decodeListStatesJson(
  raw: string,
): Result.Result<ReadonlyMap<number, GitLabMergeRequestListState>, DecodeFailure> {
  const decoded = decodeListStates(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const enterprise = decoded.success.data.metadata?.enterprise;
  const states = new Map<number, GitLabMergeRequestListState>();
  for (const node of decoded.success.data.project?.mergeRequests?.nodes ?? []) {
    const number = Number(node?.iid);
    if (node === null || !Number.isSafeInteger(number)) continue;
    states.set(number, toListState(node, enterprise));
  }
  return Result.succeed(states);
}

/** The fields a listed merge request needs, so one GraphQL read stands in for REST and states. */
export const LIST_ITEM_GRAPHQL_FIELDS = `${LIST_STATE_GRAPHQL_FIELDS}
  title webUrl state draft createdAt updatedAt mergedAt sourceBranch targetBranch
  conflicts mergeStatusEnum author { username name avatarUrl } labels(first: 100) { nodes { title color description } }`;

const RawGraphqlListNodeSchema = Schema.Struct({
  ...RawListStateFields,
  title: Schema.String,
  webUrl: Schema.String,
  state: Schema.optional(Schema.NullOr(Schema.String)),
  draft: Schema.optional(Schema.NullOr(Schema.Boolean)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  mergedAt: Schema.optional(Schema.NullOr(Schema.String)),
  sourceBranch: Schema.String,
  targetBranch: Schema.String,
  conflicts: Schema.optional(Schema.NullOr(Schema.Boolean)),
  mergeStatusEnum: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        username: Schema.optional(Schema.NullOr(Schema.String)),
        name: Schema.optional(Schema.NullOr(Schema.String)),
        avatarUrl: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  labels: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.optional(
          Schema.NullOr(
            Schema.Array(
              Schema.NullOr(
                Schema.Struct({
                  title: Schema.String,
                  color: Schema.optional(Schema.NullOr(Schema.String)),
                  description: Schema.optional(Schema.NullOr(Schema.String)),
                }),
              ),
            ),
          ),
        ),
      }),
    ),
  ),
});

// GitLab answers `project: null` for a project the reader cannot see, which REST reports as an error.
const RawGraphqlListSchema = Schema.Struct({
  data: Schema.Struct({
    metadata: RawMetadataSchema,
    project: Schema.Struct({
      mergeRequests: Schema.Struct({
        pageInfo: Schema.Struct({
          hasNextPage: Schema.Boolean,
          endCursor: Schema.optional(Schema.NullOr(Schema.String)),
        }),
        nodes: Schema.Array(Schema.Unknown),
      }),
    }),
  }),
});

const decodeGraphqlList = decodeJsonResult(RawGraphqlListSchema);
const decodeGraphqlListNode = Schema.decodeUnknownExit(RawGraphqlListNodeSchema);

export interface GitLabMergeRequestGraphqlPage {
  readonly items: ReadonlyArray<GitLabMergeRequestListItem>;
  readonly states: ReadonlyMap<number, GitLabMergeRequestListState>;
  /** Count before decoding, so a page of rows that fail to decode still moves on. */
  readonly rawCount: number;
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

export function decodeMergeRequestGraphqlListJson(
  raw: string,
): Result.Result<GitLabMergeRequestGraphqlPage, DecodeFailure> {
  const decoded = decodeGraphqlList(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const page = decoded.success.data.project.mergeRequests;
  const enterprise = decoded.success.data.metadata?.enterprise;
  const items: GitLabMergeRequestListItem[] = [];
  const states = new Map<number, GitLabMergeRequestListState>();
  for (const entry of page.nodes) {
    const exit = decodeGraphqlListNode(entry);
    if (!Exit.isSuccess(exit)) continue;
    const node = exit.value;
    const number = Number(node.iid);
    if (!Number.isSafeInteger(number)) continue;
    const avatarUrl = trimmed(node.author?.avatarUrl);
    items.push({
      number,
      title: node.title,
      url: node.webUrl,
      author: toActor(
        node.author == null
          ? null
          : {
              username: node.author.username ?? "",
              name: node.author.name,
              // GraphQL gives an uploaded avatar as a path on the instance; REST gives a full URL.
              avatar_url:
                avatarUrl == null ? null : (URL.parse(avatarUrl, node.webUrl)?.toString() ?? null),
            },
      ),
      headBranch: node.sourceBranch,
      baseBranch: node.targetBranch,
      state: toState({ state: node.state, merged_at: node.mergedAt }),
      isDraft: node.draft ?? false,
      mergeability: toMergeability({
        has_conflicts: node.conflicts,
        merge_status: node.mergeStatusEnum,
      }),
      additions: 0,
      deletions: 0,
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
      reviewRequestLogins: (node.reviewers?.nodes ?? []).flatMap((reviewer) => {
        const login = trimmed(reviewer?.username);
        return login === null ? [] : [login];
      }),
      labels: toLabels(
        (node.labels?.nodes ?? []).flatMap((label) =>
          label ? [{ name: label.title, color: label.color, description: label.description }] : [],
        ),
      ),
    });
    states.set(number, toListState(node, enterprise));
  }
  return Result.succeed({
    items,
    states,
    rawCount: page.nodes.length,
    hasNextPage: page.pageInfo.hasNextPage,
    endCursor: trimmed(page.pageInfo.endCursor),
  });
}

export const SERVER_VERSION_GRAPHQL_QUERY = "{ metadata { version } }";

const decodeServerVersion = decodeJsonResult(
  Schema.Struct({
    data: Schema.Struct({
      metadata: Schema.optional(
        Schema.NullOr(Schema.Struct({ version: Schema.optional(Schema.NullOr(Schema.String)) })),
      ),
    }),
  }),
);

/**
 * Whether the GraphQL merge request list takes every filter the REST list does: `search` came
 * last, in 17.9. An instance that hides its version keeps REST.
 */
export function decodeGraphqlListSupportJson(raw: string): Result.Result<boolean, DecodeFailure> {
  const decoded = decodeServerVersion(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const match = /^(\d+)\.(\d+)/u.exec(decoded.success.data.metadata?.version?.trim() ?? "");
  if (match === null) return Result.succeed(false);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return Result.succeed(major > 17 || (major === 17 && minor >= 9));
}

const decodeMutationPayloads = decodeJsonResult(
  Schema.Struct({
    data: Schema.Record(
      Schema.String,
      Schema.NullOr(
        Schema.Struct({ errors: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))) }),
      ),
    ),
  }),
);

/** GitLab answers a refused mutation with HTTP 200 and the reasons in each payload's `errors`. */
export function decodeMutationErrorsJson(
  raw: string,
): Result.Result<ReadonlyArray<string>, DecodeFailure> {
  const decoded = decodeMutationPayloads(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  return Result.succeed(
    Object.values(decoded.success.data).flatMap((payload) => payload?.errors ?? []),
  );
}

/**
 * Line counts for merge requests of one project. The REST listing carries no line counts, and
 * reading each diff to count them would cost a request per row, so GraphQL's per-merge-request
 * summary is asked for in one read instead.
 */
export const MERGE_REQUEST_STATS_GRAPHQL_QUERY = `query($fullPath: ID!, $iids: [String!]) {
  project(fullPath: $fullPath) {
    mergeRequests(iids: $iids, first: 100) {
      nodes { iid diffStatsSummary { additions deletions } }
    }
  }
}`;

const LineCountsSchema = Schema.Struct({ additions: Schema.Int, deletions: Schema.Int });

const RawMergeRequestStatsSchema = Schema.Struct({
  data: Schema.Struct({
    project: Schema.NullOr(
      Schema.Struct({
        mergeRequests: Schema.NullOr(
          Schema.Struct({
            nodes: Schema.Array(
              Schema.NullOr(
                Schema.Struct({
                  iid: Schema.String,
                  diffStatsSummary: Schema.NullOr(LineCountsSchema),
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  }),
});

const decodeMergeRequestStats = decodeJsonResult(RawMergeRequestStatsSchema);

/**
 * The counts by merge request number. A merge request GitLab returned no summary for is left
 * out rather than counted as zero, so its row keeps whatever it already showed.
 */
export function decodeMergeRequestStatsJson(
  raw: string,
): Result.Result<
  ReadonlyMap<number, { readonly additions: number; readonly deletions: number }>,
  DecodeFailure
> {
  const decoded = decodeMergeRequestStats(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const stats = new Map<number, { readonly additions: number; readonly deletions: number }>();
  for (const node of decoded.success.data.project?.mergeRequests?.nodes ?? []) {
    const iid = Number(node?.iid);
    if (!Number.isSafeInteger(iid) || iid <= 0 || node?.diffStatsSummary == null) continue;
    stats.set(iid, node.diffStatsSummary);
  }
  return Result.succeed(stats);
}

/**
 * GitLab lets whoever may change a merge request's metadata set its labels. The labels ride along
 * because GET /merge_requests/:iid ignores `with_labels_details` and so carries no colours.
 */
export const LABEL_PERMISSION_GRAPHQL_QUERY = `query($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) {
    mergeRequest(iid: $iid) {
      userPermissions { adminMergeRequest }
      labels(first: 100) { nodes { title color description } }
    }
  }
}`;

const decodeLabelPermission = decodeJsonResult(
  Schema.Struct({
    data: Schema.Struct({
      project: Schema.NullOr(
        Schema.Struct({
          mergeRequest: Schema.NullOr(
            Schema.Struct({
              userPermissions: Schema.Struct({ adminMergeRequest: Schema.Boolean }),
              labels: Schema.optional(
                Schema.NullOr(
                  Schema.Struct({
                    nodes: Schema.optional(
                      Schema.NullOr(
                        Schema.Array(
                          Schema.NullOr(
                            Schema.Struct({
                              title: Schema.String,
                              color: Schema.optional(Schema.NullOr(Schema.String)),
                              description: Schema.optional(Schema.NullOr(Schema.String)),
                            }),
                          ),
                        ),
                      ),
                    ),
                  }),
                ),
              ),
            }),
          ),
        }),
      ),
    }),
  }),
);

export interface GitLabLabelPermission {
  readonly viewerCanEditLabels: boolean;
  readonly labels: ReadonlyArray<PullRequestLabel> | null;
}

export function decodeLabelPermissionJson(
  raw: string,
): Result.Result<GitLabLabelPermission, DecodeFailure> {
  const decoded = decodeLabelPermission(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const mergeRequest = decoded.success.data.project?.mergeRequest;
  return Result.succeed({
    viewerCanEditLabels: mergeRequest?.userPermissions.adminMergeRequest === true,
    labels:
      mergeRequest?.labels == null
        ? null
        : toLabels(
            (mergeRequest.labels.nodes ?? []).flatMap((label) =>
              label
                ? [{ name: label.title, color: label.color, description: label.description }]
                : [],
            ),
          ),
  });
}

/**
 * GitLab lets whoever can push to a fork's branch allow maintainer pushes, but once allowed the
 * target's maintainers can push too, so only the author may change it, as on GitHub. GitLab
 * drops the setting unless the source branch is unprotected and neither project is private
 * (`MergeRequest#collaborative_push_possible?`).
 */
export const MAINTAINER_EDITS_PERMISSION_GRAPHQL_QUERY = `query($fullPath: ID!, $iid: String!) {
  currentUser { username }
  project(fullPath: $fullPath) {
    visibility
    mergeRequest(iid: $iid) {
      author { username }
      userPermissions { pushToSourceBranch }
      sourceBranchProtected
      sourceProject { visibility }
    }
  }
}`;

const decodeMaintainerEditsPermission = decodeJsonResult(
  Schema.Struct({
    data: Schema.Struct({
      currentUser: Schema.NullOr(Schema.Struct({ username: Schema.String })),
      project: Schema.NullOr(
        Schema.Struct({
          visibility: Schema.NullOr(Schema.String),
          mergeRequest: Schema.NullOr(
            Schema.Struct({
              author: Schema.NullOr(Schema.Struct({ username: Schema.String })),
              userPermissions: Schema.Struct({ pushToSourceBranch: Schema.Boolean }),
              sourceBranchProtected: Schema.Boolean,
              sourceProject: Schema.NullOr(
                Schema.Struct({ visibility: Schema.NullOr(Schema.String) }),
              ),
            }),
          ),
        }),
      ),
    }),
  }),
);

export function decodeMaintainerEditsPermissionJson(
  raw: string,
): Result.Result<boolean, DecodeFailure> {
  const decoded = decodeMaintainerEditsPermission(raw);
  if (Result.isFailure(decoded)) return Result.fail(decoded.failure);
  const { currentUser, project } = decoded.success.data;
  const mergeRequest = project?.mergeRequest;
  const isPublicOrInternal = (visibility: string | null | undefined) =>
    visibility === "public" || visibility === "internal";
  return Result.succeed(
    currentUser !== null &&
      mergeRequest?.author?.username === currentUser.username &&
      mergeRequest.userPermissions.pushToSourceBranch &&
      !mergeRequest.sourceBranchProtected &&
      isPublicOrInternal(project?.visibility) &&
      isPublicOrInternal(mergeRequest.sourceProject?.visibility),
  );
}

/** Per-file line counts for one merge request, which the code/tests/generated breakdown sorts. */
export const MERGE_REQUEST_FILE_STATS_GRAPHQL_QUERY = `query($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) {
    mergeRequest(iid: $iid) {
      diffStatsSummary { fileCount }
      diffStats { path additions deletions }
    }
  }
}`;

const decodeMergeRequestFileStats = decodeJsonResult(
  Schema.Struct({
    data: Schema.Struct({
      project: Schema.NullOr(
        Schema.Struct({
          mergeRequest: Schema.NullOr(
            Schema.Struct({
              diffStatsSummary: Schema.NullOr(Schema.Struct({ fileCount: Schema.Int })),
              diffStats: Schema.NullOr(
                Schema.Array(Schema.Struct({ path: Schema.String, ...LineCountsSchema.fields })),
              ),
            }),
          ),
        }),
      ),
    }),
  }),
);

/**
 * GitLab stops listing files past its diff limits while the summary still counts them all, so a
 * shorter list is reported as truncated rather than as a breakdown that misses lines.
 */
export function decodeMergeRequestFileStatsJson(raw: string): Result.Result<
  {
    readonly files: ReadonlyArray<{
      readonly path: string;
      readonly additions: number;
      readonly deletions: number;
    }>;
    readonly truncated: boolean;
  },
  DecodeFailure
> {
  const decoded = decodeMergeRequestFileStats(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const mergeRequest = decoded.success.data.project?.mergeRequest;
  const files = mergeRequest?.diffStats ?? [];
  const fileCount = mergeRequest?.diffStatsSummary?.fileCount;
  return Result.succeed({ files, truncated: fileCount === undefined || files.length < fileCount });
}

/**
 * One cheap read that tells a watch whether anything it reports on changed. Edits to comments
 * older than the newest 100 are missed here and left to the watch's periodic full reread.
 * Finished job counts move whenever one job settles while its pipeline still runs, and bridge
 * jobs are read because their downstream pipelines are checks of their own.
 */
export const MERGE_REQUEST_WATCH_FINGERPRINT_GRAPHQL_QUERY = `query($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) {
    mergeRequest(iid: $iid) {
      state mergeStatusEnum detailedMergeStatus conflicts diffHeadSha
      userPermissions { updateMergeRequest }
      headPipeline {
        id status
        succeeded: jobs(retried: false, statuses: [SUCCESS]) { count }
        failed: jobs(retried: false, statuses: [FAILED]) { count }
        stopped: jobs(retried: false, statuses: [CANCELED, SKIPPED]) { count }
        jobs(jobKind: BRIDGE, retried: false, first: 100) {
          pageInfo { hasNextPage }
          nodes { name status downstreamPipeline { id status } }
        }
      }
      userNotesCount
      approvedBy(first: 100) { nodes { username } }
      notes(filter: ONLY_COMMENTS, last: 100) {
        nodes { lastEditedAt lastEditedBy { username } resolved }
      }
    }
  }
}`;

const PipelineIdentitySchema = Schema.Struct({ id: Schema.String, status: Schema.String });
const JobCountSchema = Schema.NullOr(Schema.Struct({ count: Schema.Int }));
// GitLab's connection `count` stops at its default limit and answers `limit + 1` above it.
const JOB_COUNT_LIMIT = 1000;

const decodeMergeRequestWatchFingerprint = decodeJsonResult(
  Schema.Struct({
    data: Schema.Struct({
      project: Schema.NullOr(
        Schema.Struct({
          mergeRequest: Schema.NullOr(
            Schema.Struct({
              state: Schema.String,
              mergeStatusEnum: Schema.NullOr(Schema.String),
              detailedMergeStatus: Schema.optional(Schema.NullOr(Schema.String)),
              conflicts: Schema.Boolean,
              diffHeadSha: Schema.NullOr(Schema.String),
              userPermissions: Schema.Struct({ updateMergeRequest: Schema.Boolean }),
              headPipeline: Schema.NullOr(
                Schema.Struct({
                  ...PipelineIdentitySchema.fields,
                  succeeded: JobCountSchema,
                  failed: JobCountSchema,
                  stopped: JobCountSchema,
                  jobs: Schema.NullOr(
                    Schema.Struct({
                      pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
                      nodes: Schema.Array(
                        Schema.NullOr(
                          Schema.Struct({
                            name: Schema.NullOr(Schema.String),
                            status: Schema.NullOr(Schema.String),
                            downstreamPipeline: Schema.NullOr(PipelineIdentitySchema),
                          }),
                        ),
                      ),
                    }),
                  ),
                }),
              ),
              userNotesCount: Schema.NullOr(Schema.Int),
              approvedBy: Schema.optional(
                Schema.NullOr(
                  Schema.Struct({
                    nodes: Schema.NullOr(
                      Schema.Array(Schema.NullOr(Schema.Struct({ username: Schema.String }))),
                    ),
                  }),
                ),
              ),
              notes: Schema.Struct({
                nodes: Schema.Array(
                  Schema.NullOr(
                    Schema.Struct({
                      lastEditedAt: Schema.NullOr(Schema.String),
                      lastEditedBy: Schema.NullOr(
                        Schema.Struct({ username: Schema.NullOr(Schema.String) }),
                      ),
                      resolved: Schema.NullOr(Schema.Boolean),
                    }),
                  ),
                ),
              }),
            }),
          ),
        }),
      ),
    }),
  }),
);

/** Null when GitLab returned no merge request, so the watch falls back to full reads. */
export function decodeMergeRequestWatchFingerprintJson(
  raw: string,
): Result.Result<ProviderChangeRequestWatchFingerprint | null, DecodeFailure> {
  const decoded = decodeMergeRequestWatchFingerprint(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const mr = decoded.success.data.project?.mergeRequest;
  if (mr == null) return Result.succeed(null);
  const newestEdit = mr.notes.nodes.reduce((newest, note) => {
    const editedAt = textEditedAt(note);
    return editedAt !== null && editedAt > newest ? editedAt : newest;
  }, "");
  // GitLab counts approvals and withdrawals as system notes, which the comment fields leave out.
  const approvers = (mr.approvedBy?.nodes ?? [])
    .flatMap((user) => (user === null ? [] : [user.username]))
    .toSorted();
  const pipeline = mr.headPipeline;
  const jobCounts = [pipeline?.succeeded, pipeline?.failed, pipeline?.stopped].map(
    (jobs) => jobs?.count ?? null,
  );
  // Past a capped count or the first bridge page, a job can settle without moving the status.
  const seesEveryJob =
    pipeline?.jobs?.pageInfo.hasNextPage !== true &&
    jobCounts.every((count) => count === null || count <= JOB_COUNT_LIMIT);
  const bridges = (pipeline?.jobs?.nodes ?? [])
    .flatMap((job) =>
      job === null
        ? []
        : [
            [job.name, job.status, job.downstreamPipeline?.id, job.downstreamPipeline?.status]
              .map((part) => part ?? "")
              .join(":"),
          ],
    )
    .toSorted()
    .join(",");
  return Result.succeed({
    status: [
      mr.state,
      mr.mergeStatusEnum ?? "",
      mr.detailedMergeStatus ?? "",
      mr.conflicts,
      mr.diffHeadSha ?? "",
      pipeline?.id ?? "",
      pipeline?.status ?? "",
      jobCounts.map((count) => count ?? "").join("/"),
      bridges,
    ].join(" "),
    remarks: [mr.userNotesCount ?? "", newestEdit, ...approvers].join(" "),
    // GraphQL never asks GitLab to recheck mergeability. The REST detail read does, but only for
    // viewers who can update the merge request, so only they keep detail reads going until it settles.
    coversDetail:
      seesEveryJob &&
      (mr.conflicts ||
        !mr.userPermissions.updateMergeRequest ||
        mr.mergeStatusEnum === "CAN_BE_MERGED" ||
        mr.mergeStatusEnum === "CANNOT_BE_MERGED"),
  });
}
