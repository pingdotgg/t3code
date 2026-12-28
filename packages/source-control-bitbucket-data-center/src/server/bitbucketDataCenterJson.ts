import type {
  PullRequestActor,
  PullRequestCheckStatus,
  PullRequestComment,
  PullRequestCommit,
  PullRequestReaction,
  PullRequestReactionContent,
  PullRequestReviewDecision,
  PullRequestReviewThread,
  PullRequestOverviewThread,
  PullRequestState,
  PullRequestThreadComment,
} from "@t3tools/contracts/pullRequest";
import type { ProviderCheck } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { repositoryName as addressName } from "../shared/repositoryAddress.ts";

const optional = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema));

const Href = Schema.Struct({ href: Schema.String });
const CloneLink = Schema.Struct({ href: Schema.String, name: Schema.String });

export const User = Schema.Struct({
  name: Schema.String,
  slug: optional(Schema.String),
  displayName: optional(Schema.String),
  avatarUrl: optional(Schema.String),
  /** `SERVICE` for the account behind a project or repository access token. */
  type: optional(Schema.String),
});
type User = typeof User.Type;

export const Repository = Schema.Struct({
  slug: Schema.String,
  id: Schema.Int,
  name: Schema.optional(Schema.String),
  project: Schema.Struct({ key: Schema.String }),
  links: Schema.Struct({
    clone: Schema.optional(Schema.Array(CloneLink)),
    self: Schema.optional(Schema.Array(Href)),
  }),
});
export type Repository = typeof Repository.Type;

const Ref = Schema.Struct({
  id: Schema.String,
  displayId: Schema.String,
  latestCommit: optional(Schema.String),
  repository: Repository,
});

const Participant = Schema.Struct({
  user: User,
  approved: Schema.optional(Schema.Boolean),
  status: optional(Schema.String),
});

export const PullRequest = Schema.Struct({
  id: Schema.Int,
  version: Schema.Int,
  title: Schema.String,
  description: optional(Schema.String),
  state: Schema.String,
  /** Absent from servers that predate draft pull requests. */
  draft: Schema.optional(Schema.Boolean),
  createdDate: Schema.Number,
  updatedDate: Schema.Number,
  closedDate: optional(Schema.Number),
  fromRef: Ref,
  toRef: Ref,
  author: Participant,
  reviewers: Schema.optional(Schema.Array(Participant)),
  links: Schema.Struct({ self: Schema.Array(Href) }),
  properties: optional(
    Schema.Struct({
      /** Only a listing has it, for open pull requests whose merge Bitbucket already tried. */
      mergeResult: optional(
        Schema.Struct({ outcome: Schema.String, current: Schema.optional(Schema.Boolean) }),
      ),
      mergeCommit: optional(Schema.Struct({ id: Schema.String })),
    }),
  ),
});
export type PullRequest = typeof PullRequest.Type;

export const page = <A, I>(schema: Schema.Codec<A, I>) =>
  Schema.Struct({
    values: Schema.Array(schema),
    isLastPage: Schema.optional(Schema.Boolean),
    nextPageStart: optional(Schema.Int),
  });

export const Branch = Schema.Struct({ id: Schema.String, displayId: Schema.String });

export const MergeTest = Schema.Struct({
  conflicted: Schema.optional(Schema.Boolean),
  outcome: Schema.optional(Schema.String),
});

export const DiffStats = Schema.Struct({
  filesChanged: Schema.Int,
  totalInsertions: Schema.Int,
  totalDeletions: Schema.Int,
});

export const PullRequestSettings = Schema.Struct({
  mergeConfig: optional(
    Schema.Struct({
      defaultStrategy: optional(Schema.Struct({ id: Schema.String })),
      strategies: Schema.optional(
        Schema.Array(
          Schema.Struct({ id: Schema.String, enabled: Schema.optional(Schema.Boolean) }),
        ),
      ),
    }),
  ),
});

