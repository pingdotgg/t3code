import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  VcsProcessExitError,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts/vcs";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { firstNonEmptyLine } from "@t3tools/source-control-core/server/discovery";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as ForgejoCli from "./ForgejoCli.ts";
import * as ForgejoMediaFetch from "./forgejoMediaFetch.ts";
import * as ForgejoPullRequestProvider from "./ForgejoPullRequestProvider.ts";
import * as ForgejoSourceControlProvider from "./ForgejoSourceControlProvider.ts";

const onPath = (command: string) => `/usr/bin/${command}`;

const processOutput = TestSourceControlHost.processOutput;

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const requestJson = (request: HttpClientRequest.HttpClientRequest): unknown => {
  assert.strictEqual(request.body._tag, "Uint8Array");
  return request.body._tag === "Uint8Array"
    ? decodeJson(new TextDecoder().decode(request.body.body))
    : undefined;
};
const encodeJsonEffect = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

it.effect("publishes to the signed-in user's account whatever case its owner is typed in", () => {
  const requests: string[] = [];
  const client = HttpClient.make((request) => {
    requests.push(`${request.method} ${request.url}`);
    const body = request.url.endsWith("/api/v1/user")
      ? { login: "Alice" }
      : {
          full_name: "Alice/project",
          clone_url: "https://forgejo.test/Alice/project.git",
          ssh_url: "git@forgejo.test:Alice/project.git",
        };
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(encodeJson(body))));
  });
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const provider = yield* ForgejoSourceControlProvider.make.pipe(
      Effect.provideService(ForgejoCli.ForgejoCli, cli),
    );
    yield* provider.createRepository({
      cwd: "/repo",
      repository: "alice/project",
      visibility: "private",
    });
    assert.deepStrictEqual(requests, [
      "GET https://forgejo.test/api/v1/user",
      "POST https://forgejo.test/api/v1/user/repos",
    ]);
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () =>
          Effect.succeed(
            encodeJson({
              hosts: {
                "forgejo.test": { type: "Application", token: "test-token" },
              },
            }),
          ),
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            assert.strictEqual(input.command, "fj");
            assert.deepStrictEqual(input.args, ["--host", "https://forgejo.test", "whoami"]);
            return Effect.succeed(processOutput(""));
          },
        },
      }),
    ),
  );
});

const requiredChecksPullRequest = {
  number: 7,
  title: "Required checks",
  body: "",
  html_url: "https://forgejo.test/acme/web/pulls/7",
  user: { login: "maria" },
  state: "open",
  merged: false,
  head: { ref: "feature", sha: "head", repo: null },
  base: { ref: "release/1.x", sha: "base", repo: null },
  created_at: "2026-10-12T00:00:00Z",
  updated_at: "2026-10-12T00:00:00Z",
  closed_at: null,
  merged_at: null,
  labels: [],
};
const requiredChecksStatuses = [
  ["ci/required-build", "success"],
  ["ci/optional-lint", "failure"],
].map(([context, status]) => ({
  context,
  status,
  description: null,
  target_url: null,
  updated_at: "2026-10-12T00:00:00Z",
}));

const requiredChecksInput = {
  cwd: "/repo",
  repository: "acme/web",
  host: "forgejo.test",
  number: 7,
};
const requiredChecksLayer = (
  branch: Effect.Effect<unknown, ForgejoCli.ForgejoCliError>,
  statuses = requiredChecksStatuses,
  pull: Readonly<Record<string, unknown>> = requiredChecksPullRequest,
) =>
  Layer.mock(ForgejoCli.ForgejoCli)({
    api: (input) => {
      const [path, query] = input.path.split("?");
      const respond = (response: unknown) =>
        encodeJsonEffect(response).pipe(Effect.orDie, Effect.map(processOutput));
      switch (path) {
        case "repos/acme/web/pulls/7":
          return respond(pull);
        case "repos/acme/web/statuses/head":
          return respond(new URLSearchParams(query).get("page") === "1" ? statuses : []);
        case "repos/acme/web/branches/release/1.x":
          return Effect.flatMap(branch, respond);
        case "repos/acme/web":
          return respond({ full_name: "acme/web", permissions: { push: true, admin: false } });
        case "user":
          return respond({ login: "maria" });
        case "repos/acme/web/issues/7/timeline":
          return respond([]);
        default:
          return Effect.die(`Unexpected Forgejo request: ${input.path}`);
      }
    },
  });

it.effect.each([
  ["ci/required-*", "ci/required-deploy"],
  ["ci/{required,gated}-[a-z]*", "ci/{deploy,release}"],
] as const)(
  "marks checks matching %s required and keeps missing %s pending",
  ([pattern, missing]) =>
    Effect.gen(function* () {
      const provider = yield* ForgejoPullRequestProvider.make;
      const readChecks = provider.getChangeRequestChecks;
      if (readChecks === undefined) return yield* Effect.die("checks read missing");
      const summary = yield* readChecks(requiredChecksInput);
      const detail = yield* provider.getChangeRequest(requiredChecksInput);
      for (const checks of [summary.checks, detail.checks]) {
        assert.deepStrictEqual(
          checks.map((check) => [check.name, check.status, check.required]),
          [
            ["ci/optional-lint", "failure", undefined],
            ["ci/required-build", "success", true],
            [missing, "pending", true],
          ],
        );
      }
    }).pipe(
      Effect.provide(
        requiredChecksLayer(
          Effect.succeed({
            name: "release/1.x",
            protected: true,
            enable_status_check: true,
            status_check_contexts: [pattern, missing, missing],
          }),
        ),
      ),
    ),
);

it.effect.each([
  ["wildcard alternative", "ci/{required-*,gate}"],
  ["deeply nested braces", `${"{".repeat(1499)}xx${"}".repeat(1499)}`],
] as const)("keeps a brace pattern with %s pending", ([, pattern]) =>
  Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const { checks } = yield* provider.getChangeRequest(requiredChecksInput);
    assert.deepStrictEqual(
      checks.map((check) => [check.name, check.status, check.required, check.description]),
      [
        ["ci/required-build", "success", undefined, null],
        ["ci/optional-lint", "success", undefined, null],
        [pattern, "pending", undefined, "Required check pattern cannot be evaluated."],
      ],
    );
  }).pipe(
    Effect.provide(
      requiredChecksLayer(
        Effect.succeed({
          name: "release/1.x",
          protected: true,
          enable_status_check: true,
          status_check_contexts: [pattern],
        }),
        requiredChecksStatuses.map((status) => ({ ...status, status: "success" })),
      ),
    ),
  ),
);

const forgejoMergeProvider = (repository: Effect.Effect<string, ForgejoCli.ForgejoCliError>) => {
  const writes: Array<ForgejoCli.ForgejoApiInput> = [];
  const provider = ForgejoPullRequestProvider.make.pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) => {
          if (input.method !== undefined && input.method !== "GET") writes.push(input);
          return (input.path === "repos/reviewer/project" ? repository : Effect.succeed("")).pipe(
            Effect.map((stdout) => ({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout,
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            })),
          );
        },
      }),
    ),
  );
  return { provider, writes };
};
const forgejoMergeInput = {
  cwd: "/forgejo",
  repository: "reviewer/project",
  host: "forge.example:3000",
  number: 1,
  action: "merge",
  mergeMethod: "squash",
} as const;

it.effect("follows the Forgejo repository's delete-branch-after-merge setting", () =>
  Effect.gen(function* () {
    for (const [setting, deleteBranch] of [
      [{ default_delete_branch_after_merge: true }, true],
      [{ default_delete_branch_after_merge: false }, false],
      [{}, false],
    ] as const) {
      const { provider, writes } = forgejoMergeProvider(
        Effect.succeed(JSON.stringify({ full_name: "reviewer/project", ...setting })),
      );
      yield* (yield* provider).runAction(forgejoMergeInput);
      assert.deepStrictEqual(
        writes.map((write) => [write.path, write.body]),
        [
          [
            "repos/reviewer/project/pulls/1/merge",
            { Do: "squash", delete_branch_after_merge: deleteBranch },
          ],
        ],
        `repository setting ${JSON.stringify(setting)}`,
      );
    }
    const { provider, writes } = forgejoMergeProvider(
      Effect.succeed(JSON.stringify({ full_name: "reviewer/project" })),
    );
    yield* (yield* provider).runAction({ ...forgejoMergeInput, expectedHeadSha: "0a1b2c3d4" });
    assert.deepStrictEqual(writes[0]?.body, {
      Do: "squash",
      delete_branch_after_merge: false,
      head_commit_id: "0a1b2c3d4",
    });
  }),
);

