import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Tracer from "effect/Tracer";
import {
  ProjectId,
  SourceControlProviderKind,
  TextGenerationError,
  type PullRequestActivity,
  type PullRequestRef,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import type {
  ProviderChangeRequestDetail,
  ProviderChangeRequestStack,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as PullRequestReviewGuideService from "./PullRequestReviewGuideService.ts";

const projectId = ProjectId.make("project-1");
const ACME_APP: RepositoryIdentity = {
  canonicalKey: "github.com/acme/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/acme/app.git",
  },
  provider: SourceControlProviderKind.make("github"),
  displayName: "acme/app",
  owner: "acme",
  name: "app",
};

const reference: PullRequestRef = {
  projectId,
  host: "github.com",
  repository: "acme/app",
  number: 7,
};

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({ operation: "test.git", cwd, args, timeoutMs: 10_000 });
    return result.stdout.trim();
  });

const makeRepositories = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-guide-" });
  const remote = `${root}/remote`;
  const workspace = `${root}/workspace`;
  yield* fs.makeDirectory(remote);
  yield* git(remote, ["init", "--quiet", "--initial-branch=main"]);
  yield* git(remote, ["config", "user.email", "test@example.com"]);
  yield* git(remote, ["config", "user.name", "Test"]);
  const commit = (path: string, message: string, contents = message) =>
    fs
      .writeFileString(`${remote}/${path}`, contents)
      .pipe(
        Effect.andThen(git(remote, ["add", path])),
        Effect.andThen(git(remote, ["commit", "--quiet", "-m", message])),
        Effect.andThen(git(remote, ["rev-parse", "HEAD"])),
      );
  yield* commit("base.txt", "base");
  yield* git(remote, ["checkout", "--quiet", "-b", "stack-base"]);
  const lowerSha = yield* commit("lower.txt", "lower layer");
  yield* git(remote, ["checkout", "--quiet", "-b", "feature"]);
  const headSha = yield* commit(
    "feature.txt",
    "the change",
    Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n") + "\n",
  );
  yield* git(remote, ["checkout", "--quiet", "-b", "upper"]);
  const upperSha = yield* commit("upper.txt", "upper layer");
  yield* git(remote, ["checkout", "--quiet", "main"]);
  yield* commit("unrelated.txt", "main moved on");
  yield* git(root, ["clone", "--quiet", remote, workspace]);
  return { root, remote, workspace, headSha, lowerSha, upperSha };
});

const changeRequestDetail = (headSha: string): ProviderChangeRequestDetail => ({
  number: 7,
  title: "Add the feature",
  url: "https://github.com/acme/app/pull/7",
  author: { login: "octocat", name: null, avatarUrl: null },
  body: "Adds the feature.",
  baseBranch: "stack-base",
  headBranch: "feature",
  headSha,
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 10,
  deletions: 0,
  changedFiles: 1,
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-02T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewRequestLogins: [],
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  viewerPermissions: {
    actions: ["merge"],
    comment: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
    requestReviewers: true,
  },
});

const activity: PullRequestActivity = {
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
};

const stack = (repositories: {
  readonly headSha: string;
  readonly lowerSha: string;
  readonly upperSha: string;
}): ProviderChangeRequestStack => ({
  id: "stack",
  number: 1,
  url: "https://example.com/stack/1",
  base: "main",
  layers: [
    {
      number: 6,
      title: "Lower",
      headSha: repositories.lowerSha,
      headBranch: "stack-base",
      state: "open",
    },
    {
      number: 7,
      title: "Add the feature",
      headSha: repositories.headSha,
      headBranch: "feature",
      state: "open",
    },
    {
      number: 8,
      title: "Upper",
      headSha: repositories.upperSha.slice(0, 12),
      headBranch: "upper",
      state: "open",
    },
    { number: 9, title: "Unpushed", headSha: "f".repeat(40), headBranch: "gone", state: "open" },
  ],
});

