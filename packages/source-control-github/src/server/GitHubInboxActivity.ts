import { InboxError, type InboxEntry } from "@t3tools/contracts/inbox";
import * as Effect from "effect/Effect";
import type * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as Semaphore from "effect/Semaphore";
import * as GraphQLClient from "effect/graphql/GraphQLClient";
import * as GraphQLResolver from "effect/graphql/GraphQLResolver";

import * as GitHubGraphQlClient from "./gitHubGraphQlClient.ts";
import {
  InboxGraphQLGroup,
  type InboxActivity,
  type InboxPageInfo,
  type InboxThreadActivity,
  type PullRequestReviewComment,
} from "./inbox.graphql.ts";

export const activityBatchSize = 25;

export interface ActivityFields {
  author: string | null;
  authorAvatarUrl?: string;
  state?: NonNullable<InboxEntry["state"]>;
  reviewDecision?: NonNullable<InboxEntry["reviewDecision"]>;
  reviewRequestedTeams?: string[];
  headOid?: string;
  baseOid?: string;
  lastCommentAt?: string;
  lastCommitAt?: string;
  mentionedAt?: string;
  reviewRequestedAt?: string;
}

const reviewDecisions: Record<string, InboxEntry["reviewDecision"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changesRequested",
  REVIEW_REQUIRED: "reviewRequired",
};

function latest(current: string | undefined, candidate: string) {
  return current && Date.parse(current) >= Date.parse(candidate) ? current : candidate;
}

function recordMessage(
  fields: ActivityFields,
  viewer: string,
  message: PullRequestReviewComment,
  at = message.createdAt,
  description = false,
) {
  if (message.viewerDidAuthor) return;
  if (!description) fields.lastCommentAt = latest(fields.lastCommentAt, at);
  for (const match of message.bodyText.matchAll(/(?:^|[^\w@])@([a-z\d_-]+)(?![\w/-])/gi)) {
    if (match[1]?.toLowerCase() === viewer) {
      fields.mentionedAt = latest(fields.mentionedAt, at);
      break;
    }
  }
}

function previousPage(info: InboxPageInfo, seen: Set<string>) {
  if (!info.hasPreviousPage) return Effect.succeed(null);
  const cursor = info.startCursor;
  if (!cursor || seen.has(cursor)) return Effect.fail(new InboxError({ reason: "failed" }));
  seen.add(cursor);
  return Effect.succeed(cursor);
}

export const makeInboxActivity = Effect.gen(function* () {
  const client = yield* GraphQLClient.make(
    InboxGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
  ).pipe(Effect.provide(GitHubGraphQlClient.layer));
  // Aliases cap the size of a document. Serialize the documents too, so the
  // next batch observes the previous response's quota before it can be sent.
  const batches = Semaphore.makeUnsafe(1);
  const serialize = <A extends Request.Any>(resolver: RequestResolver.RequestResolver<A>) =>
    RequestResolver.around(
      resolver,
      () => batches.take(1),
      () => batches.release(1),
    );
  const activity = GraphQLResolver.aliased(client.InboxActivity, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(RequestResolver.batchN(activityBatchSize), serialize);
  const inline = GraphQLResolver.aliased(client.InboxThreadActivity, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(RequestResolver.batchN(100), serialize);
  const call = GitHubGraphQlClient.call({
    host: "github.com",
    operation: "inboxActivity",
    allowReserve: false,
  });

  const readThread = Effect.fn("GitHubInbox.readThread")(function* (
    fields: ActivityFields,
    viewer: string,
    id: string,
  ) {
    const seen = new Set<string>();
    let before: string | null = null;
    do {
      const result: InboxThreadActivity.Result = yield* GraphQLResolver.request(
        { id, before },
        inline,
      ).pipe(call);
      const node = result.node;
      if (!node || !("comments" in node)) return;
      for (const message of node.comments.nodes ?? []) {
        if (message) recordMessage(fields, viewer, message);
      }
      before = yield* previousPage(node.comments.pageInfo, seen);
    } while (before);
  });

  return Effect.fn("GitHubInbox.readActivity")(function* (item: InboxEntry, login: string) {
    const [owner, name] = item.repository.split("/");
    const viewer = login.toLowerCase();
    const fields: ActivityFields = { author: null };
    const seen = new Set<string>();
    let before: string | null = null;
    do {
      const result: InboxActivity.Result = yield* GraphQLResolver.request(
        { owner: owner!, name: name!, number: item.number, before },
        activity,
      ).pipe(call);
      const node = result.repository?.issueOrPullRequest;
      if (!node || !("author" in node)) break;
      if (before === null) {
        const actor = node.author;
        if (actor) {
          fields.author =
            actor.__typename === "Bot" && !actor.login.endsWith("[bot]")
              ? actor.login + "[bot]"
              : actor.login;
          if (actor.avatarUrl.startsWith("https://avatars.githubusercontent.com/"))
            fields.authorAvatarUrl = actor.avatarUrl;
        }
        if (node.__typename === "Issue") {
          fields.state = node.issueState === "OPEN" ? "open" : "closed";
        }
        if (node.__typename === "PullRequest") {
          fields.state =
            node.pullState === "MERGED"
              ? "merged"
              : node.pullState === "CLOSED"
                ? "closed"
                : node.isDraft
                  ? "draft"
                  : "open";
          const decision = reviewDecisions[node.reviewDecision ?? ""];
          if (decision) fields.reviewDecision = decision;
          const teams = (node.reviewRequests?.nodes ?? []).flatMap((request) => {
            const reviewer = request?.requestedReviewer;
            return reviewer?.__typename === "Team" ? [reviewer.combinedSlug] : [];
          });
          if (teams.length > 0) fields.reviewRequestedTeams = teams;
          fields.headOid = node.headRefOid;
          fields.baseOid = node.baseRefOid;
        }
        recordMessage(fields, viewer, node, node.createdAt, true);
      }
      const timeline = node.__typename === "Issue" ? node.issueActivity : node.pullActivity;
      const threads: string[] = [];
      for (const event of timeline.nodes ?? []) {
        switch (event?.__typename) {
          case "IssueComment":
            recordMessage(fields, viewer, event);
            break;
          case "PullRequestReview":
            if (event.submittedAt) recordMessage(fields, viewer, event, event.submittedAt);
            break;
          case "PullRequestReviewThread":
            threads.push(event.id);
            break;
          case "ReviewRequestedEvent":
            if (
              event.requestedReviewer?.__typename === "User" &&
              event.requestedReviewer.login.toLowerCase() === viewer
            ) {
              fields.reviewRequestedAt = latest(fields.reviewRequestedAt, event.createdAt);
            }
            break;
          case "PullRequestCommit": {
            const author = event.commit.author?.user?.login;
            if (author && author.toLowerCase() !== viewer)
              fields.lastCommitAt = latest(fields.lastCommitAt, event.commit.committedDate);
            break;
          }
        }
      }
      // A nested comments connection multiplies the cost of every timeline
      // slot, even when most events are commits. Batch only real thread IDs.
      yield* Effect.forEach(
        threads,
        (id) =>
          readThread(fields, viewer, id).pipe(
            Effect.catchTags({ GitHubApiNotFoundError: () => Effect.void }),
          ),
        {
          discard: true,
          concurrency: activityBatchSize,
        },
      );
      before = yield* previousPage(timeline.pageInfo, seen);
    } while (before);
    return fields;
  });
});
