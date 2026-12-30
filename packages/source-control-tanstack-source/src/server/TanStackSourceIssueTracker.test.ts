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
      return Effect.succeed("{}");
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

  it.effect("matches single and multi-label filters case-insensitively", () => {
    const { tracker, paths } = withApi({
      "/repos/TanStack/ai/labels": [
        { name: "bug", color: "d73a4a", description: null },
        { name: "docs", color: "0075ca", description: null },
      ],
      "/repos/TanStack/ai/issues?label=docs&state=open": {
        items: [
          { ...row(10, "open", 20), labels: ["docs", "bug"] },
          { ...row(11, "open", 10), labels: ["docs"] },
        ],
        next: null,
      },
      "/repos/TanStack/ai/issues?label=bug&state=open": {
        items: [{ ...row(12, "open", 30), labels: ["bug"] }],
        next: null,
      },
    });
    return Effect.gen(function* () {
      const issues = yield* tracker;
      const multi = yield* issues.listIssues({
        ...target,
        involvement: "all",
        state: "open",
        labels: ["docs", "Bug"],
        limit: 10,
        sort: "created",
      });
      assert.deepStrictEqual(
        multi.items.map((issue) => issue.key),
        ["10"],
      );
      const single = yield* issues.listIssues({
        ...target,
        involvement: "all",
        state: "open",
        labels: ["Bug"],
        limit: 10,
        sort: "created",
      });
      assert.deepStrictEqual(
        single.items.map((issue) => issue.key),
        ["12"],
      );
      const missing = yield* issues.listIssues({
        ...target,
        involvement: "all",
        state: "open",
        labels: ["Bug", "missing"],
        limit: 10,
        sort: "created",
      });
      assert.deepStrictEqual(missing, { items: [], nextCursor: null });
      // Each first-page label query reads live labels, and missing did not query /issues.
      assert.deepStrictEqual(paths, [
        "/repos/TanStack/ai/labels",
        "/repos/TanStack/ai/issues?label=docs&state=open",
        "/repos/TanStack/ai/labels",
        "/repos/TanStack/ai/issues?label=bug&state=open",
        "/repos/TanStack/ai/labels",
      ]);

      // When one repo carries both spellings, skip `?label=` narrowing so neither casing is lost.
      const ambiguous = withApi({
        "/repos/TanStack/ai/labels": [
          { name: "Bug", color: "d73a4a", description: null },
          { name: "bug", color: "d73a4a", description: null },
        ],
        "/repos/TanStack/ai/issues?state=open": {
          items: [
            { ...row(20, "open", 20), labels: ["Bug"] },
            { ...row(21, "open", 10), labels: ["bug"] },
            { ...row(22, "open", 5), labels: ["docs"] },
          ],
          next: null,
        },
      });
      const both = yield* (yield* ambiguous.tracker).listIssues({
        ...target,
        involvement: "all",
        state: "open",
        labels: ["Bug"],
        limit: 10,
        sort: "created",
      });
      assert.deepStrictEqual(
        both.items.map((issue) => issue.key),
        ["20", "21"],
      );
      assert.deepStrictEqual(ambiguous.paths, [
        "/repos/TanStack/ai/labels",
        "/repos/TanStack/ai/issues?state=open",
      ]);

      // Dynamic inventory changes: new labels appear without refresh, and continuations keep the
      // page-1 `?label=` decision without re-reading `/labels` or ending early.
      const dynamicPaths: Array<string> = [];
      let liveLabels: Array<{ name: string; color: string | null; description: null }> = [
        { name: "bug", color: "d73a4a", description: null },
      ];
      const dynamicApi = TanStackSourceApi.TanStackSourceApi.of({
        request: (input) => {
          dynamicPaths.push(input.path);
          if (input.path === "/repos/TanStack/ai/labels") {
            return Effect.succeed(JSON.stringify(liveLabels));
          }
          if (input.path === "/repos/TanStack/ai/issues?label=bug&state=open") {
            return Effect.succeed(
              JSON.stringify({ items: [{ ...row(30, "open", 30), labels: ["bug"] }], next: "p2" }),
            );
          }
          if (input.path === "/repos/TanStack/ai/issues?label=bug&state=open&cursor=p2") {
            return Effect.succeed(
              JSON.stringify({ items: [{ ...row(31, "open", 20), labels: ["bug"] }], next: null }),
            );
          }
          if (input.path === "/repos/TanStack/ai/issues?label=new&state=open") {
            return Effect.succeed(
              JSON.stringify({ items: [{ ...row(32, "open", 10), labels: ["new"] }], next: null }),
            );
          }
          return Effect.die(`unexpected ${input.path}`);
        },
        response: () => Effect.die("unused"),
      });
      const dynamicTracker = yield* TanStackSourceIssueTracker.make.pipe(
        Effect.provideService(TanStackSourceApi.TanStackSourceApi, dynamicApi),
      );
      const firstPage = yield* dynamicTracker.listIssues({
        ...target,
        involvement: "all",
        state: "open",
        labels: ["Bug"],
        limit: 1,
        sort: "created",
      });
      assert.deepStrictEqual(
        firstPage.items.map((issue) => issue.key),
        ["30"],
      );
      assert.isNotNull(firstPage.nextCursor);

      // Remove `bug` and add `new` between pages: continuation still finishes page 2 with `label=bug`.
      liveLabels = [{ name: "new", color: "0075ca", description: null }];
      dynamicPaths.length = 0;
      const secondPage = yield* dynamicTracker.listIssues({
        ...target,
        involvement: "all",
        state: "open",
        labels: ["Bug"],
        limit: 1,
        sort: "created",
        cursor: firstPage.nextCursor!,
      });
      assert.deepStrictEqual(
        secondPage.items.map((issue) => issue.key),
        ["31"],
      );
      assert.deepStrictEqual(dynamicPaths, [
        "/repos/TanStack/ai/issues?label=bug&state=open&cursor=p2",
      ]);

      // A newly added label is immediately found on page 1 without `refresh: true`.
      const newlyAdded = yield* dynamicTracker.listIssues({
        ...target,
        involvement: "all",
        state: "open",
        labels: ["new"],
        limit: 10,
        sort: "created",
      });
      assert.deepStrictEqual(
        newlyAdded.items.map((issue) => issue.key),
        ["32"],
      );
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
});