const makeService = (input: {
  readonly root: string;
  readonly remote: string;
  readonly workspace: string;
  readonly headSha: string;
  readonly lowerSha: string;
  readonly upperSha: string;
  readonly generate: TextGeneration.TextGeneration["Service"]["generateReviewGuide"];
  readonly stored: Deferred.Deferred<void>;
  readonly activity?: PullRequestActivity;
  readonly identity?: RepositoryIdentity;
  readonly locator?: RepositoryIdentity["locator"];
  readonly worktreesDirectory?: string;
  readonly gitDriver?: GitVcsDriver.GitVcsDriver["Service"];
}) =>
  Effect.gen(function* () {
    const prHarness = yield* makePullRequestServiceHarness({
      projects: [
        {
          id: projectId,
          title: "App",
          workspaceRoot: input.workspace,
          defaultModelSelection: null,
          scripts: [],
          repositoryIdentity: {
            ...(input.identity ?? ACME_APP),
            locator: input.locator ?? { ...ACME_APP.locator, remoteUrl: input.remote },
          },
          createdAt: "2026-07-01T00:00:00.000Z",
          updatedAt: "2026-07-01T00:00:00.000Z",
        },
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () => Effect.succeed(changeRequestDetail(input.headSha)),
          getChangeRequestActivity: () => Effect.succeed(input.activity ?? activity),
          getChangeRequestStack: () => Effect.succeed(stack(input)),
        }),
      ],
    });
    const textGeneration = TextGeneration.TextGeneration.of({
      ...TextGenerationOperations.fromRunner("Test", (request) =>
        Effect.fail(
          new TextGenerationError({
            operation: request.operation,
            detail: `Test runner does not handle ${request.operation}.`,
          }),
        ),
      ),
      generateReviewGuide: input.generate,
    });
    const baseLayer = PullRequestReviewGuideService.layer.pipe(
      Layer.provide(
        Layer.effect(
          PullRequestReviewGuides.PullRequestReviewGuideRepository,
          Effect.gen(function* () {
            const repository = yield* PullRequestReviewGuides.PullRequestReviewGuideRepository;
            return {
              get: repository.get,
              put: (key, guide) =>
                repository
                  .put(key, guide)
                  .pipe(Effect.tap(() => Deferred.succeed(input.stored, undefined))),
            } satisfies PullRequestReviewGuides.PullRequestReviewGuideRepository["Service"];
          }),
        ).pipe(Layer.provide(PullRequestReviewGuides.layer)),
      ),
      Layer.provide(prHarness.layer),
      Layer.provide(Layer.succeed(ProjectService.ProjectService, prHarness.projectService)),
      Layer.provide(ProviderRegistry.layerEmpty),
      Layer.provide(Layer.succeed(TextGeneration.TextGeneration, textGeneration)),
      Layer.provide(
        ServerSettings.layerTest({
          reviewGuidesEnabled: true,
          ...(input.worktreesDirectory === undefined
            ? {}
            : { worktreesDirectory: input.worktreesDirectory }),
        }),
      ),
      Layer.provide(ServerConfig.layerTest(input.root, { prefix: "t3-review-guide-config-" })),
    );
    const context = yield* Layer.build(
      input.gitDriver === undefined
        ? baseLayer
        : baseLayer.pipe(Layer.provide(Layer.succeed(GitVcsDriver.GitVcsDriver, input.gitDriver))),
    );
    return Context.get(context, PullRequestReviewGuideService.PullRequestReviewGuideService);
  });

const layerBase = Layer.mergeAll(
  GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-review-guide-git-" })),
    Layer.provideMerge(VcsProcess.layer),
  ),
  SqlitePersistence.layerMemory,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

// A run forks into the service's scope, so a test learns it settled when the run's `write` span
// ends; the run records its outcome synchronously right after.
const watchRuns = Effect.gen(function* () {
  const ended = yield* Queue.unbounded<void>();
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      if (options.name !== "PullRequestReviewGuideService.write") return span;
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        Queue.offerUnsafe(ended, undefined);
      };
      return span;
    },
  });
  return {
    generate: (
      service: PullRequestReviewGuideService.PullRequestReviewGuideService["Service"],
      input: PullRequestRef,
    ) => service.generate(input).pipe(Effect.withTracer(tracer)),
    settled: (
      service: PullRequestReviewGuideService.PullRequestReviewGuideService["Service"],
      input: PullRequestRef,
    ) => Queue.take(ended).pipe(Effect.andThen(service.get(input))),
  };
});

