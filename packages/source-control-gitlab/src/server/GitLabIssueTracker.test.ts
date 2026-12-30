import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabIssueTracker from "./GitLabIssueTracker.ts";

const encode = (value: unknown) => JSON.stringify(value);

const ISSUE = {
  iid: 42,
  title: "Composer loses focus",
  web_url: "https://gitlab.com/acme/web/-/issues/42",
  description: "Typing in the composer drops focus after a paste.",
  author: { id: 1, username: "octocat", name: "Octo Cat", avatar_url: "https://avatars/octocat" },
  state: "closed",
  created_at: "2026-07-01T00:00:00Z",
  updated_at: "2026-07-03T00:00:00Z",
  closed_at: "2026-07-03T00:00:00Z",
  assignees: [{ id: 2, username: "theo", name: null }],
  labels: ["bug", " "],
  user_notes_count: 3,
};

/** Every endpoint the detail read touches, answered by the path `glab api` is given. */
function answer(path: string): string {
  if (path === "user") return encode({ username: "julius" });
  if (path === "projects/acme%2Fweb/issues?iids[]=42&with_labels_details=true&per_page=1") {
    return encode([
      {
        ...ISSUE,
        labels: [
          { name: "bug", color: "#E24329", description: "Something is broken" },
          { name: " ", color: "#000000" },
        ],
      },
    ]);
  }
  if (path.startsWith("projects/acme%2Fweb/issues/42/notes")) {
    return encode([
      {
        id: 7,
        body: "Repro attached.",
        author: { username: "julius" },
        created_at: "2026-07-02T00:00:00Z",
      },
      {
        id: 8,
        body: "unassigned @theo",
        author: { username: "theo" },
        created_at: "2026-07-03T00:00:00Z",
        system: true,
      },
      {
        id: 9,
        body: "added ~7 label",
        author: { username: "theo" },
        created_at: "2026-07-03T00:00:00Z",
        system: true,
      },
      {
        id: 10,
        body: "mentioned in merge request api!51",
        author: { username: "theo" },
        created_at: "2026-07-04T00:00:00Z",
        system: true,
      },
    ]);
  }
  if (path.startsWith("projects/acme%2Fweb/issues/42/resource_label_events")) {
    return encode([
      {
        id: 3,
        action: "add",
        created_at: "2026-07-01T01:00:00Z",
        user: { username: "theo" },
        label: { name: "bug" },
      },
    ]);
  }
  if (path.startsWith("projects/acme%2Fweb/issues/42/resource_state_events")) {
    const event = { user: { username: "theo" }, resource_type: "Issue" };
    return encode([
      { ...event, id: 4, state: "closed", created_at: "2026-07-01T02:00:00Z" },
      { ...event, id: 5, state: "reopened", created_at: "2026-07-01T03:00:00Z" },
      { ...event, id: 6, state: "closed", created_at: "2026-07-03T00:00:00Z" },
    ]);
  }
  if (path.startsWith("projects/acme%2Fweb/issues/42/closed_by")) {
    return encode([
      {
        iid: 50,
        title: "fix(web): keep composer focus",
        web_url: "https://gitlab.com/acme/web/-/merge_requests/50",
        state: "merged",
        references: { full: "acme/web!50" },
      },
    ]);
  }
  if (path.startsWith("projects/acme%2Fweb/issues/42/related_merge_requests")) {
    return encode([
      {
        iid: 50,
        title: "fix(web): keep composer focus",
        web_url: "https://gitlab.com/acme/web/-/merge_requests/50",
        state: "merged",
        references: { full: "acme/web!50" },
      },
      {
        iid: 51,
        title: "chore: mention",
        web_url: "https://gitlab.com/acme/web/-/merge_requests/51",
        state: "opened",
        draft: true,
        references: { full: "acme/web!51" },
      },
    ]);
  }
  if (path.startsWith("projects/acme%2Fweb/issues/42/award_emoji")) {
    return encode([{ id: 11, name: "eyes", user: { username: "theo" } }]);
  }
  if (path === "graphql") {
    return encode({
      data: {
        currentUser: { username: "julius" },
        project: {
          mergeRequest: {
            notes: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  id: "gid://gitlab/Note/7",
                  awardEmoji: {
                    nodes: [
                      { name: "thumbsup", user: { username: "julius" } },
                      { name: "thumbsup", user: { username: "theo" } },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    });
  }
  throw new Error(`unexpected path ${path}`);
}

function tracker(
  onExecute: (
    args: ReadonlyArray<string>,
    input: { readonly host?: string | undefined; readonly stdin?: string },
  ) => string | ReturnType<typeof TestSourceControlHost.processOutput>,
) {
  return GitLabIssueTracker.make.pipe(
    Effect.provide(
      Layer.mock(GitLabCli.GitLabCli)({
        execute: (input) => {
          const output = onExecute(input.args, input);
          return Effect.succeed(
            typeof output === "string" ? TestSourceControlHost.processOutput(output) : output,
          );
        },
      }),
    ),
  );
}

describe("GitLabIssueTracker", () => {
  it.effect("joins the detail's endpoints into the neutral issue shape", () =>
    Effect.gen(function* () {
      const hosts = new Set<string | undefined>();
      const awardCursors: unknown[] = [];
      const api = yield* tracker((args, input) => {
        hosts.add(input.host);
        if (args[1] === "graphql") {
          const request = JSON.parse(input.stdin!);
          // gitlab.com's schema has no `Issue.awardEmoji`; glab exits 1 on such a query.
          const issueFields = /issue\(iid: \$iid\) \{([\s\S]*?)notes\(/.exec(request.query)?.[1];
          if (issueFields?.includes("awardEmoji")) {
            throw new Error("Field 'awardEmoji' doesn't exist on type 'Issue'");
          }
          awardCursors.push(request.variables.cursor);
        }
        return answer(args[1]!);
      });
      const target = { cwd: "/w", host: "gitlab.example.com", scope: "acme/web", key: "42" };
      const issue = yield* api.getIssue(target);
      // A later page of comments carries its own awards, found by the cursor's second half.
      const later = yield* api.getComments({ ...target, cursor: "2:after-100" });
      expect(later.comments.map((comment) => comment.reactions?.[0]?.count)).toEqual([2]);
      expect(awardCursors).toEqual([null, "after-100"]);
      // Every request names the tracker's own host rather than leaving glab to pick one.
      expect([...hosts]).toEqual(["gitlab.example.com"]);
      expect(issue).toMatchObject({
        key: "42",
        displayKey: "#42",
        state: { category: "closed", name: "Closed" },
        states: [
          { category: "open", name: "Open" },
          { category: "closed", name: "Closed" },
        ],
        author: { login: "octocat", name: "Octo Cat" },
        assignees: [{ login: "theo" }],
        labels: [{ name: "bug", color: "#E24329", description: "Something is broken" }],
        commentCount: 3,
        viewer: "julius",
        viewerPermissions: { setState: true, edit: true, labels: true, assignees: true },
        commentsCursor: null,
        reactions: [{ content: "eyes", count: 1, actors: ["theo"], viewerHasReacted: false }],
      });
      expect(issue.comments).toEqual([
        {
          id: "7",
          author: { login: "julius", name: null, avatarUrl: null },
          body: "Repro attached.",
          createdAt: "2026-07-02T00:00:00Z",
          url: null,
          reactions: [{ content: "thumbs-up", count: 2, actors: ["theo"], viewerHasReacted: true }],
        },
      ]);
      // System notes become events; labels and state changes come from their own events.
      expect(issue.events.map((event) => [event.kind, event.detail])).toEqual([
        ["labeled", "bug"],
        ["closed", null],
        ["reopened", null],
        ["unassigned", "theo"],
        ["closed", null],
        ["referenced", "merge request api!51"],
      ]);
      expect(issue.events.at(-1)?.reference).toEqual({
        repository: "acme/api",
        number: 51,
        kind: "pull-request",
        url: "https://gitlab.com/acme/api/-/merge_requests/51",
      });
      // A closing merge request is not repeated as a related one.
      expect(
        issue.linkedPullRequests.map((link) => [link.number, link.closesIssue, link.isDraft]),
      ).toEqual([
        [50, true, false],
        [51, false, true],
      ]);
    }),
  );

  it.effect("keeps issue label changes from later resource event pages", () =>
    Effect.gen(function* () {
      const visited: Array<string> = [];
      const api = yield* tracker((args) => {
        const path = args[1]!;
        if (!path.includes("/resource_label_events?")) return answer(path);
        visited.push(path);
        const next = path.endsWith("&page=1") ? "2" : "";
        const body = next
          ? answer(path)
          : encode([
              { id: 7, action: "add", created_at: "2026-07-04T00:00:00Z", label: { name: "p1" } },
            ]);
        return args.includes("--include")
          ? `HTTP/2 200\r\nX-Next-Page: ${next}\r\n\r\n${body}`
          : body;
      });
      const issue = yield* api.getIssue({
        cwd: "/w",
        host: "gitlab.example.com",
        scope: "acme/web",
        key: "42",
      });
      expect(issue.events).toContainEqual(
        expect.objectContaining({ kind: "labeled", detail: "p1" }),
      );
      expect(visited.map((path) => path.split("&page=")[1])).toEqual(["1", "2"]);
    }),
  );

  it.effect("keeps issue state transitions from later resource event pages", () =>
    Effect.gen(function* () {
      const visited: Array<string> = [];
      const api = yield* tracker((args) => {
        const path = args[1]!;
        if (!path.includes("/resource_state_events?")) return answer(path);
        visited.push(path);
        const next = path.endsWith("&page=1") ? "2" : "";
        const event = next
          ? { id: 4, state: "closed", created_at: "2026-07-01T02:00:00Z" }
          : { id: 5, state: "reopened", created_at: "2026-07-01T03:00:00Z" };
        const body = encode([event]);
        return args.includes("--include")
          ? `HTTP/2 200\r\nX-Next-Page: ${next}\r\n\r\n${body}`
          : body;
      });
      const issue = yield* api.getIssue({
        cwd: "/w",
        host: "gitlab.example.com",
        scope: "acme/web",
        key: "42",
      });
      expect(
        issue.events.filter((event) => event.id.startsWith("state-")).map((event) => event.kind),
      ).toEqual(["closed", "reopened"]);
      expect(visited.map((path) => path.split("&page=")[1])).toEqual(["1", "2"]);
    }),
  );

  it.effect("counts raw state events when pagination headers are missing", () =>
    Effect.gen(function* () {
      const visited: Array<string> = [];
      const api = yield* tracker((args) => {
        const path = args[1]!;
        if (!path.includes("/resource_state_events?")) return answer(path);
        visited.push(path);
        return path.endsWith("&page=1")
          ? encode(
              Array.from({ length: 100 }, (_, id) => ({
                id,
                state: "unknown",
                created_at: "2026-07-01T00:00:00Z",
              })),
            )
          : encode([{ id: 101, state: "reopened", created_at: "2026-07-02T00:00:00Z" }]);
      });
      const issue = yield* api.getIssue({
        cwd: "/w",
        host: "gitlab.example.com",
        scope: "acme/web",
        key: "42",
      });
      expect(
        issue.events.filter((event) => event.id.startsWith("state-")).map((event) => event.id),
      ).toEqual(["state-101"]);
      expect(visited.map((path) => path.split("&page=")[1])).toEqual(["1", "2"]);
    }),
  );

  it.effect("opens on the newest comments and pages back to older ones", () =>
    Effect.gen(function* () {
      // 100 early system notes, then 105 comments: GitLab pages by its own sort and filter.
      const notes = [
        ...Array.from({ length: 100 }, (_, index) => ({
          id: index + 1,
          body: "changed the description",
          author: { username: "theo" },
          created_at: `2026-01-01T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}Z`,
          system: true,
        })),
        ...Array.from({ length: 105 }, (_, index) => ({
          id: 1000 + index,
          body: `Comment ${index + 1}`,
          author: { username: "julius" },
          system: false,
          created_at: `2026-01-02T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}Z`,
        })),
      ];
      const api = yield* tracker((args) => {
        const path = args[1]!;
        if (!path.startsWith("projects/acme%2Fweb/issues/42/notes")) {
          return path === "graphql"
            ? encode({ data: { currentUser: { username: "julius" }, project: null } })
            : answer(path);
        }
        const params = new URLSearchParams(path.split("?")[1]);
        const filter = params.get("activity_filter");
        const kept = notes.filter((note) =>
          filter === "only_comments"
            ? note.system !== true
            : filter === "only_activity"
              ? note.system === true
              : true,
        );
        const ordered = params.get("sort") === "desc" ? kept.toReversed() : kept;
        const page = Number(params.get("page"));
        const body = ordered.slice((page - 1) * 100, page * 100);
        const next = page * 100 < ordered.length ? String(page + 1) : "";
        return `HTTP/2 200\r\nX-Next-Page: ${next}\r\n\r\n${encode(body)}`;
      });
      const target = { cwd: "/w", host: "gitlab.com", scope: "acme/web", key: "42" };
      const issue = yield* api.getIssue(target);
      expect(issue.comments.at(-1)?.body).toBe("Comment 105");
      expect(issue.comments).toHaveLength(100);
      expect(issue.comments[0]?.body).toBe("Comment 6");
      const older = yield* api.getComments({ ...target, cursor: issue.commentsCursor! });
      expect(older.comments.map((comment) => comment.body)).toEqual([
        "Comment 1",
        "Comment 2",
        "Comment 3",
        "Comment 4",
        "Comment 5",
      ]);
    }),
  );

  it.effect("pages a listing by GitLab's page number and stops on a short page", () =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const api = yield* tracker((args) => {
        const path = args[1]!;
        paths.push(path);
        if (path.startsWith("projects/acme%2Fweb/labels?")) {
          return encode([{ name: "bug" }, { name: "needs triage" }]);
        }
        if (path.includes("labels=")) {
          return encode([{ ...ISSUE, labels: ["bug", "needs triage"] }]);
        }
        return encode([ISSUE]);
      });
      const page = yield* api.listIssues({
        cwd: "/w",
        host: "gitlab.com",
        scope: "acme/web",
        state: "open",
        involvement: "assigned",
        viewer: "julius",
        sort: "updated",
        limit: 1,
        cursor: "3",
      });
      expect(paths[0]).toBe(
        "projects/acme%2Fweb/issues?state=opened&assignee_username=julius&order_by=updated_at&sort=desc&with_labels_details=true&per_page=1&page=3",
      );
      // A named assignee takes the one parameter GitLab reads, so "assigned to me" drops rows here,
      // and merged candidate spellings resolve to the project's canonical label names.
      const both = yield* api.listIssues({
        cwd: "/w",
        host: "gitlab.com",
        scope: "acme/web",
        state: "open",
        involvement: "assigned",
        viewer: "julius",
        labels: ["Bug", "Needs Triage"],
        assignee: "theo",
        sort: "created",
        limit: 1,
      });
      expect(paths.slice(1)).toEqual([
        "projects/acme%2Fweb/labels?per_page=100&page=1",
        "projects/acme%2Fweb/issues?state=opened&labels=bug%2Cneeds%20triage&assignee_username=theo&order_by=created_at&sort=desc&with_labels_details=true&per_page=1&page=1",
      ]);
      expect(both.items).toEqual([]);
      // A label absent from the full project label list short-circuits without hitting /issues.
      const missing = yield* api.listIssues({
        cwd: "/w",
        host: "gitlab.com",
        scope: "acme/web",
        state: "open",
        involvement: "all",
        labels: ["Bug", "missing"],
        sort: "created",
        limit: 1,
      });
      expect(missing).toEqual({ items: [], nextCursor: null });
      expect(paths).toEqual([
        "projects/acme%2Fweb/issues?state=opened&assignee_username=julius&order_by=updated_at&sort=desc&with_labels_details=true&per_page=1&page=3",
        "projects/acme%2Fweb/labels?per_page=100&page=1",
        "projects/acme%2Fweb/issues?state=opened&labels=bug%2Cneeds%20triage&assignee_username=theo&order_by=created_at&sort=desc&with_labels_details=true&per_page=1&page=1",
        "projects/acme%2Fweb/labels?per_page=100&page=1",
      ]);
      expect(page.items[0]?.key).toBe("42");
      // A host that ignores with_labels_details still sends names, which keep their chips.
      expect(page.items[0]?.labels).toEqual([{ name: "bug", color: null }]);
      expect(page.nextCursor).toBe("4");
    }),
  );

  it.effect("matches multi-spelling project and group labels without dropping case variants", () =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const issues = [
        { ...ISSUE, iid: 42, labels: ["bug", "p1"] },
        { ...ISSUE, iid: 44, labels: ["Bug", "p1"] },
        { ...ISSUE, iid: 45, labels: ["bug"] },
        { ...ISSUE, iid: 46, labels: ["p1"] },
      ];
      const api = yield* tracker((args) => {
        const path = args[1]!;
        paths.push(path);
        if (path.startsWith("projects/acme%2Fweb/labels?")) {
          return encode([{ name: "Bug" }, { name: "bug" }, { name: "p1" }, { name: "p1" }]);
        }
        // GitLab matches comma-separated label titles case-sensitively and ANDs them.
        const wanted = new URLSearchParams(path.split("?")[1])
          .get("labels")
          ?.split(",")
          .filter((name) => name.length > 0);
        return encode(
          wanted === undefined
            ? issues
            : issues.filter((issue) => wanted.every((name) => issue.labels.includes(name))),
        );
      });
      const base = {
        cwd: "/w",
        host: "gitlab.com",
        scope: "acme/web",
        state: "open",
        involvement: "all",
        sort: "created",
        limit: 50,
      } as const;

      // Multi-spelling `Bug`/`bug` is omitted from `labels=` so neither spelling is dropped.
      const single = yield* api.listIssues({ ...base, labels: ["Bug"] });
      expect(single.items.map((item) => item.key)).toEqual(["42", "44", "45"]);
      expect(paths).toEqual([
        "projects/acme%2Fweb/labels?per_page=100&page=1",
        "projects/acme%2Fweb/issues?state=opened&order_by=created_at&sort=desc&with_labels_details=true&per_page=50&page=1",
      ]);

      // Unambiguous `p1` (even when duplicated identically) still narrows server-side.
      paths.length = 0;
      const combined = yield* api.listIssues({ ...base, labels: ["Bug", "P1"] });
      expect(combined.items.map((item) => item.key)).toEqual(["42", "44"]);
      expect(paths).toEqual([
        "projects/acme%2Fweb/labels?per_page=100&page=1",
        "projects/acme%2Fweb/issues?state=opened&labels=p1&order_by=created_at&sort=desc&with_labels_details=true&per_page=50&page=1",
      ]);

      // Missing label still short-circuits without hitting /issues.
      paths.length = 0;
      const missing = yield* api.listIssues({ ...base, labels: ["Bug", "missing"] });
      expect(missing).toEqual({ items: [], nextCursor: null });
      expect(paths).toEqual(["projects/acme%2Fweb/labels?per_page=100&page=1"]);
    }),
  );

  it.effect(
    "revalidates label inventory across new listings and keeps narrowing stable across cursors",
    () =>
      Effect.gen(function* () {
        const paths: string[] = [];
        let failLabels = true;
        let projectLabels = [{ name: "bug" }];
        let issues = [
          { ...ISSUE, iid: 100, labels: ["other"] },
          { ...ISSUE, iid: 101, labels: ["bug"] },
        ];
        const api = yield* GitLabIssueTracker.make.pipe(
          Effect.provide(
            Layer.mock(GitLabCli.GitLabCli)({
              execute: (input) => {
                const path = input.args[1]!;
                paths.push(path);
                if (path.startsWith("projects/acme%2Fweb/labels?")) {
                  if (failLabels) {
                    return Effect.fail(
                      new GitLabCli.GitLabCliTimeoutError({
                        operation: "execute",
                        command: "glab",
                        cwd: "/w",
                        timeoutMs: 1_000,
                        cause: new Error("temporary labels outage"),
                      }),
                    );
                  }
                  return Effect.succeed(TestSourceControlHost.processOutput(encode(projectLabels)));
                }
                const params = new URLSearchParams(path.split("?")[1]);
                const wanted = params
                  .get("labels")
                  ?.split(",")
                  .filter((name) => name.length > 0);
                const page = Number(params.get("page") ?? "1");
                const perPage = Number(params.get("per_page") ?? "50");
                const matched =
                  wanted === undefined
                    ? issues
                    : issues.filter((issue) => wanted.every((name) => issue.labels.includes(name)));
                const slice = matched.slice((page - 1) * perPage, page * perPage);
                return Effect.succeed(TestSourceControlHost.processOutput(encode(slice)));
              },
            }),
          ),
        );
        const base = {
          cwd: "/w",
          host: "gitlab.com",
          scope: "acme/web",
          state: "open",
          involvement: "all",
          sort: "created",
          limit: 1,
        } as const;

        // Page 1 falls back to unfiltered listing when /labels fails; page 2 keeps unfiltered
        // pagination even after /labels recovers so the matching issue on page 2 is not skipped.
        const page1 = yield* api.listIssues({ ...base, labels: ["bug"] });
        expect(page1.items).toEqual([]);
        expect(page1.nextCursor).not.toBeNull();
        failLabels = false;
        paths.length = 0;
        const page2 = yield* api.listIssues({
          ...base,
          labels: ["bug"],
          cursor: page1.nextCursor!,
        });
        expect(page2.items.map((item) => item.key)).toEqual(["101"]);
        expect(paths).toEqual([
          "projects/acme%2Fweb/issues?state=opened&order_by=created_at&sort=desc&with_labels_details=true&per_page=1&page=2",
        ]);

        // A freshly created label (e.g. written by create/update) is immediately visible on the
        // next listing without requiring an explicit refresh or cache expiry.
        const beforeCreate = yield* api.listIssues({ ...base, limit: 10, labels: ["triage"] });
        expect(beforeCreate).toEqual({ items: [], nextCursor: null });
        projectLabels = [{ name: "bug" }, { name: "triage" }];
        issues = [...issues, { ...ISSUE, iid: 102, labels: ["triage"] }];
        const afterCreate = yield* api.listIssues({ ...base, limit: 10, labels: ["triage"] });
        expect(afterCreate.items.map((item) => item.key)).toEqual(["102"]);
      }),
  );

  it.effect(
    "omits server-side label narrowing when the label inventory is truncated past the page cap",
    () =>
      Effect.gen(function* () {
        const paths: string[] = [];
        const issues = [
          { ...ISSUE, iid: 42, labels: ["bug"] },
          { ...ISSUE, iid: 44, labels: ["Bug"] },
          { ...ISSUE, iid: 45, labels: ["other"] },
        ];
        const api = yield* tracker((args) => {
          const path = args[1]!;
          paths.push(path);
          if (path.startsWith("projects/acme%2Fweb/labels?")) {
            const page = Number(new URLSearchParams(path.split("?")[1]).get("page"));
            // Pages 1-10 carry `bug` while `Bug` sits beyond the 10-page label read cap.
            const body = page === 1 ? [{ name: "bug" }] : [{ name: `label-${page}` }];
            return `HTTP/2 200\r\nX-Next-Page: ${page + 1}\r\n\r\n${encode(body)}`;
          }
          const wanted = new URLSearchParams(path.split("?")[1])
            .get("labels")
            ?.split(",")
            .filter((name) => name.length > 0);
          return encode(
            wanted === undefined
              ? issues
              : issues.filter((issue) => wanted.every((name) => issue.labels.includes(name))),
          );
        });
        const base = {
          cwd: "/w",
          host: "gitlab.com",
          scope: "acme/web",
          state: "open",
          involvement: "all",
          sort: "created",
          limit: 50,
        } as const;

        // Even when selecting the exact observed spelling `bug`, omit `labels=` so an unseen
        // `Bug` variant on a later label page is preserved by row-level filtering.
        const exact = yield* api.listIssues({ ...base, labels: ["bug"] });
        expect(exact.items.map((item) => item.key)).toEqual(["42", "44"]);
        expect(paths.at(-1)).toBe(
          "projects/acme%2Fweb/issues?state=opened&order_by=created_at&sort=desc&with_labels_details=true&per_page=50&page=1",
        );

        paths.length = 0;
        const unseen = yield* api.listIssues({ ...base, labels: ["Bug"] });
        expect(unseen.items.map((item) => item.key)).toEqual(["42", "44"]);
        expect(paths.at(-1)).toBe(
          "projects/acme%2Fweb/issues?state=opened&order_by=created_at&sort=desc&with_labels_details=true&per_page=50&page=1",
        );
      }),
  );

  it.effect.each([
    { reason: "only the batch is too large", limit: 512, expected: ["8474", "8475", "8476"] },
    { reason: "one issue is too large on its own", limit: 256, expected: ["8475", "8476"] },
  ])("recovers linked issue summaries when $reason", ({ limit, expected }) =>
    Effect.gen(function* () {
      // Captured from gitlab-org/cli. Only the middle issue exceeds 256 bytes on its own.
      const rows = [
        {
          iid: 8476,
          title: "Avoid write contention when writing to keyring",
          web_url: "https://gitlab.com/gitlab-org/cli/-/work_items/8476",
          state: "closed",
          created_at: "2026-07-28T19:14:39.974Z",
          updated_at: "2026-11-11T00:08:10.978Z",
        },
        {
          iid: 8474,
          title:
            "glab api silently drops gh-style key[subkey] bracket keys instead of nesting or erroring",
          web_url: "https://gitlab.com/gitlab-org/cli/-/work_items/8474",
          state: "closed",
          created_at: "2026-07-27T02:10:09.951Z",
          updated_at: "2026-09-15T12:29:41.046Z",
        },
        {
          iid: 8475,
          title: "Bulk Git repositories update/pull",
          web_url: "https://gitlab.com/gitlab-org/cli/-/work_items/8475",
          state: "opened",
          created_at: "2026-07-28T15:14:47.516Z",
          updated_at: "2026-10-29T13:53:51.211Z",
        },
      ];
      const seen = new Set<string>();
      const api = yield* tracker((args) => {
        const keys = new URLSearchParams(args[1]!.split("?")[1]).getAll("iids[]");
        if (seen.size === 0) expect(keys).toHaveLength(rows.length);
        // Fail immediately if a truncated singleton is retried.
        const batch = keys.join(",");
        expect(seen.has(batch)).toBe(false);
        seen.add(batch);
        const bytes = Buffer.from(encode(rows.filter((row) => keys.includes(String(row.iid)))));
        return {
          ...TestSourceControlHost.processOutput(bytes.subarray(0, limit).toString()),
          stdoutTruncated: bytes.length > limit,
        };
      });
      const summaries = yield* api.getIssueSummaries!({
        cwd: "/w",
        host: "gitlab.com",
        scope: "gitlab-org/cli",
        keys: rows.map((row) => String(row.iid)),
      });
      expect(summaries.map((issue) => issue.key).sort()).toEqual(expected);
    }),
  );

  it.effect("writes a kept assignee by the id its username resolves to", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const bodies: string[] = [];
      const api = yield* tracker((args, input) => {
        const path = args[1]!;
        calls.push(path);
        if (input.stdin !== undefined) bodies.push(input.stdin);
        if (path === "users?username=theo") return encode([{ id: 2, username: "theo" }]);
        if (path.startsWith("users?username=")) return "[]";
        return "{}";
      });
      const target = { cwd: "/w", host: "gitlab.com", scope: "acme/web", key: "42" };
      // The issue's own assignee comes back by login; a newly picked one by id.
      yield* api.update!({ ...target, assignees: ["theo", "7"] });
      expect(calls).toEqual(["users?username=theo", "projects/acme%2Fweb/issues/42"]);
      expect(JSON.parse(bodies.at(-1)!)).toEqual({ assignee_ids: [2, 7] });
      const error = yield* Effect.flip(api.update!({ ...target, assignees: ["nobody"] }));
      expect(error.reason).toBe("failed");
    }),
  );

  it.effect("moves an issue to a state by its name and refuses any other name", () =>
    Effect.gen(function* () {
      const writes: unknown[] = [];
      const api = yield* tracker((args, input) => {
        writes.push([args[1], JSON.parse(input.stdin ?? "null")]);
        return "{}";
      });
      const target = { cwd: "/w", host: "gitlab.com", scope: "acme/web", key: "42" };
      yield* api.setState!({ ...target, state: "Closed" });
      yield* api.setState!({ ...target, state: "Open" });
      // The category is not a state name: nothing is sent for it.
      const error = yield* Effect.flip(api.setState!({ ...target, state: "closed" }));
      expect(error).toMatchObject({ operation: "setState", reason: "failed" });
      expect(writes).toEqual([
        ["projects/acme%2Fweb/issues/42", { state_event: "close" }],
        ["projects/acme%2Fweb/issues/42", { state_event: "reopen" }],
      ]);
    }),
  );
});
