import { parseMarkdownWithMath } from "@t3tools/shared/markdownMath";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { sortChecks } from "@t3tools/source-control-core/server/pullRequestChecks";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  type PullRequestActor,
  type PullRequestCheck,
  type PullRequestChecksState,
  type PullRequestComment,
  type PullRequestReaction,
  type PullRequestReactionContent,
  type PullRequestReviewerCandidate,
  type PullRequestReviewThread,
  type PullRequestViewerPermissions,
} from "@t3tools/contracts";
import type {
  ProviderChangeRequest,
  ProviderChangeRequestActivity,
  ProviderChangeRequestStack,
  ProviderDiffSlice,
} from "@t3tools/source-control-core/server/PullRequestProvider";

export const Actor = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("local"),
    actorId: Schema.String,
    handle: TrimmedNonEmptyString,
    displayName: Schema.NullOr(Schema.String),
    avatarUrl: Schema.NullOr(Schema.String),
    bot: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("github"),
    actorId: Schema.String,
    login: TrimmedNonEmptyString,
    avatarUrl: Schema.NullOr(Schema.String),
    accountType: Schema.optional(Schema.NullOr(Schema.String)),
    linkedProfile: Schema.optional(
      Schema.NullOr(
        Schema.Struct({ handle: TrimmedNonEmptyString, actorId: Schema.optional(Schema.String) }),
      ),
    ),
  }),
  Schema.Struct({ kind: Schema.Literal("unavailable"), actorId: Schema.String }),
]);
type Actor = typeof Actor.Type;

const PullState = Schema.Literals(["open", "closed", "merged"]);

export const GitCafePull = Schema.Struct({
  id: TrimmedNonEmptyString,
  number: PositiveInt,
  title: TrimmedNonEmptyString,
  state: PullState,
  draft: Schema.Boolean,
  sourceBranch: Schema.String,
  targetBranch: Schema.String,
  headOid: Schema.NullOr(Schema.String),
  author: Actor,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  version: NonNegativeInt,
  reviewers: Schema.optional(Schema.Array(Schema.Struct({ actor: Actor }))),
  labels: Schema.optional(
    Schema.Array(
      Schema.Struct({ name: TrimmedNonEmptyString, color: Schema.NullOr(Schema.String) }),
    ),
  ),
});
export type GitCafePull = typeof GitCafePull.Type;

export const GitCafePulls = Schema.Struct({
  items: Schema.Array(GitCafePull),
  next: Schema.NullOr(Schema.String),
});

export const GitCafePullDetail = Schema.Struct({
  ...GitCafePull.fields,
  description: Schema.NullOr(Schema.String),
  closedAt: Schema.NullOr(IsoDateTime),
  mergedAt: Schema.NullOr(IsoDateTime),
  sourceRepo: Schema.NullOr(Schema.Struct({ owner: Schema.String, name: Schema.String })),
  observedBaseOid: Schema.optional(Schema.NullOr(Schema.String)),
  mergeRoute: Schema.optional(Schema.Literals(["native", "provider", "unsupported"])),
  lockedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  viewerActorId: Schema.optional(Schema.NullOr(Schema.String)),
  mergeResultOid: Schema.optional(Schema.NullOr(Schema.String)),
  // Set once GitHub has merged a pull request GitCafe routed there, which can be before the
  // sync brings the merged state back.
  providerMerge: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        mergedAt: IsoDateTime,
        mergeCommitOid: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  capabilities: Schema.Struct({
    comment: Schema.Boolean,
    review: Schema.Boolean,
    merge: Schema.Boolean,
    edit: Schema.Boolean,
    moderate: Schema.Boolean,
  }),
});
export type GitCafePullDetail = typeof GitCafePullDetail.Type;

const CommentCapabilities = Schema.Struct({
  edit: Schema.Boolean,
  hide: Schema.Boolean,
  unhide: Schema.Boolean,
  delete: Schema.Boolean,
  resolve: Schema.Boolean,
  unresolve: Schema.Boolean,
});

