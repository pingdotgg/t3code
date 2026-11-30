import { SourceControlProviderKind } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  VcsProcessExitError,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts";
import { firstNonEmptyLine } from "@t3tools/source-control-core/server/discovery";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import { userFacingSourceControlDetail } from "@t3tools/source-control-core/server/SourceControlProvider";

import * as ForgejoCli from "./ForgejoCli.ts";
import * as ForgejoPullRequestProvider from "./ForgejoPullRequestProvider.ts";
import * as ForgejoSourceControlProvider from "./ForgejoSourceControlProvider.ts";
import { markRequiredForgejoChecks } from "./forgejoRequiredChecks.ts";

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

it.effect("reads clone URLs on the given host rather than the checkout's", () => {
  const urls: string[] = [];
  const client = HttpClient.make((request) => {
    urls.push(request.url);
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(
          encodeJson({
            full_name: "maria/project",
            clone_url: "https://forgejo.test/maria/project.git",
            ssh_url: "git@forgejo.test:maria/project.git",
          }),
        ),
      ),
    );
  });
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const provider = yield* ForgejoSourceControlProvider.make.pipe(
      Effect.provideService(ForgejoCli.ForgejoCli, cli),
    );
    const cloneUrls = yield* provider.getRepositoryCloneUrls({
      cwd: "/repo",
      repository: "maria/project",
      host: "forgejo.test",
    });
    assert.strictEqual(cloneUrls.url, "https://forgejo.test/maria/project.git");
    assert.deepStrictEqual(urls, ["https://forgejo.test/api/v1/repos/maria/project"]);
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
                "code.example": { type: "Application", token: "other-token" },
              },
            }),
          ),
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            if (input.command === "git") {
              assert.deepStrictEqual(input.args, ["remote", "-v"]);
              // The checkout is on another Forgejo server with a same-named repository.
              return Effect.succeed(
                processOutput("origin\thttps://code.example/maria/project.git (fetch)"),
              );
            }
            assert.strictEqual(input.command, "fj");
            assert.deepStrictEqual(input.args, ["--host", "https://forgejo.test", "whoami"]);
            return Effect.succeed(processOutput(""));
          },
        },
      }),
    ),
  );
});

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
  ["ci/required-deploy", true],
  ["test-*", true],
  ["ci/[ab]", false],
] as const)("keeps missing required pattern %s pending (supported: %s)", ([missing, supported]) =>
  Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const readChecks = provider.getChangeRequestChecks;
    if (readChecks === undefined) return yield* Effect.die("checks read missing");
    const summary = yield* readChecks(requiredChecksInput);
    const detail = yield* provider.getChangeRequest(requiredChecksInput);
    for (const checks of [summary.checks, detail.checks]) {
      assert.deepStrictEqual(
        checks.map((check) => [check.name, check.status, check.required]),
        supported
          ? [
              ["ci/optional-lint", "failure", undefined],
              ["ci/required-build", "success", true],
              [missing, "pending", true],
            ]
          : [
              ["ci/required-build", "success", undefined],
              ["ci/optional-lint", "success", undefined],
              [missing, "pending", undefined],
            ],
      );
      if (!supported) {
        assert.strictEqual(
          checks.at(-1)?.description,
          "Required check pattern cannot be evaluated.",
        );
      }
    }
  }).pipe(
    Effect.provide(
      requiredChecksLayer(
        Effect.succeed({
          name: "release/1.x",
          protected: true,
          enable_status_check: true,
          status_check_contexts: ["ci/required-*", missing, missing],
        }),
        supported
          ? requiredChecksStatuses
          : requiredChecksStatuses.map((status) => ({ ...status, status: "success" })),
      ),
    ),
  ),
);

it("matches many-wildcard required patterns against long check names without backtracking", () => {
  const checks = ["a".repeat(200), `${"a".repeat(199)}b`, "x?y\nz"].map((name) => ({
    name,
    status: "success" as const,
    description: null,
    url: null,
  }));
  const marked = markRequiredForgejoChecks(checks, {
    enable_status_check: true,
    status_check_contexts: [`${"*a".repeat(12)}b`, "x*?y?z"],
  });
  assert.deepStrictEqual(
    marked.map((check) => [check.name.slice(-3), check.required]),
    [
      ["aaa", undefined],
      ["aab", true],
      ["y\nz", true],
    ],
  );
});

it("treats a required pattern's `*` as a wildcard even when the check name has one", () => {
  const checks = ["*build", "ci/*lint"].map((name) => ({
    name,
    status: "success" as const,
    description: null,
    url: null,
  }));
  const marked = markRequiredForgejoChecks(checks, {
    enable_status_check: true,
    status_check_contexts: ["*build", "ci/*"],
  });
  assert.deepStrictEqual(
    marked.map((check) => [check.name, check.required]),
    [
      ["*build", true],
      ["ci/*lint", true],
    ],
  );
});

const tiedStatuses = [
  { id: 15, status: "success" },
  { id: 14, status: "pending" },
].map(({ id, status }) => ({
  id,
  context: "ci/required-build",
  status,
  description: null,
  target_url: null,
  updated_at: "2026-10-12T10:14:29Z",
}));

it.effect.each([
  ["newest first", tiedStatuses],
  ["oldest first", tiedStatuses.toReversed()],
] as const)("reads the status created last when two share a second, listed %s", ([, statuses]) =>
  Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const readChecks = provider.getChangeRequestChecks;
    if (readChecks === undefined) return yield* Effect.die("checks read missing");
    const summary = yield* readChecks(requiredChecksInput);
    const detail = yield* provider.getChangeRequest(requiredChecksInput);
    for (const checks of [summary.checks, detail.checks]) {
      assert.deepStrictEqual(
        checks.map((check) => [check.name, check.status]),
        [["ci/required-build", "success"]],
      );
    }
  }).pipe(Effect.provide(requiredChecksLayer(Effect.succeed({}), statuses))),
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

it.effect("does not merge on Forgejo when the repository settings cannot be read", () =>
  Effect.gen(function* () {
    const { provider, writes } = forgejoMergeProvider(
      Effect.fail(
        new ForgejoCli.ForgejoCliError({
          command: "gt",
          cwd: "/forgejo",
          detail: "Forgejo is unavailable.",
        }),
      ),
    );
    const exit = yield* Effect.exit((yield* provider).runAction(forgejoMergeInput));
    assert.deepStrictEqual(
      writes.map((write) => write.path),
      [],
      "merged without knowing whether to delete the source branch",
    );
    assert.isTrue(Exit.isFailure(exit));
  }),
);

it.effect.each([
  [true, false],
  [false, true],
] as const)(
  "reports a Forgejo merge whose branch deletion was refused by whether it merged (merged: %s)",
  ([merged, fails]) => {
    const refused = new ForgejoCli.ForgejoCliError({
      command: "fj",
      cwd: "/repo",
      detail: "branch is protected",
      httpStatus: 403,
      reason: "forbidden",
    });
    return Effect.gen(function* () {
      const provider = yield* ForgejoPullRequestProvider.make;
      const exit = yield* Effect.exit(
        provider.runAction({ ...requiredChecksInput, action: "merge", mergeMethod: "merge" }),
      );
      assert.strictEqual(exit._tag === "Failure", fails);
    }).pipe(
      Effect.provide(
        Layer.mock(ForgejoCli.ForgejoCli)({
          api: (input) => {
            const respond = (response: unknown) =>
              encodeJsonEffect(response).pipe(Effect.orDie, Effect.map(processOutput));
            switch (input.path) {
              case "repos/acme/web":
                return respond({ full_name: "acme/web", default_delete_branch_after_merge: true });
              case "repos/acme/web/pulls/7/merge":
                return Effect.fail(refused);
              case "repos/acme/web/pulls/7":
                return respond({ ...requiredChecksPullRequest, merged });
              default:
                return Effect.die(`Unexpected Forgejo request: ${input.path}`);
            }
          },
        }),
      ),
    );
  },
);