it.layer(layerBase, { excludeTestServices: true })("PullRequestReviewGuideService", (it) => {
  it.effect("refuses to write a guide for a head that is not a commit hash", () =>
    Effect.gen(function* () {
      const repositories = yield* makeRepositories;
      const workspace = `${repositories.root}/single-branch`;
      yield* git(repositories.root, [
        "clone",
        "--quiet",
        "--no-local",
        "--single-branch",
        "--branch",
        "main",
        `${repositories.root}/remote`,
        workspace,
      ]);
      yield* git(workspace, ["fetch", "--quiet", "origin", "feature"]);
      const stored = yield* Deferred.make<void>();
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fetchedRefs: Array<string> = [];
      let generated = 0;
      const observedDriver: GitVcsDriver.GitVcsDriver["Service"] = {
        ...driver,
        execute: (call) =>
          Effect.gen(function* () {
            const ref = call.args.at(-1);
            if (call.args[0] === "fetch" && ref !== undefined) {
              fetchedRefs.push(ref);
            }
            return yield* driver.execute(call);
          }),
      };
      const service = yield* makeService({
        ...repositories,
        headSha: `--upload-pack=touch ${repositories.root}/injected`,
        workspace,
        stored,
        identity: {
          ...ACME_APP,
          canonicalKey: "github.com/acme/refused-head",
          displayName: "acme/refused-head",
          name: "refused-head",
        },
        gitDriver: observedDriver,
        generate: () =>
          Effect.sync(() => {
            generated += 1;
            return { stops: [] };
          }),
      });
      const guideReference = { ...reference, repository: "acme/refused-head" };
      const runs = yield* watchRuns;
      yield* runs.generate(service, guideReference);
      const result = yield* runs.settled(service, guideReference);
      assert.isFalse(yield* Deferred.isDone(stored), "a guide was written");
      assert.strictEqual(result.run?._tag, "Failed");
      const detail = result.run?._tag === "Failed" ? result.run.detail : "";
      assert.include(detail, "not a commit hash");
      // Only the host's own head ref is tried.
      assert.notInclude(detail, "refs/merge-requests/");
      assert.strictEqual(generated, 0);
      assert.isFalse(fetchedRefs.some((ref) => ref.startsWith("-")));
      const fs = yield* FileSystem.FileSystem;
      assert.isFalse(yield* fs.exists(`${repositories.root}/injected`));
    }),
  );

  it.effect.each(["rewritten", "configured"] as const)(
    "measures only the PR change through the renamed remote matched by its %s URL",
    (locatorUrl) =>
      Effect.gen(function* () {
        const repositories = yield* makeRepositories;
        const fork = `${repositories.root}/fork`;
        yield* git(repositories.root, ["clone", "--quiet", repositories.remote, fork]);
        yield* git(fork, ["branch", "stack-base", "main~1"]);
        // The cached identity still names origin, which now belongs to the stale fork.
        yield* git(repositories.workspace, ["remote", "rename", "origin", "upstream"]);
        yield* git(repositories.workspace, ["remote", "add", "origin", fork]);
        yield* git(repositories.workspace, [
          "config",
          `url.${repositories.remote}.insteadOf`,
          "review-upstream:",
        ]);
        yield* git(repositories.workspace, ["remote", "set-url", "upstream", "review-upstream:"]);
        const changed = yield* Deferred.make<string>();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const stored = yield* Deferred.make<void>();
        const service = yield* makeService({
          ...repositories,
          ...(locatorUrl === "configured"
            ? { locator: { ...ACME_APP.locator, remoteUrl: "review-upstream:" } }
            : {}),
          stored,
          generate: (input) =>
            git(input.cwd, ["diff", "--name-only", `${input.baseCommit}...HEAD`]).pipe(
              Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
              Effect.orDie,
              Effect.flatMap((names) => Deferred.succeed(changed, names)),
              Effect.as({ stops: [] }),
            ),
        });
        yield* service.generate(reference);
        assert.strictEqual(yield* Deferred.await(changed), "feature.txt");
        yield* Deferred.await(stored);
        const result = yield* service.get(reference);
        assert.strictEqual(result.guide?.headSha, repositories.headSha);
        assert.deepStrictEqual(result.guide?.stops[0]?.files, [{ path: "feature.txt" }]);
      }),
  );

  it.effect("checks the head out under the configured worktree location", () =>
    Effect.gen(function* () {
      const repositories = yield* makeRepositories;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Not created yet: the run makes it, as a thread worktree would.
      const worktreesDirectory = path.join(repositories.root, "external-drive", "worktrees");
      const checkout = yield* Deferred.make<string>();
      const stored = yield* Deferred.make<void>();
      const service = yield* makeService({
        ...repositories,
        stored,
        worktreesDirectory,
        generate: (input) => Deferred.succeed(checkout, input.cwd).pipe(Effect.as({ stops: [] })),
      });
      yield* service.generate(reference);
      const cwd = yield* Deferred.await(checkout);
      yield* Deferred.await(stored);
      assert.isTrue(
        cwd.startsWith(path.join(worktreesDirectory, "review-guide-")),
        `checkout ${cwd} is outside ${worktreesDirectory}`,
      );
      assert.deepStrictEqual(yield* fs.readDirectory(worktreesDirectory), []);
    }),
  );

  it.effect("keeps excerpts despite the checkout's diff driver and a failing hook", () =>
    Effect.gen(function* () {
      const repositories = yield* makeRepositories;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        `${repositories.workspace}/.git/info/attributes`,
        "feature.txt diff=blank\n",
      );
      yield* git(repositories.workspace, ["config", "diff.blank.textconv", "true"]);
      const hook = `${repositories.workspace}/.git/hooks/post-checkout`;
      yield* fs.writeFileString(hook, "#!/bin/sh\nexit 1\n");
      yield* fs.chmod(hook, 0o755);
      const stored = yield* Deferred.make<void>();
      const service = yield* makeService({
        ...repositories,
        stored,
        generate: () =>
          Effect.succeed({
            stops: [
              {
                title: "The feature",
                summary: "The change.",
                attention: null,
                excerpts: [{ path: "feature.txt", side: "new", start: 1, end: 3, caption: "" }],
                files: [],
                notes: [],
                questions: [],
              },
            ],
          }),
      });
      const runs = yield* watchRuns;
      yield* runs.generate(service, reference);
      const result = yield* runs.settled(service, reference);
      assert.notStrictEqual(result.run?._tag, "Failed", JSON.stringify(result.run));
      assert.deepStrictEqual(result.guide?.stops[0]?.excerpts, [
        { path: "feature.txt", side: "new", start: 1, end: 3, caption: "" },
      ]);
    }),
  );

  it.effect("writes a guide for a pull request on a fork whose canonical key is its upstream", () =>
    Effect.gen(function* () {
      const repositories = yield* makeRepositories;
      const parent = `${repositories.root}/parent`;
      yield* git(repositories.root, ["clone", "--quiet", "--bare", repositories.remote, parent]);
      yield* git(repositories.workspace, ["remote", "add", "upstream", parent]);
      const stored = yield* Deferred.make<void>();
      const service = yield* makeService({
        ...repositories,
        stored,
        identity: {
          ...ACME_APP,
          canonicalKey: "github.com/parent/app",
          displayName: "parent/app",
          owner: "parent",
          origin: { canonicalKey: "github.com/acme/app", remoteUrl: repositories.remote },
        },
        locator: { source: "git-remote", remoteName: "upstream", remoteUrl: parent },
        generate: () => Effect.succeed({ stops: [] }),
      });
      const runs = yield* watchRuns;
      yield* runs.generate(service, reference);
      const result = yield* runs.settled(service, reference);
      assert.notStrictEqual(result.run?._tag, "Failed", JSON.stringify(result.run));
      assert.strictEqual(result.guide?.headSha, repositories.headSha);
    }),
  );

  it.effect("includes settled overview threads after inline threads in settled review", () =>
    Effect.gen(function* () {
      const repositories = yield* makeRepositories;
      const settledReview = yield* Deferred.make<string>();
      const stored = yield* Deferred.make<void>();
      const makeComment = (id: string, login: string | null, body: string) => ({
        id,
        author: login === null ? null : { login, name: null, avatarUrl: null },
        body,
        createdAt: "2026-07-01T00:00:00Z",
        url: null,
      });
      const service = yield* makeService({
        ...repositories,
        stored,
        activity: {
          ...activity,
          reviewThreads: [
            {
              id: "inline-resolved",
              path: "src/a.ts",
              line: 3,
              side: "right",
              isResolved: true,
              isOutdated: false,
              comments: [makeComment("c1", "alice", "Keep inline check.")],
            },
          ],
          overviewThreads: [
            {
              id: "overview-resolved",
              path: null,
              line: null,
              side: "right",
              isResolved: true,
              isOutdated: false,
              comments: [makeComment("c2", "bob", "Drop the legacy fallback.")],
            },
            {
              id: "overview-unresolved",
              path: null,
              line: null,
              side: "right",
              isResolved: false,
              isOutdated: false,
              comments: [makeComment("c3", "carol", "Still open.")],
            },
            {
              id: "overview-outdated",
              path: null,
              line: null,
              side: "right",
              isResolved: false,
              isOutdated: true,
              comments: [makeComment("c4", "dave", "Old approach replaced.")],
            },
          ],
        },
        generate: (input) =>
          Deferred.succeed(settledReview, input.settledReview).pipe(Effect.as({ stops: [] })),
      });
      yield* service.generate(reference);
      assert.strictEqual(
        yield* Deferred.await(settledReview),
        [
          "- src/a.ts (resolved, alice): Keep inline check.",
          "- overview (resolved, bob): Drop the legacy fallback.",
          "- overview (outdated, dave): Old approach replaced.",
        ].join("\n"),
      );
      yield* Deferred.await(stored);
    }),
  );

  const makeMergedService = (input: {
    readonly root: string;
    readonly remote: string;
    readonly workspace: string;
    readonly headSha: string;
    readonly lowerSha: string;
    readonly upperSha: string;
    readonly mergeCommitSha: string;
    readonly generate: TextGeneration.TextGeneration["Service"]["generateReviewGuide"];
  }) =>
    Effect.gen(function* () {
      const prHarness = yield* makePullRequestServiceHarness({
        projects: [
          {
            id: projectId,
            title: "App",
            workspaceRoot: input.workspace,
            defaultModelSelection: null,
            scripts: [],
            repositoryIdentity: {
              ...ACME_APP,
              locator: { ...ACME_APP.locator, remoteUrl: input.remote },
            },
            createdAt: "2026-07-01T00:00:00.000Z",
            updatedAt: "2026-07-01T00:00:00.000Z",
          },
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: () =>
              Effect.succeed({
                ...changeRequestDetail(input.headSha),
                state: "merged",
                mergedAt: "2026-07-03T00:00:00Z",
                mergeCommitSha: input.mergeCommitSha,
              }),
            getChangeRequestActivity: () => Effect.succeed(activity),
            getChangeRequestStack: () => Effect.succeed(stack(input)),
          }),
        ],
      });
      const textGeneration = TextGeneration.TextGeneration.of({
        ...TextGenerationOperations.fromRunner("Test", (request) =>
          Effect.fail(
            new TextGenerationError({
              operation: request.operation,
              detail: `Test runner does not handle ${request.operation}.`,
            }),
          ),
        ),
        generateReviewGuide: input.generate,
      });
      const context = yield* Layer.build(
        PullRequestReviewGuideService.layer.pipe(
          Layer.provide(PullRequestReviewGuides.layer),
          Layer.provide(prHarness.layer),
          Layer.provide(Layer.succeed(ProjectService.ProjectService, prHarness.projectService)),
          Layer.provide(ProviderRegistry.layerEmpty),
          Layer.provide(Layer.succeed(TextGeneration.TextGeneration, textGeneration)),
          Layer.provide(ServerSettings.layerTest({ reviewGuidesEnabled: true })),
          Layer.provide(ServerConfig.layerTest(input.root, { prefix: "t3-review-guide-config-" })),
        ),
      );
      return Context.get(context, PullRequestReviewGuideService.PullRequestReviewGuideService);
    });

  const makeMergedRepositories = (shallow: boolean) =>
    Effect.gen(function* () {
      const repositories = yield* makeRepositories;
      const fs = yield* FileSystem.FileSystem;
      const commitFile = (name: string, contents = `${name}\n`) =>
        fs
          .writeFileString(`${repositories.remote}/${name}`, contents)
          .pipe(
            Effect.andThen(git(repositories.remote, ["add", name])),
            Effect.andThen(git(repositories.remote, ["commit", "--quiet", "-m", name])),
            Effect.andThen(git(repositories.remote, ["rev-parse", "HEAD"])),
          );
      // In a depth-5 clone of stack-base, m1 is reachable via head while stack-base hits lowerSha first.
      yield* git(repositories.remote, ["checkout", "--quiet", "-b", "earlier", "stack-base"]);
      const m1 = yield* commitFile("m1.txt");
      yield* commitFile("m2.txt");
      yield* commitFile("m3.txt");
      yield* commitFile("m4.txt");
      yield* git(repositories.remote, ["checkout", "--quiet", "stack-base"]);
      yield* commitFile("hotfix.txt");
      yield* git(repositories.remote, [
        "merge",
        "--quiet",
        "--no-ff",
        "-m",
        "Merge earlier",
        "earlier",
      ]);
      yield* git(repositories.remote, ["checkout", "--quiet", "-b", "merged-feature", m1]);
      yield* commitFile("f1.txt");
      const headSha = yield* commitFile(
        "feature.txt",
        Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n") + "\n",
      );
      yield* git(repositories.remote, ["checkout", "--quiet", "stack-base"]);
      yield* git(repositories.remote, [
        "merge",
        "--quiet",
        "--no-ff",
        "-m",
        "Merge feature",
        "merged-feature",
      ]);
      const mergeCommitSha = yield* git(repositories.remote, ["rev-parse", "HEAD"]);
      if (!shallow) return { ...repositories, headSha, mergeCommitSha };
      const workspace = `${repositories.root}/shallow`;
      yield* git(repositories.root, [
        "clone",
        "--quiet",
        "--depth",
        "5",
        "--branch",
        "stack-base",
        `file://${repositories.remote}`,
        workspace,
      ]);
      yield* git(workspace, ["remote", "set-url", "origin", repositories.remote]);
      return { ...repositories, headSha, workspace, mergeCommitSha };
    });

  it.effect.each([
    { shallow: false, expectedFiles: "f1.txt\nfeature.txt" },
    { shallow: true, expectedFiles: "" },
  ] as const)(
    "uses the merge commit's first parent only in a full repository (shallow=$shallow)",
    ({ shallow, expectedFiles }) =>
      Effect.gen(function* () {
        const repositories = yield* makeMergedRepositories(shallow);
        const changed = yield* Deferred.make<string>();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const service = yield* makeMergedService({
          ...repositories,
          generate: (input) =>
            git(input.cwd, ["diff", "--name-only", `${input.baseCommit}...HEAD`]).pipe(
              Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
              Effect.orDie,
              Effect.flatMap((names) => Deferred.succeed(changed, names)),
              Effect.as({
                stops: [
                  {
                    title: "The feature",
                    summary: "The change.",
                    attention: null,
                    excerpts: [{ path: "feature.txt", side: "new", start: 1, end: 3, caption: "" }],
                    files: [],
                    notes: [],
                    questions: [],
                  },
                ],
              }),
            ),
        });
        const runs = yield* watchRuns;
        yield* runs.generate(service, reference);
        const result = yield* runs.settled(service, reference);
        assert.notStrictEqual(result.run?._tag, "Failed", JSON.stringify(result.run));
        assert.strictEqual(yield* Deferred.await(changed), expectedFiles);
        assert.strictEqual(result.guide?.headSha, repositories.headSha);
        assert.deepStrictEqual(
          result.guide?.stops[0]?.excerpts,
          shallow ? [] : [{ path: "feature.txt", side: "new", start: 1, end: 3, caption: "" }],
        );
      }),
  );
});
