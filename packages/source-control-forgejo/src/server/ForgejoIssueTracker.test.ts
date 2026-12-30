import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as ForgejoCli from "./ForgejoCli.ts";
import * as ForgejoIssueTracker from "./ForgejoIssueTracker.ts";

const encode = (value: unknown) => JSON.stringify(value);
const isForgejoCliError = Schema.is(ForgejoCli.ForgejoCliError);

const ISSUE = {
  number: 42,
  title: "Composer loses focus",
  body: "Typing drops focus.",
  html_url: "https://forgejo.test:3000/acme/web/issues/42",
  user: { login: "octocat", full_name: "Octo Cat", avatar_url: "" },
  state: "open",
  created_at: "2026-07-01T00:00:00+02:00",
  updated_at: "2026-07-03T00:00:00Z",
  closed_at: null,
  assignees: [{ login: "theo" }],
  labels: [{ id: 3, name: "bug", color: "d73a4a" }],
  comments: 1,
  is_locked: true,
};

/** Every endpoint the detail read touches, answered by path; stderr carries the `Link` header. */
function answer(path: string): { readonly stdout: string; readonly stderr?: string } {
  const [route] = path.split("?");
  switch (route) {
    case "user":
      return { stdout: encode({ login: "julius" }) };
    case "repos/acme/web":
      return {
        stdout: encode({ full_name: "acme/web", permissions: { push: false, admin: false } }),
      };
    case "repos/acme/web/issues/42":
      return { stdout: encode(ISSUE) };
    case "repos/acme/web/issues/42/timeline":
      // A second page, as an issue with a long history has: a reference from another repository.
      if (path.endsWith("page=2")) {
        return {
          stdout: encode([
            {
              id: 5,
              type: "pull_ref",
              user: { login: "theo" },
              created_at: "2026-07-02T03:00:00Z",
              ref_issue: {
                number: 50,
                html_url: "https://forgejo.test:3000/acme/api/pulls/50",
                repository: { full_name: "acme/api" },
                pull_request: { merged: true },
              },
            },
          ]),
        };
      }
      if (!path.endsWith("page=1")) return { stdout: "[]" };
      return {
        stderr: "HTTP/1.1 200\nx-total-count: 4\n",
        stdout: encode([
          {
            id: 1,
            type: "label",
            body: "1",
            user: { login: "theo" },
            created_at: "2026-07-01T01:00:00Z",
            label: { id: 3, name: "bug" },
          },
          {
            id: 2,
            type: "comment",
            body: "Repro attached.",
            user: { login: "julius" },
            created_at: "2026-07-02T00:00:00Z",
          },
          {
            id: 3,
            type: "pull_ref",
            user: { login: "theo" },
            created_at: "2026-07-02T01:00:00Z",
            ref_issue: {
              number: 50,
              html_url: "https://forgejo.test:3000/acme/web/pulls/50",
              pull_request: { merged: false },
            },
          },
          { id: 4, type: "milestone", user: { login: "theo" }, created_at: "2026-07-02T02:00:00Z" },
        ]),
      };
    case "repos/acme/web/issues/42/reactions":
      return { stdout: encode([{ content: "eyes", user: { login: "theo" } }]) };
    case "repos/acme/web/issues/42/comments":
      return {
        stdout: encode([
          {
            id: 7,
            body: "Repro attached.",
            user: { login: "julius" },
            created_at: "2026-07-02T00:00:00Z",
            html_url: "https://forgejo.test:3000/acme/web/issues/42#issuecomment-7",
          },
        ]),
      };
    case "repos/acme/web/issues/comments/7/reactions":
      return {
        stdout: encode([
          { content: "+1", user: { login: "julius" } },
          { content: "+1", user: { login: "theo" } },
        ]),
      };
    case "repos/acme/api/pulls/50":
      return {
        stdout: encode({
          number: 50,
          title: "fix(api): accept the pasted payload",
          html_url: "https://forgejo.test:3000/acme/api/pulls/50",
          state: "closed",
          merged: true,
        }),
      };
    case "repos/acme/web/pulls/50":
      return {
        stdout: encode({
          number: 50,
          title: "fix(web): keep composer focus",
          html_url: "https://forgejo.test:3000/acme/web/pulls/50",
          state: "open",
          merged: false,
          draft: true,
        }),
      };
    default:
      throw new Error(`unexpected path ${path}`);
  }
}