// regression: #18775 a failed branch-protection read surfaces; only 403/404 are treated as no policy
it.effect.each([
  ["rate limit", { reason: "rate-limit", httpStatus: 429 }, "rate-limited"],
  ["authentication failure", { reason: "authentication", httpStatus: 401 }, "unauthenticated"],
  ["network failure", {}, "failed"],
] as const)("propagates branch metadata %s", ([detail, fields, reason]) => {
  const cause = new ForgejoCli.ForgejoCliError({ command: "fj", cwd: "/repo", detail, ...fields });
  return Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const readChecks = provider.getChangeRequestChecks;
    if (readChecks === undefined) return yield* Effect.die("checks read missing");
    for (const read of [readChecks, provider.getChangeRequest]) {
      const error = yield* read(requiredChecksInput).pipe(Effect.flip);
      assert.strictEqual(error.reason, reason);
      assert.strictEqual(error.cause, cause);
    }
  }).pipe(Effect.provide(requiredChecksLayer(Effect.fail(cause))));
});

it.effect("reads a merged pull request's merge commit and who merged it", () =>
  Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const detail = yield* provider.getChangeRequest(requiredChecksInput);
    assert.strictEqual(detail.state, "merged");
    assert.strictEqual(detail.mergeCommitSha, "394a757942c5c3a9fb3cca31e348849e8c6a6dbe");
    assert.deepStrictEqual(detail.mergedBy, { login: "gusted", name: null, avatarUrl: null });
  }).pipe(
    Effect.provide(
      requiredChecksLayer(Effect.succeed({ name: "release/1.x" }), [], {
        ...requiredChecksPullRequest,
        state: "closed",
        merged: true,
        closed_at: "2026-10-27T00:08:58+01:00",
        merged_at: "2026-10-27T00:08:58+01:00",
        merge_commit_sha: "394a757942c5c3a9fb3cca31e348849e8c6a6dbe",
        merged_by: { login: "gusted" },
      }),
    ),
  ),
);

it.effect("reads Forgejo jobs that did not run as finished checks", () =>
  Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const read = provider.getChangeRequestChecks;
    if (read === undefined) return yield* Effect.die("checks read missing");
    const result = yield* read({
      cwd: "/repo",
      repository: "acme/web",
      host: "forgejo.test",
      number: 1,
    });
    assert.deepStrictEqual(
      result.checks.map((check) => [check.name, check.status]),
      [
        ["deploy", "skipped"],
        ["audit", "neutral"],
        ["docs", "pending"],
      ],
    );
  }).pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) => {
          if (input.path.endsWith("branches/main")) {
            return encodeJsonEffect({}).pipe(Effect.orDie, Effect.map(processOutput));
          }
          const status = (context: string, state: string) => ({
            context,
            status: state,
            description: null,
            target_url: null,
            updated_at: "2026-10-11T00:00:00Z",
          });
          const body = input.path.endsWith("branches/main")
            ? {}
            : input.path.endsWith("pulls/1")
              ? {
                  number: 1,
                  title: "Checks",
                  body: "",
                  html_url: "https://forgejo.test/acme/web/pulls/1",
                  user: null,
                  state: "open",
                  merged: false,
                  head: { ref: "feature", sha: "head", repo: null },
                  base: { ref: "main", sha: "base", repo: null },
                  created_at: "2026-10-11T00:00:00Z",
                  updated_at: "2026-10-11T00:00:00Z",
                  closed_at: null,
                  merged_at: null,
                  labels: [],
                }
              : input.path.endsWith("page=1")
                ? [
                    status("deploy", "skipped"),
                    status("audit", "warning"),
                    status("docs", "future-state"),
                  ]
                : [];
          return encodeJsonEffect(body).pipe(Effect.orDie, Effect.map(processOutput));
        },
      }),
    ),
  ),
);

it.effect("opens Forgejo Actions check links on the pull request's server", () =>
  Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const read = provider.getChangeRequestChecks;
    if (read === undefined) return yield* Effect.die("checks read missing");
    const result = yield* read({
      cwd: "/repo",
      repository: "acme/web",
      host: "forgejo.test",
      number: 1,
    });
    assert.deepStrictEqual(
      result.checks.map((check) => [check.name, check.url]),
      [
        ["actions", "https://forgejo.test/git/acme/web/actions/runs/7/jobs/2"],
        ["external", "https://ci.example/build/9"],
        ["none", null],
      ],
    );
  }).pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) => {
          const status = (context: string, target_url: string | null) => ({
            context,
            status: "success",
            description: null,
            target_url,
            updated_at: "2026-10-11T00:00:00Z",
          });
          const body = input.path.endsWith("branches/main")
            ? {}
            : input.path.endsWith("pulls/1")
              ? {
                  number: 1,
                  title: "Checks",
                  body: "",
                  html_url: "https://forgejo.test/git/acme/web/pulls/1",
                  user: null,
                  state: "open",
                  merged: false,
                  head: { ref: "feature", sha: "head", repo: null },
                  base: { ref: "main", sha: "base", repo: null },
                  created_at: "2026-10-11T00:00:00Z",
                  updated_at: "2026-10-11T00:00:00Z",
                  closed_at: null,
                  merged_at: null,
                  labels: [],
                }
              : input.path.endsWith("page=1")
                ? [
                    // Forgejo includes any sub-path mount in the relative links it reports.
                    status("actions", "/git/acme/web/actions/runs/7/jobs/2"),
                    status("external", "https://ci.example/build/9"),
                    status("none", null),
                  ]
                : [];
          return encodeJsonEffect(body).pipe(Effect.orDie, Effect.map(processOutput));
        },
      }),
    ),
  ),
);

it.effect.each([
  ["Ready", false, true, false, "mergeable"],
  ["Draft", true, false, true, "unknown"],
  ["WIP: Legacy draft", undefined, false, true, "unknown"],
  ["WIP: Explicitly ready", false, false, false, "unknown"],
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

it.effect("lists nothing for an author Forgejo has no account for", () =>
  Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const page = yield* provider.listChangeRequests({
      cwd: "/repo",
      repository: "maria/project",
      host: "forgejo.test",
      state: "open",
      involvement: "all",
      viewer: "maria",
      limit: 10,
      filters: { author: "nobody" },
    });
    assert.deepStrictEqual(page, { items: [], truncated: false, continues: false });
  }).pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) =>
          Effect.fail(
            new ForgejoCli.ForgejoCliError({
              command: "fj",
              cwd: input.cwd,
              httpStatus: 400,
              detail: "Forgejo API request failed (HTTP 400): Poster not found",
            }),
          ),
      }),
    ),
  ),
);

it.effect.each([
  { query: undefined, count: 3 },
  { query: "", count: 3 },
  { query: " \t ", count: 3 },
  { query: "", count: 101 },
])("reads all $count assignees once for author query '$query'", ({ query, count }) => {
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
});

it.effect("says an author search was cut short by a server that pages below its limit", () =>
  Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const search = provider.searchRepositoryAuthors;
    if (search === undefined) return yield* Effect.die("author search missing");
    const found = yield* search({
      cwd: "/repo",
      repository: "maria/project",
      host: "forgejo.test",
      query: "dev",
    });
    assert.strictEqual(found.items.length, 30);
    assert.isTrue(found.truncated);
  }).pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: () =>
          encodeJsonEffect({
            ok: true,
            data: Array.from({ length: 30 }, (_, index) => ({ login: `dev-${index}` })),
          }).pipe(
            Effect.orDie,
            Effect.map((stdout) =>
              processOutput(stdout, {
                stderr:
                  'HTTP/1.1 200\nlink: <https://forgejo.test/api/v1/users/search?page=2>; rel="next"\n',
              }),
            ),
          ),
      }),
    ),
  ),
);

