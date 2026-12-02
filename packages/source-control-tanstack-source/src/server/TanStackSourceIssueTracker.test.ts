import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TanStackSourceApi from "./TanStackSourceApi.ts";
import * as TanStackSourceIssueTracker from "./TanStackSourceIssueTracker.ts";

const target = { cwd: "/repo", host: "source.tanstack.com", scope: "TanStack/ai" };

function withApi(routes: Readonly<Record<string, unknown>>) {
  const paths: Array<string> = [];
  const writes: Array<readonly [string, string, unknown]> = [];
  const request = (input: TanStackSourceApi.TanStackSourceApiRequest) => {
    paths.push(input.path);
    if (input.method !== undefined && input.method !== "GET") {
      writes.push([input.method, input.path, input.body]);
      const body = routes[input.path];
      return Effect.succeed(body === undefined ? "{}" : JSON.stringify(body));
    }
    const body = routes[input.path];
    return body === undefined
      ? Effect.die(`unexpected ${input.path}`)
      : Effect.succeed(JSON.stringify(body));
  };
  const api = TanStackSourceApi.TanStackSourceApi.of({
    request,
    response: (input) =>
      request(input).pipe(Effect.map((text) => ({ status: 200, headers: {}, text }))),
  });
  return {
    paths,
    writes,
    tracker: TanStackSourceIssueTracker.make.pipe(
      Effect.provideService(TanStackSourceApi.TanStackSourceApi, api),
    ),
  };
}

const row = (number: number, state: string, createdAt: number) => ({
  number,
  title: `Issue ${number}`,
  state,
  author: "alice",
  labels: ["bug"],
  assignees: ["bob"],
  comments: 1,
  createdAt,
});