export const AutoMergeSettings = Schema.Struct({ enabled: Schema.Boolean });
export const AutoMergeRequest = Schema.Struct({ strategyId: optional(Schema.String) });

export const BuildStatus = Schema.Struct({
  key: Schema.String,
  state: Schema.String,
  name: optional(Schema.String),
  url: optional(Schema.String),
  description: optional(Schema.String),
});

const FilePath = Schema.Struct({ components: Schema.Array(Schema.String) });
export const filePath = ({ components }: typeof FilePath.Type) => components.join("/");
export const Change = Schema.Struct({
  path: FilePath,
  srcPath: optional(FilePath),
  /** The blob after the change; for a deleted file, the blob it had. */
  contentId: optional(Schema.String),
  type: optional(Schema.String),
});

/** One page of changes also names the two commits the diff compares. */
export const ChangesPage = Schema.Struct({
  fromHash: optional(Schema.String),
  toHash: Schema.String,
});

export const Commit = Schema.Struct({
  id: Schema.String,
  message: optional(Schema.String),
  /** A `User` when the email belongs to an account, otherwise the name Git recorded. */
  author: Schema.Struct({
    name: Schema.String,
    displayName: optional(Schema.String),
    slug: optional(Schema.String),
    avatarUrl: optional(Schema.String),
  }),
  committerTimestamp: optional(Schema.Number),
  authorTimestamp: Schema.Number,
});

const Anchor = Schema.Struct({
  path: Schema.String,
  /** Absent for a comment on the whole file. */
  line: optional(Schema.Int),
  fileType: optional(Schema.String),
  orphaned: Schema.optional(Schema.Boolean),
});

interface CommentFields {
  readonly id: number;
  readonly version: number;
  readonly text: string;
  readonly author: User;
  readonly createdDate: number;
  readonly updatedDate: number;
  readonly severity?: string | null | undefined;
  readonly state?: string | null | undefined;
  readonly threadResolved?: boolean | null | undefined;
  readonly anchor?: typeof Anchor.Type | null | undefined;
  readonly properties?: typeof CommentProperties.Type | null | undefined;
  readonly permittedOperations?: { readonly editable?: boolean | undefined } | null | undefined;
  readonly comments?: ReadonlyArray<CommentFields> | undefined;
}

const CommentProperties = Schema.Struct({
  reactions: Schema.optional(
    Schema.Array(
      Schema.Struct({
        emoticon: Schema.Struct({ shortcut: Schema.String }),
        users: Schema.Array(User),
      }),
    ),
  ),
});

export const Comment: Schema.Codec<CommentFields> = Schema.Struct({
  id: Schema.Int,
  version: Schema.Int,
  text: Schema.String,
  author: User,
  createdDate: Schema.Number,
  updatedDate: Schema.Number,
  severity: optional(Schema.String),
  state: optional(Schema.String),
  threadResolved: optional(Schema.Boolean),
  anchor: optional(Anchor),
  properties: optional(CommentProperties),
  permittedOperations: optional(Schema.Struct({ editable: Schema.optional(Schema.Boolean) })),
  comments: Schema.optional(
    Schema.Array(Schema.suspend((): Schema.Codec<CommentFields> => Comment)),
  ),
});
export type Comment = CommentFields;

export const Activity = Schema.Struct({
  id: Schema.Int,
  action: Schema.String,
  commentAction: optional(Schema.String),
  createdDate: Schema.Number,
  user: User,
  comment: optional(Comment),
  /** Older servers put the anchor only here, not on the comment. */
  commentAnchor: optional(Anchor),
});
export type Activity = typeof Activity.Type;

const Problem = Schema.fromJsonString(
  Schema.Struct({
    message: optional(Schema.String),
    errors: Schema.optional(
      Schema.Array(
        Schema.Struct({
          message: optional(Schema.String),
          exceptionName: optional(Schema.String),
          reviewerErrors: optional(
            Schema.Array(Schema.Struct({ message: optional(Schema.String) })),
          ),
          vetoes: optional(
            Schema.Array(
              Schema.Struct({
                summaryMessage: optional(Schema.String),
                detailedMessage: optional(Schema.String),
              }),
            ),
          ),
        }),
      ),
    ),
  }),
);
const decodeProblemOption = Schema.decodeUnknownOption(Problem);