function tracker(
  onApi: (input: ForgejoCli.ForgejoApiInput) =>
    | {
        readonly stdout: string;
        readonly stderr?: string;
      }
    | ForgejoCli.ForgejoCliError,
) {
  return ForgejoIssueTracker.make.pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) => {
          const result = onApi(input);
          return isForgejoCliError(result)
            ? Effect.fail(result)
            : Effect.succeed(
                TestSourceControlHost.processOutput(result.stdout, {
                  stderr: result.stderr ?? "",
                }),
              );
        },
      }),
    ),
  );
}

/** A comment as `/comments` answers it; ids are minutes apart unless a time is given. */
function forgejoComment(id: number, minutes = (id - 1) * 7) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return {
    id,
    body: `Comment ${id}`,
    user: { login: id % 2 === 0 ? "julius" : "theo" },
    created_at: `2026-07-02T${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}:00Z`,
    html_url: `https://forgejo.test:3000/acme/web/issues/42#issuecomment-${id}`,
  };
}

/** Forgejo and Gitea answer `/comments` with every comment, oldest first. */
const forgejoComments = (count: number) =>
  Array.from({ length: count }, (_, index) => forgejoComment(index + 1));

const ids = (comments: ReadonlyArray<{ readonly id: string }>) =>
  comments.map((comment) => comment.id);

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => String(from + index));

const TARGET = { cwd: "/w", host: "forgejo.test:3000", scope: "acme/web", key: "42" };

/**
 * An open, unlocked issue the viewer can push to. Its comments are read from `rows` on every
 * request, so a test can change them between reads.
 */
function forge(rows: Array<ReturnType<typeof forgejoComment>>) {
  const reactionIds: string[] = [];
  let reads = 0;
  return tracker((input) => {
    const [route = ""] = input.path.split("?");
    if (route === "repos/acme/web") {
      return {
        stdout: encode({ full_name: "acme/web", permissions: { push: true, admin: false } }),
      };
    }
    if (route === "repos/acme/web/issues/42") {
      return { stdout: encode({ ...ISSUE, comments: rows.length, is_locked: false }) };
    }
    if (route === "repos/acme/web/issues/42/comments") {
      if (input.method === "POST") {
        const comment = forgejoComment(rows.length + 1);
        rows.push(comment);
        return { stdout: encode(comment) };
      }
      reads += 1;
      return { stdout: encode(rows) };
    }
    const reaction = /^repos\/acme\/web\/issues\/comments\/(\d+)\/reactions$/.exec(route);
    if (reaction?.[1] !== undefined) {
      reactionIds.push(reaction[1]);
      return { stdout: "[]" };
    }
    return answer(input.path);
  }).pipe(
    Effect.map((api) => ({
      api,
      /** The comments whose reactions were read since the last call, in id order. */
      takeReactionIds: () =>
        reactionIds.splice(0).sort((left, right) => Number(left) - Number(right)),
      commentReads: () => reads,
    })),
  );
}