it.effect("gives Forgejo identities the browser URL of the login that serves them", () =>
  Effect.gen(function* () {
    const provider = yield* ForgejoSourceControlProvider.make;
    const refine = provider.refineRepositoryIdentity;
    assert.isDefined(refine);
    const identity = (remoteUrl: string, provider?: string) => ({
      canonicalKey: "forge.test/team/repo",
      locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl },
      rootPath: "/repo",
      ...(provider === undefined ? {} : { provider: SourceControlProviderKind.make(provider) }),
    });
    const served = (baseUrl: string) => () =>
      Effect.succeed({
        provider: {
          kind: SourceControlProviderKind.make("forgejo"),
          name: "Forgejo / Gitea",
          baseUrl,
        },
        remoteName: "origin",
        remoteUrl: "",
      });

    assert.deepStrictEqual(
      yield* refine!({
        identity: identity("http://forge.test:3000/git/team/repo.git"),
        resolveContext: served("http://forge.test:3000/git/"),
      }),
      {
        ...identity("http://forge.test:3000/git/team/repo.git"),
        provider: SourceControlProviderKind.make("forgejo"),
        webUrl: "http://forge.test:3000/git/team/repo",
      },
    );
    assert.strictEqual(
      (yield* refine!({
        identity: identity("ssh://git@ssh.forge.test/team/repo.git"),
        resolveContext: served("http://forge.test:3000/git"),
      })).webUrl,
      "http://forge.test:3000/git/team/repo",
    );
    const github = identity("https://github.com/team/repo.git", "github");
    assert.strictEqual(
      yield* refine!({ identity: github, resolveContext: () => Effect.die("not asked") }),
      github,
    );
    const unserved = identity("http://forge.test:3000/team/repo.git");
    const asked: Array<unknown> = [];
    assert.strictEqual(
      yield* refine!({
        identity: unserved,
        resolveContext: ({ context }) => {
          asked.push(context.provider);
          return Effect.succeed(null);
        },
      }),
      unserved,
    );
    // Other callers name the host, so the registry caches one verdict per remote.
    assert.deepStrictEqual(asked, [
      {
        kind: SourceControlProviderKind.make("unknown"),
        name: "forge.test:3000",
        baseUrl: "https://forge.test:3000",
      },
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
        TestSourceControlHost.layer(),
        Layer.mock(ForgejoCli.ForgejoCli)({}),
      ),
    ),
  ),
);

it.effect("names the web server behind an SSH alias from the login that serves it", () =>
  Effect.gen(function* () {
    const provider = yield* ForgejoSourceControlProvider.make;
    const resolveWebHost = provider.resolveRemoteWebHost!;
    const asked: Array<string | undefined> = [];
    const context = (remoteUrl: string) => ({
      provider: {
        kind: SourceControlProviderKind.make("forgejo"),
        name: "Forgejo",
        baseUrl: "https://ssh.forge.test",
      },
      remoteName: "origin",
      remoteUrl,
      requestedHost: "forge.test:3000",
    });
    const served = (input: {
      readonly context: { readonly requestedHost?: string; readonly provider: { kind: string } };
    }) =>
      Effect.sync(() => {
        asked.push(input.context.requestedHost);
        assert.strictEqual(input.context.provider.kind, "unknown");
        return {
          provider: {
            kind: SourceControlProviderKind.make("forgejo"),
            name: "Forgejo / Gitea",
            baseUrl: "http://forge.test:3000/git",
          },
          remoteName: "origin",
          remoteUrl: "",
        };
      });

    assert.strictEqual(
      yield* resolveWebHost({
        cwd: "/repo",
        context: context("git@ssh.forge.test:team/repo.git"),
        resolveContext: served,
      }),
      "forge.test:3000",
    );
    assert.deepStrictEqual(asked, ["forge.test:3000"]);
    assert.strictEqual(
      yield* resolveWebHost({
        cwd: "/repo",
        context: context("https://forge.test:3000/team/repo.git"),
        resolveContext: () => Effect.die("an HTTP remote names its own web host"),
      }),
      null,
    );
    assert.strictEqual(
      yield* resolveWebHost({
        cwd: "/repo",
        context: context("git@ssh.forge.test:team/repo.git"),
        resolveContext: () => Effect.succeed(null),
      }),
      null,
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
        TestSourceControlHost.layer(),
        Layer.mock(ForgejoCli.ForgejoCli)({}),
      ),
    ),
  ),
);

