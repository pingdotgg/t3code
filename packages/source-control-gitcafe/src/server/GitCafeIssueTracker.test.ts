import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitCafeApi from "./GitCafeApi.ts";
import * as GitCafeIssueTracker from "./GitCafeIssueTracker.ts";

const target = { cwd: "/repo", host: "git.cafe", scope: "owner/repo" };
const ISSUE = "/repos/owner/repo/issues/7";
const COMMENTS = `${ISSUE}/comments/?limit=100`;
const timestamp = "2026-09-12T12:00:00Z";
const actor = {
  kind: "local",
  actorId: "act_one",
  handle: "alice",
  displayName: null,
  avatarUrl: null,
};
const REFUSED = Symbol("refused");

const issue = (number: number, labels: ReadonlyArray<string> = []) => ({
  number,
  title: `Issue ${number}`,
  description: "Body",
  stateType: "started",
  author: actor,
  createdAt: timestamp,
  updatedAt: timestamp,
  closedAt: null,
  labels: labels.map((name) => ({ name, color: null })),
  assignees: [],
});
const comments = (ids: ReadonlyArray<string>, next: string | null) => ({
  items: ids.map((id) => ({ id, author: actor, body: id, createdAt: timestamp })),
  next,
});

/** Answers each request by its path and query; an unknown one is GitCafe's 404. */
function fakeGitCafe(routes: Record<string, unknown>) {
  const sent: Array<string> = [];
  const layer = Layer.succeed(
    GitCafeApi.GitCafeApi,
    GitCafeApi.GitCafeApi.of({
      request: ({ host, operation, path }) => {
        sent.push(path);
        const route = routes[path];
        if (route === undefined || route === REFUSED) {
          const status = route === undefined ? 404 : 403;
          return Effect.fail(
            new GitCafeApi.GitCafeApiError({
              host,
              operation,
              status,
              reason: status === 404 ? "not-found" : "failed",
              detail: `GitCafe answered ${status}.`,
            }),
          );
        }
        return Effect.succeed(JSON.stringify(route));
      },
    }),
  );
  return { layer, sent };
}

describe("GitCafeIssueTracker", () => {
  it.effect("opens on the newest comments and steps back to the oldest", () => {
    const server = fakeGitCafe({
      [ISSUE]: issue(7),
      [COMMENTS]: comments(["c1"], "p2"),
      [`${COMMENTS}&after=p2`]: comments(["c2"], "p3"),
      [`${COMMENTS}&after=p3`]: comments(["c3"], "p4"),
      // A cursor can still lead to an empty last page.
      [`${COMMENTS}&after=p4`]: comments([], null),
    });
    return Effect.gen(function* () {
      const tracker = yield* GitCafeIssueTracker.make;
      const detail = yield* tracker.getIssue({ ...target, key: "7" });
      expect(detail).toMatchObject({ commentCount: 3, comments: [{ id: "c3" }] });
      const older = yield* tracker.getComments({
        ...target,
        key: "7",
        cursor: detail.commentsCursor!,
      });
      expect(older.comments.map((comment) => comment.id)).toEqual(["c2"]);
      const oldest = yield* tracker.getComments({ ...target, key: "7", cursor: older.nextCursor! });
      expect(oldest).toMatchObject({ comments: [{ id: "c1" }], nextCursor: null });
    }).pipe(Effect.provide(server.layer));
  });

  it.effect("links and opens an issue for a token refused its comments", () => {
    const server = fakeGitCafe({ [ISSUE]: issue(7), [COMMENTS]: REFUSED });
    return Effect.gen(function* () {
      const tracker = yield* GitCafeIssueTracker.make;
      expect(yield* tracker.getIssueLink!({ ...target, key: "7" })).toEqual({
        displayKey: "#7",
        title: "Issue 7",
        url: "https://git.cafe/owner/repo/issues/7",
      });
      expect(server.sent).toEqual([ISSUE]);
      expect(yield* tracker.getIssue({ ...target, key: "7" })).toMatchObject({
        title: "Issue 7",
        body: "Body",
        commentCount: 0,
        comments: [],
        commentsCursor: null,
        commentsUnavailable: true,
      });
    }).pipe(Effect.provide(server.layer));
  });
});