it.effect.each([
  ["Ready", false, true, false, "mergeable"],
  ["Draft", true, false, true, "unknown"],
] as const)(
  "reads Forgejo mergeability for %s (draft=%s, mergeable=%s) across list, summary and detail",
  ([title, draft, mergeable, isDraft, mergeability]) => {
    const pr = {
      number: 42,
      title,
      body: "",
      html_url: "https://forgejo.test/maria/project/pulls/42",
      user: { login: "maria" },
      state: "open",
      merged: false,
      ...(draft === undefined ? {} : { draft }),
      ...(mergeable === undefined ? {} : { mergeable }),
      head: { ref: "feature", sha: "head", repo: null },
      base: { ref: "main", sha: "base", repo: null },
      created_at: "2026-09-16T00:00:00Z",
      updated_at: "2026-09-16T00:00:00Z",
      closed_at: null,
      merged_at: null,
      labels: [
        { id: 1, name: "bug", color: "ee0701", description: "Something is broken" },
        { id: 2, name: "triage", color: "c5def5", description: "" },
      ],
    };
    const requests: string[] = [];
    return Effect.gen(function* () {
      const provider = yield* ForgejoPullRequestProvider.make;
      const readSummary = provider.getChangeRequestSummary;
      if (readSummary === undefined) return yield* Effect.die("summary read missing");
      const readPreview = provider.getChangeRequestPreview;
      if (readPreview === undefined) return yield* Effect.die("preview read missing");
      const input = { cwd: "/repo", repository: "maria/project", host: "forgejo.test", number: 42 };
      const preview = yield* readPreview(input);
      assert.deepStrictEqual(requests, ["repos/maria/project/pulls/42"]);
      assert.strictEqual(preview.isDraft, isDraft);
      assert.strictEqual(preview.title, title);
      assert.strictEqual(preview.state, "open");
      assert.strictEqual(preview.number, 42);
      assert.strictEqual(preview.url, pr.html_url);
      assert.deepStrictEqual(preview.author, { login: "maria", name: null, avatarUrl: null });
      assert.strictEqual(preview.createdAt, "2026-09-16T00:00:00.000Z");
      const list = yield* provider.listChangeRequests({
        ...input,
        state: "open",
        involvement: "all",
        viewer: "maria",
        limit: 10,
      });
      const summary = yield* readSummary(input);
      const detail = yield* provider.getChangeRequest(input);
      assert.strictEqual(list.items.length, 1);
      assert.strictEqual(detail.headSha, "head");
      assert.deepStrictEqual(detail.labels, [
        { name: "bug", color: "ee0701", description: "Something is broken" },
        { name: "triage", color: "c5def5", description: null },
      ]);
      for (const result of [list.items[0]!, summary, detail]) {
        assert.strictEqual(result.mergeability, mergeability);
        assert.strictEqual(result.isDraft, isDraft);
      }
    }).pipe(
      Effect.provide(
        Layer.mock(ForgejoCli.ForgejoCli)({
          api: (input) => {
            requests.push(input.path);
            const [path, query] = input.path.split("?");
            let response: unknown;
            switch (path) {
              case "repos/maria/project/pulls":
                response = new URLSearchParams(query).get("page") === "1" ? [pr] : [];
                break;
              case "repos/maria/project/pulls/42":
                response = pr;
                break;
              case "repos/maria/project":
                response = { full_name: "maria/project", permissions: { push: true, admin: true } };
                break;
              case "user":
                response = pr.user;
                break;
              case "repos/maria/project/statuses/head":
                response = [];
                break;
              case "repos/maria/project/branches/main":
                response = { name: "main", protected: false };
                break;
              case "repos/maria/project/issues/42/timeline":
                response = [];
                break;
              default:
                return Effect.die(`Unexpected Forgejo request: ${input.path}`);
            }
            return encodeJsonEffect(response).pipe(Effect.orDie, Effect.map(processOutput));
          },
        }),
      ),
    );
  },
);

it.effect("asks Forgejo for one required label by id and the author by login", () => {
  const paths: Array<string> = [];
  return Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    yield* provider.listChangeRequests({
      cwd: "/repo",
      repository: "maria/project",
      host: "forgejo.test",
      state: "open",
      involvement: "all",
      viewer: "maria",
      limit: 10,
      filters: { labels: [["size:S", "size:M"], ["Bug"]], author: "@me" },
    });
    const listing = paths.find((path) => path.startsWith("repos/maria/project/pulls?"));
    const params = new URLSearchParams(listing?.split("?")[1]);
    assert.deepStrictEqual(params.getAll("labels"), ["7"]);
    assert.strictEqual(params.get("poster"), "maria");
  }).pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) => {
          paths.push(input.path);
          const response = input.path.startsWith("repos/maria/project/labels")
            ? [{ id: 7, name: "bug" }]
            : [];
          return encodeJsonEffect(response).pipe(Effect.orDie, Effect.map(processOutput));
        },
      }),
    ),
  );
});

it.effect.each([{ query: undefined, count: 3 }])(
  "reads all $count assignees once for author query '$query'",
  ({ query, count }) => {
    const paths: string[] = [];
    const users = Array.from({ length: count }, (_, index) => ({ login: `dev-${index}` }));
    return Effect.gen(function* () {
      const provider = yield* ForgejoPullRequestProvider.make;
      const search = provider.searchRepositoryAuthors;
      if (search === undefined) return yield* Effect.die("author search missing");
      const found = yield* search({
        cwd: "/repo",
        repository: "maria/project",
        host: "forgejo.test",
        ...(query === undefined ? {} : { query }),
      });
      assert.strictEqual(paths.length, 1);
      assert.deepStrictEqual(found, {
        items: users.map(({ login }) => ({ login, name: null, avatarUrl: null })),
        truncated: false,
      });
    }).pipe(
      Effect.provide(
        Layer.mock(ForgejoCli.ForgejoCli)({
          api: (input) => {
            paths.push(input.path);
            assert.strictEqual(input.path.split("?")[0], "repos/maria/project/assignees");
            // Forgejo ignores paging here: every page is the full list, with no Link header.
            return encodeJsonEffect(users).pipe(Effect.orDie, Effect.map(processOutput));
          },
        }),
      ),
    );
  },
);

it.effect("loads Forgejo pull request references from files and commits views", () =>
  Effect.gen(function* () {
    const provider = yield* ForgejoSourceControlProvider.make;
    for (const reference of [
      "42",
      "#42",
      "42\u00a0",
      "#42\u00a0",
      "https://forgejo.test/maria/project/pulls/42",
      "https://forgejo.test/maria/project/pulls/42/",
      "https://forgejo.test/maria/project/pulls/42/files?w=1#diff-1",
      "http://forgejo.test:3000/git/maria/project/pulls/42/commits",
    ]) {
      const result = yield* provider.getChangeRequest({ cwd: "/repo", reference });
      assert.strictEqual(result.number, 42);
      assert.strictEqual(result.title, "Forgejo view reference");
      assert.strictEqual(result.headSha, "head");
    }
    const invalid = yield* provider
      .getChangeRequest({
        cwd: "/repo",
        reference: "https://forgejo.test/maria/project/pulls/42invalid/files",
      })
      .pipe(Effect.result);
    assert.strictEqual(invalid._tag, "Failure");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
        TestSourceControlHost.layer({ process: {} }),
        Layer.mock(ForgejoCli.ForgejoCli)({
          resolveRepository: () =>
            Effect.succeed({
              login: "work",
              repository: "maria/project",
              baseUrl: "https://forgejo.test",
            }),
          api: (input) => {
            assert.strictEqual(input.path, "repos/maria/project/pulls/42");
            return encodeJsonEffect({
              number: 42,
              title: "Forgejo view reference",
              html_url: "https://forgejo.test/maria/project/pulls/42",
              state: "open",
              merged: false,
              base: { ref: "main", sha: "base", repo: null },
              head: { ref: "feature", sha: "head", repo: null },
            }).pipe(Effect.orDie, Effect.map(processOutput));
          },
        }),
      ),
    ),
  ),
);