it.effect("loads Forgejo pull request references from files and commits views", () =>
  Effect.gen(function* () {
    const provider = yield* ForgejoSourceControlProvider.make;
    for (const reference of [
      "42",
      "#42",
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

// Gitea ignores `head=` on the pull request list, so each page holds every branch's pull requests.
// The second lookup still asks for the front of the list: a pull request may have been opened.
it.effect("reads a Gitea pull request list at most once for branches that have none", () => {
  const listPages: Array<string> = [];
  return Effect.gen(function* () {
    const provider = yield* ForgejoSourceControlProvider.make;
    for (const headSelector of ["first-without-pr", "second-without-pr"]) {
      const found = yield* provider.listChangeRequests({
        cwd: "/repo",
        headSelector,
        state: "all",
      });
      assert.deepStrictEqual(found, []);
    }
    assert.isAtMost(listPages.length, 5);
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
            if (!input.path.startsWith("repos/maria/project/pulls?"))
              return Effect.fail(
                new ForgejoCli.ForgejoCliError({
                  command: "gt",
                  cwd: input.cwd,
                  httpStatus: 404,
                  detail: "Forgejo API request failed (HTTP 404): Not Found",
                }),
              );
            listPages.push(input.path);
            const repo = { full_name: "maria/project", owner: { login: "maria" } };
            const page = Number(new URLSearchParams(input.path.split("?")[1]).get("page"));
            const items =
              page > 3
                ? []
                : Array.from({ length: 50 }, (_, index) => {
                    const number = 200 - (page - 1) * 50 - index;
                    return {
                      number,
                      title: `PR ${number}`,
                      html_url: `https://forgejo.test/maria/project/pulls/${number}`,
                      state: "open",
                      merged: false,
                      updated_at: `2026-10-12T00:0${Math.floor(number / 60)}:${String(number % 60).padStart(2, "0")}Z`,
                      base: { ref: "main", label: "main", sha: "base", repo },
                      head: {
                        ref: `feature-${number}`,
                        label: `feature-${number}`,
                        sha: "h",
                        repo,
                      },
                    };
                  });
            return encodeJsonEffect(items).pipe(Effect.orDie, Effect.map(processOutput));
          },
        }),
      ),
    ),
  );
});

it.effect("reads only the changed front of a Gitea pull request list it has read before", () => {
  const repo = { full_name: "maria/project", owner: { login: "maria" } };
  const fork = { full_name: "alice/renamed", owner: { login: "alice" } };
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

it.effect(
  "finds a branch's pull request on Gitea when a page of the full list exceeds 1 MB",
  () => {
    const repo = { full_name: "maria/project", owner: { login: "maria" } };
    const pull = (number: number, head: string, body: string) => ({
      number,
      title: `PR ${number}`,
      body,
      html_url: `http://forgejo.local:3000/maria/project/pulls/${number}`,
      state: "closed",
      merged: true,
      updated_at: `2026-10-12T00:00:0${number}Z`,
      base: { ref: "main", label: "main", sha: "base", repo },
      head: { ref: head, label: head, sha: "h", repo },
    });
    const pulls = [pull(2, "renovate", "x".repeat(999_993)), pull(1, "feature", "small")];
    return Effect.gen(function* () {
      const provider = yield* ForgejoSourceControlProvider.make;
      const found = yield* provider.listChangeRequests({
        cwd: "/repo",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("forgejo"),
            name: "Forgejo",
            baseUrl: "http://forgejo.local:3000",
          },
          remoteName: "origin",
          remoteUrl: "http://forgejo.local:3000/maria/project.git",
        },
        headSelector: "feature",
        state: "all",
      });
      assert.deepStrictEqual(
        found.map((item) => item.number),
        [1],
      );
    }).pipe(
      Effect.provide(
        ForgejoCli.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeed(
                FileSystem.FileSystem,
                FileSystem.makeNoop({ exists: () => Effect.succeed(false) }),
              ),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => {
                  throw new Error("gt must handle its own HTTP request");
                }),
              ),
              TestSourceControlHost.layer({
                process: {
                  run: (input) => {
                    if (input.args[0] === "auth")
                      return Effect.succeed(
                        processOutput(
                          encodeJson([
                            { host: "http://forgejo.local:3000", user: "maria", active: true },
                          ]),
                        ),
                      );
                    const url = new URL(input.args.at(-1) ?? "");
                    const number = /\/pulls\/(\d+)$/.exec(url.pathname)?.[1];
                    // Gitea ignores `head=`, so every list page holds every pull request.
                    const stdout = encodeJson(
                      number
                        ? pulls.find((item) => item.number === Number(number))
                        : url.searchParams.get("page") === "1"
                          ? pulls
                          : [],
                    );
                    // VcsProcess truncates at 1,000,000 bytes unless a caller raises the cap.
                    const maxBytes = input.maxOutputBytes ?? 1_000_000;
                    return Effect.succeed({
                      ...processOutput(stdout.slice(0, maxBytes), { stderr: "HTTP/1.1 200 OK\n" }),
                      stdoutTruncated: stdout.length > maxBytes,
                    });
                  },
                },
              }),
            ),
          ),
        ),
      ),
    );
  },
);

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
      comments_count: 1,
    };
    const comment = { id: 12, body: "ordinary", user, created_at: review.submitted_at };
    const responses: Record<string, unknown> = {
      user,
      "repos/maria/project/issues/2/comments": [comment],
      "repos/maria/project/pulls/2/reviews": [review],
      "repos/maria/project/pulls/2/reviews/8": review,
      "repos/maria/project/pulls/2/reviews/9": { ...review, id: 9, html_url: "" },
      "repos/maria/project/pulls/2/commits": [],
      "repos/maria/project/issues/2/reactions": [],
      "repos/maria/project/pulls/2/reviews/8/comments": [
        {
          ...comment,
          id: 38,
          body: "inline",
          path: "file.ts",
          position: 1,
          original_position: 1,
          commit_id: "head",
          original_commit_id: "head",
          resolver: null,
        },
      ],
      "repos/maria/project/issues/comments/12/reactions": [{ content: "+1", user }],
      "repos/maria/project/issues/comments/37/reactions": [{ content: "heart", user }],
      "repos/maria/project/issues/comments/38/reactions": [
        { content: "rocket", user: { login: "reviewer" } },
      ],
    };
    const writes: ForgejoCli.ForgejoApiInput[] = [];
    let reactionReads = 0;
    return Effect.gen(function* () {
      const provider = yield* ForgejoPullRequestProvider.make;
      const input = { cwd: "/repo", repository: "maria/project", host: "forgejo.test", number: 2 };
      const activity = yield* provider.getChangeRequestActivity(input);
      assert.deepStrictEqual(
        activity.comments.map((entry) => ({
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
      const inlineComment = activity.comments[2];
      assert.ok(inlineComment);
      assert.deepStrictEqual(activity.reviewThreads[0]?.comments, [inlineComment]);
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
        (_, index) => ({
          ...comment,
          id: 1000 + index,
          path: "file.ts",
          position: 1,
          original_position: 1,
          commit_id: "head",
          original_commit_id: "head",
          resolver: null,
        }),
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

it.effect("does not choose a default Forgejo login across ambiguous SSH server ports", () =>
  Effect.gen(function* () {
    const accounts = yield* encodeJsonEffect([
      { host: "http://forgejo.local:3000", user: "maria", active: true },
      { host: "http://forgejo.local:4000", user: "maria", active: true },
    ]);
    const logins = ForgejoCli.parseForgejoLogins(accounts);
    const remote = ForgejoCli.parseForgejoRemote("git@forgejo.local:maria/project.git");
    assert.isNotNull(remote);
    assert.deepStrictEqual(
      ForgejoCli.parseForgejoRemote("forgejo.local:maria/project.git"),
      remote,
    );
    assert.isUndefined(ForgejoCli.matchForgejoLogin(logins, remote!));
    assert.strictEqual(
      ForgejoCli.matchForgejoLogin(logins, remote!, "forgejo.local:4000")?.url,
      "http://forgejo.local:4000",
    );
    assert.isUndefined(ForgejoCli.matchForgejoLogin(logins, remote!, "other.local:4000"));
    const alias = ForgejoCli.parseForgejoRemote("git@ssh.forgejo.local:maria/project.git");
    assert.isNotNull(alias);
    assert.isUndefined(ForgejoCli.matchForgejoLogin(logins, alias!, "forgejo.local:4000"));
    const refined = ForgejoSourceControlProvider.discovery.refineUnknownRemote({
      cwd: "/repo",
      context: {
        provider: {
          kind: SourceControlProviderKind.make("unknown"),
          name: "Forgejo",
          baseUrl: "https://forgejo.local",
        },
        remoteName: "origin",
        remoteUrl: "git@forgejo.local:maria/project.git",
        requestedHost: "forgejo.local:4000",
      },
      auth: processOutput(accounts),
    });
    assert.strictEqual(refined?.baseUrl, "http://forgejo.local:4000");
    const https = ForgejoCli.parseForgejoRemote("http://forgejo.local:4000/maria/project.git");
    assert.isNotNull(https);
    assert.strictEqual(
      ForgejoCli.matchForgejoLogin(logins, https!)?.url,
      "http://forgejo.local:4000",
    );
    const hostOnly = ForgejoCli.parseForgejoRemote("http://forgejo.local:4000");
    assert.strictEqual(
      ForgejoCli.matchForgejoLogin(logins, hostOnly!, undefined, true)?.url,
      "http://forgejo.local:4000",
    );
    const mounted = logins.map((login, index) => ({
      ...login,
      url: `http://forgejo.local:4000/mount-${index}`,
    }));
    assert.isUndefined(ForgejoCli.matchForgejoLogin(mounted, hostOnly!, undefined, true));
    const rootAndMounted = [logins[1]!, { ...logins[0]!, url: "http://forgejo.local:4000/gitea" }];
    const underMount = ForgejoCli.parseForgejoRemote(
      "http://forgejo.local:4000/gitea/maria/project.git",
    );
    assert.strictEqual(
      ForgejoCli.matchForgejoLogin(rootAndMounted, underMount!)?.url,
      "http://forgejo.local:4000/gitea",
    );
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

it.effect("keeps Gitea's failure reason when gt reports an HTTP error", () =>
  Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const result = yield* cli
      .api({
        cwd: "/repo",
        repository: "http://forgejo.local:3000/maria/project",
        path: "repos/maria/project/pulls/1/merge",
        method: "POST",
        body: { Do: "merge", delete_branch_after_merge: true },
      })
      .pipe(Effect.result);
    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.include(result.failure.detail, "405");
      assert.include(result.failure.detail, "The head branch is behind the base branch");
    }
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
          run: (input) =>
            Effect.succeed(
              input.args[0] === "auth"
                ? processOutput(
                    encodeJson([
                      { host: "http://forgejo.local:3000", user: "maria", active: true },
                    ]),
                  )
                : processOutput(
                    '{"message":"The head branch is behind the base branch","url":"http://forgejo.local:3000/api/swagger"}',
                    {
                      stderr:
                        "HTTP/1.1 405 Method Not Allowed\nContent-Type: application/json;charset=utf-8\n",
                      exitCode: ChildProcessSpawner.ExitCode(1),
                    },
                  ),
            ),
        },
      }),
    ),
  ),
);

it.effect("fails a gt request that exits non-zero after a 2xx status or stops at a redirect", () =>
  Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    for (const [path, detail] of [
      [
        "repos/maria/project/pulls/1.diff",
        "Forgejo CLI failed after the server answered (HTTP 200).",
      ],
      ["repos/maria/renamed", "Forgejo API request failed (HTTP 301)."],
    ] as const) {
      const result = yield* cli
        .api({
          cwd: "/repo",
          repository: "http://forgejo.local:3000/maria/project",
          path,
          method: "PATCH",
          body: {},
        })
        .pipe(Effect.result);
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure.detail, detail);
    }
  }).pipe(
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
            const cutShort = input.args.at(-1)?.endsWith(".diff");
            return Effect.succeed(
              input.args[0] === "auth"
                ? processOutput(
                    encodeJson([
                      { host: "http://forgejo.local:3000", user: "maria", active: true },
                    ]),
                  )
                : processOutput(cutShort ? "diff --git a/file b/file" : "", {
                    stderr: cutShort ? "HTTP/1.1 200 OK\n" : "HTTP/1.1 301 Moved Permanently\n",
                    exitCode: ChildProcessSpawner.ExitCode(1),
                  }),
            );
          },
        },
      }),
    ),
  ),
);