describe("TanStackSourceIssueTracker", () => {
  it.effect("lists open and closed issues together, newest first, under one cursor each", () => {
    const { tracker, paths } = withApi({
      "/repos/TanStack/ai/issues?state=open": { items: [row(3, "open", 30)], next: "o2" },
      "/repos/TanStack/ai/issues?state=closed": { items: [row(4, "closed", 40)], next: null },
      "/repos/TanStack/ai/issues?state=open&cursor=o2": {
        items: [row(1, "open", 10)],
        next: null,
      },
    });
    return Effect.gen(function* () {
      const issues = yield* tracker;
      const first = yield* issues.listIssues({
        ...target,
        involvement: "all",
        state: "all",
        limit: 2,
        sort: "created",
      });
      assert.deepStrictEqual(
        first.items.map((issue) => [issue.key, issue.state.category]),
        [
          ["4", "closed"],
          ["3", "open"],
        ],
      );
      assert.strictEqual(first.items[0]?.url, "https://source.tanstack.com/@TanStack/ai/issues/4");
      assert.isNotNull(first.nextCursor);
      const second = yield* issues.listIssues({
        ...target,
        involvement: "all",
        state: "all",
        limit: 2,
        sort: "created",
        cursor: first.nextCursor!,
      });
      assert.deepStrictEqual(
        second.items.map((issue) => issue.key),
        ["1"],
      );
      assert.isNull(second.nextCursor);
      // The closed listing had ended, so it is not read again.
      assert.strictEqual(paths.filter((path) => path.includes("state=closed")).length, 1);
    });
  });

  it.effect("reads comments, events and the pull requests that fix it, hiding held entries", () => {
    const { tracker } = withApi({
      "/user": { username: "alice" },
      "/repos/TanStack/ai/issues/2219": {
        ...row(2219, "open", 1_000),
        // The issue's own count, which a first timeline page may not reach.
        comments: 12,
        kind: "issue",
        body: "Spec changed.",
        assignees: [{ username: "bob", note: null }],
        timeline: [
          { event: "labeled", actor: "alice", at: 2_000 },
          { event: "linked_from", actor: "bob", at: 3_000 },
          { id: 7, comment: "On it.", author: "bob", at: 4_000, moderation: "visible" },
          { id: 8, comment: null, author: "spam", at: 5_000, moderation: "quarantined" },
        ],
        // Older conversation carries on past this first page.
        next: "t2",
        fixedBy: [{ number: 2221, title: "fix(ai-mcp): follow the spec", state: "open" }],
      },
    });
    return Effect.gen(function* () {
      const issues = yield* tracker;
      const issue = yield* issues.getIssue({ ...target, key: "2219" });
      assert.strictEqual(issue.body, "Spec changed.");
      assert.strictEqual(issue.viewer, "alice");
      assert.deepStrictEqual(
        issue.assignees.map((actor) => actor.login),
        ["bob"],
      );
      assert.deepStrictEqual(
        issue.events.map((event) => event.kind),
        ["labeled", "referenced"],
      );
      assert.deepStrictEqual(
        issue.comments.map((comment) => [comment.id, comment.body]),
        [["7", "On it."]],
      );
      assert.strictEqual(issue.updatedAt, "1970-01-01T00:00:05.000Z");
      assert.strictEqual(issue.commentCount, 12);
      assert.strictEqual(issue.commentsCursor, "t2");
      assert.deepStrictEqual(issue.linkedPullRequests, [
        {
          repository: "TanStack/ai",
          number: 2221,
          title: "fix(ai-mcp): follow the spec",
          url: "https://source.tanstack.com/@TanStack/ai/pull/2221",
          state: "open",
          isDraft: false,
          closesIssue: true,
        },
      ]);
    });
  });

  it.effect("keeps an explicit assignee while also requiring the viewer to be assigned", () => {
    const { tracker, paths } = withApi({
      "/repos/TanStack/ai/issues?assignee=bob&state=open": {
        items: [
          { ...row(2, "open", 20), assignees: ["bob"] },
          { ...row(1, "open", 10), assignees: ["bob", "Alice"] },
        ],
        next: null,
      },
    });
    return Effect.gen(function* () {
      const issues = yield* tracker;
      const page = yield* issues.listIssues({
        ...target,
        involvement: "assigned",
        viewer: "alice",
        assignee: "bob",
        state: "open",
        limit: 50,
        sort: "created",
      });
      assert.deepStrictEqual(
        page.items.map((issue) => issue.key),
        ["1"],
      );
      assert.deepStrictEqual(paths, ["/repos/TanStack/ai/issues?assignee=bob&state=open"]);
    });
  });

  it.effect("writes each changed field on its own route, clearing labels and assignees", () => {
    const { tracker, writes } = withApi({});
    return Effect.gen(function* () {
      const issues = yield* tracker;
      yield* issues.update!({ ...target, key: "7", title: "New title", labels: [], assignees: [] });
      yield* issues.setState!({ ...target, key: "7", state: "Closed" });
      assert.deepStrictEqual(writes, [
        ["PATCH", "/repos/TanStack/ai/issues/7", { title: "New title" }],
        ["PUT", "/repos/TanStack/ai/issues/7/labels", { labels: [] }],
        ["PUT", "/repos/TanStack/ai/issues/7/assignees", { assignees: [] }],
        ["PATCH", "/repos/TanStack/ai/issues/7", { state: "closed" }],
      ]);
    });
  });

  it.effect("sends nothing for a key that is not an issue number", () => {
    const { tracker, paths } = withApi({ "/user": { username: "alice" } });
    return Effect.gen(function* () {
      const issues = yield* tracker;
      for (const key of ["7/labels", "7/../8", "7?state=open", "0", "x"]) {
        const issue = { ...target, key };
        const exits = yield* Effect.forEach(
          [
            issues.getIssue(issue),
            issues.getComments({ ...issue, cursor: "t2" }),
            issues.comment!({ ...issue, body: "Hello." }),
            issues.update!({ ...issue, title: "New title", labels: [], assignees: [] }),
            issues.setState!({ ...issue, state: "Closed" }),
          ],
          (effect) => Effect.exit(effect),
        );
        assert.deepStrictEqual(
          exits.map((exit) => exit._tag),
          ["Failure", "Failure", "Failure", "Failure", "Failure"],
          key,
        );
      }
      // Reading an issue asks for the viewer alongside it.
      assert.deepStrictEqual(
        paths.filter((path) => path !== "/user"),
        [],
      );
    });
  });

  it.effect(
    "normalizes owner-marked scopes in issue URLs and linked pull request repositories",
    () => {
      const { tracker } = withApi({
        "/user": { username: "alice" },
        "/repos/TanStack/ai/issues": { number: 42 },
        "/repos/TanStack/ai/issues?state=open": { items: [row(42, "open", 1_000)], next: null },
        "/repos/TanStack/ai/issues/42": {
          ...row(42, "open", 1_000),
          kind: "issue",
          body: "Body.",
          timeline: [{ id: 7, comment: "Hi.", author: "bob", at: 2_000 }],
          next: null,
          fixedBy: [{ number: 43, title: "Fix it", state: "open" }],
        },
        "/repos/TanStack/ai/issues/42?cursor=c2": {
          ...row(42, "open", 1_000),
          kind: "issue",
          body: "Body.",
          timeline: [{ id: 9, comment: "Later.", author: "bob", at: 3_000 }],
          next: null,
        },
      });
      return Effect.gen(function* () {
        const issues = yield* tracker;
        for (const scope of ["@TanStack/ai", "%40TanStack/ai"]) {
          const scoped = { ...target, scope };
          const listed = yield* issues.listIssues({
            ...scoped,
            involvement: "all",
            state: "open",
            limit: 10,
            sort: "created",
          });
          assert.strictEqual(
            listed.items[0]?.url,
            "https://source.tanstack.com/@TanStack/ai/issues/42",
            scope,
          );

          const detail = yield* issues.getIssue({ ...scoped, key: "42" });
          assert.strictEqual(
            detail.url,
            "https://source.tanstack.com/@TanStack/ai/issues/42",
            scope,
          );
          assert.strictEqual(
            detail.comments[0]?.url,
            "https://source.tanstack.com/@TanStack/ai/issues/42#comment-7",
            scope,
          );
          assert.strictEqual(detail.linkedPullRequests[0]?.repository, "TanStack/ai", scope);
          assert.strictEqual(
            detail.linkedPullRequests[0]?.url,
            "https://source.tanstack.com/@TanStack/ai/pull/43",
            scope,
          );

          const comments = yield* issues.getComments({ ...scoped, key: "42", cursor: "c2" });
          assert.strictEqual(
            comments.comments[0]?.url,
            "https://source.tanstack.com/@TanStack/ai/issues/42#comment-9",
            scope,
          );

          const created = yield* issues.create!({
            ...scoped,
            title: "Bug",
            body: "",
            labels: [],
            assignees: [],
          });
          assert.strictEqual(
            created.url,
            "https://source.tanstack.com/@TanStack/ai/issues/42",
            scope,
          );
        }
      });
    },
  );
});