it.effect("reads only the changed front of a Gitea pull request list it has read before", () => {
  const repo = { full_name: "maria/project", owner: { login: "maria" } };
  const fork = { full_name: "Alice/renamed", owner: { login: "Alice" } };
  const pull = (number: number, updatedSecond: number, head: string, state = "open") => ({
    number,
    title: `PR ${number}`,
    html_url: `https://forgejo.test/maria/project/pulls/${number}`,
    state,
    merged: false,
    updated_at: `2026-10-12T00:0${Math.floor(updatedSecond / 60)}:${String(updatedSecond % 60).padStart(2, "0")}Z`,
    base: { ref: number === 5 ? "release" : "main", label: "main", sha: "base", repo },
    head: { ref: head, label: head, sha: "h", repo: number === 5 ? fork : repo },
  });
  // Newest update first, as `sort=recentupdate` returns them. PR 5 sits on the last page.
  let pulls = Array.from({ length: 120 }, (_, index) =>
    pull(120 - index, 120 - index, 120 - index === 5 ? "feature" : `other-${120 - index}`),
  );
  // List pages read; a match is also read once by number before it is returned.
  let requests = 0;
  return Effect.gen(function* () {
    const provider = yield* ForgejoSourceControlProvider.make;
    const find = (headSelector: string) =>
      provider
        .listChangeRequests({ cwd: "/repo", headSelector, state: "all" })
        .pipe(Effect.map((found) => found.map((pr) => [pr.number, pr.state])));

    assert.deepStrictEqual(yield* find("alice:feature"), [[5, "open"]]);
    assert.strictEqual(requests, 4);

    pulls = [pull(121, 202, "later"), pull(5, 201, "feature", "closed"), ...pulls].filter(
      (entry, index, all) => all.findIndex((other) => other.number === entry.number) === index,
    );
    assert.deepStrictEqual(yield* find("later"), [[121, "open"]]);
    assert.deepStrictEqual(yield* find("alice:feature"), [[5, "closed"]]);
    assert.strictEqual(requests, 6);

    // Deleting a pull request moves nothing in the list.
    pulls = pulls.filter((entry) => entry.number !== 121);
    assert.deepStrictEqual(yield* find("later"), []);
    assert.strictEqual(requests, 7);

    pulls = pulls.filter((entry) => entry.number !== 120);
    yield* TestClock.adjust("1 hour");
    assert.deepStrictEqual(yield* find("other-120"), []);
    assert.strictEqual(requests, 11);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
        TestSourceControlHost.layer({ process: {} }),
        Layer.mock(ForgejoCli.ForgejoCli)({
          resolveRepository: () =>
            Effect.succeed({
              login: "work",
              repository: "maria/project",
              baseUrl: "https://forgejo.test",
            }),
          api: (input) => {
            const single = /\/pulls\/(\d+)$/.exec(input.path)?.[1];
            if (single !== undefined) {
              const found = pulls.find((entry) => entry.number === Number(single));
              return found
                ? encodeJsonEffect(found).pipe(Effect.orDie, Effect.map(processOutput))
                : Effect.fail(
                    new ForgejoCli.ForgejoCliError({
                      command: "gt",
                      cwd: input.cwd,
                      httpStatus: 404,
                      detail: "Forgejo API request failed (HTTP 404): Not Found",
                    }),
                  );
            }
            requests++;
            const page = Number(new URLSearchParams(input.path.split("?")[1]).get("page"));
            return encodeJsonEffect(pulls.slice((page - 1) * 50, page * 50)).pipe(
              Effect.orDie,
              Effect.map(processOutput),
            );
          },
        }),
      ),
    ),
  );
});

it.effect("finds a merged Forgejo pull request whose head branch was deleted", () =>
  Effect.gen(function* () {
    const provider = yield* ForgejoSourceControlProvider.make;
    const found = yield* provider.listChangeRequests({
      cwd: "/repo",
      headSelector: "feature",
      state: "merged",
    });
    assert.deepStrictEqual(
      found.map((pr) => [pr.number, pr.headRefName]),
      [[7, "feature"]],
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
        TestSourceControlHost.layer({ process: {} }),
        Layer.mock(ForgejoCli.ForgejoCli)({
          resolveRepository: () =>
            Effect.succeed({
              login: "work",
              repository: "maria/project",
              baseUrl: "https://forgejo.test",
            }),
          api: (input) => {
            const repo = { full_name: "maria/project", owner: { login: "maria" } };
            const page = new URLSearchParams(input.path.split("?")[1]).get("page");
            return encodeJsonEffect(
              page === "1"
                ? [
                    {
                      number: 7,
                      title: "Merged feature",
                      html_url: "https://forgejo.test/maria/project/pulls/7",
                      state: "closed",
                      merged: true,
                      merged_at: "2026-10-12T00:00:00Z",
                      base: { ref: "main", label: "main", sha: "base", repo },
                      head: { ref: "refs/pull/7/head", label: "feature", sha: "head", repo },
                    },
                    {
                      number: 8,
                      title: "Merged from a deleted fork",
                      html_url: "https://forgejo.test/maria/project/pulls/8",
                      state: "closed",
                      merged: true,
                      merged_at: "2026-10-11T00:00:00Z",
                      base: { ref: "main", label: "main", sha: "base", repo },
                      head: { ref: "refs/pull/8/head", label: "feature", sha: "fork", repo: null },
                    },
                    {
                      number: 9,
                      title: "AGit topic",
                      html_url: "https://forgejo.test/maria/project/pulls/9",
                      state: "closed",
                      merged: true,
                      merged_at: "2026-10-10T00:00:00Z",
                      flow: 1,
                      base: { ref: "main", label: "main", sha: "base", repo },
                      head: { ref: "refs/pull/9/head", label: "feature", sha: "topic", repo },
                    },
                  ]
                : [],
            ).pipe(Effect.orDie, Effect.map(processOutput));
          },
        }),
      ),
    ),
  ),
);