const GitCafeComment = Schema.Struct({
  id: TrimmedNonEmptyString,
  threadId: TrimmedNonEmptyString,
  version: Schema.optional(NonNegativeInt),
  author: Actor,
  body: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  path: Schema.NullOr(Schema.String),
  // Only positive lines anchor review threads; the API allows any integer.
  line: Schema.NullOr(Schema.Int),
  side: Schema.NullOr(Schema.Literals(["left", "right"])),
  commitOid: Schema.NullOr(Schema.String),
  resolvedAt: Schema.NullOr(IsoDateTime),
  capabilities: Schema.optional(CommentCapabilities),
});
type GitCafeComment = typeof GitCafeComment.Type;

export const GitCafeComments = Schema.Struct({
  items: Schema.Array(GitCafeComment),
  next: Schema.NullOr(Schema.String),
});

export const GitCafeReviews = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      author: Actor,
      body: Schema.NullOr(Schema.String),
      verdict: Schema.Literals(["approve", "request_changes", "comment"]),
      dismissedAt: Schema.NullOr(IsoDateTime),
      createdAt: IsoDateTime,
    }),
  ),
  next: Schema.NullOr(Schema.String),
});

export const GitCafeCommits = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ oid: TrimmedNonEmptyString, summary: Schema.String, time: Schema.Finite }),
  ),
  truncated: Schema.Boolean,
  next: Schema.NullOr(Schema.String),
  headOid: Schema.String,
});

export const GitCafeLabels = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      name: TrimmedNonEmptyString,
      color: Schema.NullOr(Schema.String),
      description: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  next: Schema.NullOr(Schema.String),
});

/** A pull request's reviewers and its reviewer candidates, each actor under its id. */
export const GitCafeActorEntries = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: TrimmedNonEmptyString, actor: Actor })),
  next: Schema.NullOr(Schema.String),
});

export const GitCafeReactions = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      subject: Schema.Struct({
        kind: Schema.Literals(["issue", "issue_comment", "pull_request", "pull_request_comment"]),
        id: TrimmedNonEmptyString,
      }),
      emoji: Schema.Union([
        Schema.Struct({ kind: Schema.Literal("unicode"), value: TrimmedNonEmptyString }),
        Schema.Struct({ kind: Schema.Literal("custom"), id: TrimmedNonEmptyString }),
      ]),
      count: PositiveInt,
      viewerReactionId: Schema.NullOr(Schema.String),
      reactors: Schema.Array(Actor),
    }),
  ),
  next: Schema.NullOr(Schema.String),
});

const GitCafeStack = Schema.Struct({
  id: TrimmedNonEmptyString,
  number: PositiveInt,
  revision: PositiveInt,
  landingBase: Schema.String,
  members: Schema.Array(
    Schema.Struct({
      pullRequestNumber: PositiveInt,
      title: Schema.String,
      state: PullState,
      draft: Schema.Boolean,
      sourceBranch: Schema.String,
      headOid: Schema.optional(Schema.String),
      position: PositiveInt,
    }),
  ),
});
export type GitCafeStack = typeof GitCafeStack.Type;

export const GitCafeStackEnvelope = Schema.Struct({ stack: Schema.NullOr(GitCafeStack) });

