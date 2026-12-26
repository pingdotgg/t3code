import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as UiSchema from "effect/ui/UiSchema";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PullRequestAction,
  PullRequestActivity,
  PullRequestDetail,
  PullRequestLabelCandidate,
  PullRequestLinkedThreadsResult,
  PullRequestMergeMethod,
  PullRequestReviewerCandidate,
  PullRequestReactionContent,
  PullRequestReviewCommentDraft,
  PullRequestReviewVerdict,
  PullRequestStack,
  PullRequestStackHead,
  PullRequestReviewThread,
  PullRequestThreadComment,
} from "@t3tools/contracts/pullRequest";
import { VcsListRefsResult } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Schema from "effect/Schema";

import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { actionFailure, actionSuccess, type ChangeRequestTerm } from "./presentation.ts";
import { PullRequestRefArgs, toPullRequestRef } from "./pullRequestRef.ts";
import {
  GetCachedPullRequestDetail,
  writePullRequestDetailSnapshot,
} from "./pullRequestDetailCache.ts";

/** A review thread's id on the forge; not a T3 `ThreadId`. */
export const ReviewThreadId = PullRequestReviewThread.fields.id;

const projectOf = ({ environmentId, projectId }: PullRequestRefArgs) => ({
  environmentId,
  projectId,
});

/** Drops surrounding blank lines but keeps leading spaces: four of them open an indented code block on the host. */
export function trimCommentBody(body: string): string {
  return body.replace(/^\s*\n/u, "").trimEnd();
}

export const PullRequestWrite = UiSchema.TaggedEnum({
  Action: {
    action: PullRequestAction,
    mergeMethod: Schema.NullOr(PullRequestMergeMethod),
    updateMethod: Schema.NullOr(Schema.Literals(["merge", "rebase"])),
    expectedHeadSha: Schema.NullOr(Schema.String),
    /** Set for a stack action: the layer the action targets is `number` in the reference. */
    stack: Schema.NullOr(
      Schema.Struct({
        number: Schema.Number,
        target: Schema.Number,
        /** The heads the action pins; null sends none, as cancelling auto-merge does. */
        heads: Schema.NullOr(Schema.Array(PullRequestStackHead)),
      }),
    ),
  },
  Comment: { body: Schema.String },
  /** apps/web's "Close with comment" and "Reopen with comment": the comment, then the action. */
  CommentThenAction: { body: Schema.String, action: Schema.Literals(["close", "reopen"]) },
  Review: {
    verdict: PullRequestReviewVerdict,
    body: Schema.String,
    expectedHeadSha: Schema.NullOr(Schema.String),
    comments: Schema.Array(PullRequestReviewCommentDraft),
  },
  Reaction: {
    subjectId: Schema.NullOr(Schema.String),
    content: PullRequestReactionContent,
    reacted: Schema.Boolean,
  },
  Update: { title: Schema.NullOr(Schema.String), body: Schema.NullOr(Schema.String) },
  UpdateComment: {
    commentId: Schema.String,
    kind: Schema.Literals(["issue-comment", "review-comment"]),
    body: Schema.String,
  },
  Reply: { threadId: ReviewThreadId, body: Schema.String },
  Resolve: { threadId: ReviewThreadId, resolved: Schema.Boolean },
  Labels: { labels: Schema.Array(Schema.String), applied: Schema.Boolean },
  Reviewers: {
    reviewers: Schema.Array(
      Schema.Struct({ id: Schema.String, kind: Schema.Literals(["user", "team"]) }),
    ),
    requested: Schema.Boolean,
  },
});
export type PullRequestWrite = typeof PullRequestWrite.Type;

