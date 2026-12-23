import {
  isCommitSha,
  trimOptionalString as trimmed,
  toIsoUtc,
} from "@t3tools/source-control-core/server/pullRequestUtils";
import type { ProviderCheck } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type {
  PullRequestActor,
  PullRequestCheckStatus,
  PullRequestComment,
  PullRequestCommit,
  PullRequestMergeability,
  PullRequestReviewThread,
  PullRequestReviewerCandidate,
  PullRequestState,
} from "@t3tools/contracts";
import { TrimmedNonEmptyString } from "@t3tools/contracts";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";

import { dedupeChecks } from "@t3tools/source-control-core/server/pullRequestChecks";

/** Unknown enum values must not fail the whole payload. */
const RawUserSchema = Schema.Struct({
  /** Reviewer writes require UUIDs, not displayed handles. */
  uuid: Schema.optional(Schema.NullOr(Schema.String)),
  /** App accounts omit this; use `display_name`. */
  nickname: Schema.optional(Schema.NullOr(Schema.String)),
  display_name: Schema.optional(Schema.NullOr(Schema.String)),
  account_id: Schema.optional(Schema.NullOr(Schema.String)),
  links: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        avatar: Schema.optional(
          Schema.NullOr(Schema.Struct({ href: Schema.optional(Schema.String) })),
        ),
      }),
    ),
  ),
});

const RawBranchSchema = Schema.Struct({
  branch: Schema.Struct({ name: TrimmedNonEmptyString }),
  commit: Schema.optional(
    Schema.NullOr(Schema.Struct({ hash: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
  repository: Schema.optional(Schema.NullOr(Schema.Struct({ full_name: TrimmedNonEmptyString }))),
});

const RawLinkSchema = Schema.Struct({ href: Schema.optional(Schema.String) });

const RawPullRequestSchema = Schema.Struct({
  id: Schema.Int,
  title: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  /** The description again, with its rendered HTML. */
  summary: Schema.optional(
    Schema.NullOr(Schema.Struct({ html: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  draft: Schema.optional(Schema.Boolean),
  author: Schema.optional(Schema.NullOr(RawUserSchema)),
  source: RawBranchSchema,
  destination: RawBranchSchema,
  created_on: Schema.String,
  updated_on: Schema.String,
  /** Only sent when asked for with `fields=+closed_on`; null while the request is open. */
  closed_on: Schema.optional(Schema.NullOr(Schema.String)),
  reviewers: Schema.optional(Schema.NullOr(Schema.Array(RawUserSchema))),
  participants: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          user: Schema.optional(Schema.NullOr(RawUserSchema)),
          role: Schema.optional(Schema.NullOr(Schema.String)),
          approved: Schema.optional(Schema.Boolean),
          state: Schema.optional(Schema.NullOr(Schema.String)),
          participated_on: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  ),
  links: Schema.Struct({ html: Schema.Struct({ href: TrimmedNonEmptyString }) }),
});

const RawPageSchema = Schema.Struct({
  values: Schema.Array(Schema.Unknown),
  size: Schema.optional(Schema.NullOr(Schema.Int)),
  next: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawCommentSchema = Schema.Struct({
  id: Schema.Int,
  content: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        raw: Schema.optional(Schema.String),
        html: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  user: Schema.optional(Schema.NullOr(RawUserSchema)),
  created_on: Schema.String,
  deleted: Schema.optional(Schema.Boolean),
  pending: Schema.optional(Schema.Boolean),
  parent: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.Int }))),
  inline: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        path: Schema.optional(Schema.NullOr(Schema.String)),
        from: Schema.optional(Schema.NullOr(Schema.Int)),
        to: Schema.optional(Schema.NullOr(Schema.Int)),
        outdated: Schema.optional(Schema.NullOr(Schema.Boolean)),
      }),
    ),
  ),
  resolution: Schema.optional(Schema.NullOr(Schema.Unknown)),
  links: Schema.optional(
    Schema.NullOr(Schema.Struct({ html: Schema.optional(Schema.NullOr(RawLinkSchema)) })),
  ),
});

const RawCommitSchema = Schema.Struct({
  hash: TrimmedNonEmptyString,
  message: Schema.optional(Schema.NullOr(Schema.String)),
  date: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        raw: Schema.optional(Schema.NullOr(Schema.String)),
        user: Schema.optional(Schema.NullOr(RawUserSchema)),
      }),
    ),
  ),
});