it.effect(
  "loads Forgejo reactions on comments, reviews and inline threads and resolves review mutations",
  () => {
    const user = { login: "maria" };
    const review = {
      id: 8,
      body: "review body",
      user,
      state: "COMMENT",
      submitted_at: "2026-09-12T00:00:00Z",
      html_url: "https://forgejo.test/maria/project/pulls/2#issuecomment-37",
      comments_count: 4,
    };
    const otherReview = {
      ...review,
      id: 9,
      submitted_at: "2026-09-13T00:00:00Z",
      html_url: "",
      comments_count: 1,
    };
    const comment = { id: 12, body: "ordinary", user, created_at: review.submitted_at };
    const inline = {
      ...comment,
      id: 38,
      body: "inline",
      path: "file.ts",
      position: 1,
      original_position: 0,
      commit_id: "head",
      original_commit_id: "head",
      resolver: null,
    };
    const responses: Record<string, unknown> = {
      user,
      "repos/maria/project/issues/2/comments": [comment],
      "repos/maria/project/pulls/2/reviews": [review, otherReview],
      "repos/maria/project/pulls/2/reviews/8": review,
      "repos/maria/project/pulls/2/reviews/9": otherReview,
      "repos/maria/project/pulls/2/commits": [],
      "repos/maria/project/issues/2/reactions": [],
      // Line 1 is resolved and has a reply. Lines 1-3 and line 3 are one open conversation.
      "repos/maria/project/pulls/2/reviews/8/comments": [
        { ...inline, resolver: user },
        { ...inline, id: 39 },
        { ...inline, id: 40, extra_lines_count: 2 },
        { ...inline, id: 41, position: 3, extra_lines_count: 0 },
      ],
      "repos/maria/project/pulls/2/reviews/9/comments": [{ ...inline, id: 42 }],
      "repos/maria/project/issues/comments/12/reactions": [{ content: "+1", user }],
      "repos/maria/project/issues/comments/37/reactions": [{ content: "heart", user }],
      "repos/maria/project/issues/comments/38/reactions": [
        { content: "rocket", user: { login: "reviewer" } },
      ],
      "repos/maria/project/issues/comments/39/reactions": [],
      "repos/maria/project/issues/comments/40/reactions": [],
      "repos/maria/project/issues/comments/41/reactions": [],
      "repos/maria/project/issues/comments/42/reactions": [],
    };
    const writes: ForgejoCli.ForgejoApiInput[] = [];
    let reactionReads = 0;
    return Effect.gen(function* () {
      const provider = yield* ForgejoPullRequestProvider.make;
      const input = { cwd: "/repo", repository: "maria/project", host: "forgejo.test", number: 2 };
      const activity = yield* provider.getChangeRequestActivity(input);
      assert.deepStrictEqual(
        activity.comments.slice(0, 3).map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          reactions: entry.reactions,
        })),
        [
          {
            id: "12",
            kind: "issue-comment",
            reactions: [{ content: "thumbs-up", count: 1, actors: [], viewerHasReacted: true }],
          },
          {
            id: "review:8",
            kind: "review",
            reactions: [{ content: "heart", count: 1, actors: [], viewerHasReacted: true }],
          },
          {
            id: "38",
            kind: "review-comment",
            reactions: [
              { content: "rocket", count: 1, actors: ["reviewer"], viewerHasReacted: false },
            ],
          },
        ],
      );
      assert.deepStrictEqual(
        activity.reviewThreads.map(({ id, isResolved, comments }) => ({
          id,
          isResolved,
          comments: comments.map((entry) => entry.id),
        })),
        [
          { id: "38", isResolved: true, comments: ["38", "39"] },
          { id: "40", isResolved: false, comments: ["40", "41"] },
          { id: "42", isResolved: false, comments: ["42"] },
        ],
      );
      assert.deepStrictEqual(activity.reviewThreads[0]?.comments[0], activity.comments[2]);
      for (const reacted of [true, false]) {
        yield* provider.setReaction({ ...input, subjectId: "review:8", content: "heart", reacted });
        yield* provider.setReaction({ ...input, subjectId: "38", content: "rocket", reacted });
      }
      assert.deepStrictEqual(
        writes.map(({ path, method, body }) => ({ path, method, body })),
        [
          {
            path: "repos/maria/project/issues/comments/37/reactions",
            method: "POST",
            body: { content: "heart" },
          },
          {
            path: "repos/maria/project/issues/comments/38/reactions",
            method: "POST",
            body: { content: "rocket" },
          },
          {
            path: "repos/maria/project/issues/comments/37/reactions",
            method: "DELETE",
            body: { content: "heart" },
          },
          {
            path: "repos/maria/project/issues/comments/38/reactions",
            method: "DELETE",
            body: { content: "rocket" },
          },
        ],
      );
      const missing = yield* provider
        .setReaction({ ...input, subjectId: "review:9", content: "heart", reacted: true })
        .pipe(Effect.result);
      assert.strictEqual(missing._tag, "Failure");
      if (missing._tag === "Failure") assert.include(missing.failure.detail, "comment ID");
      assert.strictEqual(writes.length, 4);
      responses["repos/maria/project/pulls/2/reviews/8/comments"] = Array.from(
        { length: 501 },
        (_, index) => ({ ...inline, id: 1000 + index, position: 1 + index }),
      );
      for (let index = 0; index < 500; index++) {
        responses[`repos/maria/project/issues/comments/${1000 + index}/reactions`] = [];
      }
      reactionReads = 0;
      const bounded = yield* provider.getChangeRequestActivity(input);
      assert.strictEqual(bounded.reviewThreads.length, 500);
      assert.strictEqual(
        bounded.comments.filter((entry) => entry.kind === "review-comment").length,
        500,
      );
      assert.strictEqual(bounded.commentsTruncated, true);
      assert.strictEqual(reactionReads, 502);
    }).pipe(
      Effect.provide(
        Layer.mock(ForgejoCli.ForgejoCli)({
          api: (input) => {
            if (input.method) {
              writes.push(input);
              return Effect.succeed(processOutput("{}"));
            }
            const path = input.path.split("?")[0]!;
            if (/\/issues\/comments\/\d+\/reactions$/.test(path)) reactionReads++;
            assert.ok(Object.hasOwn(responses, path), `Unexpected Forgejo request: ${path}`);
            const page = Number(new URLSearchParams(input.path.split("?")[1]).get("page"));
            return encodeJsonEffect(page > 1 ? [] : responses[path]).pipe(
              Effect.orDie,
              Effect.map(processOutput),
            );
          },
        }),
      ),
    );
  },
);

it.effect("lists each Forgejo assignee once as a reviewer candidate", () => {
  const paths: string[] = [];
  return Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const result = yield* provider.listReviewerCandidates(requiredChecksInput);
    assert.deepStrictEqual(
      result.candidates.map((candidate) => [candidate.id, candidate.isRequested]),
      [
        ["ana", true],
        ["noor", false],
      ],
    );
    assert.strictEqual(result.truncated, false);
    assert.strictEqual(paths.filter((path) => path.includes("/assignees")).length, 1);
  }).pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) => {
          paths.push(input.path);
          const respond = (response: unknown) =>
            encodeJsonEffect(response).pipe(Effect.orDie, Effect.map(processOutput));
          switch (input.path.split("?")[0]) {
            case "repos/acme/web/pulls/7":
              return respond({
                ...requiredChecksPullRequest,
                requested_reviewers: [{ login: "ana" }],
              });
            // Forgejo ignores paging here: every page is the full list, with no Link header.
            case "repos/acme/web/assignees":
              return respond([{ login: "maria" }, { login: "ana" }, { login: "noor" }]);
            default:
              return Effect.die(`Unexpected Forgejo request: ${input.path}`);
          }
        },
      }),
    ),
  );
});

it.effect("discovers Forgejo accounts and retains the server port", () =>
  Effect.gen(function* () {
    const auth = ForgejoSourceControlProvider.discovery.parseAuth(
      processOutput(
        yield* encodeJsonEffect([
          {
            host: "http://forgejo.local:3000",
            user: "maria",
            active: true,
            verified: true,
            error: null,
          },
        ]),
      ),
    );
    assert.deepStrictEqual(
      firstNonEmptyLine("\u001b[1mgt version 2.0.0 (2026-11-18)\u001b[0m\n"),
      Option.some("gt version 2.0.0 (2026-11-18)"),
    );
    assert.strictEqual(auth.status, "authenticated");
    assert.deepStrictEqual(auth.account, Option.some("maria"));
    assert.deepStrictEqual(auth.host, Option.some("forgejo.local:3000"));
    const revoked = ForgejoSourceControlProvider.discovery.parseAuth(
      processOutput(
        encodeJson([
          {
            host: "http://forgejo.local:3000",
            user: "maria",
            active: true,
            verified: false,
            error: "authentication rejected by http://forgejo.local:3000; run gt auth login",
          },
        ]),
      ),
    );
    assert.strictEqual(revoked.status, "unauthenticated");
    const unreachable = ForgejoSourceControlProvider.discovery.parseAuth(
      processOutput(
        encodeJson([
          {
            host: "http://forgejo.local:3000",
            user: "maria",
            active: true,
            verified: false,
            error: "cannot reach http://forgejo.local:3000 (connection refused)",
          },
        ]),
      ),
    );
    assert.strictEqual(unreachable.status, "unknown");
    const unreadable = ForgejoSourceControlProvider.discovery.parseAuth(
      processOutput("", {
        stderr: "Error: hosts.yml: yaml: line 3: could not find expected ':'\n",
      }),
    );
    assert.strictEqual(unreadable.status, "unknown");
    assert.strictEqual(
      ForgejoSourceControlProvider.discovery.parseAuth(processOutput("[]")).status,
      "unauthenticated",
    );
    const refined = ForgejoSourceControlProvider.discovery.refineUnknownRemote({
      cwd: "/repo",
      context: {
        provider: {
          kind: SourceControlProviderKind.make("unknown"),
          name: "forgejo.local",
          baseUrl: "https://forgejo.local",
        },
        remoteName: "origin",
        remoteUrl: "git@forgejo.local:maria/project.git",
      },
      auth: processOutput(
        yield* encodeJsonEffect([
          { host: "http://forgejo.local:3000", user: "maria", active: true },
        ]),
      ),
    });
    assert.deepStrictEqual(refined, {
      kind: SourceControlProviderKind.make("forgejo"),
      name: "Forgejo / Gitea",
      baseUrl: "http://forgejo.local:3000",
    });
  }),
);