/** What the panel shows: the detail queries' results, joined. */
export interface PullRequestLoaded {
  readonly detail: PullRequestDetail;
  readonly activity: PullRequestActivity | null;
  readonly activityError: string | null;
  readonly linkedThreads: PullRequestLinkedThreadsResult["threads"];
  /** The server's review-guide setting: apps/web shows the Guide tab and "Write guide" only with it. */
  readonly guidesEnabled: boolean;
  readonly stack: PullRequestStack | null;
  /** The stack read is re-checking with the host, so stack actions wait (apps/web's `stale`). */
  readonly stackStale: boolean;
  /** The stack read failed: membership is unknown, so a single merge waits for a retry. */
  readonly stackFailed: boolean;
  /** The base is not the checkout's default branch, so apps/web marks it stacked. */
  readonly stackedBase: boolean;
}

/** A refresh signal's read: the detail, and the activity unless that read failed. */
const PullRequestHostRead = Schema.Struct({
  detail: PullRequestDetail,
  activity: Schema.NullOr(PullRequestActivity),
});

export const PullRequestDataCases = {
  /** A refresh signal's read: stored unless the head moved under the reader. */
  CheckedPullRequestHead: { read: PullRequestHostRead, headChanged: Schema.Boolean },
  SucceededWritePullRequest: { write: PullRequestWrite },
  FailedWritePullRequest: { write: PullRequestWrite, message: Schema.String },
  SucceededLoadLabelCandidates: { candidates: Schema.Array(PullRequestLabelCandidate) },
  SucceededLoadReviewerCandidates: { candidates: Schema.Array(PullRequestReviewerCandidate) },
  FailedLoadCandidates: { message: Schema.String },
  SucceededLoadReplies: {
    threadId: ReviewThreadId,
    comments: Schema.Array(PullRequestThreadComment),
    nextCursor: Schema.NullOr(Schema.String),
  },
  FailedLoadReplies: { threadId: ReviewThreadId, message: Schema.String },
  SucceededCheckout: {
    branch: Schema.String,
    worktreePath: Schema.NullOr(Schema.String),
    onHead: Schema.Boolean,
  },
  FailedCheckout: { message: Schema.String },
};

export const PullRequestDataMessage = UiSchema.TaggedEnum(PullRequestDataCases);
export type PullRequestDataMessage = typeof PullRequestDataMessage.Type;

/** Everything the panel reads for one pull request, so a refresh or a write re-reads it all. */
export const PullRequestDetailTag = Query.Tag("pullRequests/detail");

/**
 * apps/web's detail read: what a row's panel paints from, so a reopened pull request or one the
 * pointer rested on shows without asking the host again.
 */
export class GetPullRequestDetail extends Query.Service<GetPullRequestDetail>()(
  "pullRequests/GetPullRequestDetail",
  {
    args: { reference: PullRequestRefArgs },
    success: PullRequestDetail,
    error: SourceControlApi.SourceControlError,
    staleTime: "1 minute",
    tags: [PullRequestDetailTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference }) =>
        api.pullRequestDetail(toPullRequestRef(reference)).pipe(
          // apps/web's cold-start snapshot, which the next open paints from.
          Effect.tap((detail) =>
            Effect.sync(() => writePullRequestDetailSnapshot(reference, detail)),
          ),
        );
    }),
  );
}

/**
 * apps/web's activity read: comments, review threads and commits, a larger payload than the
 * detail, read only by the tabs that show it.
 */
export class GetPullRequestActivity extends Query.Service<GetPullRequestActivity>()(
  "pullRequests/GetPullRequestActivity",
  {
    args: { reference: PullRequestRefArgs },
    success: PullRequestActivity,
    error: SourceControlApi.SourceControlError,
    staleTime: "1 minute",
    tags: [PullRequestDetailTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference }) => api.pullRequestActivity(toPullRequestRef(reference));
    }),
  );
}

/** The stack the pull request is a layer of; the panel shows none while it fails. */
export class GetPullRequestStack extends Query.Service<GetPullRequestStack>()(
  "pullRequests/GetPullRequestStack",
  {
    args: { reference: PullRequestRefArgs },
    success: Schema.NullOr(PullRequestStack),
    error: SourceControlApi.SourceControlError,
    staleTime: "1 minute",
    tags: [PullRequestDetailTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference }) => api.pullRequestStack(toPullRequestRef(reference));
    }),
  );
}