const reviewSshContext = (baseUrl: string) => ({
  provider: { kind: SourceControlProviderKind.make("forgejo"), name: "Forgejo", baseUrl },
  remoteName: "origin",
  remoteUrl: "ssh://git@forge-ssh:2222/acme/project.git",
});

const reviewAccount = (host: string, user = "review-fixture", active = true) => ({
  host,
  user,
  active,
});

function reviewResolver<E, R>(
  options: {
    readonly accounts?: ReadonlyArray<ReturnType<typeof reviewAccount>>;
    readonly keys?: string;
    readonly requests?: string[];
    readonly commands?: string[];
  },
  test: (cli: ForgejoCli.ForgejoCli["Service"]) => Effect.Effect<void, E, R>,
) {
  return Effect.flatMap(ForgejoCli.make, test).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () =>
          Effect.succeed(
            options.keys ??
              encodeJson({
                hosts: { "new.test:3000": { type: "Application", token: "fixture-token" } },
                aliases: { "forge-ssh": "new.test:3000" },
              }),
          ),
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        assert.equal(request.headers.authorization, "token fixture-token");
        options.requests?.push(request.url);
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}")));
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            const [first, second, third] = input.args;
            options.commands?.push([input.command, first, second, third].filter(Boolean).join(" "));
            if (input.command === "git") {
              assert.deepEqual(input.args, ["remote", "-v"]);
              return Effect.succeed(
                processOutput("origin\tssh://git@forge-ssh:2222/acme/project.git (fetch)"),
              );
            }
            if (input.command === "fj" && (first === "version" || third === "whoami")) {
              if (third === "whoami") options.requests?.push(`whoami ${second}`);
              return Effect.succeed(processOutput(""));
            }
            assert.equal(input.command, "gt");
            if (first === "auth" && second === "status")
              return Effect.succeed(processOutput(encodeJson(options.accounts ?? [])));
            if (first === "config" && second === "get" && third === "ssh_host")
              return Effect.succeed(processOutput("forge-ssh\n"));
            if (first === "config" && second === "get" && third === "default_host")
              return Effect.succeed(processOutput("https://other.test\n"));
            throw new Error("Unexpected fixture command");
          },
        },
      }),
    ),
  );
}

it.effect("does not authorize fj plaintext with a bound caller reference", () => {
  const requests: string[] = [];
  const base = "http://new.test:3000";
  return reviewResolver({ requests }, (cli) =>
    Effect.gen(function* () {
      const outcome = yield* cli
        .api({
          cwd: "/repo",
          context: reviewSshContext(base),
          webBaseUrl: base,
          reference: `${base}/acme/project/pulls/42`,
          path: "user",
        })
        .pipe(Effect.result);
      assert.deepEqual(requests, []);
      assert.equal(outcome._tag, "Failure");
      yield* cli.api({
        cwd: "/repo",
        context: { ...reviewSshContext(base), remoteUrl: `${base}/acme/project.git` },
        webBaseUrl: base,
        reference: `${base}/acme/project/pulls/42`,
        path: "user",
      });
      assert.deepEqual(requests, [`whoami ${base}`, `${base}/api/v1/user`]);
    }),
  );
});

it.effect("selects a canonical link outside the cached Forgejo mount", () => {
  const base = "http://new.test:3000";
  const cached = `${base}/forgejo`;
  const other = `${base}/other`;
  const accounts = [
    reviewAccount(cached),
    reviewAccount(other, "other"),
    reviewAccount(base, "root"),
  ];
  return reviewResolver({ accounts }, (cli) =>
    Effect.gen(function* () {
      const context = reviewSshContext(cached);
      const bound = {
        ...context,
        provider: { ...context.provider, [ForgejoCli.gtHttpOrigin]: true },
      };
      const resolve = (baseUrl: string) =>
        cli.resolveRepository({
          cwd: "/repo",
          context: bound,
          reference: `${baseUrl}/acme/project/pulls/42`,
        });
      const resolved = yield* resolve(other);
      assert.equal(resolved.baseUrl, other);
      assert.equal(resolved.login, "other");
      const root = yield* resolve(base);
      assert.equal(root.command, "gt");
      assert.equal(root.baseUrl, base);
      assert.equal(root.login, "root");
      assert.equal((yield* resolve(cached)).baseUrl, cached);
      accounts.shift();
      assert.equal((yield* resolve(cached).pipe(Effect.flip)).reason, "authentication");
    }),
  );
});

it.effect("keeps route-like segments in a Forgejo mount", () => {
  const mount = "https://new.test:3000/nested/service/forge/pulls/123";
  const repository = `${mount}/acme/project`;
  return reviewResolver({ accounts: [reviewAccount(mount)] }, (cli) =>
    Effect.gen(function* () {
      for (const target of [{ repository }, { reference: `${repository}/pulls/42/files` }]) {
        const resolved = yield* cli.resolveRepository({ cwd: "/repo", ...target });
        assert.equal(resolved.baseUrl, mount);
        assert.equal(resolved.repository, "acme/project");
      }
    }),
  );
});

it.effect("does not resolve a canonical root URL through a similarly named mount", () =>
  reviewResolver(
    { accounts: [reviewAccount("https://new.test:3000/acme")], keys: '{"hosts":{}}' },
    (cli) =>
      Effect.gen(function* () {
        const failure = yield* cli
          .resolveRepository({
            cwd: "/repo",
            repository: "https://new.test:3000/acme/project",
          })
          .pipe(Effect.flip);
        assert.equal(failure.reason, "authentication");
      }),
  ),
);

it.effect("excludes an ineligible fj scheme from the ambiguity check", () => {
  const base = "http://new.test:3000";
  const https = "https://new.test:3000";
  return reviewResolver({ accounts: [reviewAccount(https)] }, (cli) =>
    Effect.gen(function* () {
      const context = reviewSshContext(base);
      const resolved = yield* cli.resolveRepository({
        cwd: "/repo",
        context: { ...context, remoteUrl: `${base}/acme/project.git` },
        reference: `${https}/acme/project/pulls/42`,
      });
      assert.equal(resolved.command, "gt");
      assert.equal(resolved.baseUrl, https);
    }),
  );
});

