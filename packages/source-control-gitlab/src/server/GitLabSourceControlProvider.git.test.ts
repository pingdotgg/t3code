// oxlint-disable effecttsgo/node-builtin-import -- writes template files into a real temp git checkout synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { GitCommandError } from "@t3tools/contracts/git";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";

// Real `glab mr list --output json` marshals client-go's BasicMergeRequest: a fork MR names its
// source project only by `source_project_id`, never by a `source_project` path.
it.effect("names a fork merge request's source project from real glab list output", () =>
  Effect.gen(function* () {
    const branch = "feature/fork-work";
    const mergeRequest = (iid: number, sourceProjectId: number) => ({
      id: 9000 + iid,
      iid,
      project_id: 100,
      title: `Work ${iid}`,
      state: "opened",
      target_branch: "main",
      source_branch: branch,
      source_project_id: sourceProjectId,
      target_project_id: 100,
      draft: false,
      sha: "0123456789abcdef0123456789abcdef01234567",
      updated_at: "2026-04-07T15:00:00.000Z",
      references: { short: `!${iid}`, relative: `!${iid}`, full: `group/upstream!${iid}` },
      web_url: `https://gitlab.com/group/upstream/-/merge_requests/${iid}`,
    });
    const output = JSON.stringify([
      mergeRequest(1, 101),
      mergeRequest(2, 101),
      mergeRequest(3, 100),
      mergeRequest(4, 102),
    ]);
    const apiCalls: ReadonlyArray<string>[] = [];
    const provider = yield* GitLabSourceControlProvider.make.pipe(
      Effect.provide(
        GitLabCli.layer.pipe(
          Layer.provideMerge(
            TestSourceControlHost.layer({
              process: {
                run: (input) =>
                  Effect.sync(() => {
                    if (input.args[0] !== "api") return TestSourceControlHost.processOutput(output);
                    apiCalls.push(input.args);
                    return TestSourceControlHost.processOutput(
                      input.args[1] === "projects/101"
                        ? JSON.stringify({ id: 101, path_with_namespace: "alice/upstream" })
                        : "not json",
                    );
                  }),
              },
            }),
          ),
          Layer.provide(FileSystem.layerNoop({})),
        ),
      ),
    );

    const upstreamHead = yield* provider.listChangeRequests({
      cwd: "/repo",
      headSelector: branch,
      state: "open",
      limit: 20,
    });
    expect(upstreamHead[0]).not.toHaveProperty("headRepositoryNameWithOwner");
    expect(apiCalls).toEqual([]);

    const changeRequests = yield* provider.listChangeRequests({
      cwd: "/repo",
      headSelector: `alice:${branch}`,
      state: "open",
      limit: 20,
    });
    // GitManager drops a cross-repository MR whose head project is unnamed.
    expect(changeRequests).toMatchObject([
      {
        number: 1,
        isCrossRepository: true,
        headRepositoryNameWithOwner: "alice/upstream",
        headRepositoryOwnerLogin: "alice",
      },
      { number: 2, isCrossRepository: true, headRepositoryNameWithOwner: "alice/upstream" },
      { number: 3, isCrossRepository: false },
      { number: 4, isCrossRepository: true },
    ]);
    expect(changeRequests[2]).not.toHaveProperty("headRepositoryNameWithOwner");
    expect(changeRequests[3]).not.toHaveProperty("headRepositoryNameWithOwner");
    expect(apiCalls).toHaveLength(2);
    expect(apiCalls).toEqual(
      expect.arrayContaining([
        ["api", "projects/101"],
        ["api", "projects/102"],
      ]),
    );
  }),
);