const RawCommitHashSchema = Schema.Struct({
  hash: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawStatusSchema = Schema.Struct({
  key: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
  commit: Schema.optional(Schema.NullOr(RawCommitHashSchema)),
});

const RawPipelineSchema = Schema.Struct({
  uuid: TrimmedNonEmptyString,
  state: Schema.optional(
    Schema.NullOr(Schema.Struct({ name: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
  has_variables: Schema.optional(Schema.NullOr(Schema.Boolean)),
  target: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        type: Schema.optional(Schema.NullOr(Schema.String)),
        ref_type: Schema.optional(Schema.NullOr(Schema.String)),
        ref_name: Schema.optional(Schema.NullOr(Schema.String)),
        source: Schema.optional(Schema.NullOr(Schema.String)),
        destination: Schema.optional(Schema.NullOr(Schema.String)),
        commit: Schema.optional(Schema.NullOr(RawCommitHashSchema)),
        destination_commit: Schema.optional(Schema.NullOr(RawCommitHashSchema)),
        pullrequest: Schema.optional(
          Schema.NullOr(Schema.Struct({ id: Schema.optional(Schema.NullOr(Schema.Int)) })),
        ),
        selector: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              type: Schema.optional(Schema.NullOr(Schema.String)),
              pattern: Schema.optional(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
      }),
    ),
  ),
});

const RawPipelineStepSchema = Schema.Struct({
  uuid: TrimmedNonEmptyString,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  started_on: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        result: Schema.optional(
          Schema.NullOr(Schema.Struct({ name: Schema.optional(Schema.NullOr(Schema.String)) })),
        ),
      }),
    ),
  ),
});

const RawDiffstatSchema = Schema.Struct({
  lines_added: Schema.optional(Schema.NullOr(Schema.Int)),
  lines_removed: Schema.optional(Schema.NullOr(Schema.Int)),
});

const RawMemberSchema = Schema.Struct({
  user: Schema.optional(Schema.NullOr(RawUserSchema)),
});

