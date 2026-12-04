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
const TARGET = { cwd: "/w", host: "forgejo.test:3000", scope: "acme/web", key: "42" };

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

  it.effect("cuts the unpaged comments into pages and resolves labels past the first page", () =>
    Effect.gen(function* () {
      const calls: Array<readonly [string, string, unknown]> = [];
      const api = yield* tracker((input) => {
        calls.push([input.method ?? "GET", input.path, input.body]);
        const [route] = input.path.split("?");
        if (route === "user") return { stdout: encode({ login: "julius" }) };
        if (route === "repos/acme/web/issues/42/comments") {
          return {
            stdout: encode(
              Array.from({ length: 51 }, (_, index) => ({
                id: index + 1,
                body: `Comment ${index + 1}`,
                user: { login: "theo" },
                created_at: "2026-07-02T00:00:00Z",
                html_url: "",
              })),
            ),
          };
        }
        if (route === "repos/acme/web/labels") {
          return input.path.endsWith("page=1")
            ? {
                stdout: encode([{ id: 3, name: "bug" }]),
                stderr: 'link: <https://forgejo.test:3000/api/v1/x?page=2>; rel="next"\n',
              }
            : { stdout: encode([{ id: 9, name: "urgent" }]), stderr: "link: \n" };
        }
        return { stdout: "[]" };
      });
      const target = { cwd: "/w", host: "forgejo.test:3000", scope: "acme/web", key: "42" };
      const page = yield* api.getComments({ ...target, cursor: "2" });
      expect(page.comments.map((comment) => comment.id)).toEqual(["51"]);
      expect(page.nextCursor).toBeNull();
      expect(calls[1]?.[1]).toBe("repos/acme/web/issues/42/comments");

      calls.length = 0;
      yield* api.update!({ ...target, labels: ["bug", "urgent"] });
      expect(calls.at(-1)).toEqual(["PUT", "repos/acme/web/issues/42/labels", { labels: [3, 9] }]);
      expect(calls.some(([, path]) => path.startsWith("orgs/"))).toBe(false);
      // A name neither the repository nor its org owns refuses the save before anything is written.
      calls.length = 0;
      const error = yield* Effect.flip(
        api.update!({ ...target, title: "Renamed", labels: ["bug", "missing"] }),
      );
      expect(error.reason).toBe("failed");
      expect(calls.map(([method]) => method)).toEqual(["GET", "GET", "GET"]);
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

  it.effect("does not call a repository with an external issue tracker missing", () =>
    Effect.gen(function* () {
      // Forgejo answers the issue listing with 404 while the repository itself answers 200.
      const api = yield* tracker((input) => {
        const [route] = input.path.split("?");
        if (route === "repos/acme/web") {
          return {
            stdout: encode({
              full_name: "acme/web",
              has_issues: true,
              external_tracker: {
                external_tracker_url: "https://linear.app/acme",
                external_tracker_format: "https://linear.app/acme/issue/{index}",
                external_tracker_style: "alphanumeric",
              },
            }),
          };
        }
        return new ForgejoCli.ForgejoCliError({
          command: "fj",
          cwd: "/w",
          reason: "not-found",
          httpStatus: 404,
          detail: "Forgejo repository or pull request was not found.",
        });
      });
      const result = yield* Effect.result(
        api.listIssues({
          cwd: "/w",
          host: "forgejo.test:3000",
          scope: "acme/web",
          state: "open",
          involvement: "all",
          sort: "updated",
          limit: 50,
        }),
      );
      if (result._tag === "Failure") {
        expect(result.failure.detail).not.toBe("Forgejo repository or pull request was not found.");
        expect(result.failure.reason).not.toBe("not-found");
      } else {
        expect(result.success.items).toEqual([]);
      }
    }),
  );

  it.effect("keeps paging issues when the server caps a page below the requested limit", () =>
    Effect.gen(function* () {
      const pages: Array<number> = [];
      const api = yield* tracker((input) => {
        const page = Number(/page=(\d+)/.exec(input.path)?.[1]);
        pages.push(page);
        const rows = Array.from({ length: 20 }, (_, index) => {
          const number = (page - 1) * 20 + index + 1;
          return {
            ...ISSUE,
            id: number,
            number,
            html_url: `https://forgejo.test:3000/acme/web/issues/${number}`,
          };
        });
        return { stdout: encode(rows), stderr: "HTTP/1.1 200\nx-total-count: 60\n" };
      });
      const base = {
        cwd: "/w",
        host: "forgejo.test:3000",
        scope: "acme/web",
        state: "open",
        involvement: "all",
        viewer: "alice",
        sort: "updated",
        limit: 50,
      } as const;
      const urls: Array<string> = [];
      let cursor: string | null | undefined;
      do {
        const page = yield* api.listIssues({ ...base, ...(cursor ? { cursor } : {}) });
        urls.push(...page.items.map((item) => item.url));
        cursor = page.nextCursor;
      } while (cursor !== null && pages.length < 4);
      expect(pages).toEqual([1, 2, 3]);
      expect(cursor).toBeNull();
      expect(new Set(urls).size).toBe(60);
    }),
  );

  it.effect("offers organization labels as candidates after the repository's own", () =>
    Effect.gen(function* () {
      const api = yield* tracker((input) => {
        const [route] = input.path.split("?");
        if (route === "repos/acme/web/labels") {
          return {
            stdout: encode([{ id: 3, name: "bug", color: "d73a4a" }]),
            stderr: "x-total-count: 1\n",
          };
        }
        if (route === "orgs/acme/labels") {
          return {
            stdout: encode([
              { id: 99, name: "bug", color: "000000" },
              { id: 101, name: "security", color: "ff0000" },
            ]),
            stderr: 'link: <https://forgejo.test/api/v1/orgs/acme/labels?page=2>; rel="next"\n',
          };
        }
        return { stdout: "[]" };
      });
      const candidates = yield* api.listCandidates!({
        cwd: "/w",
        host: "forgejo.test",
        scope: "acme/web",
      });
      expect(candidates.labels).toEqual([
        { name: "bug", color: "d73a4a", description: null },
        { name: "security", color: "ff0000", description: null },
      ]);
      expect(candidates.truncated).toBe(true);
      const totalTruncatedApi = yield* tracker((input) => {
        if (input.path.startsWith("repos/acme/web/labels")) {
          return { stdout: encode([{ id: 3, name: "bug" }]), stderr: "x-total-count: 2\n" };
        }
        if (input.path === "repos/acme/web/assignees") {
          return { stdout: encode([{ login: "alice" }]) };
        }
        return { stdout: "[]", stderr: "x-total-count: 0\n" };
      });
      const totalTruncated = yield* totalTruncatedApi.listCandidates!({
        cwd: "/w",
        host: "forgejo.test",
        scope: "acme/web",
      });
      expect(totalTruncated.truncated).toBe(true);
      expect(totalTruncated.assignees.map((user) => user.login)).toEqual(["alice"]);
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

  it.effect("reads organization labels from the owner when the scope carries a mount path", () =>
    Effect.gen(function* () {
      const writes: Array<readonly [string, string, unknown]> = [];
      const api = yield* tracker((input) => {
        const [route] = input.path.split("?");
        if (route === "orgs/acme/labels") {
          return { stdout: encode([{ id: 101, name: "org-only" }]) };
        }
        if (route === "repos/forgejo/acme/web/labels") return { stdout: "[]" };
        writes.push([input.method ?? "GET", input.path, input.body]);
        return { stdout: "{}" };
      });
      yield* api.update!({
        cwd: "/w",
        host: "forgejo.test",
        scope: "forgejo/acme/web",
        key: "42",
        labels: ["org-only"],
      });
      expect(writes).toEqual([
        ["PUT", "repos/forgejo/acme/web/issues/42/labels", { labels: [101] }],
      ]);
    }),
  );

  it.effect(
    "treats a personal owner (404) or a token without org scope (403) as no org labels",
    () =>
      Effect.gen(function* () {
        for (const [reason, httpStatus] of [
          ["not-found", 404],
          ["forbidden", 403],
        ] as const) {
          const api = yield* tracker((input) => {
            const [route] = input.path.split("?");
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
            return { stdout: "[]" };
          });
          const candidates = yield* api.listCandidates!({
            cwd: "/w",
            host: "forgejo.test",
            scope: "alice/web",
          });
          expect(candidates.labels.map((label) => label.name)).toEqual(["bug"]);
          expect(candidates.assignees.map((user) => user.login)).toEqual(["alice"]);
          expect(candidates.truncated).toBe(false);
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