/** The checkout's default branch, which marks a base other than it as stacked. */
export class GetDefaultBranchRefs extends Query.Service<GetDefaultBranchRefs>()(
  "pullRequests/GetDefaultBranchRefs",
  {
    args: { environmentId: EnvironmentId, cwd: Schema.String },
    success: VcsListRefsResult,
    error: SourceControlApi.SourceControlError,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return (input) => api.defaultBranchRefs(input);
    }),
  );
}

/** The threads linked to the pull request; the panel lists none while it fails. */
export class GetPullRequestLinkedThreads extends Query.Service<GetPullRequestLinkedThreads>()(
  "pullRequests/GetPullRequestLinkedThreads",
  {
    args: { reference: PullRequestRefArgs },
    success: PullRequestLinkedThreadsResult.fields.threads,
    error: SourceControlApi.SourceControlError,
    staleTime: "0 millis",
    tags: [PullRequestDetailTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference }) =>
        api
          .pullRequestLinkedThreads(toPullRequestRef(reference))
          .pipe(Effect.map((result) => result.threads));
    }),
  );
}

/**
 * The server's review-guide setting, by project: it routes to the project's environment. The
 * panel treats a failed read as off.
 */
export class GetReviewGuidesEnabled extends Query.Service<GetReviewGuidesEnabled>()(
  "pullRequests/GetReviewGuidesEnabled",
  {
    args: { environmentId: EnvironmentId, projectId: ProjectId },
    success: Schema.Boolean,
    error: SourceControlApi.SourceControlError,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return (project) => api.reviewGuidesEnabled(project);
    }),
  );
}

/** The panel's reads, which its component provides. */
export const pullRequestDetailQueries = Layer.mergeAll(
  GetPullRequestDetail.layer,
  GetPullRequestActivity.layer,
  GetCachedPullRequestDetail.layer,
  GetPullRequestStack.layer,
  GetDefaultBranchRefs.layer,
  GetPullRequestLinkedThreads.layer,
  GetReviewGuidesEnabled.layer,
);

/**
 * Starts the panel's reads once the pointer or focus has rested on a row, as apps/web does: the
 * host's detail and the server's guide setting. The activity and the stack wait for the click.
 */
export class PrefetchPullRequest extends Command.Service<PrefetchPullRequest>()(
  "pullRequests/PrefetchPullRequest",
  {
    args: { reference: Schema.NullOr(PullRequestRefArgs) },
    success: Component.Noop,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<GetPullRequestDetail | GetReviewGuidesEnabled>();
      return ({ reference }) =>
        reference === null
          ? Effect.succeed(Component.noop)
          : Effect.sleep("150 millis").pipe(
              Effect.andThen(GetPullRequestDetail.prefetch({ reference })),
              Effect.andThen(GetReviewGuidesEnabled.prefetch(projectOf(reference))),
              Effect.provide(context),
              Effect.as(Component.noop),
            );
    }),
  ).pipe(Layer.provide(Layer.mergeAll(GetPullRequestDetail.layer, GetReviewGuidesEnabled.layer)));
}

/**
 * apps/web's tab intent: the pointer resting on a tab that shows the activity, or focus reaching
 * it, reads the activity ahead of the press. Null cancels a rest the pointer left.
 */
export class PrefetchPullRequestActivity extends Command.Service<PrefetchPullRequestActivity>()(
  "pullRequests/PrefetchPullRequestActivity",
  {
    args: { reference: Schema.NullOr(PullRequestRefArgs) },
    success: Component.Noop,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<GetPullRequestActivity>();
      return ({ reference }) =>
        reference === null
          ? Effect.succeed(Component.noop)
          : Effect.sleep("150 millis").pipe(
              Effect.andThen(GetPullRequestActivity.prefetch({ reference })),
              Effect.provide(context),
              Effect.as(Component.noop),
            );
    }),
  ).pipe(Layer.provide(GetPullRequestActivity.layer));
}