it.effect("reads the HTTP status of a request gt fails", () =>
  Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const result = yield* cli
      .api({
        cwd: "/repo",
        repository: "http://forgejo.local:3000/maria/project",
        path: "repos/maria/project/pulls/42",
        method: "PATCH",
        body: { state: "closed" },
      })
      .pipe(Effect.result);
    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure")
      assert.strictEqual(
        result.failure.detail,
        "Forgejo repository or pull request was not found.",
      );
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(false),
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => {
        throw new Error("gt must handle its own HTTP request");
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            if (input.args[0] === "api") {
              assert.strictEqual(input.stdin, '{"state":"closed"}');
              assert.deepStrictEqual(input.args.slice(0, 6), [
                "api",
                "--include",
                "--host",
                "http://forgejo.local:3000",
                "--user",
                "maria",
              ]);
              assert.strictEqual(input.allowNonZeroExit, true);
              assert.include(
                input.args,
                "http://forgejo.local:3000/api/v1/repos/maria/project/pulls/42",
              );
            }
            return Effect.succeed(
              input.args[0] === "auth"
                ? processOutput(
                    encodeJson([
                      { host: "http://forgejo.local:3000", user: "maria", active: true },
                    ]),
                  )
                : processOutput('{"message":"not found"}', {
                    stderr:
                      "HTTP/1.1 404 Not Found\n\nError: not found (HTTP 404 PATCH /api/v1/repos/maria/project/pulls/42)\n",
                    exitCode: ChildProcessSpawner.ExitCode(1),
                  }),
            );
          },
        },
      }),
    ),
  ),
);

it.effect("sends a repository named without its server where Settings says it goes", () => {
  const three = "http://forgejo.local:3000";
  const four = "http://forgejo.local:4000";
  let servers = [three, four];
  let defaultHost = four;
  const asked: Array<string> = [];
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const spec = yield* ForgejoSourceControlProvider.makeDiscovery.pipe(
      Effect.provideService(ForgejoCli.ForgejoCli, cli),
    );
    assert.strictEqual(spec.type, "managed-cli");
    if (spec.type !== "managed-cli") return;
    const resolve = cli
      .resolveRepository({ cwd: "/new", repository: "maria/new" })
      .pipe(Effect.result);

    // Several servers: gt's default instance, for the request and in Settings.
    const toDefault = yield* resolve;
    assert.strictEqual(toDefault._tag === "Success" && toDefault.success.baseUrl, four);
    assert.deepStrictEqual(
      (yield* spec.probe("/new")).auth.host,
      Option.some("forgejo.local:4000"),
    );

    // A default without an account decides nothing, and both say what to set.
    defaultHost = "http://gone.local";
    const undecided = yield* resolve;
    assert.strictEqual(
      undecided._tag === "Failure" && undecided.failure.detail,
      ForgejoCli.NO_DEFAULT_GT_SERVER,
    );
    const unsettled = (yield* spec.probe("/new")).auth;
    assert.strictEqual(unsettled.status, "unknown");
    assert.deepStrictEqual(unsettled.detail, Option.some(ForgejoCli.NO_DEFAULT_GT_SERVER));

    // One server answers for itself, whatever the default says, and gt is not asked for it.
    servers = [three];
    asked.length = 0;
    const only = yield* resolve;
    assert.strictEqual(only._tag === "Success" && only.success.baseUrl, three);
    assert.deepStrictEqual(
      (yield* spec.probe("/new")).auth.host,
      Option.some("forgejo.local:3000"),
    );
    assert.notInclude(asked, "config");
  }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, "/home/maria"),
    Effect.provideService(SpawnExecutableResolution, (command) =>
      command === "gt" ? onPath(command) : undefined,
    ),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({ exists: () => Effect.succeed(false) }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => {
        throw new Error("gt must handle its own HTTP request");
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            if (input.command === "git")
              return Effect.succeed(
                processOutput("", { exitCode: ChildProcessSpawner.ExitCode(2) }),
              );
            asked.push(input.args[0] ?? "");
            return Effect.succeed(
              processOutput(
                input.args[0] === "version"
                  ? "gt version 2.0.0 (2026-11-18)"
                  : input.args[0] === "config"
                    ? `${defaultHost}\n`
                    : encodeJson(
                        servers.map((host) => ({
                          host,
                          user: "maria",
                          active: true,
                          verified: true,
                          error: null,
                        })),
                      ),
              ),
            );
          },
        },
      }),
    ),
  );
});

it.effect("ignores stale fj logins and uses a matching gt login only when gt is installed", () =>
  Effect.gen(function* () {
    const spec = yield* ForgejoSourceControlProvider.makeDiscovery;
    assert.strictEqual(spec.type, "managed-cli");
    if (spec.type !== "managed-cli") return;
    const refine = spec.refineUnknownRemote({
      cwd: "/repo",
      context: {
        provider: {
          kind: SourceControlProviderKind.make("unknown"),
          name: "forgejo.test",
          baseUrl: "https://forgejo.test",
        },
        remoteName: "origin",
        remoteUrl: "https://forgejo.test/git/maria/project.git",
      },
    });
    assert.isNull(
      yield* refine.pipe(Effect.provideService(SpawnExecutableResolution, () => undefined)),
    );
    const provider = yield* refine.pipe(
      Effect.provideService(SpawnExecutableResolution, (command) =>
        command === "gt" ? onPath(command) : undefined,
      ),
    );
    assert.strictEqual(provider?.baseUrl, "https://forgejo.test/git");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        TestSourceControlHost.layer(),
        Layer.mock(ForgejoCli.ForgejoCli)({
          listLogins: ({ command }) => {
            const url = command === "fj" ? "https://forgejo.test" : "https://forgejo.test/git";
            return Effect.succeed([{ name: "maria", url, user: "maria", default: "true" }]);
          },
        }),
      ),
    ),
  ),
);

it.effect(
  "treats a gt that is not the Gitea CLI as not installed, and a broken one as unknown",
  () => {
    let version: "rejected" | "answered" | "timed out" = "rejected";
    return Effect.gen(function* () {
      const cli = yield* ForgejoCli.make;
      const resolved = yield* cli
        .resolveRepository({ cwd: "/repo", repository: "http://forgejo.local:3000/maria/project" })
        .pipe(Effect.result);
      assert.strictEqual(resolved._tag, "Failure");
      if (resolved._tag === "Failure") assert.strictEqual(resolved.failure.reason, "wrong-cli");
      const spec = yield* ForgejoSourceControlProvider.makeDiscovery.pipe(
        Effect.provideService(ForgejoCli.ForgejoCli, cli),
      );
      assert.strictEqual(spec.type, "managed-cli");
      if (spec.type !== "managed-cli") return;
      const probed = yield* spec.probe("/repo");
      assert.strictEqual(probed.executable, "gt");
      assert.strictEqual(probed.status, "missing");
      assert.strictEqual(probed.installHint, ForgejoSourceControlProvider.discovery.installHint);
      const unknownRemote = {
        cwd: "/repo",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("unknown"),
            name: "forgejo.local",
            baseUrl: "http://forgejo.local:3000",
          },
          remoteName: "origin",
          remoteUrl: "http://forgejo.local:3000/maria/project.git",
        },
      };
      assert.isNull(yield* spec.refineUnknownRemote(unknownRemote));
      // The Gitea CLI answers `version`, so its failing account list is a failure to report.
      version = "answered";
      const broken = yield* cli
        .resolveRepository({ cwd: "/repo", repository: "http://forgejo.local:3000/maria/project" })
        .pipe(Effect.result);
      assert.strictEqual(broken._tag, "Failure");
      if (broken._tag === "Failure") {
        assert.isUndefined(broken.failure.reason);
        assert.include(broken.failure.detail, "`gt auth status` failed");
      }
      const refined = yield* spec.refineUnknownRemote(unknownRemote).pipe(Effect.result);
      assert.strictEqual(refined._tag, "Failure");
      // A gt that could not be asked says nothing about which program it is.
      version = "timed out";
      const unasked = yield* cli
        .resolveRepository({ cwd: "/repo", repository: "http://forgejo.local:3000/maria/project" })
        .pipe(Effect.result);
      assert.strictEqual(unasked._tag, "Failure");
      if (unasked._tag === "Failure") assert.isUndefined(unasked.failure.reason);
      const unsettled = yield* spec.refineUnknownRemote(unknownRemote).pipe(Effect.result);
      assert.strictEqual(unsettled._tag, "Failure");
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/maria"),
      Effect.provideService(SpawnExecutableResolution, (command) =>
        command === "gt" ? onPath(command) : undefined,
      ),
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.makeNoop({ exists: () => Effect.succeed(false) }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => {
          throw new Error("gt must handle its own HTTP request");
        }),
      ),
      Effect.provide(
        TestSourceControlHost.layer({
          process: {
            run: (input) => {
              if (input.command === "git") return Effect.succeed(processOutput(""));
              assert.strictEqual(input.command, "gt");
              if (version === "answered" && input.args[0] === "version")
                return Effect.succeed(processOutput("gt version 2.0.0 (2026-11-18)"));
              if (version === "timed out" && input.args[0] === "version")
                return Effect.fail(
                  new VcsProcessTimeoutError({
                    operation: input.operation,
                    command: input.command,
                    cwd: input.cwd,
                    timeoutMs: 30_000,
                  }),
                );
              // Graphite's gt prints its help and exits 1 for every command gt is asked.
              return input.allowNonZeroExit
                ? Effect.succeed(
                    processOutput("Graphite is a command line tool", {
                      exitCode: ChildProcessSpawner.ExitCode(1),
                    }),
                  )
                : Effect.fail(
                    new VcsProcessExitError({
                      operation: input.operation,
                      command: input.command,
                      cwd: input.cwd,
                      exitCode: 1,
                      detail: "Process exited with a non-zero status.",
                    }),
                  );
            },
          },
        }),
      ),
    );
  },
);