/** What Bitbucket says went wrong. A refused merge names every check that refused it. */
export function decodeProblem(
  body: string,
): { readonly message: string; readonly exceptionName?: string } | null {
  const problem = Option.getOrNull(decodeProblemOption(body));
  if (problem === null) return null;
  const errors = problem.errors ?? [];
  const messages = errors.flatMap((error) => {
    const vetoes = (error.vetoes ?? []).flatMap(
      (veto) => veto.detailedMessage || veto.summaryMessage || [],
    );
    const reviewers = (error.reviewerErrors ?? []).flatMap(({ message }) => message || []);
    const reasons = [...vetoes, ...reviewers];
    return reasons.length > 0 ? reasons : (error.message ?? []);
  });
  const exceptionName = errors.find((error) => error.exceptionName)?.exceptionName;
  return {
    message: [...new Set(messages)].join(" ") || problem.message || "",
    ...(exceptionName ? { exceptionName } : {}),
  };
}

const iso = (millis: number) =>
  Option.match(DateTime.make(millis), {
    onNone: () => "1970-01-01T00:00:00.000Z",
    onSome: DateTime.formatIso,
  });

const REPOSITORY_HTTPS = /^https?:\/\//iu;

export const repositoryNameOf = (repository: Repository) =>
  addressName({ mount: "", project: repository.project.key, slug: repository.slug });

export function cloneUrls(repository: Repository) {
  const clone = repository.links.clone ?? [];
  // The scheme behind this link is the server's own, so its name is `http` for HTTPS as well.
  const http = clone.find(({ href }) => REPOSITORY_HTTPS.test(href))?.href;
  const ssh = clone.find(({ name }) => name === "ssh")?.href;
  const nameWithOwner = repositoryNameOf(repository);
  // An administrator can turn either transport off.
  return {
    nameWithOwner,
    url: http ?? ssh ?? nameWithOwner,
    sshUrl: ssh ?? http ?? nameWithOwner,
  };
}

export function toActor(user: User, baseUrl: string): PullRequestActor {
  const avatar = user.avatarUrl ? URL.parse(user.avatarUrl, `${baseUrl}/`) : null;
  return {
    login: user.name,
    name: user.displayName || null,
    avatarUrl: avatar?.href ?? null,
    ...(user.type === "SERVICE" ? { isBot: true } : {}),
  };
}

export function pullRequestState(state: string): PullRequestState {
  return state === "OPEN" ? "open" : state === "MERGED" ? "merged" : "closed";
}

export function isCrossRepository({ fromRef, toRef }: PullRequest): boolean {
  return fromRef.repository.id !== toRef.repository.id;
}

function reviewDecision(pullRequest: PullRequest): PullRequestReviewDecision | null {
  const statuses = (pullRequest.reviewers ?? []).map(({ status }) => status);
  if (statuses.length === 0) return null;
  if (statuses.includes("NEEDS_WORK")) return "changes-requested";
  return statuses.every((status) => status === "APPROVED") ? "approved" : "review-required";
}

/** What every read of a pull request shares. */
export function toChangeRequest(pullRequest: PullRequest, baseUrl: string) {
  const state = pullRequestState(pullRequest.state);
  const closedAt = pullRequest.closedDate ? iso(pullRequest.closedDate) : null;
  return {
    number: pullRequest.id,
    title: pullRequest.title,
    url: pullRequest.links.self[0]?.href ?? "",
    author: toActor(pullRequest.author.user, baseUrl),
    headBranch: pullRequest.fromRef.displayId,
    headRepositoryNameWithOwner: repositoryNameOf(pullRequest.fromRef.repository),
    ...(pullRequest.fromRef.latestCommit ? { headSha: pullRequest.fromRef.latestCommit } : {}),
    baseBranch: pullRequest.toRef.displayId,
    state,
    isDraft: pullRequest.draft === true,
    createdAt: iso(pullRequest.createdDate),
    updatedAt: iso(pullRequest.updatedDate),
    closedAt: state === "closed" ? closedAt : null,
    mergedAt: state === "merged" ? closedAt : null,
    reviewDecision: reviewDecision(pullRequest),
  };
}