/**
 * Re-reads everything the panel shows. With `dropHostCache`, as Refresh does, the server drops
 * its cached copy first, so the answer is the host's current one.
 */
export class ReloadPullRequest extends Command.Service<ReloadPullRequest>()(
  "pullRequests/ReloadPullRequest",
  {
    args: { reference: PullRequestRefArgs, dropHostCache: Schema.Boolean },
    success: Component.Noop,
    mode: "switch",
    invalidates: () => [PullRequestDetailTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference, dropHostCache }) =>
        dropHostCache
          ? api
              .invalidatePullRequests({
                environmentId: reference.environmentId,
                reference: toPullRequestRef(reference),
              })
              // A host that can't drop its cache still gets the re-read.
              .pipe(Effect.ignore, Effect.as(Component.noop))
          : Effect.succeed(Component.noop);
    }),
  );
}

/**
 * A refresh signal's read. A background refresh never swaps the head under a reader mid-review:
 * the read is stored only when the head it shows is still the head, and otherwise offered.
 */
export class CheckPullRequestHead extends Command.Service<CheckPullRequestHead>()(
  "pullRequests/CheckPullRequestHead",
  {
    args: { reference: PullRequestRefArgs, shownHeadSha: Schema.NullOr(Schema.String) },
    success: Schema.Union([PullRequestDataMessage, Component.Noop]),
    mode: "switch",
    writes: (message, { reference }) =>
      !Component.isNoop(message) &&
      message._tag === "CheckedPullRequestHead" &&
      !message.headChanged
        ? [
            GetPullRequestDetail.set({ reference }, message.read.detail),
            ...(message.read.activity === null
              ? []
              : [GetPullRequestActivity.set({ reference }, message.read.activity)]),
          ]
        : [],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference, shownHeadSha }) =>
        Effect.all(
          [
            api.pullRequestDetail(toPullRequestRef(reference)),
            api
              .pullRequestActivity(toPullRequestRef(reference))
              .pipe(Effect.orElseSucceed(() => null)),
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.map(([detail, activity]) => ({ detail, activity })),
          Effect.map((read) => ({
            read,
            headChanged:
              shownHeadSha !== null &&
              read.detail.headSha !== undefined &&
              read.detail.headSha !== shownHeadSha,
          })),
          Effect.tap(({ headChanged }) =>
            headChanged
              ? Effect.void
              : Effect.all(
                  [
                    GetPullRequestStack.invalidate({ reference }),
                    GetPullRequestLinkedThreads.invalidate({ reference }),
                  ],
                  { discard: true },
                ),
          ),
          Effect.map(PullRequestDataMessage.CheckedPullRequestHead),
          // The next signal, Refresh or a write reads again; a failed background read shows nothing.
          Effect.orElseSucceed(() => Component.noop),
        );
    }),
  );
}

export function writeNotice(write: PullRequestWrite, term: ChangeRequestTerm, m: M): string {
  switch (write._tag) {
    case "Action":
      return write.stack === null
        ? m(actionSuccess(write.action, term))
        : write.action === "merge"
          ? m(msg("Stack merge request completed"))
          : write.action === "enable-auto-merge"
            ? m(msg("Stack auto-merge enabled"))
            : write.action === "disable-auto-merge"
              ? m(msg("Stack auto-merge cancelled"))
              : m(msg("Stack rebased"));
    case "Reaction":
      return write.reacted ? m(msg("Reaction added")) : m(msg("Reaction removed"));
    case "Comment":
      return m(msg("Comment posted"));
    case "CommentThenAction":
      return m(actionSuccess(write.action, term));
    case "Review":
      return write.verdict === "request-changes"
        ? m(msg("Changes requested"))
        : m(msg("Review submitted"));
    case "Update":
      return write.title !== null ? m(msg("Title saved")) : m(msg("Description saved"));
    case "UpdateComment":
      return m(msg("Comment saved"));
    case "Reply":
      return m(msg("Reply posted"));
    case "Resolve":
      return write.resolved ? m(msg("Conversation resolved")) : m(msg("Conversation reopened"));
    case "Labels":
      return m(msg("Labels updated"));
    case "Reviewers":
      return write.requested ? m(msg("Review requested")) : m(msg("Review request removed"));
  }
}