it.effect("says a pull request lookup timed out when gt does not finish in time", () =>
  Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const provider = yield* ForgejoSourceControlProvider.make.pipe(
      Effect.provideService(ForgejoCli.ForgejoCli, cli),
    );
    const error = yield* provider
      .listChangeRequests({
        cwd: "/repo",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("forgejo"),
            name: "Forgejo",
            baseUrl: "https://forgejo.test",
          },
          remoteName: "origin",
          remoteUrl: "https://forgejo.test/maria/project.git",
        },
        headSelector: "feature",
        state: "open",
      })
      .pipe(Effect.flip);
    assert.match(error.detail, /timed out/i);
  }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, "/home/maria"),
    Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({})),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => {
        throw new Error("gt must handle its own HTTP request");
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) =>
            input.command === "gt" && input.args[0] === "api"
              ? Effect.fail(
                  new VcsProcessTimeoutError({
                    operation: input.operation,
                    command: input.command,
                    cwd: input.cwd,
                    timeoutMs: 30_000,
                  }),
                )
              : Effect.succeed(
                  processOutput(
                    input.command === "gt"
                      ? encodeJson([{ host: "https://forgejo.test", user: "maria", active: true }])
                      : "",
                  ),
                ),
        },
      }),
    ),
  ),
);

it.effect("checks out a pull request with gt on the resolved server and account", () => {
  const commands: Array<ReadonlyArray<string>> = [];
  return Effect.gen(function* () {
    const provider = yield* ForgejoSourceControlProvider.make;
    yield* provider.checkoutChangeRequest({ cwd: "/repo", reference: "42" });
    assert.deepStrictEqual(commands, [
      [
        "pr",
        "checkout",
        "42",
        "--host",
        "https://forgejo.test/mount",
        "--user",
        "maria",
        "--repo",
        "maria/project",
      ],
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
        TestSourceControlHost.layer({ process: {} }),
        Layer.mock(ForgejoCli.ForgejoCli)({
          resolveRepository: () =>
            Effect.succeed({
              command: "gt",
              login: "maria",
              repository: "maria/project",
              baseUrl: "https://forgejo.test/mount",
            }),
          api: () =>
            Effect.succeed(
              processOutput(
                encodeJson({
                  number: 42,
                  title: "Checkout",
                  html_url: "https://forgejo.test/mount/maria/project/pulls/42",
                  state: "open",
                  merged: false,
                  base: { ref: "main", sha: "0a1b2c3", repo: null },
                  head: { ref: "feature", sha: "4d5e6f7", repo: null },
                }),
              ),
            ),
          execute: (input) => {
            commands.push(input.args);
            return Effect.succeed(processOutput(""));
          },
        }),
      ),
    ),
  );
});

it.effect("prefers fj for HTTP and ported SSH aliases on root servers", () => {
  const commands: string[] = [];
  const requests: string[] = [];
  let repositoryCwd = "";
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    for (const remoteUrl of [
      "http://forgejo.local:3000/maria/project.git",
      "ssh://git@ssh.forgejo.local:2222/maria/project.git",
      "ssh://git@forgejo.local:2222/maria/project.git",
    ]) {
      const result = yield* cli.api({
        cwd: "/repo",
        repository: "maria/project",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("forgejo"),
            name: "Forgejo",
            baseUrl: "http://forgejo.local:3000",
          },
          remoteName: "origin",
          remoteUrl,
          requestedHost: "forgejo.local:3000",
        },
        path: "repos/maria/project/issues/42/comments",
        method: "POST",
        body: { body: "verified through fj" },
      });
      assert.strictEqual(result.stdout, '{"id":99}');
    }
    assert.deepStrictEqual(commands, ["fj"]);
    assert.deepStrictEqual(requests, [
      "http://forgejo.local:3000/api/v1/repos/maria/project/issues/42/comments",
      "http://forgejo.local:3000/api/v1/repos/maria/project/issues/42/comments",
      "http://forgejo.local:3000/api/v1/repos/maria/project/issues/42/comments",
    ]);
    const viewer = yield* cli.api({
      cwd: "/no-remotes",
      host: "forgejo.local:3000",
      path: "user",
    });
    assert.strictEqual(viewer.stdout, '{"login":"maria"}');
    assert.strictEqual(requests.at(-1), "https://forgejo.local:3000/api/v1/user");
    requests.length = 0;
    yield* cli.api({
      cwd: "/no-remotes",
      reference: "http://forgejo.local:3000/maria/project/pulls/42",
      path: "user",
    });
    yield* cli.api({
      cwd: "/no-remotes",
      repository: "http://forgejo.local:3000/maria/project",
      path: "user",
    });
    assert.deepStrictEqual(requests, [
      "https://forgejo.local:3000/api/v1/user",
      "https://forgejo.local:3000/api/v1/user",
    ]);
    const upstreamViewer = yield* cli.api({
      cwd: "/upstream-only",
      host: "forgejo.local:3000",
      path: "user",
    });
    assert.strictEqual(upstreamViewer.stdout, '{"login":"maria"}');
    assert.include(upstreamViewer.stderr, "x-total-count: 12\n");
    assert.strictEqual(requests.at(-1), "http://forgejo.local:3000/api/v1/user");
    const upstreamRepository = yield* cli.resolveRepository({
      cwd: "/upstream-only",
      host: "forgejo.local:3000",
      repository: "maria/project",
    });
    assert.strictEqual(upstreamRepository.baseUrl, "http://forgejo.local:3000");
    assert.strictEqual(upstreamRepository.repository, "maria/project");
    const httpViewer = yield* cli.api({ cwd: "/repo", host: "forgejo.local:3000", path: "user" });
    assert.strictEqual(httpViewer.stdout, '{"login":"maria"}');
    assert.strictEqual(requests.at(-1), "http://forgejo.local:3000/api/v1/user");
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () =>
          Effect.succeed(
            encodeJson({
              hosts: {
                "forgejo.local:3000": { type: "Application", token: "test-token" },
                "forgejo.local:4000": { type: "Application", token: "other-token" },
              },
              aliases: { "ssh.forgejo.local:2222": "forgejo.local:3000" },
            }),
          ),
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        requests.push(request.url);
        if (request.url.endsWith("/user")) {
          assert.strictEqual(request.method, "GET");
          assert.strictEqual(request.headers.authorization, "token test-token");
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response('{"login":"maria"}', { headers: { "x-total-count": "12" } }),
            ),
          );
        }
        assert.strictEqual(request.method, "POST");
        assert.strictEqual(request.headers.authorization, "token test-token");
        assert.deepStrictEqual(requestJson(request), { body: "verified through fj" });
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response('{"id":99}', { status: 201 })),
        );
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            commands.push(input.command);
            if (input.command === "git") {
              repositoryCwd = input.cwd;
              return Effect.succeed(
                input.cwd === "/no-remotes"
                  ? processOutput("", { exitCode: ChildProcessSpawner.ExitCode(2) })
                  : processOutput(
                      input.cwd === "/upstream-only"
                        ? "upstream\thttp://forgejo.local:3000/maria/project.git (fetch) [blob:none]\nother\thttp://forgejo.local:3000/maria/other.git (fetch) [blob:none]\nunrelated\thttp://other.local:3000/maria/project.git (fetch) [blob:none]"
                        : "origin\thttp://forgejo.local:3000/maria/project.git (fetch)\nother\thttp://forgejo.local:3000/maria/other.git (fetch)\nunrelated\thttp://other.local:3000/maria/project.git (fetch)",
                    ),
              );
            }
            assert.strictEqual(input.command, "fj");
            assert.deepStrictEqual(input.args, [
              "--host",
              repositoryCwd === "/no-remotes"
                ? "https://forgejo.local:3000"
                : "http://forgejo.local:3000",
              "whoami",
            ]);
            return Effect.succeed(processOutput(""));
          },
        },
      }),
    ),
  );
});