// glab resolves `:fullpath` from its own remote preference (upstream before origin), so a fork
// checked out as origin gets merge requests created in upstream; GitManager must learn that.
it.effect("reports that a fork as origin does not receive the merge requests glab creates", () =>
  Effect.gen(function* () {
    const provider = yield* GitLabSourceControlProvider.make.pipe(
      Effect.provide(
        GitLabCli.layer.pipe(
          Layer.provideMerge(
            TestSourceControlHost.layer({
              process: {
                run: (input) =>
                  Effect.sync(() =>
                    TestSourceControlHost.processOutput(
                      input.args[0] === "api" && input.args[1] === "projects/:fullpath"
                        ? JSON.stringify({
                            id: 100,
                            path: "repo",
                            path_with_namespace: "group/repo",
                            default_branch: "master",
                          })
                        : "",
                    ),
                  ),
              },
            }),
          ),
          Layer.provide(FileSystem.layerNoop({})),
        ),
      ),
    );
    const createsChangeRequestsIn = provider.createsChangeRequestsIn;
    // Absent means the remote's own repository receives change requests.
    const targetsFork =
      createsChangeRequestsIn === undefined
        ? true
        : yield* createsChangeRequestsIn({
            cwd: "/repo",
            context: {
              provider: {
                kind: SourceControlProviderKind.make("gitlab"),
                name: "GitLab",
                baseUrl: "https://gitlab.com",
              },
              remoteName: "origin",
              remoteUrl: "https://gitlab.com/you/repo.git",
            },
            repository: "you/repo",
          });
    expect(targetsFork).toBe(false);
  }),
);

// GitManager asks this before every branch lookup, so each uncached read counts against the user's
// GitLab rate limit once per open thread and minute.
it.effect("reads the project glab targets once for repeated lookups in a checkout", () =>
  Effect.gen(function* () {
    const projectReads: ReadonlyArray<string>[] = [];
    const provider = yield* GitLabSourceControlProvider.make.pipe(
      Effect.provide(
        GitLabCli.layer.pipe(
          Layer.provideMerge(
            TestSourceControlHost.layer({
              process: {
                run: (input) =>
                  Effect.sync(() => {
                    if (input.args[0] === "api") projectReads.push(input.args);
                    return TestSourceControlHost.processOutput(
                      JSON.stringify({ id: 100, path_with_namespace: "group/repo" }),
                    );
                  }),
              },
            }),
          ),
          Layer.provide(FileSystem.layerNoop({})),
        ),
      ),
    );
    const lookup = provider.createsChangeRequestsIn!({
      cwd: "/repo",
      context: {
        provider: {
          kind: SourceControlProviderKind.make("gitlab"),
          name: "GitLab",
          baseUrl: "https://gitlab.com",
        },
        remoteName: "origin",
        remoteUrl: "https://gitlab.com/group/repo.git",
      },
      repository: "group/repo",
    });
    expect(yield* lookup).toBe(true);
    expect(yield* lookup).toBe(true);
    expect(projectReads.length).toBeLessThanOrEqual(1);
  }),
);

const withRepository = <A, E>(
  test: (input: {
    readonly git: (...args: string[]) => Effect.Effect<string, GitCommandError>;
    readonly write: (path: string, contents: string) => Effect.Effect<void>;
    readonly readTemplate: (treeish?: string) => Effect.Effect<Option.Option<string>>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const host = yield* SourceControlHost.SourceControlHost;
    const cwd = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-gitlab-template-"))),
      (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
    );
    const git = (...args: string[]) =>
      host.git
        .execute({ operation: "GitLabTemplate.test", cwd, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const write = (path: string, contents: string) =>
      Effect.sync(() => {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, path)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(cwd, path), contents);
      });
    yield* git("init", "--initial-branch=main");
    yield* git("config", "user.email", "test@example.com");
    yield* git("config", "user.name", "Test User");
    yield* write("README.md", "hello\n");
    yield* git("add", "README.md");
    yield* git("commit", "-m", "Initial commit");
    const provider = yield* GitLabSourceControlProvider.make.pipe(
      Effect.provide(Layer.mock(GitLabCli.GitLabCli)({})),
    );
    return yield* test({
      git,
      write,
      readTemplate: (treeish = "HEAD") => provider.readChangeRequestTemplate!({ cwd, treeish }),
    });
  }).pipe(Effect.scoped, Effect.provide(TestSourceControlHost.layerWithRealGit()));

const DEFAULT_TEMPLATE = ".gitlab/merge_request_templates/Default.md";

it.effect("bounds GitLab template content and marks truncation", () =>
  withRepository(({ git, write, readTemplate }) =>
    Effect.gen(function* () {
      const prefix = "a".repeat(8_000);
      yield* write(DEFAULT_TEMPLATE, prefix + "EXCLUDED_SUFFIX");
      yield* git("add", ".gitlab");
      yield* git("commit", "-m", "Add a large template");

      expect(yield* readTemplate()).toEqual(Option.some(prefix + "\n\n[truncated]"));
    }),
  ),
);