const GitCafeDiffFile = Schema.Struct({
  path: Schema.NonEmptyString,
  oldPath: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(
    Schema.Literals([
      "added",
      "deleted",
      "modified",
      "typeChanged",
      "conflicted",
      "renamed",
      "copied",
    ]),
  ),
  additions: Schema.optional(NonNegativeInt),
  deletions: Schema.optional(NonNegativeInt),
  binary: Schema.optional(Schema.Boolean),
  tooLarge: Schema.optional(Schema.Boolean),
  hunksOmitted: Schema.optional(Schema.Boolean),
  isSubmodule: Schema.optional(Schema.Boolean),
  oldOid: Schema.optional(Schema.String),
  newOid: Schema.optional(Schema.String),
  // `/changes` and `/compare` omit hunks; batched reads fill them.
  hunks: Schema.optional(
    Schema.Array(
      Schema.Struct({
        oldStart: NonNegativeInt,
        oldLines: NonNegativeInt,
        newStart: NonNegativeInt,
        newLines: NonNegativeInt,
        lines: Schema.Array(Schema.Struct({ origin: Schema.String, content: Schema.String })),
      }),
    ),
  ),
});
export type GitCafeDiffFile = typeof GitCafeDiffFile.Type;
export const GitCafeDiffFiles = Schema.Array(GitCafeDiffFile);

export const GitCafeDiff = Schema.Struct({
  items: GitCafeDiffFiles,
  truncated: Schema.optional(Schema.Boolean),
});

export const GitCafeChecks = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: Schema.optional(Schema.NullOr(Schema.String)),
      provider: Schema.optional(Schema.NullOr(Schema.String)),
      githubApp: Schema.optional(Schema.NullOr(Schema.String)),
      name: TrimmedNonEmptyString,
      status: Schema.Literals(["queued", "in_progress", "completed"]),
      conclusion: Schema.NullOr(Schema.String),
      summary: Schema.NullOr(Schema.String),
      detailsUrl: Schema.NullOr(Schema.String),
    }),
  ),
  next: Schema.NullOr(Schema.String),
});

/** A user search answer and a collaborator page carry the same fields a picker shows. */
export const GitCafePeople = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      handle: TrimmedNonEmptyString,
      displayName: Schema.optional(Schema.NullOr(Schema.String)),
      avatarUrl: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  next: Schema.NullOr(Schema.String),
});

export function toPeople(
  people: typeof GitCafePeople.Type,
  host: string,
): ReadonlyArray<PullRequestActor> {
  return people.items.map((person) => ({
    login: person.handle,
    name: person.displayName ?? null,
    avatarUrl: person.avatarUrl == null ? null : new URL(person.avatarUrl, `https://${host}`).href,
  }));
}