it.effect("ignores ineligible plaintext accounts when deciding whether to switch CLIs", () => {
  const https = "https://new.test:3000";
  return reviewResolver(
    { accounts: [reviewAccount("http://old.test"), reviewAccount(https)] },
    (cli) =>
      Effect.gen(function* () {
        const resolved = yield* cli.resolveRepository({
          cwd: "/repo",
          context: reviewSshContext("https://old.test"),
        });
        assert.equal(resolved.command, "fj");
        assert.equal(resolved.baseUrl, https);
      }),
  );
});

it.effect("does not use a default gt server for a bound repository without a host", () => {
  const commands: string[] = [];
  return reviewResolver(
    {
      commands,
      accounts: [reviewAccount("https://other.test")],
      keys: '{"hosts":{}}',
    },
    (cli) =>
      Effect.gen(function* () {
        const outcome = yield* cli
          .resolveRepository({
            cwd: "/repo",
            repository: "acme/project",
            webBaseUrl: "http://new.test:3000/forgejo",
          })
          .pipe(Effect.result);
        assert.notInclude(commands, "gt config get default_host");
        assert.equal(outcome._tag, "Failure");
      }),
  );
});

it.effect("can discover an SSH repository with gt when fj storage is malformed", () => {
  const https = "https://new.test:3000";
  const accounts = [reviewAccount(https)];
  return reviewResolver({ accounts, keys: "not JSON" }, (cli) =>
    Effect.gen(function* () {
      const discovery = yield* ForgejoSourceControlProvider.makeDiscovery.pipe(
        Effect.provideService(ForgejoCli.ForgejoCli, cli),
      );
      if (discovery.type !== "managed-cli") throw new Error("Expected managed CLI discovery");
      const result = yield* discovery.refineUnknownRemote({
        cwd: "/repo",
        context: reviewSshContext(https),
      });
      assert.equal(result?.baseUrl, https);
      accounts.push(reviewAccount(https, "also-active"));
      const ambiguous = yield* cli
        .resolveRepository({ cwd: "/repo", context: reviewSshContext(https) })
        .pipe(Effect.flip);
      assert.equal(ambiguous.reason, "authentication");
      accounts.length = 0;
      const missing = yield* cli
        .resolveRepository({ cwd: "/repo", context: reviewSshContext(https) })
        .pipe(Effect.flip);
      assert.include(missing.detail, "fj authentication storage is invalid");
    }),
  );
});

it.effect("uses the configured web origin for issues in an SSH checkout", () => {
  const baseUrl = "http://192.0.2.10:3000";
  const remoteUrl = "ssh://git@forge-ssh:2222/acme/project.git";
  let accounts = [
    { host: baseUrl, user: "maria", active: true },
    { host: baseUrl, user: "backup", active: false },
  ];
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const discovery = yield* ForgejoSourceControlProvider.makeDiscovery.pipe(
      Effect.provideService(ForgejoCli.ForgejoCli, cli),
    );
    if (discovery.type !== "managed-cli") throw new Error("Expected managed CLI discovery");
    const context = {
      provider: {
        kind: SourceControlProviderKind.make("unknown"),
        name: "forge-ssh",
        baseUrl: "https://forge-ssh",
      },
      remoteName: "origin",
      remoteUrl,
    };
    const result = yield* discovery.refineUnknownRemote({ cwd: "/repo", context });
    assert.strictEqual(result?.baseUrl, baseUrl);
    const refinedTarget = yield* cli.resolveRepository({
      cwd: "/repo",
      context: { ...context, provider: result! },
    });
    assert.strictEqual(refinedTarget.command, "gt");
    assert.strictEqual(refinedTarget.baseUrl, baseUrl);
    for (const host of ["forge-ssh", "192.0.2.10:3000"]) {
      const target = yield* cli.resolveRepository({
        cwd: "/repo",
        host,
        repository: "acme/project",
      });
      assert.strictEqual(target.baseUrl, baseUrl);
      assert.strictEqual(target.repository, "acme/project");
      assert.strictEqual(target.login, "maria");
    }
    const httpsOrigin = baseUrl.replace("http:", "https:");
    const httpsTarget = yield* cli.resolveRepository({
      cwd: "/repo",
      host: "192.0.2.10:3000",
      repository: "acme/project",
      webBaseUrl: httpsOrigin,
    });
    assert.strictEqual(httpsTarget.command, "fj");
    assert.strictEqual(httpsTarget.baseUrl, httpsOrigin);
    const existingAccounts = accounts;
    accounts = [
      { host: "https://other.example:3443", user: "other", active: true },
      { host: "http://other.example:3443", user: "other-http", active: true },
    ];
    const secondServer = yield* cli.resolveRepository({
      cwd: "/repo",
      host: "other.example:3443",
      repository: "https://other.example:3443/acme/other",
    });
    assert.strictEqual(secondServer.baseUrl, "https://other.example:3443");
    assert.strictEqual(secondServer.login, "other");
    accounts = accounts.slice(0, 1);
    const scoped = yield* cli.resolveRepository({
      cwd: "/repo",
      host: "other.example:3443",
      repository: "acme/other",
    });
    assert.strictEqual(scoped.baseUrl, "https://other.example:3443");
    accounts = [existingAccounts[0]!, { ...existingAccounts[1]!, active: true }];
    const conflictingAccounts = yield* cli
      .resolveRepository({
        cwd: "/repo",
        context: { ...context, provider: result! },
      })
      .pipe(Effect.flip);
    assert.strictEqual(conflictingAccounts.reason, "authentication");
    accounts = [{ host: "http://192.0.2.10:4000", user: "another", active: true }];
    for (const target of [
      {},
      { repository: `${baseUrl}/acme/project` },
      { reference: `${baseUrl}/acme/project/pulls/42` },
    ]) {
      const missing = yield* cli
        .resolveRepository({
          cwd: "/repo",
          context: { ...context, provider: result! },
          ...target,
        })
        .pipe(Effect.flip);
      assert.strictEqual(missing.reason, "authentication");
    }
    // A rehydrated issue binding keeps its web base: another scheme or mount must not stand in.
    for (const [webBaseUrl, other] of [
      [baseUrl, baseUrl.replace("http:", "https:")],
      [`${baseUrl}/forgejo`, baseUrl],
    ] as const) {
      accounts = [{ host: other, user: "backup", active: true }];
      const unbound = yield* cli
        .resolveRepository({
          cwd: "/repo",
          host: "forge-ssh",
          repository: "acme/project",
          webBaseUrl,
        })
        .pipe(Effect.flip);
      assert.strictEqual(unbound.reason, "authentication");
    }
    accounts = [
      ...existingAccounts,
      { host: "http://192.0.2.10:4000", user: "maria", active: true },
    ];
    const ambiguous = yield* cli
      .resolveRepository({
        cwd: "/repo",
        host: "forge-ssh",
        repository: "acme/project",
      })
      .pipe(Effect.flip);
    assert.strictEqual(ambiguous.reason, "authentication");
    const selected = yield* cli.resolveRepository({
      cwd: "/repo",
      host: "192.0.2.10:3000",
      repository: "acme/project",
    });
    assert.strictEqual(selected.baseUrl, baseUrl);
    accounts = [{ host: "http://forge.test", user: "maria", active: true }];
    const sameHost = yield* discovery.refineUnknownRemote({
      cwd: "/repo",
      context: {
        ...context,
        provider: { ...context.provider, name: "forge.test", baseUrl: "https://forge.test" },
        remoteUrl: "ssh://git@forge.test:2222/acme/project.git",
      },
    });
    assert.strictEqual(sameHost?.baseUrl, "http://forge.test");
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () =>
          Effect.succeed(
            encodeJson({
              hosts: { "192.0.2.10:3000": { type: "Application", token: "fixture-token" } },
              aliases: { "forge-ssh": "192.0.2.10:3000" },
            }),
          ),
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => {
        throw new Error("Resolution must not send a Forgejo API request");
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            if (input.command === "git")
              return Effect.succeed(processOutput(`origin\t${remoteUrl} (fetch)\n`));
            if (input.command === "fj") {
              assert.deepStrictEqual(input.args, [
                "--host",
                baseUrl.replace("http:", "https:"),
                "whoami",
              ]);
              return Effect.succeed(processOutput(""));
            }
            assert.strictEqual(input.command, "gt");
            if (input.args[0] === "auth") {
              assert.deepEqual(input.args, [
                "auth",
                "status",
                "--json",
                ForgejoCli.GT_ACCOUNT_FIELDS,
              ]);
              return Effect.succeed(processOutput(encodeJson(accounts)));
            }
            assert.deepEqual(input.args.slice(0, -1), ["config", "get", "ssh_host", "--host"]);
            return Effect.succeed(
              processOutput(
                input.args.at(-1) === "https://other.example:3443" ? "other-ssh\n" : "forge-ssh\n",
              ),
            );
          },
        },
      }),
    ),
  );
});