export function listedMergeability(pullRequest: PullRequest) {
  const result = pullRequest.properties?.mergeResult;
  return result?.current !== true
    ? ("unknown" as const)
    : result.outcome === "CONFLICTED"
      ? ("conflicting" as const)
      : result.outcome === "CLEAN"
        ? ("mergeable" as const)
        : ("unknown" as const);
}

/** Reviewers who have not answered yet. */
export const awaitedReviewers = (pullRequest: PullRequest) =>
  (pullRequest.reviewers ?? [])
    .filter(({ status, approved }) => approved !== true && status !== "NEEDS_WORK")
    .map(({ user }) => user.name);

const CHECK_STATUS: Readonly<Record<string, PullRequestCheckStatus>> = {
  SUCCESSFUL: "success",
  FAILED: "failure",
  INPROGRESS: "pending",
  CANCELLED: "cancelled",
};

export const toCheck = (build: typeof BuildStatus.Type): ProviderCheck => ({
  name: build.name?.trim() || build.key,
  status: CHECK_STATUS[build.state] ?? "neutral",
  description: build.description || null,
  url: build.url && REPOSITORY_HTTPS.test(build.url) ? build.url : null,
  nativeId: build.key,
});

export const toCommit = (commit: typeof Commit.Type, baseUrl: string): PullRequestCommit => ({
  oid: commit.id,
  messageHeadline: commit.message?.split("\n", 1)[0] ?? "",
  committedDate: iso(commit.committerTimestamp ?? commit.authorTimestamp),
  authors: [
    commit.author.slug
      ? toActor(commit.author, baseUrl)
      : { login: commit.author.name || "unknown", name: commit.author.name, avatarUrl: null },
  ],
});

/** Bitbucket's emoticon shortcuts for the reactions T3 Code offers. */
export const REACTION_EMOTICON: Readonly<Record<PullRequestReactionContent, string>> = {
  "thumbs-up": "thumbsup",
  "thumbs-down": "thumbsdown",
  laugh: "laughing",
  hooray: "tada",
  confused: "confused",
  heart: "heart",
  rocket: "rocket",
  eyes: "eyes",
};
const REACTION_CONTENT = new Map(
  Object.entries(REACTION_EMOTICON).map(([content, shortcut]) => [
    shortcut,
    content as PullRequestReactionContent,
  ]),
);

function toReactions(comment: Comment, viewer: string | null): ReadonlyArray<PullRequestReaction> {
  return (comment.properties?.reactions ?? []).flatMap(({ emoticon, users }) => {
    const content = REACTION_CONTENT.get(emoticon.shortcut);
    if (content === undefined || users.length === 0) return [];
    const actors = users.map(({ name }) => name);
    return [
      {
        content,
        count: actors.length,
        actors: actors.filter((name) => name !== viewer),
        viewerHasReacted: viewer !== null && actors.includes(viewer),
      },
    ];
  });
}

/** A task is resolved by its own state; any other comment by its thread's. */
export const isTask = (comment: Pick<Comment, "severity">) => comment.severity === "BLOCKER";

const inThread = (comment: Comment): ReadonlyArray<Comment> => [
  comment,
  ...(comment.comments ?? []).flatMap(inThread),
];

export interface Conversation {
  readonly comments: ReadonlyArray<PullRequestComment>;
  readonly reviewThreads: ReadonlyArray<PullRequestReviewThread>;
  readonly overviewThreads: ReadonlyArray<PullRequestOverviewThread>;
}