it.effect("handles fj mutation statuses without retrying failures or reading absent bodies", () =>
  Effect.gen(function* () {
    for (const status of [204, 205, 302, 401, 403, 404, 429, 500]) {
      let writes = 0;
      yield* Effect.gen(function* () {
        const cli = yield* ForgejoCli.make;
        const result = yield* cli
          .api({
            cwd: "/repo",
            repository: "https://forgejo.local/maria/project",
            path: "repos/maria/project/issues/42/comments",
            method: "POST",
            body: { body: "only once" },
          })
          .pipe(Effect.result);
        assert.strictEqual(result._tag, status < 300 ? "Success" : "Failure");
        if (result._tag === "Success") assert.strictEqual(result.success.stdout, "");
        if (result._tag === "Failure") {
          assert.strictEqual(result.failure.command, "fj");
          assert.strictEqual(result.failure.httpStatus, status);
        }
        assert.strictEqual(writes, 1);
      }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            exists: () => Effect.succeed(true),
            readFileString: () =>
              Effect.succeed(
                encodeJson({
                  hosts: {
                    "forgejo.local": { type: "Application", token: "test-token" },
                  },
                }),
              ),
          }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            writes++;
            assert.strictEqual(
              request.url,
              "https://forgejo.local/api/v1/repos/maria/project/issues/42/comments",
            );
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(status < 300 ? null : "", {
                  status,
                  headers: { location: "https://other.local/" },
                }),
              ),
            );
          }),
        ),
        Effect.provide(
          TestSourceControlHost.layer({
            process: {
              run: (input) => {
                assert.strictEqual(
                  input.command,
                  "fj",
                  "a failed mutation must never switch accounts or CLI",
                );
                return Effect.succeed(processOutput(""));
              },
            },
          }),
        ),
      );
    }
  }),
);

it.effect(
  "discovers fj first and retains configured authentication failures instead of switching accounts",
  () =>
    Effect.gen(function* () {
      for (const scenario of ["authenticated", "revoked", "missing", "invalid-storage"] as const) {
        const commands: string[] = [];
        yield* Effect.gen(function* () {
          const spec = yield* ForgejoSourceControlProvider.makeDiscovery;
          assert.strictEqual(spec.type, "managed-cli");
          if (spec.type !== "managed-cli") return;
          const result = yield* spec.probe("/repo");
          assert.strictEqual(result.executable, scenario === "missing" ? "gt" : "fj");
          assert.strictEqual(
            result.auth.status,
            scenario === "revoked"
              ? "unauthenticated"
              : scenario === "invalid-storage"
                ? "unknown"
                : "authenticated",
          );
          if (scenario !== "revoked" && scenario !== "invalid-storage")
            assert.deepStrictEqual(result.auth.host, Option.some("forgejo.local:3000"));
          assert.deepStrictEqual(
            result.auth.account,
            scenario === "authenticated" || scenario === "missing"
              ? Option.some("maria")
              : Option.none(),
          );
          assert.strictEqual(
            commands.some((command) => command.startsWith("gt ")),
            scenario === "missing",
          );
          assert.include(commands, "fj version");
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ForgejoCli.ForgejoCli)({
                getAccount: (input) => {
                  assert.strictEqual(scenario, "authenticated");
                  assert.deepStrictEqual(input, {
                    cwd: "/repo",
                    baseUrl: "http://forgejo.local:3000",
                  });
                  return Effect.succeed("maria");
                },
                listLogins: (input) => {
                  assert.strictEqual(
                    input.remoteUrl,
                    "http://forgejo.local:3000/maria/project.git",
                  );
                  if (scenario === "invalid-storage")
                    return Effect.fail(
                      new ForgejoCli.ForgejoCliError({
                        command: "fj",
                        cwd: input.cwd,
                        reason: "authentication",
                        detail: "fj authentication storage is invalid.",
                      }),
                    );
                  return Effect.succeed([
                    {
                      name: "forgejo.local:3000",
                      url: "http://forgejo.local:3000",
                      user: "",
                      default: "false",
                    },
                  ]);
                },
              }),
              TestSourceControlHost.layer({
                process: {
                  run: (input) => {
                    commands.push(`${input.command} ${input.args.join(" ")}`);
                    if (input.command === "git")
                      return Effect.succeed(
                        processOutput("http://forgejo.local:3000/maria/project.git\n"),
                      );
                    if (input.command === "fj") {
                      assert.strictEqual(input.cwd, "/home/maria");
                      if (scenario === "missing")
                        return Effect.fail(
                          new VcsProcessSpawnError({
                            operation: input.operation,
                            command: input.command,
                            cwd: input.cwd,
                            cause: new Error("fj not found"),
                          }),
                        );
                      if (input.args[0] === "version")
                        return Effect.succeed(processOutput("fj 0.10.0"));
                      if (scenario === "invalid-storage") {
                        assert.deepStrictEqual(input.args, ["auth", "list"]);
                        return Effect.succeed(processOutput(""));
                      }
                      assert.deepStrictEqual(input.args, [
                        "--host",
                        "http://forgejo.local:3000",
                        "whoami",
                      ]);
                      return Effect.succeed(
                        processOutput("", {
                          exitCode: ChildProcessSpawner.ExitCode(scenario === "revoked" ? 1 : 0),
                        }),
                      );
                    }
                    assert.strictEqual(input.command, "gt");
                    return Effect.succeed(
                      input.args[0] === "version"
                        ? processOutput("gt version 2.0.0 (2026-11-18)")
                        : processOutput(
                            encodeJson([
                              {
                                host: "http://forgejo.local:3000",
                                user: "maria",
                                active: true,
                                verified: true,
                                error: null,
                              },
                            ]),
                          ),
                    );
                  },
                },
              }),
            ),
          ),
          Effect.provideService(HostProcess.HomeDirectory, "/home/maria"),
          Effect.provideService(SpawnExecutableResolution, onPath),
        );
      }
    }),
);

it.effect(
  "reports TLS certificate, transport error codes, and timeouts for fj API requests",
  () => {
    const token = "fj-secret-token";
    const tlsCause = Object.assign(new Error("unable to verify the first certificate"), {
      code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    });
    const refusedCause = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    const untrustedCodeCause = Object.assign(new Error(`bad ${token}`), {
      code: `leaked ${token}`,
    });

    const runScenario = (
      handler: (
        request: HttpClientRequest.HttpClientRequest,
      ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>,
    ) =>
      Effect.gen(function* () {
        const cli = yield* ForgejoCli.make;
        return yield* Effect.flip(
          cli.api({
            cwd: "/repo",
            repository: "https://forgejo.test/maria/project",
            path: "repos/maria/project/pulls/1",
          }),
        );
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, HttpClient.make(handler)),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            exists: () => Effect.succeed(true),
            readFileString: () =>
              Effect.succeed(
                encodeJson({
                  hosts: {
                    "forgejo.test": { type: "Application", token },
                  },
                }),
              ),
          }),
        ),
        Effect.provide(
          TestSourceControlHost.layer({
            process: {
              run: (input) => {
                assert.strictEqual(input.command, "fj");
                return Effect.succeed(processOutput(""));
              },
            },
          }),
        ),
      );

    return Effect.gen(function* () {
      const untrustedCert = yield* runScenario((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: new TypeError("fetch failed", { cause: tlsCause }),
            }),
          }),
        ),
      );
      assert.strictEqual(
        untrustedCert.detail,
        "Forgejo TLS certificate is not trusted (UNABLE_TO_VERIFY_LEAF_SIGNATURE). If this server uses a private CA, add that CA to NODE_EXTRA_CA_CERTS.",
      );
      assert.isUndefined(untrustedCert.cause);

      const refused = yield* runScenario((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: new TypeError("fetch failed", { cause: refusedCause }),
            }),
          }),
        ),
      );
      assert.strictEqual(refused.detail, "Forgejo API request failed (ECONNREFUSED).");

      const invalidCode = yield* runScenario((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: untrustedCodeCause,
            }),
          }),
        ),
      );
      assert.strictEqual(invalidCode.detail, "Forgejo API request failed.");
      assert.notInclude(invalidCode.detail, token);

      const hanging = yield* Effect.forkChild(
        runScenario(() => Effect.never),
        { startImmediately: true },
      );
      yield* TestClock.adjust("30 seconds");
      const timedOut = yield* Fiber.join(hanging);
      assert.strictEqual(timedOut.detail, "Forgejo API request timed out.");
    });
  },
);