describe("ForgejoIssueTracker", () => {
  // Forgejo answers `null` for a timeline event whose referenced issue or comment is gone.
  it.effect("reads an issue whose timeline holds a null entry", () =>
    Effect.gen(function* () {
      const api = yield* tracker((input) =>
        input.path.startsWith("repos/acme/web/issues/42/timeline?")
          ? {
              stdout: input.path.endsWith("page=1")
                ? encode([
                    null,
                    {
                      id: 2,
                      type: "comment",
                      body: "Repro attached.",
                      user: { login: "julius" },
                      created_at: "2026-07-02T00:00:00Z",
                    },
                  ])
                : "[]",
            }
          : answer(input.path),
      );
      const issue = yield* api.getIssue(TARGET);
      expect(issue.key).toBe("42");
    }),
  );

  it.effect("fetches comments and linked pull requests concurrently in getIssue", () =>
    Effect.gen(function* () {
      const commentsStarted = yield* Deferred.make<void>();
      const pullStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const api = yield* ForgejoIssueTracker.make.pipe(
        Effect.provide(
          Layer.mock(ForgejoCli.ForgejoCli)({
            api: (input) => {
              const [route] = input.path.split("?");
              const result = answer(input.path);
              const output = TestSourceControlHost.processOutput(result.stdout, {
                stderr: result.stderr ?? "",
              });
              const started =
                route === "repos/acme/web/issues/42/comments"
                  ? commentsStarted
                  : route === "repos/acme/web/pulls/50"
                    ? pullStarted
                    : undefined;
              if (started) {
                return Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(output),
                );
              }
              return Effect.succeed(output);
            },
          }),
        ),
      );

      const detailFiber = yield* Effect.forkChild(api.getIssue(TARGET), {
        startImmediately: true,
      });

      yield* Effect.all([Deferred.await(commentsStarted), Deferred.await(pullStarted)], {
        concurrency: "unbounded",
      });
      yield* Deferred.succeed(release, undefined);

      yield* Fiber.join(detailFiber);
    }),
  );

  it.effect("joins the issue, timeline and conversation into the neutral issue shape", () =>
    Effect.gen(function* () {
      const hosts = new Set<string | undefined>();
      const api = yield* tracker((input) => {
        hosts.add(input.host);
        return answer(input.path);
      });
      const issue = yield* api.getIssue({
        cwd: "/w",
        host: "forgejo.test:3000",
        scope: "acme/web",
        key: "42",
      });
      // The custom host and port reach the CLI, which resolves the login for them.
      expect([...hosts]).toEqual(["forgejo.test:3000"]);
      expect(issue).toMatchObject({
        key: "42",
        displayKey: "#42",
        state: { category: "open", name: "Open" },
        states: [
          { category: "open", name: "Open" },
          { category: "closed", name: "Closed" },
        ],
        author: { login: "octocat", name: "Octo Cat", avatarUrl: null },
        createdAt: "2026-06-30T22:00:00.000Z",
        labels: [{ name: "bug", color: "d73a4a" }],
        viewer: "julius",
        // No push and not the author: nothing but reading. Locked, so not even a comment.
        viewerPermissions: {
          setState: false,
          comment: false,
          edit: false,
          labels: false,
          assignees: false,
        },
        reactions: [{ content: "eyes", count: 1, actors: ["theo"], viewerHasReacted: false }],
        // `/comments` answered with everything it has, so nothing is left to page.
        commentsCursor: null,
      });
      expect(issue.comments).toEqual([
        {
          id: "7",
          author: { login: "julius", name: null, avatarUrl: null },
          body: "Repro attached.",
          createdAt: "2026-07-02T00:00:00.000Z",
          url: "https://forgejo.test:3000/acme/web/issues/42#issuecomment-7",
          reactions: [{ content: "thumbs-up", count: 2, actors: ["theo"], viewerHasReacted: true }],
        },
      ]);
      // Comments and milestones on the timeline are not events in the shared vocabulary.
      expect(issue.events.map((event) => [event.kind, event.detail])).toEqual([
        ["labeled", "bug"],
        ["referenced", "#50"],
        ["referenced", "#50"],
      ]);
      // The same number in another repository is its own pull request, read from there.
      expect(issue.linkedPullRequests).toEqual([
        {
          repository: "acme/web",
          number: 50,
          title: "fix(web): keep composer focus",
          url: "https://forgejo.test:3000/acme/web/pulls/50",
          state: "open",
          isDraft: true,
          closesIssue: false,
        },
        {
          repository: "acme/api",
          number: 50,
          title: "fix(api): accept the pasted payload",
          url: "https://forgejo.test:3000/acme/api/pulls/50",
          state: "merged",
          isDraft: false,
          closesIssue: false,
        },
      ]);

      // Servers omitting `draft` still mark WIP-titled linked PRs as drafts.
      const legacyWipApi = yield* tracker((input) =>
        input.path === "repos/acme/web/pulls/50"
          ? {
              stdout: encode({
                number: 50,
                title: "WIP: fix(web): keep composer focus",
                html_url: "https://forgejo.test:3000/acme/web/pulls/50",
                state: "open",
                merged: false,
              }),
            }
          : answer(input.path),
      );
      const legacyIssue = yield* legacyWipApi.getIssue(TARGET);
      expect(legacyIssue.linkedPullRequests[0]?.isDraft).toBe(true);
    }),
  );

  // Forgejo computes a pull request's diff statistics on every read of it.
  it.effect("takes linked pull requests from timeline rows that already describe them", () =>
    Effect.gen(function* () {
      const row = (
        number: number,
        title: string,
        state: string,
        merged: boolean,
        draft: boolean,
      ) => ({
        id: number,
        type: "pull_ref",
        user: { login: "theo" },
        created_at: "2026-07-02T01:00:00Z",
        ref_issue: {
          number,
          title,
          state,
          html_url: `https://forgejo.test:3000/acme/web/pulls/${number}`,
          repository: { full_name: "acme/web" },
          pull_request: { merged, draft },
        },
      });
      const rows = [
        row(50, "fix: open", "open", false, false),
        row(51, "WIP: fix: draft", "open", false, true),
        row(52, "fix: closed", "closed", false, false),
        row(53, "fix: merged", "closed", true, false),
      ];
      const pullReads: string[] = [];
      const api = yield* tracker((input) => {
        const pull = /^repos\/acme\/web\/pulls\/(\d+)$/.exec(input.path);
        if (pull) {
          pullReads.push(input.path);
          const { ref_issue } = rows.find((entry) => entry.id === Number(pull[1]))!;
          return { stdout: encode({ ...ref_issue, ...ref_issue.pull_request }) };
        }
        if (input.path.startsWith("repos/acme/web/issues/42/timeline?")) {
          return { stdout: input.path.endsWith("page=1") ? encode(rows) : "[]" };
        }
        return answer(input.path);
      });
      const issue = yield* api.getIssue(TARGET);
      expect(
        issue.linkedPullRequests.map((pull) => [pull.number, pull.title, pull.state, pull.isDraft]),
      ).toEqual([
        [50, "fix: open", "open", false],
        [51, "WIP: fix: draft", "open", true],
        [52, "fix: closed", "closed", false],
        [53, "fix: merged", "merged", false],
      ]);
      expect(pullReads).toEqual([]);
    }),
  );

  it.effect("opens on the newest comments and walks older pages back to the first", () =>
    Effect.gen(function* () {
      for (const [count, sizes] of [
        [0, [0]],
        [1, [1]],
        [50, [50]],
        [51, [1, 50]],
        [120, [20, 50, 50]],
      ] as const) {
        const { api, takeReactionIds } = yield* forge(forgejoComments(count));
        const issue = yield* api.getIssue(TARGET);
        // Each page reads reactions for exactly the comments on that page.
        expect(takeReactionIds()).toEqual(ids(issue.comments));
        // Older pages go in front, as the client pager prepends them.
        const pages = [ids(issue.comments)];
        let cursor = issue.commentsCursor;
        while (cursor !== null) {
          const page = yield* api.getComments({ ...TARGET, cursor });
          expect(takeReactionIds()).toEqual(ids(page.comments));
          pages.unshift(ids(page.comments));
          cursor = page.nextCursor;
        }
        expect(pages.map((page) => page.length)).toEqual(sizes);
        expect(pages.flat()).toEqual(range(1, count));
      }
    }),
  );

  it.effect("shows a new reply on the first page while older comments stay behind the cursor", () =>
    Effect.gen(function* () {
      const { api } = yield* forge(forgejoComments(51));
      const before = yield* api.getIssue(TARGET);
      expect(before.viewerPermissions.comment).toBe(true);
      expect(ids(before.comments)).toEqual(range(2, 51));

      yield* api.comment!({ ...TARGET, body: "Comment 52" });
      const after = yield* api.getIssue(TARGET);
      expect(ids(after.comments)).toEqual(range(3, 52));
      const older = yield* api.getComments({ ...TARGET, cursor: after.commentsCursor! });
      expect(ids(older.comments)).toEqual(["1", "2"]);
      expect(older.nextCursor).toBeNull();
    }),
  );

  it.effect("moves an issue to a state by its name and refuses any other name", () =>
    Effect.gen(function* () {
      const writes: unknown[] = [];
      const api = yield* tracker((input) => {
        writes.push([input.method, input.path, input.body]);
        return { stdout: "{}" };
      });
      const target = { cwd: "/w", host: "forgejo.test:3000", scope: "acme/web", key: "42" };
      yield* api.setState!({ ...target, state: "Closed" });
      yield* api.setState!({ ...target, state: "Open" });
      // The category is not a state name: nothing is sent for it.
      const error = yield* Effect.flip(api.setState!({ ...target, state: "closed" }));
      expect(error).toMatchObject({ operation: "setState", reason: "failed" });
      expect(writes).toEqual([
        ["PATCH", "repos/acme/web/issues/42", { state: "closed" }],
        ["PATCH", "repos/acme/web/issues/42", { state: "open" }],
      ]);
    }),
  );

  it.effect("lists issues by page and leaves pull requests out of the rows", () =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const api = yield* tracker((input) => {
        paths.push(input.path);
        const [route] = input.path.split("?");
        if (route === "repos/acme/web/labels") {
          return {
            stdout: encode([
              { id: 3, name: "bug", color: "d73a4a" },
              { id: 4, name: "p1", color: "ffffff" },
            ]),
            stderr: "x-total-count: 2\n",
          };
        }
        if (route === "orgs/acme/labels") {
          return { stdout: "[]", stderr: "x-total-count: 0\n" };
        }
        return {
          stdout: encode([ISSUE, { ...ISSUE, number: 43, pull_request: { merged: false } }]),
        };
      });
      const page = yield* api.listIssues({
        cwd: "/w",
        host: "forgejo.test:3000",
        scope: "acme/web",
        state: "open",
        involvement: "authored",
        viewer: "julius",
        sort: "updated",
        limit: 50,
        cursor: "2",
      });
      // Forgejo matches any of the labels it is sent, so a row missing one is dropped here.
      const filtered = yield* api.listIssues({
        cwd: "/w",
        host: "forgejo.test:3000",
        scope: "acme/web",
        state: "open",
        involvement: "all",
        labels: ["bug", "p1"],
        assignee: "theo",
        sort: "created",
        limit: 50,
      });
      expect(filtered.items).toEqual([]);
      // One `assigned_by` cannot name two people: "assigned to me" is kept by dropping rows here.
      const mine = {
        cwd: "/w",
        host: "forgejo.test:3000",
        scope: "acme/web",
        state: "open",
        involvement: "assigned",
        assignee: "theo",
        sort: "created",
        limit: 50,
      } as const;
      expect((yield* api.listIssues({ ...mine, viewer: "julius" })).items).toEqual([]);
      expect(
        (yield* api.listIssues({ ...mine, viewer: "Theo" })).items.map((item) => item.key),
      ).toEqual(["42"]);
      expect(paths).toEqual([
        "repos/acme/web/issues?type=issues&state=open&sort=recentupdate&created_by=julius&limit=50&page=2",
        "repos/acme/web/labels?limit=50&page=1",
        "orgs/acme/labels?limit=50&page=1",
        "repos/acme/web/issues?type=issues&state=open&sort=latest&labels=bug%2Cp1&assigned_by=theo&limit=50&page=1",
        "repos/acme/web/issues?type=issues&state=open&sort=latest&assigned_by=theo&limit=50&page=1",
        "repos/acme/web/issues?type=issues&state=open&sort=latest&assigned_by=theo&limit=50&page=1",
      ]);
      expect(page.items.map((item) => item.key)).toEqual(["42"]);
      expect(page.nextCursor).toBeNull();
      const pagedApi = yield* tracker((input) => ({
        stdout: encode([ISSUE]),
        stderr: input.path.includes("page=2")
          ? 'HTTP/1.1 200\nlink: <https://forgejo.test/api/v1/repos/acme/web/issues?page=1>; rel="prev", <https://forgejo.test/api/v1/repos/acme/web/issues?page=1>; rel="first"\nx-total-count: 51\n'
          : 'HTTP/1.1 200\nlink: <https://forgejo.test/api/v1/repos/acme/web/issues?page=2>; rel="next"\nx-total-count: 51\n',
      }));
      const pagedBase = { ...mine, involvement: "all", viewer: "alice", sort: "updated" } as const;
      expect((yield* pagedApi.listIssues(pagedBase)).nextCursor).toBe("2:1");
      expect((yield* pagedApi.listIssues({ ...pagedBase, cursor: "2" })).nextCursor).toBeNull();
      const shortLastPage = yield* tracker(() => ({
        stdout: encode([ISSUE, { ...ISSUE, id: 2, number: 43 }]),
        stderr: "HTTP/1.1 200\nx-total-count: 52\n",
      }));
      expect(
        (yield* shortLastPage.listIssues({ ...pagedBase, cursor: "2" })).nextCursor,
      ).toBeNull();

      const labels = [...ISSUE.labels, { id: 4, name: "p1", color: "ffffff" }];
      const matching = [44, 43, 45].map((number) => ({ ...ISSUE, number, labels }));
      let firstIssueOpen = true;
      const limitedApi = yield* tracker(() => ({
        stdout: encode([ISSUE, ...matching.slice(firstIssueOpen ? 0 : 1)]),
      }));
      const query = { ...pagedBase, labels: ["bug", "p1"], limit: 1 };
      const first = yield* limitedApi.listIssues(query);
      expect(first.items.map((item) => item.key)).toEqual(["44"]);
      const resume = { ...query, cursor: first.nextCursor ?? undefined };
      const second = yield* limitedApi.listIssues(resume);
      expect(second.items.map((item) => item.key)).toEqual(["43"]);
      firstIssueOpen = false;
      const afterClose = yield* limitedApi.listIssues({ ...resume, limit: 2 });
      expect(afterClose.items.map((item) => item.key)).toEqual(["43", "45"]);
      expect(afterClose.nextCursor).toBeNull();
    }),
  );

  it.effect(
    "matches label filters case-insensitively across repo and org spellings and keeps cursors stable",
    () =>
      Effect.gen(function* () {
        const paths: string[] = [];
        let repoLabels = [
          { id: 3, name: "bug", color: "d73a4a" },
          { id: 4, name: "p1", color: "ffffff" },
        ];
        let orgLabels = [{ id: 9, name: "Bug", color: "ff0000" }];
        let failLabels = false;
        let issues = [
          {
            ...ISSUE,
            number: 42,
            labels: [
              { id: 3, name: "bug", color: "d73a4a" },
              { id: 4, name: "p1", color: "ffffff" },
            ],
          },
          {
            ...ISSUE,
            number: 44,
            labels: [
              { id: 9, name: "Bug", color: "ff0000" },
              { id: 4, name: "p1", color: "ffffff" },
            ],
          },
          { ...ISSUE, number: 45, labels: [{ id: 3, name: "bug", color: "d73a4a" }] },
          { ...ISSUE, number: 46, labels: [{ id: 4, name: "p1", color: "ffffff" }] },
        ];
        const api = yield* tracker((input) => {
          paths.push(input.path);
          const [route, query = ""] = input.path.split("?");
          if (route === "repos/acme/web/labels") {
            if (failLabels) {
              return new ForgejoCli.ForgejoCliError({
                command: "fj",
                cwd: "/w",
                detail: "temporary labels outage",
              });
            }
            return {
              stdout: encode(repoLabels),
              stderr: `x-total-count: ${repoLabels.length}\n`,
            };
          }
          if (route === "orgs/acme/labels") {
            return {
              stdout: encode(orgLabels),
              stderr: `x-total-count: ${orgLabels.length}\n`,
            };
          }
          if (route === "repos/acme/web/assignees") {
            return { stdout: encode([{ login: "theo" }]) };
          }
          // Forgejo resolves each comma-separated name case-sensitively and ANDs them.
          const params = new URLSearchParams(query);
          const wanted = params
            .get("labels")
            ?.split(",")
            .filter((name) => name.length > 0);
          const page = Number(params.get("page") ?? "1");
          const filtered =
            wanted === undefined
              ? issues
              : issues.filter((issue) =>
                  wanted.every((name) => issue.labels.some((label) => label.name === name)),
                );
          const slice = filtered.slice((page - 1) * 50, page * 50);
          const more = page * 50 < filtered.length;
          return {
            stdout: encode(slice),
            stderr: more
              ? `link: <https://forgejo.test/api/v1/repos/acme/web/issues?page=${page + 1}>; rel="next"\n`
              : `x-total-count: ${filtered.length}\n`,
          };
        });
        const base = {
          cwd: "/w",
          host: "forgejo.test:3000",
          scope: "acme/web",
          state: "open",
          involvement: "all",
          sort: "updated",
          limit: 50,
        } as const;

        // Only the unambiguous spelling `p1` is sent server-side; `Bug`/`bug` is matched on rows.
        const both = yield* api.listIssues({ ...base, labels: ["Bug", "P1"] });
        expect(both.items.map((item) => item.key)).toEqual(["42", "44"]);
        expect(paths).toEqual([
          "repos/acme/web/labels?limit=50&page=1",
          "orgs/acme/labels?limit=50&page=1",
          "repos/acme/web/issues?type=issues&state=open&sort=recentupdate&labels=p1&limit=50&page=1",
        ]);

        // When every requested label has multiple spellings, omit `labels=` completely.
        paths.length = 0;
        const onlyAmbiguous = yield* api.listIssues({ ...base, labels: ["Bug"] });
        expect(onlyAmbiguous.items.map((item) => item.key)).toEqual(["42", "44", "45"]);
        expect(paths).toEqual([
          "repos/acme/web/labels?limit=50&page=1",
          "orgs/acme/labels?limit=50&page=1",
          "repos/acme/web/issues?type=issues&state=open&sort=recentupdate&limit=50&page=1",
        ]);

        // A label absent from the full scope list short-circuits without hitting /issues.
        paths.length = 0;
        const missing = yield* api.listIssues({ ...base, labels: ["Bug", "missing"] });
        expect(missing).toEqual({ items: [], nextCursor: null });
        expect(paths).toEqual([
          "repos/acme/web/labels?limit=50&page=1",
          "orgs/acme/labels?limit=50&page=1",
        ]);

        // A renamed label is picked up immediately on the next listing without stale cache hits.
        repoLabels = [{ id: 4, name: "P1", color: "ffffff" }];
        orgLabels = [];
        issues = [{ ...ISSUE, number: 47, labels: [{ id: 4, name: "P1", color: "ffffff" }] }];
        paths.length = 0;
        const renamed = yield* api.listIssues({ ...base, labels: ["p1"] });
        expect(renamed.items.map((item) => item.key)).toEqual(["47"]);
        expect(paths.at(-1)).toBe(
          "repos/acme/web/issues?type=issues&state=open&sort=recentupdate&labels=P1&limit=50&page=1",
        );

        // Continuation pages preserve omitted narrowing after /labels recovers between pages.
        issues = [
          ...Array.from({ length: 50 }, (_, index) => ({
            ...ISSUE,
            number: 100 + index,
            labels: [{ id: 8, name: "other", color: "cccccc" }],
          })),
          { ...ISSUE, number: 200, labels: [{ id: 4, name: "P1", color: "ffffff" }] },
        ];
        failLabels = true;
        const firstPage = yield* api.listIssues({ ...base, labels: ["P1"] });
        expect(firstPage.items).toEqual([]);
        expect(firstPage.nextCursor).not.toBeNull();
        failLabels = false;
        paths.length = 0;
        const secondPage = yield* api.listIssues({
          ...base,
          labels: ["P1"],
          cursor: firstPage.nextCursor!,
        });
        expect(secondPage.items.map((item) => item.key)).toEqual(["200"]);
        expect(paths).toEqual([
          "repos/acme/web/issues?type=issues&state=open&sort=recentupdate&limit=50&page=2",
        ]);
      }),
  );

  it.effect("writes organization labels by id, preferring the repository's label of a name", () =>
    Effect.gen(function* () {
      const writes: Array<readonly [string, string, unknown]> = [];
      const api = yield* tracker((input) => {
        const [route] = input.path.split("?");
        if (route === "repos/acme/web/labels") {
          // Simulates a server with [api] MAX_RESPONSE_ITEMS below PAGE_SIZE (2 per page, 5 total, no Link).
          const pages: Record<string, ReadonlyArray<{ id: number; name: string }>> = {
            "page=1": [
              { id: 1, name: "a" },
              { id: 2, name: "b" },
            ],
            "page=2": [
              { id: 3, name: "shared" },
              { id: 4, name: "d" },
            ],
            "page=3": [{ id: 5, name: "repo-p3" }],
          };
          const key = /page=\d+/.exec(input.path)?.[0] ?? "";
          return { stdout: encode(pages[key] ?? []), stderr: "x-total-count: 5\n" };
        }
        if (route === "orgs/acme/labels") {
          return input.path.endsWith("page=1")
            ? {
                stdout: encode([{ id: 99, name: "shared" }]),
                stderr: 'link: <https://forgejo.test/api/v1/orgs/acme/labels?page=2>; rel="next"\n',
              }
            : { stdout: encode([{ id: 102, name: "org-b" }]), stderr: "x-total-count: 2\n" };
        }
        writes.push([input.method ?? "GET", input.path, input.body]);
        return { stdout: "{}" };
      });
      yield* api.update!({
        cwd: "/w",
        host: "forgejo.test",
        scope: "acme/web",
        key: "42",
        labels: ["shared", "repo-p3", "org-b"],
      });
      expect(writes).toEqual([["PUT", "repos/acme/web/issues/42/labels", { labels: [3, 5, 102] }]]);
    }),
  );

  it.effect(
    "treats a personal owner (404) as complete and a forbidden org read (403) as incomplete",
    () =>
      Effect.gen(function* () {
        for (const [reason, httpStatus] of [
          ["not-found", 404],
          ["forbidden", 403],
        ] as const) {
          const paths: string[] = [];
          const issues = [
            { ...ISSUE, number: 50, labels: [{ id: 9, name: "org-bug", color: "ff0000" }] },
            { ...ISSUE, number: 51, labels: [{ id: 3, name: "bug", color: "d73a4a" }] },
            { ...ISSUE, number: 52, labels: [{ id: 10, name: "Bug", color: "ff0000" }] },
          ];
          const api = yield* tracker((input) => {
            paths.push(input.path);
            const [route, query = ""] = input.path.split("?");
            if (route === "orgs/alice/labels") {
              return new ForgejoCli.ForgejoCliError({
                command: "fj",
                cwd: "/w",
                detail: String(httpStatus),
                reason,
                httpStatus,
              });
            }
            if (route === "repos/alice/web/labels") {
              return { stdout: encode([{ id: 3, name: "bug" }]), stderr: "x-total-count: 1\n" };
            }
            if (input.path === "repos/alice/web/assignees") {
              return { stdout: encode([{ login: "alice" }]) };
            }
            const wanted = new URLSearchParams(query)
              .get("labels")
              ?.split(",")
              .filter((name) => name.length > 0);
            return {
              stdout: encode(
                wanted === undefined
                  ? issues
                  : issues.filter((issue) =>
                      wanted.every((name) => issue.labels.some((label) => label.name === name)),
                    ),
              ),
            };
          });
          const candidates = yield* api.listCandidates!({
            cwd: "/w",
            host: "forgejo.test",
            scope: "alice/web",
          });
          expect(candidates.labels.map((label) => label.name)).toEqual(["bug"]);
          expect(candidates.assignees.map((user) => user.login)).toEqual(["alice"]);
          expect(candidates.truncated).toBe(false);

          const base = {
            cwd: "/w",
            host: "forgejo.test",
            scope: "alice/web",
            state: "open",
            involvement: "all",
            sort: "updated",
            limit: 50,
          } as const;
          paths.length = 0;
          const orgLabeled = yield* api.listIssues({ ...base, labels: ["org-bug"] });
          if (httpStatus === 403) {
            // Forbidden org read keeps scope labels incomplete, so `labels=` is omitted and
            // case-insensitive row filtering preserves both org-only labels and hidden case variants.
            expect(orgLabeled.items.map((item) => item.key)).toEqual(["50"]);
            expect(paths.at(-1)).toBe(
              "repos/alice/web/issues?type=issues&state=open&sort=recentupdate&limit=50&page=1",
            );
            // Even when the selected label exactly equals a visible repo label (`bug`), omit
            // `labels=` so issues carrying only an unreadable org variant (`Bug`) are not dropped.
            paths.length = 0;
            const exactSpelling = yield* api.listIssues({ ...base, labels: ["bug"] });
            expect(exactSpelling.items.map((item) => item.key)).toEqual(["51", "52"]);
            expect(paths.at(-1)).toBe(
              "repos/alice/web/issues?type=issues&state=open&sort=recentupdate&limit=50&page=1",
            );
            // Differing-case filter also omits `labels=` while org labels are unreadable.
            paths.length = 0;
            const mixedCase = yield* api.listIssues({ ...base, labels: ["Bug"] });
            expect(mixedCase.items.map((item) => item.key)).toEqual(["51", "52"]);
            expect(paths.at(-1)).toBe(
              "repos/alice/web/issues?type=issues&state=open&sort=recentupdate&limit=50&page=1",
            );
          } else {
            // Personal owner 404 proves no org labels exist, so an unseen label short-circuits.
            expect(orgLabeled).toEqual({ items: [], nextCursor: null });
            expect(paths).toEqual([
              "repos/alice/web/labels?limit=50&page=1",
              "orgs/alice/labels?limit=50&page=1",
            ]);
          }

          const error = yield* Effect.flip(
            api.update!({
              cwd: "/w",
              host: "forgejo.test",
              scope: "alice/web",
              key: "42",
              labels: ["missing"],
            }),
          );
          expect(error.detail).toBe("Forgejo found no label by one of the names given.");
        }
      }),
  );
});