it.effect("asks gt for the SSH alias of every server that is not named after the remote", () => {
  const asked: Array<string | undefined> = [];
  const context = {
    provider: {
      kind: SourceControlProviderKind.make("forgejo"),
      name: "Forgejo",
      baseUrl: "https://code.test",
    },
    remoteName: "origin",
    remoteUrl: "git@ssh.test:maria/project.git",
  };
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    // Both servers claim the SSH host, one by its name and one by its alias.
    const ambiguous = yield* cli.resolveRepository({ cwd: "/repo", context }).pipe(Effect.result);
    assert.strictEqual(ambiguous._tag, "Failure");
    const aliased = yield* cli.resolveRepository({
      cwd: "/repo",
      context: { ...context, requestedHost: "code.test" },
    });
    assert.strictEqual(aliased.baseUrl, "https://code.test");
    assert.deepStrictEqual(asked, ["https://code.test", "https://code.test"]);
  }).pipe(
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
            if (input.args[0] === "config") asked.push(input.args.at(-1));
            return Effect.succeed(
              processOutput(
                input.args[0] === "config"
                  ? "ssh.test\n"
                  : encodeJson([
                      { host: "https://code.test", user: "maria", active: true },
                      { host: "https://ssh.test", user: "maria", active: true },
                    ]),
              ),
            );
          },
        },
      }),
    ),
  );
});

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

it.effect("routes mounted Forgejo repositories without repeating the mount in API paths", () =>
  Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const viewer = yield* cli.api({ cwd: "/upstream-only", host: "code.test", path: "user" });
    assert.strictEqual(viewer.stdout, "[]");
    const mountedRepository = yield* cli.resolveRepository({
      cwd: "/upstream-only",
      host: "code.test",
      repository: "maria/project",
    });
    assert.strictEqual(mountedRepository.baseUrl, "https://code.test/forgejo");
    assert.strictEqual(mountedRepository.repository, "maria/project");
    for (const path of [
      "repos/forgejo/maria/project/pulls?state=open",
      "repos/forgejo/maria/project",
      "repos/reviewer/project/contents/file.ts",
    ]) {
      const result = yield* cli.api({
        cwd: "/repo",
        repository: "forgejo/maria/project",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("forgejo"),
            name: "Forgejo",
            baseUrl: "https://code.test/forgejo",
          },
          remoteName: "origin",
          remoteUrl: "https://code.test/forgejo/maria/project.git",
        },
        path,
      });
      assert.strictEqual(result.stdout, "[]");
    }
    const sameOwnerAsMount = yield* cli.resolveRepository({
      cwd: "/repo",
      repository: "forgejo/project",
      context: {
        provider: {
          kind: SourceControlProviderKind.make("forgejo"),
          name: "Forgejo",
          baseUrl: "https://code.test/forgejo",
        },
        remoteName: "origin",
        remoteUrl: "ssh://git@ssh.code.test/forgejo/project.git",
      },
    });
    assert.strictEqual(sameOwnerAsMount.command, "gt");
    assert.strictEqual(sameOwnerAsMount.repository, "forgejo/project");
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () =>
          Effect.succeed(
            encodeJson({
              hosts: { "code.test/forgejo": { type: "Application", token: "test-token" } },
            }),
          ),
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
            if (input.command === "git")
              return Effect.succeed(
                processOutput("", { exitCode: ChildProcessSpawner.ExitCode(2) }),
              );
            if (input.args[0] === "auth")
              return Effect.succeed(
                processOutput(
                  encodeJson([{ host: "https://code.test/forgejo", user: "maria", active: true }]),
                ),
              );
            const supported = [
              "https://code.test/forgejo/api/v1/user",
              "https://code.test/forgejo/api/v1/repos/maria/project/pulls?state=open",
              "https://code.test/forgejo/api/v1/repos/maria/project",
              "https://code.test/forgejo/api/v1/repos/reviewer/project/contents/file.ts",
            ];
            assert.strictEqual(input.command, "gt");
            if (input.args[0] === "config") {
              assert.deepStrictEqual(input.args, [
                "config",
                "get",
                "ssh_host",
                "--host",
                "https://code.test/forgejo",
              ]);
              return Effect.succeed(processOutput("ssh.code.test\n"));
            }
            return Effect.succeed(
              supported.includes(input.args.at(-1) ?? "")
                ? processOutput("[]", { stderr: "HTTP/1.1 200 OK\n" })
                : processOutput("{}", { stderr: "HTTP/1.1 404 Not Found\n" }),
            );
          },
        },
      }),
    ),
  ),
);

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
            if (input.command === "gt") return Effect.succeed(processOutput("[]"));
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

it.effect("loads later fj review pages when the server caps pages below the requested size", () => {
  const pages: number[] = [];
  let issueCommentRequests = 0;
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    const provider = yield* ForgejoPullRequestProvider.make.pipe(
      Effect.provideService(ForgejoCli.ForgejoCli, cli),
    );
    const activity = yield* provider.getChangeRequestActivity({
      cwd: "/repo",
      repository: "maria/project",
      host: "forgejo.test",
      number: 42,
    });
    assert.strictEqual(activity.commentCount, 42);
    assert.strictEqual(activity.comments.at(-1)?.id, "review:41");
    assert.strictEqual(activity.commentsTruncated, false);
    assert.deepStrictEqual(pages, [1, 2, 3]);
    assert.strictEqual(issueCommentRequests, 1);
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () =>
          Effect.succeed(
            encodeJson({ hosts: { "forgejo.test": { type: "Application", token: "test-token" } } }),
          ),
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/v1/repos/maria/project/issues/42/comments") {
          issueCommentRequests++;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                encodeJson([
                  {
                    id: 100,
                    body: "Unpaginated issue comment",
                    user: { login: "maria" },
                    created_at: "2026-09-13T00:00:00Z",
                  },
                ]),
              ),
            ),
          );
        }
        if (url.pathname.endsWith("/reviews")) {
          const page = Number(url.searchParams.get("page"));
          pages.push(page);
          assert.ok(page >= 1 && page <= 3);
          const reviews = Array.from({ length: page < 3 ? 20 : 1 }, (_, index) => ({
            id: (page - 1) * 20 + index + 1,
            body: "Review from a capped page",
            user: { login: "maria" },
            state: "COMMENT",
            submitted_at: "2026-09-13T00:00:00Z",
            comments_count: 0,
          }));
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(encodeJson(reviews), {
                headers:
                  page === 2
                    ? {}
                    : {
                        Link:
                          page === 1
                            ? `<${url.origin}${url.pathname}?limit=50&page=2>; rel="next"`
                            : `<${url.origin}${url.pathname}?limit=50&page=1>; rel="prev"`,
                      },
              }),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(encodeJson(url.pathname === "/api/v1/user" ? { login: "maria" } : [])),
          ),
        );
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            if (input.command === "git") {
              assert.deepStrictEqual(input.args, ["remote", "-v"]);
              return Effect.succeed(
                processOutput("origin\thttps://forgejo.test/maria/project.git (fetch)"),
              );
            }
            assert.strictEqual(input.command, "fj");
            assert.deepStrictEqual(input.args, ["--host", "https://forgejo.test", "whoami"]);
            assert.strictEqual(input.cwd, "/home/maria");
            return Effect.succeed(processOutput(""));
          },
        },
      }),
    ),
    Effect.provideService(HostProcess.HomeDirectory, "/home/maria"),
  );
});