export function writeFailure(
  write: PullRequestWrite,
  detail: string,
  term: ChangeRequestTerm,
  m: M,
): string {
  const title = (() => {
    switch (write._tag) {
      case "Action":
        return write.stack === null
          ? m(actionFailure(write.action, term))
          : write.action === "merge"
            ? m(msg("Could not merge the stack"))
            : write.action === "enable-auto-merge"
              ? m(msg("Could not enable stack auto-merge"))
              : write.action === "disable-auto-merge"
                ? m(msg("Could not cancel stack auto-merge"))
                : m(msg("Could not rebase the stack"));
      case "Reaction":
        return m(msg("The reaction could not be saved"));
      case "Comment":
        return m(msg("Could not post the comment"));
      case "CommentThenAction":
        return m(actionFailure(write.action, term));
      case "Review":
        return m(msg("The review could not be submitted"));
      case "Update":
        return write.title !== null
          ? m(msg("The title could not be saved"))
          : m(msg("Could not save the description"));
      case "UpdateComment":
        return m(msg("Could not save the comment"));
      case "Reply":
        return m(msg("Reply could not be posted"));
      case "Resolve":
        return m(msg("The conversation could not be updated"));
      case "Labels":
        return m(msg("Could not change labels"));
      case "Reviewers":
        return m(msg("Could not change reviewers"));
    }
  })();
  return m(msg`${{ title }}. ${{ detail }}`);
}

export class WritePullRequest extends Command.Service<WritePullRequest>()(
  "pullRequests/WritePullRequest",
  {
    args: { reference: PullRequestRefArgs, write: PullRequestWrite },
    success: PullRequestDataMessage,
    mode: "queue",
    // Each write re-reads what the panel shows, so it shows the write.
    invalidates: () => [PullRequestDetailTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference, write }) => {
        const ref = toPullRequestRef(reference);
        const run = ((): Effect.Effect<void, SourceControlApi.SourceControlError> => {
          switch (write._tag) {
            case "Action":
              return api.runPullRequestAction({
                ...ref,
                ...(write.stack === null
                  ? {}
                  : {
                      number: write.stack.target,
                      stackNumber: write.stack.number,
                      ...(write.stack.heads === null
                        ? {}
                        : { expectedStackHeads: write.stack.heads }),
                    }),
                action: write.action,
                ...(write.mergeMethod === null ? {} : { mergeMethod: write.mergeMethod }),
                ...(write.updateMethod === null ? {} : { updateMethod: write.updateMethod }),
                ...(write.expectedHeadSha === null
                  ? {}
                  : { expectedHeadSha: write.expectedHeadSha }),
              });
            case "Comment":
              return api.commentOnPullRequest({ ...ref, body: write.body });
            case "CommentThenAction":
              // A comment that fails stops the action, as apps/web's comment form does.
              return api
                .commentOnPullRequest({ ...ref, body: write.body })
                .pipe(Effect.andThen(api.runPullRequestAction({ ...ref, action: write.action })));
            case "Review":
              return api.submitPullRequestReview({
                ...ref,
                verdict: write.verdict,
                body: write.body,
                comments: write.comments,
                ...(write.expectedHeadSha === null
                  ? {}
                  : { expectedHeadSha: write.expectedHeadSha }),
              });
            case "Reaction":
              return api.setPullRequestReaction({
                ...ref,
                ...(write.subjectId === null ? {} : { subjectId: write.subjectId }),
                content: write.content,
                reacted: write.reacted,
              });
            case "Update":
              return api.updatePullRequest({
                ...ref,
                ...(write.title === null ? {} : { title: write.title }),
                ...(write.body === null ? {} : { body: write.body }),
              });
            case "UpdateComment":
              return api.updatePullRequestComment({
                ...ref,
                commentId: write.commentId,
                kind: write.kind,
                body: write.body,
              });
            case "Reply":
              return api.replyToPullRequestThread({
                ...ref,
                threadId: write.threadId,
                body: write.body,
              });
            case "Resolve":
              return api.setPullRequestThreadResolution({
                ...ref,
                threadId: write.threadId,
                resolved: write.resolved,
              });
            case "Labels":
              return api.setPullRequestLabels({
                ...ref,
                labels: write.labels,
                applied: write.applied,
              });
            case "Reviewers":
              return api.requestPullRequestReviewers({
                ...ref,
                reviewers: write.reviewers,
                requested: write.requested,
              });
          }
        })();
        return run.pipe(
          Effect.match({
            onSuccess: () => PullRequestDataMessage.SucceededWritePullRequest({ write }),
            onFailure: (error) =>
              PullRequestDataMessage.FailedWritePullRequest({
                write,
                message: SourceControlApi.describeSourceControlError(error),
              }),
          }),
        );
      };
    }),
  );
}