const REVIEW_STATE: Readonly<Record<string, string>> = {
  APPROVED: "approved",
  REVIEWED: "changes_requested",
};

/**
 * Every comment in Bitbucket starts a thread that takes replies and can be resolved, and a task is
 * a comment that blocks the merge until it is, so all of them are threads here.
 */
export function toConversation(input: {
  readonly activities: ReadonlyArray<Activity>;
  readonly viewer: string | null;
  readonly baseUrl: string;
  readonly pullRequestUrl: string;
}): Conversation {
  const { viewer, baseUrl, pullRequestUrl } = input;
  const commentUrl = (id: number) => `${pullRequestUrl}/overview?commentId=${id}`;
  const comments: Array<PullRequestComment> = [];
  const reviewThreads: Array<PullRequestReviewThread> = [];
  const overviewThreads: Array<PullRequestOverviewThread> = [];
  // Newest first, and a comment appears once for each time it was edited or answered.
  const seen = new Set<number>();
  const withdrawn = new Set<string>();
  for (const activity of input.activities) {
    // A withdrawn verdict leaves with every older one, or the last of them would read as current.
    if (activity.action === "UNAPPROVED") withdrawn.add(activity.user.name);
    const reviewState = REVIEW_STATE[activity.action];
    if (reviewState !== undefined) {
      if (withdrawn.has(activity.user.name)) continue;
      comments.push({
        id: `activity-${activity.id}`,
        kind: "review",
        author: toActor(activity.user, baseUrl),
        body: "",
        createdAt: iso(activity.createdDate),
        url: null,
        path: null,
        reviewState,
      });
      continue;
    }
    const { comment } = activity;
    if (!comment || activity.commentAction === "DELETED" || seen.has(comment.id)) continue;
    seen.add(comment.id);
    const anchor = comment.anchor ?? activity.commentAnchor;
    const thread = {
      id: String(comment.id),
      side: anchor?.fileType === "FROM" ? ("left" as const) : ("right" as const),
      isResolved: isTask(comment) ? comment.state === "RESOLVED" : comment.threadResolved === true,
      isOutdated: anchor?.orphaned === true,
      comments: inThread(comment)
        .map((entry): PullRequestThreadComment => {
          const createdAt = iso(entry.createdDate);
          return {
            id: String(entry.id),
            author: toActor(entry.author, baseUrl),
            body: entry.text,
            createdAt,
            editedAt: entry.updatedDate > entry.createdDate ? iso(entry.updatedDate) : null,
            url: commentUrl(entry.id),
            reactions: toReactions(entry, viewer),
            canEdit: entry.permittedOperations?.editable === true,
          };
        })
        .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt)),
    };
    // The flat list is what a PR watch reads, and the UI prefers its copy over the thread's.
    // A finding is a review comment: an open general thread's root is one, its replies are not.
    for (const entry of thread.comments) {
      if (entry.body.trim().length === 0) continue;
      comments.push({
        ...entry,
        kind:
          anchor || (entry.id === thread.id && !thread.isResolved)
            ? "review-comment"
            : "issue-comment",
        path: anchor?.path ?? null,
        reviewState: null,
      });
    }
    if (anchor) {
      reviewThreads.push({
        ...thread,
        path: anchor.path,
        line: anchor.line && anchor.line > 0 ? anchor.line : null,
      });
    } else {
      overviewThreads.push({ ...thread, path: null, line: null });
    }
  }
  const oldestFirst = <A>(items: Array<A>, at: (item: A) => string) =>
    items.toSorted((left, right) => at(left).localeCompare(at(right)));
  const startedAt = (thread: { readonly comments: ReadonlyArray<PullRequestThreadComment> }) =>
    thread.comments[0]?.createdAt ?? "";
  return {
    comments: oldestFirst(comments, ({ createdAt }) => createdAt),
    reviewThreads: oldestFirst(reviewThreads, startedAt),
    overviewThreads: oldestFirst(overviewThreads, startedAt),
  };
}