const ATTACHMENT_PATH = "/api/attachments/";
const HTML_ATTACHMENT_SRC = /\bsrc\s*=\s*["']?(?=\/api\/attachments\/)/giu;

/**
 * GitCafe links uploads by path from its own origin. Clients render a body away from that
 * origin, so the attachments are made absolute here, where they become credentialed media.
 * Only destinations the markdown parser finds change; the same text in prose or code stays.
 */
export function toBody(text: string | null, host: string): string {
  const body = text ?? "";
  if (!body.includes(ATTACHMENT_PATH)) return body;
  const insertAt: Array<number> = [];
  const tree = parseMarkdownWithMath(body);
  const visit = (node: typeof tree | (typeof tree.children)[number]): void => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      const source = body.slice(start, end);
      if (node.type === "html") {
        for (const match of source.matchAll(HTML_ATTACHMENT_SRC)) {
          insertAt.push(start + match.index + match[0].length);
        }
      } else if (
        (node.type === "image" || node.type === "link" || node.type === "definition") &&
        node.url.startsWith(ATTACHMENT_PATH)
      ) {
        // The destination follows the label, which may repeat the same text.
        const labelEnd =
          node.type === "link"
            ? (node.children.at(-1)?.position?.end.offset ?? start) - start
            : source.indexOf("]");
        const at = source.indexOf(node.url, Math.max(labelEnd, 0));
        if (at !== -1) insertAt.push(start + at);
      }
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(tree);
  let result = body;
  for (const offset of insertAt.toSorted((a, b) => b - a)) {
    result = `${result.slice(0, offset)}https://${host}${result.slice(offset)}`;
  }
  return result;
}

interface RepositoryOnHost {
  readonly repository: string;
  readonly host: string;
}

export function toActor(actor: Actor, host: string): PullRequestActor | null {
  if (actor.kind === "unavailable") return null;
  return {
    login: actor.kind === "local" ? actor.handle : actor.login,
    name: actor.kind === "local" ? actor.displayName : null,
    // A mirrored GitHub account says it is a bot by its account type, not its login.
    ...((actor.kind === "local" && actor.bot === true) ||
    (actor.kind === "github" && actor.accountType === "bot")
      ? { isBot: true }
      : {}),
    // GitCafe serves its own avatars by path, so a relative one is read against the host.
    avatarUrl: actor.avatarUrl === null ? null : new URL(actor.avatarUrl, `https://${host}`).href,
  };
}

export function toReviewers(
  pull: Pick<GitCafePull, "reviewers">,
  host: string,
): ReadonlyArray<PullRequestActor> {
  return (pull.reviewers ?? []).flatMap(({ actor }) => {
    const reviewer = toActor(actor, host);
    return reviewer === null ? [] : [reviewer];
  });
}

export function toReviewerCandidates(
  candidates: typeof GitCafeActorEntries.Type,
  input: {
    readonly requested: ReadonlySet<string>;
    readonly authorActorId: string;
    readonly host: string;
  },
): ReadonlyArray<PullRequestReviewerCandidate> {
  return candidates.items.flatMap(({ id, actor }) => {
    const reviewer = id === input.authorActorId ? null : toActor(actor, input.host);
    return reviewer === null
      ? []
      : [{ ...reviewer, id, kind: "user" as const, isRequested: input.requested.has(id) }];
  });
}

function reviewerLogins(actor: Actor, host: string): ReadonlyArray<string> {
  const reviewer = toActor(actor, host);
  if (reviewer === null) return [];
  return actor.kind === "github" && actor.linkedProfile
    ? [reviewer.login, actor.linkedProfile.handle]
    : [reviewer.login];
}

export function toChangeRequest(
  pull: GitCafePull,
  target: RepositoryOnHost,
): ProviderChangeRequest {
  return {
    number: pull.number,
    title: pull.title,
    url: `https://${target.host}/${target.repository}/pulls/${pull.number}`,
    author: toActor(pull.author, target.host),
    headBranch: pull.sourceBranch,
    baseBranch: pull.targetBranch,
    state: pull.state,
    isDraft: pull.draft,
    mergeability: "unknown",
    additions: 0,
    deletions: 0,
    createdAt: pull.createdAt,
    updatedAt: pull.updatedAt,
    reviewRequestLogins: (pull.reviewers ?? []).flatMap(({ actor }) =>
      reviewerLogins(actor, target.host),
    ),
    labels: (pull.labels ?? []).map(({ name, color }) => ({ name, color })),
  };
}

function isViewerAuthor(detail: GitCafePullDetail): boolean {
  const viewer = detail.viewerActorId;
  if (viewer == null) return false;
  const { author } = detail;
  return (
    author.actorId === viewer ||
    (author.kind === "github" && author.linkedProfile?.actorId === viewer)
  );
}

export function toViewerPermissions(detail: GitCafePullDetail): PullRequestViewerPermissions {
  const { comment, edit, review, merge, moderate } = detail.capabilities;
  const open = comment && (detail.lockedAt == null || moderate);
  return {
    actions: [
      ...(edit && detail.state === "open"
        ? ([detail.draft ? "ready" : "draft", "close"] as const)
        : edit && detail.state === "closed"
          ? (["reopen"] as const)
          : []),
      ...(merge && detail.state === "open" && !detail.draft ? (["merge"] as const) : []),
    ],
    stackRebase: merge,
    comment: open,
    resolve: open,
    // GitCafe refuses an author's approval and request for changes, as GitHub does.
    verdicts: !review
      ? []
      : isViewerAuthor(detail)
        ? ["comment"]
        : ["approve", "request-changes", "comment"],
    requestReviewers: edit && detail.state === "open",
    labels: edit && detail.state === "open",
    editChangeRequest: edit,
    // GitCafe's only branch update moves a whole stack.
    updateMethods: [],
  };
}

const REACTIONS: Readonly<Record<string, PullRequestReactionContent>> = {
  "👍": "thumbs-up",
  "👎": "thumbs-down",
  "😄": "laugh",
  "🎉": "hooray",
  "😕": "confused",
  "❤": "heart",
  "🚀": "rocket",
  "👀": "eyes",
};

export const REACTION_EMOJI: Readonly<Record<PullRequestReactionContent, string>> = {
  "thumbs-up": "👍",
  "thumbs-down": "👎",
  laugh: "😄",
  hooray: "🎉",
  confused: "😕",
  heart: "❤️",
  rocket: "🚀",
  eyes: "👀",
};

export function reactionContent(emoji: string): PullRequestReactionContent | undefined {
  return REACTIONS[emoji.replaceAll("\uFE0F", "")];
}

function toReactions(data: typeof GitCafeReactions.Type, host: string) {
  const reactions: Array<PullRequestReaction> = [];
  const byComment = new Map<string, Array<PullRequestReaction>>();
  for (const item of data.items) {
    const content = item.emoji.kind === "unicode" ? reactionContent(item.emoji.value) : undefined;
    if (content === undefined) continue;
    const reaction: PullRequestReaction = {
      content,
      count: item.count,
      actors: item.reactors.flatMap((actor) => {
        const reactor = toActor(actor, host);
        return reactor === null ? [] : [reactor.login];
      }),
      viewerHasReacted: item.viewerReactionId !== null,
    };
    if (item.subject.kind === "pull_request") reactions.push(reaction);
    else if (item.subject.kind === "pull_request_comment")
      byComment.set(item.subject.id, [...(byComment.get(item.subject.id) ?? []), reaction]);
  }
  return { reactions, byComment };
}

const REVIEW_STATES = {
  approve: "approved",
  request_changes: "changes_requested",
  comment: "commented",
} as const;

export function toActivity(input: {
  readonly comments: typeof GitCafeComments.Type;
  readonly reviews: typeof GitCafeReviews.Type;
  readonly commits: typeof GitCafeCommits.Type;
  readonly reactions?: typeof GitCafeReactions.Type;
  readonly headOid?: string;
  readonly host: string;
}): ProviderChangeRequestActivity {
  const { host } = input;
  const reactions = input.reactions === undefined ? undefined : toReactions(input.reactions, host);
  const remark = (comment: GitCafeComment) => ({
    id: comment.id,
    author: toActor(comment.author, host),
    body: toBody(comment.body, host),
    createdAt: comment.createdAt,
    url: null,
    ...(comment.capabilities === undefined ? {} : { canEdit: comment.capabilities.edit }),
    ...(reactions === undefined ? {} : { reactions: reactions.byComment.get(comment.id) ?? [] }),
  });
  const ordered = input.comments.items.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  const groups = new Map<string, Array<GitCafeComment>>();
  for (const comment of ordered) {
    if (!comment.path || comment.line === null || comment.line < 1 || comment.side === null)
      continue;
    groups.set(comment.threadId, [...(groups.get(comment.threadId) ?? []), comment]);
  }
  const reviewThreads = [...groups.values()].map((group): PullRequestReviewThread => {
    const first = group[0]!;
    const latest = group.at(-1)!;
    const root = group.find((comment) => comment.id === comment.threadId);
    return {
      id: first.threadId,
      path: first.path!,
      line: first.line,
      side: first.side!,
      isResolved: root?.resolvedAt != null,
      isOutdated:
        input.headOid !== undefined &&
        latest.commitOid !== null &&
        latest.commitOid !== input.headOid,
      comments: group.map(remark),
      ...(root?.capabilities === undefined
        ? {}
        : {
            canResolve:
              root.resolvedAt === null ? root.capabilities.resolve : root.capabilities.unresolve,
          }),
    };
  });
  const comments: Array<PullRequestComment> = [
    ...ordered.map((comment) => ({
      ...remark(comment),
      kind: comment.path === null ? ("issue-comment" as const) : ("review-comment" as const),
      path: comment.path,
      reviewState: null,
    })),
    ...input.reviews.items.map((review) => ({
      id: review.id,
      kind: "review" as const,
      author: toActor(review.author, host),
      body: toBody(review.body, host),
      createdAt: review.createdAt,
      url: null,
      path: null,
      reviewState: review.dismissedAt !== null ? "dismissed" : REVIEW_STATES[review.verdict],
    })),
  ];
  return {
    comments: comments.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt)),
    commentCount: input.comments.items.length + input.reviews.items.length,
    commentsTruncated: input.comments.next !== null || input.reviews.next !== null,
    reviewThreads,
    commits: input.commits.items.map((commit) => ({
      oid: commit.oid,
      messageHeadline: commit.summary,
      committedDate: DateTime.formatIso(DateTime.makeUnsafe(commit.time * 1_000)),
    })),
    ...(reactions === undefined ? {} : { reactions: reactions.reactions }),
  };
}