it.effect("re-sends an fj write with its method and body to a renamed repository's path", () => {
  const requests: string[] = [];
  return Effect.gen(function* () {
    const cli = yield* ForgejoCli.make;
    yield* cli.api({
      cwd: "/repo",
      repository: "https://forgejo.local/maria/old-name",
      path: "repos/maria/old-name/issues/42/comments",
      method: "POST",
      body: { body: "only once" },
    });
    assert.deepStrictEqual(requests, [
      "https://forgejo.local/api/v1/repos/maria/old-name/issues/42/comments",
      "https://forgejo.local/api/v1/repos/maria/new-name/issues/42/comments",
    ]);
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () =>
          Effect.succeed(
            encodeJson({
              hosts: { "forgejo.local": { type: "Application", token: "test-token" } },
            }),
          ),
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        requests.push(request.url);
        assert.strictEqual(request.method, "POST");
        assert.strictEqual(request.headers.authorization, "token test-token");
        assert.deepStrictEqual(requestJson(request), { body: "only once" });
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            requests.length === 1
              ? new Response(null, {
                  status: 301,
                  headers: { location: "/api/v1/repos/maria/new-name/issues/42/comments" },
                })
              : new Response("{}", { status: 201 }),
          ),
        );
      }),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: { run: () => Effect.succeed(processOutput("")) },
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

it.effect.each([
  ["timed out", "`fj version` timed out"],
  ["exited", "`fj version` exited with status 1"],
] as const)(
  "explains an fj that %s instead of advising an install when gt is absent",
  ([failure, hint]) =>
    Effect.gen(function* () {
      const spec = yield* ForgejoSourceControlProvider.makeDiscovery;
      assert.strictEqual(spec.type, "managed-cli");
      if (spec.type !== "managed-cli") return;
      const result = yield* spec.probe("/repo");
      assert.strictEqual(result.status, "missing");
      assert.strictEqual(result.executable, "fj");
      assert.include(result.installHint, hint);
      assert.notInclude(result.installHint, "Install");
    }).pipe(
      Effect.provideService(SpawnExecutableResolution, onPath),
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ForgejoCli.ForgejoCli)({ listLogins: () => Effect.succeed([]) }),
          TestSourceControlHost.layer({
            process: {
              run: (input) => {
                const context = {
                  operation: input.operation,
                  command: input.command,
                  cwd: input.cwd,
                };
                if (input.command === "git") return Effect.succeed(processOutput(""));
                if (input.command === "fj")
                  return Effect.fail(
                    failure === "timed out"
                      ? new VcsProcessTimeoutError({ ...context, timeoutMs: 5_000 })
                      : new VcsProcessExitError({
                          ...context,
                          exitCode: 1,
                          detail: "Process exited with a non-zero status.",
                        }),
                  );
                return Effect.fail(
                  new VcsProcessSpawnError({
                    ...context,
                    cause: PlatformError.systemError({
                      _tag: "NotFound",
                      module: "ChildProcess",
                      method: "spawn",
                      pathOrDescriptor: input.command,
                    }),
                  }),
                );
              },
            },
          }),
        ),
      ),
    ),
);

it.effect("does not call a valid fj login on an HTTP-only server unauthenticated", () =>
  Effect.gen(function* () {
    const spec = yield* ForgejoSourceControlProvider.makeDiscovery.pipe(
      Effect.provide(ForgejoCli.layer),
    );
    assert.strictEqual(spec.type, "managed-cli");
    if (spec.type !== "managed-cli") return;
    const result = yield* spec.probe("/repo");
    assert.strictEqual(result.executable, "fj");
    assert.notStrictEqual(result.auth.status, "unauthenticated");
  }).pipe(
    Effect.provideService(SpawnExecutableResolution, onPath),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        // fj stores the host without the scheme the login used.
        readFileString: () =>
          Effect.succeed(
            encodeJson({
              hosts: { "forgejo.local:3000": { type: "Application", token: "test-token" } },
            }),
          ),
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        request.url.startsWith("http://")
          ? Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(encodeJson({ login: "maria" }), { status: 200 }),
              ),
            )
          : Effect.die(new Error("received corrupt message of type InvalidContentType")),
      ),
    ),
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            // Settings has no project in scope, so there is no origin remote.
            if (input.command === "git")
              return Effect.succeed(
                processOutput("", { exitCode: ChildProcessSpawner.ExitCode(2) }),
              );
            if (input.command !== "fj")
              return Effect.fail(
                new VcsProcessSpawnError({
                  operation: input.operation,
                  command: input.command,
                  cwd: input.cwd,
                  cause: new Error("not installed"),
                }),
              );
            if (input.args[0] === "version") return Effect.succeed(processOutput("fj v0.7.0"));
            const host = input.args[input.args.indexOf("--host") + 1] ?? "";
            return Effect.succeed(
              host.startsWith("http://")
                ? processOutput("currently signed into maria@forgejo.local:3000")
                : processOutput("", {
                    exitCode: ChildProcessSpawner.ExitCode(1),
                    stderr: `Error: error sending request for url (${host}/api/v1/user?)\nCaused by:\n   0: client error (Connect)\n   1: received corrupt message of type InvalidContentType`,
                  }),
            );
          },
        },
      }),
    ),
    Effect.provideService(HostProcess.HomeDirectory, "/home/maria"),
  ),
);

it.effect("exposes fixed not-found details only for repository lookup", () =>
  Effect.gen(function* () {
    const provider = yield* ForgejoSourceControlProvider.make;
    const error = yield* Effect.flip(
      provider.getRepositoryCloneUrls({ cwd: "/repo", repository: "vouch" }),
    );
    assert.strictEqual(
      userFacingSourceControlDetail(error.cause),
      "Repository me/vouch was not found. Check the owner and name and try again.",
    );
    const forbiddenError = yield* Effect.flip(
      provider.getRepositoryCloneUrls({ cwd: "/repo", repository: "me/private" }),
    );
    assert.strictEqual(userFacingSourceControlDetail(forbiddenError.cause), undefined);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
        TestSourceControlHost.layer({ process: {} }),
        Layer.mock(ForgejoCli.ForgejoCli)({
          resolveRepository: (input) =>
            Effect.succeed({
              login: "work",
              repository: input.repository === "me/private" ? "me/private" : "me/vouch",
              baseUrl: "https://forgejo.test",
            }),
          api: (input) =>
            Effect.fail(
              new ForgejoCli.ForgejoCliError({
                command: "fj",
                cwd: "/repo",
                reason: input.path.includes("private") ? "forbidden" : "not-found",
                detail: "raw upstream response must not be shown",
              }),
            ),
        }),
      ),
    ),
  ),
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