it.effect("prefixes draft PR titles on create and rejects titles over Forgejo's byte limit", () =>
  Effect.gen(function* () {
    const posts: Array<unknown> = [];
    const provider = yield* ForgejoSourceControlProvider.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ForgejoCli.ForgejoCli)({
            resolveRepository: () =>
              Effect.succeed({
                repository: "maria/project",
                host: "forgejo.test",
                login: "maria",
                baseUrl: "https://forgejo.test",
                command: "fj" as const,
              }),
            api: (input) => {
              posts.push(input.body);
              return Effect.succeed(processOutput("{}"));
            },
          }),
          FileSystem.layerNoop({
            readFileString: () => Effect.succeed("Body"),
          }),
          TestSourceControlHost.layer(),
        ),
      ),
    );
    assert.strictEqual(provider.createsDraftChangeRequests, true);
    const base = {
      cwd: "/repo",
      baseRefName: "main",
      headSelector: "feature",
      bodyFile: "/tmp/body.md",
      draft: true,
    };
    yield* provider.createChangeRequest({ ...base, title: "Add relay" });
    yield* provider.createChangeRequest({ ...base, title: "[WIP] Already draft" });
    const tooLong = yield* Effect.exit(
      provider.createChangeRequest({ ...base, title: "é".repeat(126) }),
    );
    const tooLongPrefixed = yield* Effect.exit(
      provider.createChangeRequest({ ...base, title: `WIP: ${"é".repeat(126)}` }),
    );
    assert.strictEqual(tooLong._tag, "Failure");
    assert.strictEqual(tooLongPrefixed._tag, "Failure");
    assert.deepStrictEqual(posts, [
      { base: "main", head: "feature", title: "WIP: Add relay", body: "Body" },
      { base: "main", head: "feature", title: "[WIP] Already draft", body: "Body" },
    ]);
  }),
);

const ATTACHMENT = "attachments/5b5549d9-9b57-488f-bab0-ec32f841bca8";

/** Fetches `url` signed in as `gt` accounts on `gtHosts` or with `fjHosts` in fj's storage. */
const fetchAttachments = (
  urls: ReadonlyArray<string>,
  logins: { readonly gtHosts?: ReadonlyArray<string>; readonly fjHosts?: ReadonlyArray<string> },
  respond: (url: string, authorization: string | undefined) => Response,
) => {
  const requests: Array<readonly [string, string | undefined]> = [];
  let gtTokens = 0;
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const fetchMedia = yield* ForgejoMediaFetch.make.pipe(
      Effect.provideService(ForgejoCli.ForgejoCli, cli),
    );
    const statuses: Array<number | undefined> = [];
    for (const url of urls) {
      statuses.push((yield* Effect.scoped(fetchMedia({ url, headers: {} })))?.status);
    }
    return { statuses, requests };
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () =>
          Effect.succeed(
            encodeJson({
              hosts: Object.fromEntries(
                (logins.fjHosts ?? []).map((host) => [
                  host,
                  { type: "Application", token: `fj-${host}` },
                ]),
              ),
            }),
          ),
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.gen(function* () {
          const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
          assert.strictEqual(Option.getOrUndefined(init)?.redirect, "manual");
          requests.push([request.url, request.headers.authorization]);
          return HttpClientResponse.fromWeb(
            request,
            respond(request.url, request.headers.authorization),
          );
        }),
      ),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: ({ command, args }) =>
            Effect.sync(() => {
              if (command === "fj") return processOutput("");
              if (args[1] === "status") {
                return processOutput(
                  encodeJson(
                    (logins.gtHosts ?? []).map((host) => ({ host, user: "maria", active: true })),
                  ),
                );
              }
              assert.deepStrictEqual(args.slice(0, 3), ["auth", "token", "--host"]);
              gtTokens += 1;
              return processOutput(`gt-${gtTokens}\n`);
            }),
        },
      }),
    ),
  );
};

it.effect("asks only signed-in servers for an attachment and keeps the token on them", () =>
  Effect.gen(function* () {
    const ok = () => new Response("png", { headers: { "content-type": "image/png" } });
    const gt = yield* fetchAttachments(
      [
        `https://forge.example/${ATTACHMENT}`,
        `https://forge.example/${ATTACHMENT}`,
        `http://forge.example/${ATTACHMENT}`,
        `https://evil.example/${ATTACHMENT}`,
        `https://mount.example/git/maria/app/${ATTACHMENT}`,
        `https://mount.example/other/${ATTACHMENT}`,
        // Uploads have no query; the client loads a signed URL itself.
        `https://forge.example/${ATTACHMENT}?signature=s`,
      ],
      { gtHosts: ["https://forge.example", "https://mount.example/git"] },
      (url) =>
        url.startsWith("https://forge.example/")
          ? new Response(null, { status: 303, headers: { location: "https://objects.example/s" } })
          : ok(),
    );
    assert.deepStrictEqual(gt.statuses, [
      200,
      200,
      undefined,
      undefined,
      200,
      undefined,
      undefined,
    ]);
    assert.deepStrictEqual(gt.requests, [
      [`https://forge.example/${ATTACHMENT}`, "token gt-1"],
      ["https://objects.example/s", undefined],
      [`https://forge.example/${ATTACHMENT}`, "token gt-1"],
      ["https://objects.example/s", undefined],
      [`https://mount.example/git/maria/app/${ATTACHMENT}`, "token gt-2"],
    ]);

    const fj = yield* fetchAttachments(
      [
        `https://codeberg.org/${ATTACHMENT}`,
        // fj stores no scheme and means HTTPS unless the server has a port.
        `http://codeberg.org/${ATTACHMENT}`,
        `http://forgejo.local:3000/${ATTACHMENT}`,
      ],
      { fjHosts: ["codeberg.org", "forgejo.local:3000"] },
      ok,
    );
    assert.deepStrictEqual(fj.requests, [
      [`https://codeberg.org/${ATTACHMENT}`, "token fj-codeberg.org"],
      [`http://forgejo.local:3000/${ATTACHMENT}`, "token fj-forgejo.local:3000"],
    ]);

    // An HTTPS server may not hand the fetch to a plain HTTP address.
    const downgraded = yield* fetchAttachments(
      [`https://forge.example/${ATTACHMENT}`],
      { gtHosts: ["https://forge.example"] },
      () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8080/" } }),
    );
    assert.deepStrictEqual(downgraded.statuses, [undefined]);
    assert.strictEqual(downgraded.requests.length, 1);

    // Nor may an HTTP server's redirect go back to HTTP once it has reached HTTPS.
    const bounced = yield* fetchAttachments(
      [`http://forgejo.local:3000/${ATTACHMENT}`],
      { fjHosts: ["forgejo.local:3000"] },
      (url) =>
        new Response(null, {
          status: 302,
          headers: {
            location: url.startsWith("https:")
              ? "http://objects.example/s"
              : "https://objects.example/s",
          },
        }),
    );
    assert.deepStrictEqual(bounced.statuses, [undefined]);
    assert.strictEqual(bounced.requests.length, 2);

    const expired = yield* fetchAttachments(
      [`https://forge.example/${ATTACHMENT}`],
      { gtHosts: ["https://forge.example"] },
      (_url, authorization) =>
        authorization === "token gt-1" ? new Response(null, { status: 401 }) : ok(),
    );
    assert.deepStrictEqual(expired.statuses, [200]);

    // A token the server refuses leaves a public image to the client.
    for (const status of [401, 403]) {
      const refused = yield* fetchAttachments(
        [`https://forge.example/${ATTACHMENT}`],
        { gtHosts: ["https://forge.example"] },
        () => new Response(null, { status }),
      );
      assert.deepStrictEqual(refused.statuses, [undefined]);
    }
  }),
);
