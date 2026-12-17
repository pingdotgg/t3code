import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Tracer from "effect/Tracer";
import {
  type OrchestrationProjectShell,
  ProjectId,
  ProviderInstanceId,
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
  readonly identity?: RepositoryIdentity;
  readonly locator?: RepositoryIdentity["locator"];
  readonly worktreesDirectory?: string;
  readonly gitDriver?: GitVcsDriver.GitVcsDriver["Service"];
  readonly onGetChangeRequest?: () => void;
  readonly extraProjects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly extraProviders?: ReadonlyArray<
    Parameters<typeof makePullRequestServiceHarness>[0]["providers"][number]
  >;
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
        ...(input.extraProjects ?? []),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.sync(() => {
              input.onGetChangeRequest?.();
              return changeRequestDetail(input.headSha);
            }),
          getChangeRequestActivity: () => Effect.succeed(activity),
          getChangeRequestStack: () => Effect.succeed(stack(input)),
        }),
        ...(input.extraProviders ?? []),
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
      generateWorkItemDraft: () => Effect.die("unused"),
      generatePredictedMessage: () => Effect.die("unused"),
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
  it.effect("reads legacy public GitHub guides only for their original Web source", () =>
    Effect.gen(function* () {
      const repository = yield* PullRequestReviewGuides.PullRequestReviewGuideRepository;
      const key = { host: "github.com", repository: "acme/app", number: 7 };
      const guide = {
        headSha: "a".repeat(40),
        generatedAt: "2026-08-29T00:00:00Z",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
        stops: [],
      };
      yield* repository.put(key, guide);
      const github = {
        provider: SourceControlProviderKind.make("github"),
        origin: "https://github.com",
      };
      assert.deepStrictEqual(
        Option.getOrNull(yield* repository.get({ ...key, target: github })),
        guide,
      );
      assert.isTrue(
        Option.isNone(
          yield* repository.get({
            ...key,
            target: { ...github, origin: "https://github.com:8443" },
          }),
        ),
      );
    }).pipe(Effect.provide(PullRequestReviewGuides.layer)),
  );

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
          extraProjects: [
            {
              id: ProjectId.make("project-gitlab"),
              title: "GitLab App",
              workspaceRoot: `${repositories.workspace}-gitlab`,
              defaultModelSelection: null,
              scripts: [],
              repositoryIdentity: {
                ...ACME_APP,
                provider: SourceControlProviderKind.make("gitlab"),
                locator: {
                  source: "git-remote",
                  remoteName: "origin",
                  remoteUrl: "https://github.com/acme/app.git",
                },
              },
              createdAt: "2026-07-01T00:00:00.000Z",
              updatedAt: "2026-07-01T00:00:00.000Z",
            },
          ],
          extraProviders: [
            fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
              getChangeRequest: () => Effect.succeed(changeRequestDetail(repositories.headSha)),
            }),
          ],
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
        const differentSource = yield* service.get({
          ...reference,
          target: {
            provider: SourceControlProviderKind.make("gitlab"),
            origin: "https://github.com",
          },
        });
        assert.isNull(differentSource.guide);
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
      const originUrl = "https://github.com/acme/app.git";
      yield* git(repositories.root, ["clone", "--quiet", "--bare", repositories.remote, parent]);
      yield* git(repositories.workspace, ["remote", "add", "upstream", parent]);
      yield* git(repositories.workspace, [
        "config",
        `url.${repositories.remote}.insteadOf`,
        originUrl,
      ]);
      yield* git(repositories.workspace, ["remote", "set-url", "origin", originUrl]);
      const stored = yield* Deferred.make<void>();
      const service = yield* makeService({
        ...repositories,
        stored,
        identity: {
          ...ACME_APP,
          canonicalKey: "github.com/parent/app",
          displayName: "parent/app",
          owner: "parent",
          origin: { canonicalKey: "github.com/acme/app", remoteUrl: originUrl },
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

  it.effect(
    "skips remote pull request detail lookup unless a guide exists, a run failed, or headSha is requested",
    () =>
      Effect.gen(function* () {
        const repositories = yield* makeRepositories;
        const stored = yield* Deferred.make<void>();
        let getChangeRequestCalls = 0;
        const service = yield* makeService({
          ...repositories,
          stored,
          onGetChangeRequest: () => {
            getChangeRequestCalls += 1;
          },
          generate: () =>
            Effect.fail(
              new TextGenerationError({
                operation: "generateReviewGuide",
                detail: "boom",
              }),
            ),
        });

        const freshRef = { ...reference, number: 71 };
        assert.deepStrictEqual(yield* service.get(freshRef), {
          guide: null,
          run: null,
          currentHeadSha: null,
        });
        assert.strictEqual(getChangeRequestCalls, 0);

        assert.deepStrictEqual(yield* service.get(freshRef, { includeHeadShaWithoutGuide: true }), {
          guide: null,
          run: null,
          currentHeadSha: repositories.headSha,
        });
        assert.strictEqual(getChangeRequestCalls, 1);

        const storedRef = { ...reference, number: 72 };
        const savedGuide = {
          headSha: repositories.headSha,
          generatedAt: "2026-08-29T00:00:00Z",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
          stops: [],
        };
        const repository = yield* PullRequestReviewGuides.PullRequestReviewGuideRepository.pipe(
          Effect.provide(PullRequestReviewGuides.layer),
        );
        yield* repository.put(
          {
            host: "github.com",
            repository: storedRef.repository,
            number: storedRef.number,
            target: {
              provider: SourceControlProviderKind.make("github"),
              origin: "https://github.com",
            },
          },
          savedGuide,
        );
        assert.deepStrictEqual(yield* service.get(storedRef), {
          guide: savedGuide,
          run: null,
          currentHeadSha: repositories.headSha,
        });
        assert.strictEqual(getChangeRequestCalls, 2);

        const failedRef = { ...reference, number: 73 };
        const runs = yield* watchRuns;
        yield* runs.generate(service, failedRef);
        const failedResult = yield* runs.settled(service, failedRef);
        assert.isNull(failedResult.guide);
        assert.strictEqual(failedResult.run?._tag, "Failed");
        assert.strictEqual(failedResult.currentHeadSha, repositories.headSha);
        assert.isAtLeast(getChangeRequestCalls, 3);
      }),
  );
});