export function toStack(stack: GitCafeStack, target: RepositoryOnHost): ProviderChangeRequestStack {
  return {
    id: stack.id,
    number: stack.number,
    url: `https://${target.host}/${target.repository}/stacks/${stack.number}`,
    base: stack.landingBase,
    layers: stack.members
      .toSorted((a, b) => a.position - b.position)
      .map((member) => ({
        number: member.pullRequestNumber,
        title: member.title,
        headBranch: member.sourceBranch,
        state: member.state,
        isDraft: member.draft,
        ...(member.headOid === undefined ? {} : { headSha: member.headOid }),
      })),
  };
}

function isEOFMarker(origin: string | undefined) {
  return origin === "=" || origin === ">" || origin === "<";
}

// Diff parsers trim header lines, so a name ending in whitespace is only kept when quoted.
const quotePatchPath = (path: string) => {
  const quoted = quoteGitPatchPath(path);
  return quoted.startsWith('"') || !/\s$/u.test(path) ? quoted : `"${quoted}"`;
};

export function toDiff(diff: typeof GitCafeDiff.Type): ProviderDiffSlice {
  const chunks: Array<string> = [];
  const omittedFileStats: Array<{ path: string; additions: number; deletions: number }> = [];
  for (const file of diff.items) {
    const oldPath = file.oldPath ?? file.path;
    const a = quotePatchPath(`a/${oldPath}`);
    const b = quotePatchPath(`b/${file.path}`);
    const before = file.status === "added" ? "/dev/null" : a;
    const after = file.status === "deleted" ? "/dev/null" : b;
    const mode = file.isSubmodule ? "160000" : "100644";
    const lines = [`diff --git ${a} ${b}`];
    if (file.status === "added") lines.push(`new file mode ${mode}`);
    if (file.status === "deleted") lines.push(`deleted file mode ${mode}`);
    if (file.status === "renamed" || file.status === "copied") {
      const action = file.status === "renamed" ? "rename" : "copy";
      const hasChanges =
        (file.hunks?.length ?? 0) > 0 ||
        (file.additions ?? 0) > 0 ||
        (file.deletions ?? 0) > 0 ||
        file.binary ||
        file.tooLarge ||
        file.hunksOmitted;
      // GitCafe has no similarity score; Pierre needs this header to retain rename metadata.
      lines.push(
        `similarity index ${hasChanges ? 0 : 100}%`,
        `${action} from ${quotePatchPath(oldPath)}`,
        `${action} to ${quotePatchPath(file.path)}`,
      );
    }
    if (file.binary) {
      lines.push(`Binary files ${before} and ${after} differ`);
    } else if (file.tooLarge || file.hunksOmitted) {
      omittedFileStats.push({
        path: file.path,
        additions: file.additions ?? 0,
        deletions: file.deletions ?? 0,
      });
    } else if (file.isSubmodule) {
      const hasOld = file.status !== "added" && file.oldOid !== undefined;
      const hasNew = file.status !== "deleted" && file.newOid !== undefined;
      lines.push(`--- ${before}`, `+++ ${after}`);
      lines.push(`@@ -${hasOld ? "1" : "0,0"} +${hasNew ? "1" : "0,0"} @@`);
      if (hasOld) lines.push(`-Subproject commit ${file.oldOid}`);
      if (hasNew) lines.push(`+Subproject commit ${file.newOid}`);
    } else {
      const hunks = file.hunks ?? [];
      if (hunks.length > 0) lines.push(`--- ${before}`, `+++ ${after}`);
      for (const hunk of hunks) {
        lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
        for (const [index, line] of hunk.lines.entries()) {
          if (isEOFMarker(line.origin)) {
            lines.push("\\ No newline at end of file");
          } else {
            lines.push(`${line.origin}${line.content.replace(/\n$/u, "")}`);
            if (
              ["+", "-", " "].includes(line.origin) &&
              !line.content.endsWith("\n") &&
              !isEOFMarker(hunk.lines[index + 1]?.origin)
            ) {
              lines.push("\\ No newline at end of file");
            }
          }
        }
      }
    }
    chunks.push(lines.join("\n"));
  }
  return {
    patch: chunks.length === 0 ? "" : `${chunks.join("\n")}\n`,
    truncated: diff.truncated === true || omittedFileStats.length > 0,
    nextCursor: null,
    ...(omittedFileStats.length === 0 ? {} : { omittedFileStats }),
  };
}

