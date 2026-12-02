import { Command, Component, Query, UiSchema } from "@effect/ui";
import {
  EnvironmentId,
  ProjectId,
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
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { msg, select } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Schema from "effect/Schema";

import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { ACTION_FAILURE, ACTION_SUCCESS } from "./presentation.ts";
import { PullRequestRefArgs, toPullRequestRef } from "./pullRequestRef.ts";

/** A review thread's id on the forge; not a T3 `ThreadId`. */
export const ReviewThreadId = PullRequestReviewThread.fields.id;

const projectOf = ({ environmentId, projectId }: PullRequestRefArgs) => ({
  environmentId,
  projectId,
});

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
        heads: Schema.Array(PullRequestStackHead),
      }),
    ),
  },
  Comment: { body: Schema.String },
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

export const PullRequestLoaded = Schema.Struct({
  detail: PullRequestDetail,
  activity: Schema.NullOr(PullRequestActivity),
  activityError: Schema.NullOr(Schema.String),
  linkedThreads: PullRequestLinkedThreadsResult.fields.threads,
  /** The server's review-guide setting: apps/web shows the Guide tab and "Write guide" only with it. */
  guidesEnabled: Schema.Boolean,
  stack: Schema.NullOr(PullRequestStack),
});
export type PullRequestLoaded = typeof PullRequestLoaded.Type;

export const PullRequestDataCases = {
  SucceededLoadPullRequest: { loaded: PullRequestLoaded, background: Schema.Boolean },
  FailedLoadPullRequest: { message: Schema.String },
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

const PullRequestHostRead = Schema.Struct({
  detail: PullRequestLoaded.fields.detail,
  activity: PullRequestLoaded.fields.activity,
  activityError: PullRequestLoaded.fields.activityError,
});

/**
 * apps/web's detail and activity reads: what a row's panel paints from, so a reopened pull
 * request or one the pointer rested on shows without asking the host again.
 */
export class GetPullRequest extends Query.Service<GetPullRequest>()("pullRequests/GetPullRequest", {
  args: { reference: PullRequestRefArgs },
  success: PullRequestHostRead,
  error: SourceControlApi.SourceControlError,
  staleTime: "1 minute",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference }) => {
        const ref = toPullRequestRef(reference);
        return Effect.all(
          [api.pullRequestDetail(ref), api.pullRequestActivity(ref).pipe(Effect.result)],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.map(([detail, activity]) => ({
            detail,
            activity: activity._tag === "Success" ? activity.success : null,
            activityError:
              activity._tag === "Failure"
                ? SourceControlApi.describeSourceControlError(activity.failure)
                : null,
          })),
        );
      };
    }),
  );
}

export class GetPullRequestStack extends Query.Service<GetPullRequestStack>()(
  "pullRequests/GetPullRequestStack",
  {
    args: { reference: PullRequestRefArgs },
    success: Schema.NullOr(PullRequestStack),
    error: Schema.Never,
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference }) =>
        api.pullRequestStack(toPullRequestRef(reference)).pipe(Effect.orElseSucceed(() => null));
    }),
  );
}

/** The server's review-guide setting, by project: it routes to the project's environment. */
class GetReviewGuidesEnabled extends Query.Service<GetReviewGuidesEnabled>()(
  "pullRequests/GetReviewGuidesEnabled",
  {
    args: { environmentId: EnvironmentId, projectId: ProjectId },
    success: Schema.Boolean,
    error: Schema.Never,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return (project) => api.reviewGuidesEnabled(project).pipe(Effect.orElseSucceed(() => false));
    }),
  );
}