export class LoadPullRequestCandidates extends Command.Service<LoadPullRequestCandidates>()(
  "pullRequests/LoadPullRequestCandidates",
  {
    args: {
      reference: PullRequestRefArgs,
      kind: Schema.Literals(["labels", "reviewers"]),
    },
    success: PullRequestDataMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference, kind }) => {
        const ref = toPullRequestRef(reference);
        return kind === "labels"
          ? api.pullRequestLabelCandidates(ref).pipe(
              Effect.match({
                onSuccess: (list) =>
                  PullRequestDataMessage.SucceededLoadLabelCandidates({
                    candidates: list.candidates,
                  }),
                onFailure: (error) =>
                  PullRequestDataMessage.FailedLoadCandidates({
                    message: SourceControlApi.describeSourceControlError(error),
                  }),
              }),
            )
          : api.pullRequestReviewerCandidates(ref).pipe(
              Effect.match({
                onSuccess: (list) =>
                  PullRequestDataMessage.SucceededLoadReviewerCandidates({
                    candidates: list.candidates,
                  }),
                onFailure: (error) =>
                  PullRequestDataMessage.FailedLoadCandidates({
                    message: SourceControlApi.describeSourceControlError(error),
                  }),
              }),
            );
      };
    }),
  );
}

export class LoadThreadReplies extends Command.Service<LoadThreadReplies>()(
  "pullRequests/LoadThreadReplies",
  {
    args: { reference: PullRequestRefArgs, threadId: ReviewThreadId, cursor: Schema.String },
    success: PullRequestDataMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference, threadId, cursor }) =>
        api.pullRequestThreadComments({ ...toPullRequestRef(reference), threadId, cursor }).pipe(
          Effect.match({
            onSuccess: (page) =>
              PullRequestDataMessage.SucceededLoadReplies({
                threadId,
                comments: page.comments,
                nextCursor: page.nextCursor,
              }),
            onFailure: (error) =>
              PullRequestDataMessage.FailedLoadReplies({
                threadId,
                message: SourceControlApi.describeSourceControlError(error),
              }),
          }),
        );
    }),
  );
}

export class CheckOutPullRequest extends Command.Service<CheckOutPullRequest>()(
  "pullRequests/CheckOutPullRequest",
  {
    args: {
      environmentId: EnvironmentId,
      cwd: Schema.String,
      url: Schema.String,
      mode: Schema.Literals(["worktree", "local"]),
    },
    success: PullRequestDataMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ environmentId, cwd, url, mode }) =>
        api.preparePullRequestCheckout({ environmentId, cwd, reference: url, mode }).pipe(
          Effect.match({
            onSuccess: (result) =>
              PullRequestDataMessage.SucceededCheckout({
                branch: result.branch,
                worktreePath: result.worktreePath,
                onHead: result.isOnPullRequestHead,
              }),
            onFailure: (error) =>
              PullRequestDataMessage.FailedCheckout({
                message: SourceControlApi.describeSourceControlError(error),
              }),
          }),
        );
    }),
  );
}