function checkStatus(check: (typeof GitCafeChecks.Type.items)[number]): PullRequestCheck["status"] {
  if (check.status !== "completed") return "pending";
  switch (check.conclusion) {
    case "success":
      return "success";
    case "neutral":
      return "neutral";
    case "skipped":
      return "skipped";
    case "cancelled":
      return "cancelled";
    case "action_required":
      return "action-required";
    default:
      return "failure";
  }
}

type GitCafeCheck = (typeof GitCafeChecks.Type.items)[number];

/** A check run's id, which grows with each run. Commit statuses (`status:…`) carry no such order. */
function runOrder(check: GitCafeCheck): bigint | null {
  return check.id != null && /^\d+$/u.test(check.id) ? BigInt(check.id) : null;
}

/**
 * GitCafe lists every run of a commit's checks, so a re-run arrives beside the run it replaced.
 * The newest run is the check's state; an older failure is history, not a failing check. Runs whose
 * order cannot be told apart are all kept, so no failure is hidden. Two reporters may share a check
 * name, so a run only replaces runs from the same provider and GitHub app.
 */
export function toChecks(checks: typeof GitCafeChecks.Type): ReadonlyArray<PullRequestCheck> {
  const kept: Array<GitCafeCheck> = [];
  const newestByKey = new Map<string, { index: number; order: bigint }>();
  for (const check of checks.items) {
    const order = runOrder(check);
    if (order === null) {
      kept.push(check);
      continue;
    }
    const key = JSON.stringify([check.provider ?? null, check.githubApp ?? null, check.name]);
    const newest = newestByKey.get(key);
    if (newest === undefined) {
      newestByKey.set(key, { index: kept.length, order });
      kept.push(check);
    } else if (order > newest.order) {
      kept[newest.index] = check;
      newest.order = order;
    }
  }
  return sortChecks(
    kept.map((check) => ({
      name: check.name,
      status: checkStatus(check),
      description: check.summary,
      url: check.detailsUrl,
    })),
  );
}

export function checksStateOf(
  checks: ReadonlyArray<PullRequestCheck>,
): PullRequestChecksState | null {
  const statuses = new Set(checks.map((check) => check.status));
  if (statuses.has("failure") || statuses.has("cancelled")) return "failing";
  if (statuses.has("pending") || statuses.has("action-required")) return "pending";
  return statuses.has("success") ? "passing" : null;
}