const RawViewerSchema = Schema.Struct({
  nickname: Schema.optional(Schema.NullOr(Schema.String)),
  display_name: Schema.optional(Schema.NullOr(Schema.String)),
  account_id: Schema.optional(Schema.NullOr(Schema.String)),
  uuid: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawRepositoryPermissionsSchema = Schema.Struct({
  values: Schema.optional(
    Schema.NullOr(
      Schema.Array(Schema.Struct({ permission: Schema.optional(Schema.NullOr(Schema.String)) })),
    ),
  ),
});

export interface BitbucketPullRequest {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly author: PullRequestActor | null;
  readonly headBranch: string;
  readonly headSha: string | null;
  readonly headRepositoryNameWithOwner: string | null;
  readonly baseBranch: string;
  readonly baseSha: string | null;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  /** Listings omit conflict state; detail reads use the conflicts endpoint. */
  readonly mergeability: PullRequestMergeability;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Merge/decline time; later comments move `updatedAt`. */
  readonly closedAt: string | null;
  readonly body: string;
  /** The body rendered by Bitbucket. Only detail reads need the names in it. */
  readonly bodyHtml: string | null;
  readonly reviewRequestLogins: ReadonlyArray<string>;
  readonly reviewers: ReadonlyArray<PullRequestActor>;
  readonly reviewerIds: ReadonlyArray<string>;
  readonly reviews: ReadonlyArray<PullRequestComment>;
}

const HTML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&#x27;": "'",
};

/**
 * Raw text names a mentioned user only as `@{account id}`; the rendered HTML has the name. The raw
 * text must stay the body, because saving a name back would lose the mention.
 *
 * Code can show the same token literally, so each one is paired with its place in the HTML. An id
 * the two do not hold equally often stays as it is.
 */
export function mentionDisplay(
  raw: string,
  html: string | null | undefined,
): { readonly displayBody?: string } {
  if (!html || !raw.includes("@{")) return {};
  const names = new Map<string, string>();
  const rendered = html
    .replace(/<span\b([^<>]*)>([^<]*)<\/span>/g, (span, attributes: string, text: string) => {
      const id = /\bdata-atlassian-id="([^"]+)"/.exec(attributes)?.[1];
      if (id === undefined || !attributes.includes("ap-mention")) return span;
      const name = text.replace(
        /&(?:amp|lt|gt|quot|#39|#x27);/g,
        (entity) => HTML_ENTITIES[entity]!,
      );
      // People choose their names, so one must not format or link the comment around it.
      names.set(id, name.replace(/[\\`*[\]<>~|&]|\b_|_\b/g, "\\$&"));
      return `@{\0${id}}`;
    })
    .replace(/<[^<>]*>/g, "");
  if (names.size === 0) return {};
  const mentions = new Map<string, boolean[]>();
  for (const [, mark, id = ""] of rendered.matchAll(/@\{(\0?)([^{}\s]+)\}/g)) {
    const places = mentions.get(id);
    if (places === undefined) mentions.set(id, [mark !== ""]);
    else places.push(mark !== "");
  }
  const tokens = /@\{([^{}\s]+)\}/g;
  const counts = new Map<string, number>();
  for (const [, id = ""] of raw.matchAll(tokens)) counts.set(id, (counts.get(id) ?? 0) + 1);
  const seen = new Map<string, number>();
  const displayBody = raw.replace(tokens, (token, id: string) => {
    const places = mentions.get(id);
    if (places === undefined || places.length !== counts.get(id)) return token;
    const place = seen.get(id) ?? 0;
    seen.set(id, place + 1);
    return places[place] ? (names.get(id) ?? token) : token;
  });
  return displayBody === raw ? {} : { displayBody };
}

function toActor(raw: typeof RawUserSchema.Type | null | undefined) {
  const login = trimmed(raw?.nickname) ?? trimmed(raw?.display_name);
  return login === null
    ? null
    : {
        login,
        name: trimmed(raw?.display_name),
        avatarUrl: trimmed(raw?.links?.avatar?.href),
      };
}

function toState(raw: typeof RawPullRequestSchema.Type): PullRequestState {
  switch (raw.state?.trim().toUpperCase()) {
    case "MERGED":
      return "merged";
    case "DECLINED":
    case "SUPERSEDED":
      return "closed";
    default:
      return "open";
  }
}

function toBuildStatus(value: string | null | undefined): PullRequestCheckStatus {
  switch (value?.trim().toUpperCase()) {
    case "SUCCESSFUL":
      return "success";
    case "FAILED":
      return "failure";
    case "STOPPED":
      return "cancelled";
    case "INPROGRESS":
      return "pending";
    default:
      return "neutral";
  }
}

function toReviews(raw: typeof RawPullRequestSchema.Type): ReadonlyArray<PullRequestComment> {
  return (raw.participants ?? []).flatMap((participant): ReadonlyArray<PullRequestComment> => {
    const author = toActor(participant.user);
    const votedAt = trimmed(participant.participated_on);
    const reviewState =
      trimmed(participant.state) ?? (participant.approved === true ? "approved" : null);
    if (author === null || votedAt === null || reviewState === null) return [];
    return [
      {
        id: `${raw.id}:${author.login}`,
        kind: "review",
        author,
        body: "",
        createdAt: toIsoUtc(votedAt),
        url: null,
        path: null,
        reviewState,
      },
    ];
  });
}

function toPullRequest(raw: typeof RawPullRequestSchema.Type): BitbucketPullRequest {
  const reviewers = (raw.reviewers ?? []).flatMap((reviewer) => {
    const actor = toActor(reviewer);
    return actor === null ? [] : [actor];
  });
  return {
    number: raw.id,
    title: raw.title,
    url: raw.links.html.href,
    author: toActor(raw.author),
    headBranch: raw.source.branch.name,
    headSha: trimmed(raw.source.commit?.hash),
    headRepositoryNameWithOwner: raw.source.repository?.full_name ?? null,
    baseBranch: raw.destination.branch.name,
    baseSha: trimmed(raw.destination.commit?.hash),
    state: toState(raw),
    isDraft: raw.draft ?? false,
    mergeability: "unknown",
    createdAt: toIsoUtc(raw.created_on),
    updatedAt: toIsoUtc(raw.updated_on),
    closedAt: raw.closed_on == null ? null : toIsoUtc(raw.closed_on),
    body: raw.description ?? "",
    bodyHtml: raw.summary?.html ?? null,
    reviewRequestLogins: reviewers.map((reviewer) => reviewer.login),
    reviewers,
    reviewerIds: (raw.reviewers ?? []).flatMap((reviewer) => trimmed(reviewer.uuid) ?? []),
    reviews: toReviews(raw),
  };
}

const decodePage = decodeJsonResult(RawPageSchema);
const decodePullRequestEntry = Schema.decodeUnknownExit(RawPullRequestSchema);
const decodePullRequest = decodeJsonResult(RawPullRequestSchema);
const decodeCommentEntry = Schema.decodeUnknownExit(RawCommentSchema);
const decodeCommitEntry = Schema.decodeUnknownExit(RawCommitSchema);
const decodeStatusEntry = Schema.decodeUnknownExit(RawStatusSchema);
const decodePipeline = decodeJsonResult(RawPipelineSchema);
const decodePipelineStepEntry = Schema.decodeUnknownExit(RawPipelineStepSchema);
const decodeDiffstatEntry = Schema.decodeUnknownExit(RawDiffstatSchema);
const decodeMemberEntry = Schema.decodeUnknownExit(RawMemberSchema);
const decodeViewer = decodeJsonResult(RawViewerSchema);
const decodeConflicts = decodeJsonResult(RawPageSchema);
const decodeRepositoryPermissions = decodeJsonResult(RawRepositoryPermissionsSchema);

type DecodeFailure = Cause.Cause<Schema.SchemaError>;

export interface BitbucketPage<A> {
  readonly items: ReadonlyArray<A>;
  readonly next: string | null;
}

export function decodePullRequestPageJson(
  raw: string,
): Result.Result<BitbucketPage<BitbucketPullRequest>, DecodeFailure> {
  const decoded = decodePage(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const items: BitbucketPullRequest[] = [];
  for (const entry of decoded.success.values) {
    const item = decodePullRequestEntry(entry);
    if (Exit.isSuccess(item)) {
      items.push(toPullRequest(item.value));
    }
  }
  return Result.succeed({ items, next: trimmed(decoded.success.next) });
}

export function decodePullRequestJson(
  raw: string,
): Result.Result<BitbucketPullRequest, DecodeFailure> {
  const decoded = decodePullRequest(raw);
  return Result.isSuccess(decoded)
    ? Result.succeed(toPullRequest(decoded.success))
    : Result.fail(decoded.failure);
}

export function decodeViewerJson(raw: string): Result.Result<string | null, DecodeFailure> {
  const decoded = decodeViewer(raw);
  return Result.isSuccess(decoded)
    ? Result.succeed(trimmed(decoded.success.nickname) ?? trimmed(decoded.success.display_name))
    : Result.fail(decoded.failure);
}

/** Nicknames are not unique, so anything keyed by account uses this. */
export function decodeViewerAccountJson(raw: string): Result.Result<string | null, DecodeFailure> {
  const decoded = decodeViewer(raw);
  return Result.isSuccess(decoded)
    ? Result.succeed(trimmed(decoded.success.account_id) ?? trimmed(decoded.success.uuid))
    : Result.fail(decoded.failure);
}

export function decodeRepositoryPermissionJson(raw: string): Result.Result<boolean, DecodeFailure> {
  const decoded = decodeRepositoryPermissions(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const permission = trimmed(decoded.success.values?.[0]?.permission)?.toLowerCase() ?? null;
  return Result.succeed(permission === null || permission === "admin" || permission === "write");
}

/** Atlassian's `account_id` is matched but never sent: reviewer writes use the UUID. */
export interface BitbucketWorkspaceMember extends PullRequestReviewerCandidate {
  readonly accountId: string | null;
}

/** Repository membership requires admin access; reviews can target any workspace member. */
export function decodeWorkspaceMembersJson(
  raw: string,
): Result.Result<BitbucketPage<BitbucketWorkspaceMember>, DecodeFailure> {
  const decoded = decodePage(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const items: BitbucketWorkspaceMember[] = [];
  for (const entry of decoded.success.values) {
    const member = decodeMemberEntry(entry);
    if (Exit.isFailure(member)) continue;
    const uuid = trimmed(member.value.user?.uuid);
    const actor = toActor(member.value.user);
    if (uuid === null || actor === null) continue;
    items.push({
      ...actor,
      id: uuid,
      kind: "user",
      isRequested: false,
      accountId: trimmed(member.value.user?.account_id),
    });
  }
  return Result.succeed({ items, next: trimmed(decoded.success.next) });
}

export type BitbucketRawComment = typeof RawCommentSchema.Type & {
  readonly displayBody?: string;
};

export interface BitbucketComments {
  readonly comments: ReadonlyArray<PullRequestComment>;
  /** Raw entries for thread assembly across page boundaries. */
  readonly entries: ReadonlyArray<BitbucketRawComment>;
  readonly next: string | null;
}

export function buildReviewThreads(
  comments: ReadonlyArray<BitbucketRawComment>,
): ReadonlyArray<PullRequestReviewThread> {
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  const rootOf = (comment: typeof RawCommentSchema.Type) => {
    let current = comment;
    for (let step = 0; step < byId.size; step += 1) {
      const parent = current.parent === null ? undefined : byId.get(current.parent?.id ?? -1);
      if (parent === undefined) return current;
      current = parent;
    }
    return current;
  };

  const threads = new Map<number, PullRequestReviewThread>();
  const replies = new Map<number, Array<BitbucketRawComment>>();
  for (const comment of comments) {
    const root = rootOf(comment);
    const inline = root.inline;
    const path = inline?.path || null;
    if (path === null) continue;
    if (root.id === comment.id) {
      const side = inline?.to === null || inline?.to === undefined ? "left" : "right";
      const line = side === "left" ? inline?.from : inline?.to;
      threads.set(root.id, {
        id: String(root.id),
        path,
        line: typeof line === "number" && line > 0 ? line : null,
        side,
        isResolved: root.resolution !== null && root.resolution !== undefined,
        isOutdated: inline?.outdated === true,
        comments: [],
      });
    }
    const bucket = replies.get(root.id);
    if (bucket === undefined) replies.set(root.id, [comment]);
    else bucket.push(comment);
  }

  return [...threads.values()].flatMap((thread) => {
    const entries = (replies.get(Number(thread.id)) ?? [])
      .toSorted((left, right) => left.created_on.localeCompare(right.created_on))
      .map((comment) => ({
        id: String(comment.id),
        author: toActor(comment.user),
        body: comment.content?.raw ?? "",
        ...(comment.displayBody === undefined ? {} : { displayBody: comment.displayBody }),
        createdAt: toIsoUtc(comment.created_on),
        url: trimmed(comment.links?.html?.href),
      }));
    return entries.length === 0 ? [] : [{ ...thread, comments: entries }];
  });
}

export function decodeCommentsJson(raw: string): Result.Result<BitbucketComments, DecodeFailure> {
  const decoded = decodePage(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const comments: PullRequestComment[] = [];
  const kept: Array<BitbucketRawComment> = [];
  for (const entry of decoded.success.values) {
    const decodedComment = decodeCommentEntry(entry);
    if (Exit.isFailure(decodedComment)) continue;
    const comment = decodedComment.value;
    if (comment.deleted === true || comment.pending === true) continue;
    const body = comment.content?.raw ?? "";
    if (body.trim().length === 0) continue;
    const display = mentionDisplay(body, comment.content?.html);
    kept.push({ ...comment, ...display });
    const path = comment.inline?.path || null;
    comments.push({
      id: String(comment.id),
      kind: path === null ? "issue-comment" : "review-comment",
      author: toActor(comment.user),
      body,
      ...display,
      createdAt: toIsoUtc(comment.created_on),
      url: trimmed(comment.links?.html?.href),
      path,
      reviewState: null,
    });
  }
  return Result.succeed({ comments, entries: kept, next: trimmed(decoded.success.next) });
}

export function decodeCommitsJson(
  raw: string,
): Result.Result<BitbucketPage<PullRequestCommit>, DecodeFailure> {
  const decoded = decodePage(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const commits: PullRequestCommit[] = [];
  for (const entry of decoded.success.values) {
    const decodedCommit = decodeCommitEntry(entry);
    if (Exit.isFailure(decodedCommit)) continue;
    const commit = decodedCommit.value;
    const committedDate = trimmed(commit.date);
    if (committedDate === null) continue;
    const linkedAuthor = toActor(commit.author?.user);
    const rawAuthor = trimmed(commit.author?.raw);
    commits.push({
      oid: commit.hash,
      messageHeadline: (commit.message ?? "").split("\n")[0] ?? "",
      committedDate: toIsoUtc(committedDate),
      authors:
        linkedAuthor !== null
          ? [linkedAuthor]
          : rawAuthor === null
            ? []
            : [{ login: rawAuthor, name: rawAuthor, avatarUrl: null }],
    });
  }
  // Bitbucket lists a pull request's commits newest first; the timeline reads oldest first.
  return Result.succeed({ items: commits.toReversed(), next: trimmed(decoded.success.next) });
}

export function decodeStatusesJson(
  raw: string,
): Result.Result<BitbucketPage<ProviderCheck>, DecodeFailure> {
  const decoded = decodePage(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const checks: Array<{
    readonly check: ProviderCheck;
    readonly workflowName: string | null;
    readonly at: string | null;
  }> = [];
  for (const entry of decoded.success.values) {
    const decodedStatus = decodeStatusEntry(entry);
    if (Exit.isFailure(decodedStatus)) continue;
    const status = decodedStatus.value;
    const name = trimmed(status.name) ?? trimmed(status.key);
    if (name === null) continue;
    const commit = trimmed(status.commit?.hash);
    // Reruns reuse keys; later entries win. Keys distinguish same-named pipelines.
    checks.push({
      check: {
        name,
        status: toBuildStatus(status.state),
        description: trimmed(status.description),
        url: trimmed(status.url),
        // Anyone who can post a status chooses its url, but Bitbucket states the commit it is on.
        ...(commit === null || !isCommitSha(commit) ? {} : { nativeId: commit }),
      },
      workflowName: trimmed(status.key),
      at: null,
    });
  }
  return Result.succeed({ items: dedupeChecks(checks), next: trimmed(decoded.success.next) });
}

export interface BitbucketPipeline {
  readonly uuid: string;
  /** The commit it built. */
  readonly commit: string | null;
  readonly completed: boolean;
  /** The "Run a pipeline" body that starts it again; null when that would not repeat this run. */
  readonly rerunBody: string | null;
}

/**
 * The target "Run a pipeline" documents for each kind of pipeline, filled in from one that ran.
 * Bitbucket picks a branch's or tag's pipeline from the ref, so only a custom one is named.
 */
function rerunTarget(
  raw: (typeof RawPipelineSchema.Type)["target"],
): Record<string, unknown> | null {
  const commit = trimmed(raw?.commit?.hash);
  if (raw == null || commit === null) return null;
  const selectorType = trimmed(raw.selector?.type);
  const pattern = trimmed(raw.selector?.pattern);
  const custom = selectorType === "custom" && pattern !== null ? { type: "custom", pattern } : null;
  switch (raw.type) {
    case "pipeline_pullrequest_target": {
      const source = trimmed(raw.source);
      const destination = trimmed(raw.destination);
      const destinationCommit = trimmed(raw.destination_commit?.hash);
      const pullRequest = raw.pullrequest?.id;
      if (
        source === null ||
        destination === null ||
        destinationCommit === null ||
        pullRequest == null ||
        selectorType === null
      ) {
        return null;
      }
      return {
        type: raw.type,
        source,
        destination,
        destination_commit: { hash: destinationCommit },
        commit: { hash: commit },
        pullrequest: { id: String(pullRequest) },
        selector: { type: selectorType, ...(pattern === null ? {} : { pattern }) },
      };
    }
    case "pipeline_ref_target": {
      const refType = trimmed(raw.ref_type);
      const refName = trimmed(raw.ref_name);
      if (refType === null || refName === null) return null;
      return {
        type: raw.type,
        ref_type: refType,
        ref_name: refName,
        commit: { type: "commit", hash: commit },
        ...(custom === null ? {} : { selector: custom }),
      };
    }
    case "pipeline_commit_target":
      return custom === null
        ? null
        : { type: raw.type, commit: { type: "commit", hash: commit }, selector: custom };
    default:
      return null;
  }
}

export function decodePipelineJson(raw: string): Result.Result<BitbucketPipeline, DecodeFailure> {
  const decoded = decodePipeline(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const pipeline = decoded.success;
  // A secured variable reads back empty, so a run that had variables cannot be repeated.
  const target = pipeline.has_variables === true ? null : rerunTarget(pipeline.target);
  return Result.succeed({
    uuid: pipeline.uuid,
    commit: trimmed(pipeline.target?.commit?.hash),
    completed: pipeline.state?.name?.trim().toUpperCase() === "COMPLETED",
    rerunBody: target === null ? null : JSON.stringify({ target }),
  });
}

export interface BitbucketPipelineStep {
  readonly uuid: string;
  readonly name: string;
  /** False for a step that is waiting, or that Bitbucket passed over. */
  readonly ran: boolean;
  readonly failed: boolean;
}

export function decodePipelineStepsJson(
  raw: string,
): Result.Result<BitbucketPage<BitbucketPipelineStep>, DecodeFailure> {
  const decoded = decodePage(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const steps: BitbucketPipelineStep[] = [];
  for (const entry of decoded.success.values) {
    const decodedStep = decodePipelineStepEntry(entry);
    if (Exit.isFailure(decodedStep)) continue;
    const step = decodedStep.value;
    const result = trimmed(step.state?.result?.name)?.toUpperCase() ?? null;
    // Bitbucket dates a step it passed over too: NOT_RUN after a failure, SKIPPED by its condition.
    const ran = trimmed(step.started_on) !== null && result !== "NOT_RUN" && result !== "SKIPPED";
    steps.push({
      uuid: step.uuid,
      name: trimmed(step.name) ?? "Unnamed step",
      ran,
      // Bitbucket sends results its API reference leaves out, so only its failures count as one.
      failed: ran && (result === "FAILED" || result === "ERROR"),
    });
  }
  return Result.succeed({ items: steps, next: trimmed(decoded.success.next) });
}

export interface BitbucketDiffStat {
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
}

export interface BitbucketDiffStatPage extends BitbucketDiffStat {
  readonly next: string | null;
}

export function decodeDiffstatJson(
  raw: string,
): Result.Result<BitbucketDiffStatPage, DecodeFailure> {
  const decoded = decodePage(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  let additions = 0;
  let deletions = 0;
  let changedFiles = 0;
  for (const entry of decoded.success.values) {
    const decodedStat = decodeDiffstatEntry(entry);
    if (Exit.isFailure(decodedStat)) continue;
    additions += decodedStat.value.lines_added ?? 0;
    deletions += decodedStat.value.lines_removed ?? 0;
    changedFiles += 1;
  }
  return Result.succeed({
    additions,
    deletions,
    changedFiles,
    next: trimmed(decoded.success.next),
  });
}

export function decodeConflictsJson(
  raw: string,
): Result.Result<PullRequestMergeability, DecodeFailure> {
  const decoded = decodeConflicts(raw);
  return Result.isSuccess(decoded)
    ? Result.succeed(decoded.success.values.length === 0 ? "mergeable" : "conflicting")
    : Result.fail(decoded.failure);
}
