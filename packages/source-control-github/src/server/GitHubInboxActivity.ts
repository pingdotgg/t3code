import { InboxError, type InboxEntry } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as RequestResolver from "effect/RequestResolver";
import { GraphQLClient, GraphQLResolver } from "effect/graphql";

import * as GitHubGraphQlClient from "./gitHubGraphQlClient.ts";
import {
  InboxGraphQLGroup,
  type InboxActivity,
  type InboxPageInfo,
  type NodesPullRequestReviewThread,
  type PullRequestReviewComment,
} from "./inbox.graphql.ts";

export interface ActivityFields {
  author: string | null;
  authorAvatarUrl?: string;
  headOid?: string;
  baseOid?: string;
  lastCommentAt?: string;
  lastCommitAt?: string;
  mentionedAt?: string;
  reviewRequestedAt?: string;
}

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
  const activity = GraphQLResolver.aliased(client.InboxActivity, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(RequestResolver.batchN(25));
  const inline = GraphQLResolver.aliased(client.InboxThreadActivity, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(RequestResolver.batchN(25));
  const call = GitHubGraphQlClient.call({
    host: "github.com",
    operation: "inboxActivity",
    allowReserve: false,
  });

  const readThread = Effect.fn("GitHubInbox.readThread")(function* (
    fields: ActivityFields,
    viewer: string,
    thread: NodesPullRequestReviewThread,
  ) {
    const seen = new Set<string>();
    let page = thread.comments;
    while (true) {
      for (const message of page.nodes ?? []) {
        if (message) recordMessage(fields, viewer, message);
      }
      const before = yield* previousPage(page.pageInfo, seen);
      if (!before) return;
      const { node } = yield* GraphQLResolver.request({ id: thread.id, before }, inline).pipe(call);
      if (!node || !("comments" in node)) return;
      page = node.comments;
    }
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
        if (node.__typename === "PullRequest") {
          fields.headOid = node.headRefOid;
          fields.baseOid = node.baseRefOid;
        }
        recordMessage(fields, viewer, node, node.createdAt, true);
      }
      const timeline = node.__typename === "Issue" ? node.issueActivity : node.pullActivity;
      const threads: NodesPullRequestReviewThread[] = [];
      for (const event of timeline.nodes ?? []) {
        switch (event?.__typename) {
          case "IssueComment":
            recordMessage(fields, viewer, event);
            break;
          case "PullRequestReview":
            if (event.submittedAt) recordMessage(fields, viewer, event, event.submittedAt);
            break;
          case "PullRequestReviewThread":
            threads.push(event);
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
      yield* Effect.forEach(threads, (thread) => readThread(fields, viewer, thread), {
        discard: true,
        concurrency: "unbounded",
      });
      before = yield* previousPage(timeline.pageInfo, seen);
    } while (before);
    return fields;
  });
});