/**
 * Starts the panel's reads once the pointer or focus has rested on a row, as apps/web does: the
 * host's detail and activity, and the server's guide setting. The stack waits for the click.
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
      const context = yield* Effect.context<GetPullRequest | GetReviewGuidesEnabled>();
      return ({ reference }) =>
        reference === null
          ? Effect.succeed(Component.noop)
          : Effect.sleep("150 millis").pipe(
              Effect.andThen(GetPullRequest.prefetch({ reference })),
              Effect.andThen(GetReviewGuidesEnabled.prefetch(projectOf(reference))),
              Effect.provide(context),
              Effect.as(Component.noop),
            );
    }),
  ).pipe(Layer.provide(Layer.mergeAll(GetPullRequest.layer, GetReviewGuidesEnabled.layer)));
}

export class LoadPullRequest extends Command.Service<LoadPullRequest>()(
  "pullRequests/LoadPullRequest",
  {
    args: {
      reference: PullRequestRefArgs,
      /** Also drops the server's cached copy, as Refresh does. */
      invalidate: Schema.Boolean,
      background: Schema.Boolean,
      /** Reads past the client cache: after a write or a refresh signal, its copy is behind. */
      fresh: Schema.Boolean,
    },
    success: PullRequestDataMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      const context = yield* Effect.context<
        GetPullRequest | GetPullRequestStack | GetReviewGuidesEnabled
      >();
      return ({ reference, invalidate, background, fresh }) => {
        const ref = toPullRequestRef(reference);
        const args = { reference };
        const load = Effect.all(
          [
            GetPullRequest.get(args),
            api.pullRequestLinkedThreads(ref).pipe(Effect.orElseSucceed(() => ({ threads: [] }))),
            GetPullRequestStack.get(args),
            GetReviewGuidesEnabled.get(projectOf(reference)),
          ],
          { concurrency: "unbounded" },
        );
        const dropCached = Effect.all(
          [GetPullRequest.invalidate(args), GetPullRequestStack.invalidate(args)],
          { discard: true },
        );
        return (
          invalidate
            ? api
                .invalidatePullRequests({ environmentId: reference.environmentId, reference: ref })
                .pipe(Effect.ignore, Effect.andThen(dropCached), Effect.andThen(load))
            : fresh || background
              ? dropCached.pipe(Effect.andThen(load))
              : load
        ).pipe(
          Effect.provide(context),
          Effect.match({
            onSuccess: ([read, linked, stack, guidesEnabled]) =>
              PullRequestDataMessage.SucceededLoadPullRequest({
                background,
                loaded: { ...read, stack, linkedThreads: linked.threads, guidesEnabled },
              }),
            onFailure: (error) =>
              PullRequestDataMessage.FailedLoadPullRequest({
                message: SourceControlApi.describeSourceControlError(error),
              }),
          }),
        );
      };
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(GetPullRequest.layer, GetPullRequestStack.layer, GetReviewGuidesEnabled.layer),
    ),
  );
}

export function writeNotice(write: PullRequestWrite, m: M): string {
  switch (write._tag) {
    case "Action":
      return write.stack === null
        ? m(ACTION_SUCCESS[write.action])
        : write.action === "merge"
          ? m(msg("Stack merge request completed"))
          : m(msg("Stack rebased"));
    case "Reaction":
      return write.reacted ? m(msg("Reaction added")) : m(msg("Reaction removed"));
    case "Comment":
      return m(msg("Comment posted"));
    case "Review":
      return write.verdict === "approve"
        ? m(
            msg`${select({ term: "pr" }, { mr: "Merge request", cr: "Change request", other: "Pull request" })} approved`,
          )
        : write.verdict === "request-changes"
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

export function writeFailure(write: PullRequestWrite, detail: string, m: M): string {
  const title = (() => {
    switch (write._tag) {
      case "Action":
        return write.stack === null
          ? m(ACTION_FAILURE[write.action])
          : write.action === "merge"
            ? m(msg("Could not merge the stack"))
            : m(msg("Could not rebase the stack"));
      case "Reaction":
        return m(msg("The reaction could not be saved"));
      case "Comment":
        return m(msg("Could not post the comment"));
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
                      expectedStackHeads: write.stack.heads,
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
