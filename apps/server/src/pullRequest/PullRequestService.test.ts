import { type PullRequestListInput, SourceControlProviderKind } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import { assert, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import type {
  OrchestrationProjectShell,
  PullRequestReviewCapabilities,
  PullRequestReviewerCapabilities,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { ServerSettings } from "@t3tools/contracts";
import * as ServerSettingsService from "../serverSettings.ts";
import { ProjectId, PullRequestOperationError } from "@t3tools/contracts";

import * as ProjectService from "../project/ProjectService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import type { SourceControlProvider } from "@t3tools/source-control-core/server/SourceControlProvider";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import { driver as bitbucketDriver } from "@t3tools/source-control-bitbucket/server/driver";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as PullRequestProviderRegistry from "./PullRequestProviderRegistry.ts";
import * as PullRequestService from "./PullRequestService.ts";
import * as PullRequestReadCache from "./PullRequestReadCache.ts";
import { resolveTarget } from "./pullRequestTarget.ts";

function project(input: {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repository?: string;
  readonly provider?: string;
  readonly host?: string;
  readonly remoteUrl?: string;
}): OrchestrationProjectShell {
  const host = input.host ?? (input.provider === "gitlab" ? "gitlab.com" : "github.com");
  return {
    id: input.id as ProjectId,
    title: input.title,
    workspaceRoot: input.workspaceRoot,
    ...(input.repository
      ? {
          repositoryIdentity: {
            canonicalKey: `${host}/${input.repository}`,
            locator: {
              source: "git-remote" as const,
              remoteName: "origin",
              remoteUrl: input.remoteUrl ?? `https://${host}/${input.repository}.git`,
            },
            provider: SourceControlProviderKind.make(input.provider ?? "github"),
            displayName: input.repository,
          },
        }
      : {}),
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-01T00:00:00Z",
  };
}

function changeRequest(number: number, updatedAt: string): ProviderChangeRequest {
  return {
    number,
    title: `Change request ${number}`,
    url: `https://host/pull/${number}`,
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: `feat/${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt,
    reviewRequestLogins: [],
    labels: [],
  };
}

function hostedChangeRequest(body: string, additions = 1) {
  return {
    ...changeRequest(1, "2026-07-02T00:00:00Z"),
    body,
    additions,
    changedFiles: 2,
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    checks: [],
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    viewerPermissions: {
      actions: ["merge"] as const,
      comment: true,
      resolve: true,
      verdicts: ["comment", "approve", "request-changes"] as const,
      requestReviewers: true,
    },
  };
}

it.effect("reads maintainer edits and changes them through the update command", () =>
  Effect.gen(function* () {
    let enabled = true;
    const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
      getChangeRequest: () =>
        Effect.succeed({ ...hostedChangeRequest("Body"), maintainerCanModify: enabled }),
      updateChangeRequest: (input) =>
        Effect.sync(() => {
          assert.strictEqual(input.title, undefined);
          assert.strictEqual(input.body, undefined);
          enabled = input.maintainerCanModify!;
        }),
    });
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        {
          ...provider,
          capabilities: {
            ...provider.capabilities,
            edit: { changeRequest: true, comment: true, maintainerEdits: true },
          },
        },
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    assert.strictEqual((yield* service.detail(ref)).maintainerCanModify, true);
    yield* service.update({ ...ref, maintainerCanModify: false });
    assert.strictEqual((yield* service.detail(ref)).maintainerCanModify, false);
  }),
);

it.effect("refuses maintainer edits on a host without the capability", () =>
  Effect.gen(function* () {
    let writes = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          updateChangeRequest: () =>
            Effect.sync(() => {
              writes += 1;
            }),
        }),
      ],
    });
    const result = yield* service
      .update({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        maintainerCanModify: false,
      })
      .pipe(Effect.flip);
    assert.strictEqual(result._tag, "PullRequestOperationError");
    assert.strictEqual(writes, 0);
  }),
);

it.effect("does not wait for an in-flight detail read to display a preview", () =>
  Effect.gen(function* () {
    const detailStarted = yield* Deferred.make<void>();
    const releaseDetail = yield* Deferred.make<void>();
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Deferred.succeed(detailStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseDetail)),
              Effect.as(hostedChangeRequest("Description")),
            ),
          getChangeRequestPreview: () => Effect.succeed(changeRequest(1, "2026-07-02T00:00:00Z")),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const detail = yield* Effect.forkChild(service.detail(ref));
    yield* Deferred.await(detailStarted);
    assert.strictEqual((yield* service.preview(ref)).title, "Change request 1");
    yield* Deferred.succeed(releaseDetail, undefined);
    yield* Fiber.join(detail);
  }),
);

it.effect("shows a listed pull request's preview without asking the host again", () =>
  Effect.gen(function* () {
    let previewReads = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: false,
            }),
          getChangeRequestPreview: () =>
            Effect.sync(() => {
              previewReads++;
              return { ...changeRequest(1, "2026-07-02T00:00:00Z"), title: "Renamed" };
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    yield* service.list({ state: "open" });
    assert.strictEqual((yield* service.preview(ref)).title, "Change request 1");
    assert.strictEqual(previewReads, 0);
    yield* service.refreshAfterTurn(ref.projectId);
    assert.strictEqual((yield* service.preview(ref)).title, "Renamed");
    assert.strictEqual(previewReads, 1);
    yield* service.list({ state: "open", limit: 1 });
    assert.strictEqual((yield* service.preview(ref)).title, "Renamed");
  }),
);

it.effect("a list read under a pinned account leaves the shared preview to the host", () =>
  Effect.gen(function* () {
    let previewReads = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getRoutingIdentity: () => Effect.succeed({ accountId: "101", viewer: "octocat" }),
          withVerifiedCredential: (_, use) =>
            use({ accountId: "101", viewer: "octocat", credentialFingerprint: "pinned" }),
          listChangeRequests: () =>
            Effect.succeed({
              items: [{ ...changeRequest(1, "2026-07-02T00:00:00Z"), title: "Pinned view" }],
              truncated: false,
              continues: false,
            }),
          getChangeRequestPreview: () =>
            Effect.sync(() => {
              previewReads++;
              return changeRequest(1, "2026-07-02T00:00:00Z");
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    yield* service.withRoutingCredential(
      { ...ref, host: "github.com", expectedAccountId: "101" },
      service.list({ state: "open" }),
    );
    assert.strictEqual((yield* service.preview(ref)).title, "Change request 1");
    assert.strictEqual(previewReads, 1);
  }),
);

it.effect.each(["notes", "web"] as const)(
  "shows a description an agent of a project without a remote edited during its turn (%s ref)",
  (refProject) =>
    Effect.gen(function* () {
      let body = "Old description";
      const service = yield* makeService({
        projects: [
          project({ id: "notes", title: "notes", workspaceRoot: "/notes" }),
          project({ id: "web", title: "web", workspaceRoot: "/web", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: () => Effect.sync(() => hostedChangeRequest(body)),
          }),
        ],
      });
      const ref = {
        projectId: refProject as ProjectId,
        host: "github.com",
        repository: "acme/web",
        number: 1,
        allowStale: false,
      };
      assert.strictEqual((yield* service.detail(ref)).body, "Old description");
      // The agent rewrites the description with the host's CLI, then its turn ends.
      body = "New description";
      yield* service.refreshAfterTurn("notes" as ProjectId);
      assert.strictEqual((yield* service.detail(ref)).body, "New description");
    }),
);

it.effect("asks the host, not the provider's own copy, once a cached detail has expired", () =>
  Effect.gen(function* () {
    let body = "Old description";
    let held: string | undefined;
    const service = yield* makeService({
      projects: [
        project({ id: "web", title: "web", workspaceRoot: "/web", repository: "acme/web" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () => Effect.sync(() => hostedChangeRequest((held ??= body))),
          forgetChangeRequestReads: () =>
            Effect.sync(() => {
              held = undefined;
            }),
        }),
      ],
    });
    const ref = {
      projectId: "web" as ProjectId,
      host: "github.com",
      repository: "acme/web",
      number: 1,
      allowStale: false,
    };
    assert.strictEqual((yield* service.detail(ref)).body, "Old description");
    body = "New description";
    yield* TestClock.adjust("61 seconds");
    assert.strictEqual((yield* service.detail(ref)).body, "New description");
  }),
);

function unusable(provider: SourceControlProviderKind, reason: "missing-tool" | "unauthenticated") {
  return new PullRequestProviderError({
    provider,
    operation: "getViewer",
    reason,
    detail: `${provider} is not usable.`,
  });
}

const requestFailed = new PullRequestProviderError({
  provider: SourceControlProviderKind.make("github"),
  operation: "listChangeRequests",
  reason: "failed",
  detail: "HTTP 404",
});

const FULL_REVIEW: PullRequestReviewCapabilities = {
  inlineComment: true,
  reply: true,
  resolve: true,
  verdicts: ["comment", "approve", "request-changes"],
};

const FULL_REVIEWERS: PullRequestReviewerCapabilities = { request: true, listCandidates: true };

// Like Azure DevOps, whose repository names repeat across organizations and projects.
const keyedByCanonicalKey = {
  repositoryKey: ({ canonicalKey }: { readonly canonicalKey: string }) => canonicalKey,
};

/** A host whose SSH remotes name an alias, so discovery says which server serves them. */
const sshAliasHost = {
  resolveRemoteWebHost: ({ cwd, context, resolveContext }) =>
    isSshRemoteUrl(context.remoteUrl)
      ? resolveContext({
          cwd,
          context: {
            ...context,
            provider: { kind: SourceControlProviderKind.make("unknown"), name: "", baseUrl: "" },
          },
        }).pipe(
          Effect.map((resolved) =>
            resolved === null || resolved.provider.kind === "unknown"
              ? null
              : new URL(resolved.provider.baseUrl).host,
          ),
        )
      : Effect.succeed(null),
} as SourceControlProvider["Service"];

function makeService(input: {
  readonly settings?: ServerSettings;
  readonly rateLimits?: SourceControlRateLimit.SourceControlRateLimit["Service"];
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly providers: ReadonlyArray<PullRequestProviderApi>;
  readonly resolveHandle?: SourceControlProviderRegistry.SourceControlProviderRegistry["Service"]["resolveHandle"];
  readonly resolveRepositoryIdentity?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"];
  readonly onProjectRead?: () => void;
  readonly onListShells?: () => void;
  readonly topologyRevision?: () => number;
  readonly onReadCacheInvalidate?: (scope: string) => Effect.Effect<void>;
}) {
  // Build in the test scope; per-call Effect.provide would close the marks database on service acquisition.
  return Effect.flatMap(
    Layer.build(
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.mock(ServerSettingsService.ServerSettingsService)({
          getSettings: Effect.succeed(input.settings ?? DEFAULT_SERVER_SETTINGS),
          subscribeChanges: Effect.succeed(Stream.empty),
        }),
        Layer.succeed(
          PullRequestProviderRegistry.PullRequestProviderRegistry,
          PullRequestProviderRegistry.fromProviders(input.providers),
        ),
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => Effect.undefined,
          resolveHandle:
            input.resolveHandle ?? (() => Effect.die("Unexpected provider refinement")),
          get: (kind) =>
            Effect.succeed(
              kind === "forgejo" ? sshAliasHost : ({} as SourceControlProvider["Service"]),
            ),
        }),
        Layer.mock(ProjectService.ProjectService)({
          listShells: (options) =>
            Effect.sync(() => {
              input.onProjectRead?.();
              input.onListShells?.();
              return input.projects.filter(
                (project) => options?.projectIds?.includes(project.id) ?? true,
              );
            }),
          getShell: (projectId) =>
            Effect.sync(() => {
              input.onProjectRead?.();
              return Option.fromNullishOr(input.projects.find((p) => p.id === projectId));
            }),
          topologyRevision: Effect.sync(() => input.topologyRevision?.() ?? 0),
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: input.resolveRepositoryIdentity ?? (() => Effect.succeed(null)),
        }),
        input.rateLimits === undefined
          ? SourceControlRateLimit.layer
          : Layer.succeed(SourceControlRateLimit.SourceControlRateLimit, input.rateLimits),
        PullRequestFilesViewed.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        Layer.effect(
          PullRequestReadCache.PullRequestReadCache,
          PullRequestReadCache.make.pipe(
            Effect.map((cache) =>
              input.onReadCacheInvalidate === undefined
                ? cache
                : {
                    ...cache,
                    invalidate: (scope) =>
                      input.onReadCacheInvalidate!(scope).pipe(
                        Effect.andThen(cache.invalidate(scope)),
                      ),
                  },
            ),
          ),
        ).pipe(
          Layer.provide(KeyValueStore.layerMemory),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
    (context) => Effect.provideContext(PullRequestService.make, context),
  );
}

it.effect(
  "lists and reads pull requests of every repository a multi-repository project tracks",
  () =>
    Effect.gen(function* () {
      const identityOf = (repository: string) =>
        project({ id: "x", title: "x", workspaceRoot: "/x", repository }).repositoryIdentity!;
      const identities: Record<string, ReturnType<typeof identityOf>> = {
        "/ws/web": identityOf("acme/web"),
        "/ws/api": identityOf("acme/api"),
      };
      const detailCwds: Array<string> = [];
      const service = yield* makeService({
        projects: [
          {
            ...project({ id: "p1", title: "workspace", workspaceRoot: "/ws" }),
            trackedFolders: [
              { name: "web", path: "/ws/web", discovered: true },
              { name: "api", path: "/ws/api", discovered: true },
              { name: "notes", path: "/ws/notes" },
            ],
          },
          project({ id: "p2", title: "api", workspaceRoot: "/api", repository: "acme/api" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequests: ({ repository }) =>
              Effect.succeed({
                items: [changeRequest(repository === "acme/web" ? 1 : 2, "2026-07-02T00:00:00Z")],
                truncated: false,
                continues: false,
              }),
            getChangeRequest: ({ cwd }) =>
              Effect.sync(() => {
                detailCwds.push(cwd);
                return hostedChangeRequest("Body");
              }),
            listChangeRequestStats: ({ changeRequests }) =>
              Effect.succeed(
                changeRequests.map(({ repository, number }) => ({
                  repository,
                  number,
                  additions: repository === "acme/web" ? 10 : 20,
                  deletions: 0,
                })),
              ),
          }),
        ],
        resolveRepositoryIdentity: (cwd) => Effect.succeed(identities[cwd] ?? null),
      });
      const result = yield* service.list({ state: "open", projectIds: ["p1" as ProjectId] });
      assert.deepStrictEqual(
        result.entries
          .map(({ projectId, repository, number }) => `${projectId} ${repository}#${number}`)
          .toSorted(),
        ["p1 acme/api#2", "p1 acme/web#1"],
      );
      const { stats } = yield* service.listStats({
        refs: [
          { projectId: "p1" as ProjectId, repository: "acme/web", number: 7 },
          { projectId: "p1" as ProjectId, repository: "acme/api", number: 7 },
          // The same repository as its own project, listed after the workspace that tracks it.
          { projectId: "p2" as ProjectId, repository: "acme/api", number: 8 },
          // One pull request asked for by both projects reaches both.
          { projectId: "p2" as ProjectId, repository: "acme/api", number: 7 },
        ],
      });
      assert.deepStrictEqual(
        stats
          .map(
            ({ projectId, repository, number, additions }) =>
              `${projectId} ${repository}#${number} +${additions}`,
          )
          .toSorted(),
        ["p1 acme/api#7 +20", "p1 acme/web#7 +10", "p2 acme/api#7 +20", "p2 acme/api#8 +20"],
      );
      yield* service.detail({ projectId: "p1" as ProjectId, repository: "acme/api", number: 2 });
      assert.deepStrictEqual(detailCwds, ["/ws/api"]);
      // A pull request named by number alone has no one repository to default to.
      assert.notExists((yield* service.addressedProject("p1" as ProjectId))?.repositoryIdentity);
    }),
);

it.effect("keeps a repository's line counts apart from its mirror on another host", () =>
  Effect.gen(function* () {
    const identities: Record<string, OrchestrationProjectShell["repositoryIdentity"]> = {
      "/m/github": project({ id: "x", title: "x", workspaceRoot: "/x", repository: "acme/api" })
        .repositoryIdentity,
      "/m/gitlab": project({
        id: "x",
        title: "x",
        workspaceRoot: "/x",
        repository: "acme/api",
        provider: "gitlab",
      }).repositoryIdentity,
    };
    const statsFrom = (additions: number) => ({
      listChangeRequestStats: ({
        changeRequests,
      }: {
        readonly changeRequests: ReadonlyArray<{ repository: string; number: number }>;
      }) =>
        Effect.succeed(
          changeRequests.map(({ repository, number }) => ({
            repository,
            number,
            additions,
            deletions: 0,
          })),
        ),
    });
    const service = yield* makeService({
      projects: [
        {
          ...project({ id: "p1", title: "mirrors", workspaceRoot: "/m" }),
          trackedFolders: [
            { name: "github", path: "/m/github", discovered: true },
            { name: "gitlab", path: "/m/gitlab", discovered: true },
          ],
        },
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), statsFrom(10)),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), statsFrom(20)),
      ],
      resolveRepositoryIdentity: (cwd) => Effect.succeed(identities[cwd] ?? null),
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/api", number: 7 };
    const { stats } = yield* service.listStats({
      refs: [
        { ...ref, host: "github.com" },
        { ...ref, host: "gitlab.com" },
      ],
    });
    assert.deepStrictEqual(stats.map(({ host, additions }) => `${host} +${additions}`).toSorted(), [
      "github.com +10",
      "gitlab.com +20",
    ]);
  }),
);

it.effect("lists GitHub Enterprise PRs for a stored unknown repository after host discovery", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "enterprise",
          workspaceRoot: "/repo",
          repository: "team/project",
          provider: SourceControlProviderKind.make("unknown"),
          host: "code.example.test",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ host, repository }) => {
            assert.strictEqual(host, "code.example.test");
            assert.strictEqual(repository, "team/project");
            return Effect.succeed({
              items: [changeRequest(42, "2026-07-05T00:00:00Z")],
              truncated: false,
              continues: false,
            });
          },
        }),
      ],
      resolveHandle: ({ context }) => {
        assert.ok(context);
        return Effect.succeed({
          context: {
            ...context,
            provider: {
              ...context.provider,
              kind: SourceControlProviderKind.make("github"),
              name: "GitHub Self-Hosted",
            },
          },
          provider: undefined as never,
        });
      },
    });
    const result = yield* service.list({ state: "open" });
    assert.deepStrictEqual(
      result.entries.map(({ host, number }) => [host, number]),
      [["code.example.test", 42]],
    );
    // Agents get the forge tools only where the host is one T3 reads.
    assert.isTrue(yield* service.servesProject("p1" as ProjectId));
    assert.isFalse(yield* service.servesProject("p2" as ProjectId));
    // ...and those tools build PR URLs through the same refined forge.
    const target = yield* resolveTarget(
      { repository: "team/project", number: 42 },
      yield* service.addressedProject("p1" as ProjectId),
    );
    assert.strictEqual(target.url, "https://code.example.test/team/project/pull/42");
  }),
);

it.effect("derives a legacy repository host after refining its provider", () =>
  Effect.gen(function* () {
    const current = project({
      id: "p1",
      title: "legacy self-hosted",
      workspaceRoot: "/gitlab",
      repository: "group/project",
      provider: SourceControlProviderKind.make("unknown"),
      host: "code.example.test",
    });
    const identity = current.repositoryIdentity!;
    const legacy = {
      ...current,
      repositoryIdentity: {
        locator: identity.locator,
        provider: identity.provider,
        displayName: identity.displayName,
      },
    } as unknown as OrchestrationProjectShell;
    const service = yield* makeService({
      projects: [legacy],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("gitlab"))],
      resolveHandle: ({ context }) =>
        Effect.succeed({
          context: {
            ...context!,
            provider: { ...context!.provider, kind: SourceControlProviderKind.make("gitlab") },
          },
          provider: undefined as never,
        }),
    });

    const result = yield* service.list({ state: "open", host: "gitlab" });

    assert.strictEqual(result.providers[0]?.host, "gitlab");
    assert.strictEqual(result.providers[0]?.kind, "gitlab");
  }),
);

it.effect("tries another checkout when provider refinement remains unknown", () =>
  Effect.gen(function* () {
    const asked: string[] = [];
    const selfHosted = project({
      id: "p1",
      title: "self-hosted",
      workspaceRoot: "/gone",
      repository: "group/project",
      provider: SourceControlProviderKind.make("unknown"),
      host: "code.example.test",
    });
    const service = yield* makeService({
      projects: [selfHosted, { ...selfHosted, id: "p2" as ProjectId, workspaceRoot: "/healthy" }],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("gitlab"))],
      resolveHandle: ({ cwd, context }) => {
        asked.push(cwd);
        return cwd === "/gone"
          ? Effect.succeed({ context: context!, provider: undefined as never })
          : Effect.succeed({
              context: {
                ...context!,
                provider: { ...context!.provider, kind: SourceControlProviderKind.make("gitlab") },
              },
              provider: undefined as never,
            });
      },
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(asked, ["/gone", "/healthy"]);
    assert.strictEqual(result.providers[0]?.kind, "gitlab");
  }),
);

function batchedChangeRequest(number: number, repository: string, updatedAt: string) {
  return { ...changeRequest(number, updatedAt), repository };
}

it.effect("reads each repository as the account its scope names", () =>
  Effect.gen(function* () {
    const viewerAsked: Array<string | undefined> = [];
    const searches: Array<{ readonly viewer: string; readonly repositories: string }> = [];
    const statsAsked: Array<ReadonlyArray<string>> = [];
    // Two tokens belong to the personal login; they must still use separate batches.
    const accountOf = (repository: string | undefined) =>
      repository === "acme/web" || repository === "acme-labs/api" ? "work" : "personal";
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "api", workspaceRoot: "/b", repository: "acme-labs/api" }),
        project({ id: "p3", title: "docs", workspaceRoot: "/c", repository: "acme/docs" }),
        project({ id: "p4", title: "blog", workspaceRoot: "/d", repository: "me/blog" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          // The host's own account is the empty scope.
          credentialScope: ({ repository }) =>
            Effect.succeed(
              repository === "acme/docs"
                ? "docs-token"
                : accountOf(repository) === "work"
                  ? "work"
                  : "",
            ),
          getViewer: (input) =>
            Effect.sync(() => {
              viewerAsked.push(input.repository);
              return accountOf(input.repository);
            }),
          listChangeRequestsAcross: (input) =>
            Effect.sync(() => {
              searches.push({
                viewer: input.viewer,
                repositories: input.repositories.toSorted().join(","),
              });
              return {
                items: input.repositories.map((repository, index) => ({
                  ...batchedChangeRequest(index + 1, repository, "2026-07-02T00:00:00Z"),
                  author: { login: accountOf(repository), name: null, avatarUrl: null },
                })),
                truncated: false,
              };
            }),
          listChangeRequestStats: (input) =>
            Effect.sync(() => {
              statsAsked.push(input.changeRequests.map((entry) => entry.repository));
              return [];
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open", involvement: "all" });
    assert.strictEqual(viewerAsked.length, 3);
    // Each account's repositories share one search, whoever owns them.
    assert.deepStrictEqual(
      searches.toSorted((left, right) => left.viewer.localeCompare(right.viewer)),
      [
        { viewer: "personal", repositories: "acme/docs" },
        { viewer: "personal", repositories: "me/blog" },
        { viewer: "work", repositories: "acme-labs/api,acme/web" },
      ],
    );
    // Every row names who it was read as, so each is "authored" by its own account.
    assert.deepStrictEqual(
      result.entries
        .map((entry) => `${entry.repository} ${entry.viewer} ${entry.author?.login}`)
        .toSorted(),
      [
        "acme-labs/api work work",
        "acme/docs personal personal",
        "acme/web work work",
        "me/blog personal personal",
      ],
    );
    assert.strictEqual(result.providers.length, 1);
    assert.strictEqual(result.providers[0]?.configured, true);

    yield* service.listStats({
      refs: result.entries.map(({ projectId, repository, number }) => ({
        projectId,
        repository,
        number,
      })),
    });
    assert.deepStrictEqual(statsAsked.map((repositories) => repositories.toSorted()).toSorted(), [
      ["acme-labs/api", "acme/web"],
      ["acme/docs"],
      ["me/blog"],
    ]);
  }),
);

it.effect("reads nothing from a host with no implementation, but reports it", () =>
  Effect.gen(function* () {
    const listed: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "notes", workspaceRoot: "/b" }),
        project({
          id: "p3",
          title: "on gitlab",
          workspaceRoot: "/c",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: (input) => {
            listed.push(input.repository);
            return Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            });
          },
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(listed, ["pingdotgg/t3code"]);
    assert.strictEqual(result.entries[0]?.provider, "github");
    assert.deepStrictEqual(
      result.providers.map((summary) => ({
        kind: summary.kind,
        configured: summary.configured,
        projectCount: summary.projectCount,
      })),
      [
        { kind: SourceControlProviderKind.make("github"), configured: true, projectCount: 1 },
        { kind: SourceControlProviderKind.make("gitlab"), configured: false, projectCount: 1 },
      ],
    );
  }),
);

it.effect("reads nothing from a host its provider does not serve, but reports it", () =>
  Effect.gen(function* () {
    const reached = new Set<string>();
    const bitbucket = (id: string, host: string) =>
      project({
        id,
        title: host,
        workspaceRoot: `/${id}`,
        repository: "proj/repo",
        provider: SourceControlProviderKind.make("bitbucket"),
        host,
      });
    const service = yield* makeService({
      projects: [bitbucket("p1", "bitbucket.org"), bitbucket("p2", "bitbucket.example.com")],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("bitbucket"), {
          servesHost: (host) => host === "bitbucket.org",
          getViewer: ({ host }) => {
            reached.add(host ?? "");
            return Effect.succeed("bilal");
          },
          listChangeRequests: ({ host }) => {
            reached.add(host);
            return Effect.succeed({ items: [], truncated: false, continues: false });
          },
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual([...reached], ["bitbucket.org"]);
    assert.deepStrictEqual(
      result.providers.map(({ host, configured, detail }) => ({ host, configured, detail })),
      [
        { host: "bitbucket.org", configured: true, detail: null },
        {
          host: "bitbucket.example.com",
          configured: false,
          detail: "This host cannot be browsed here yet.",
        },
      ],
    );
  }),
);

it.effect("says where each repository carries on, and from nothing it has run out of", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "web", workspaceRoot: "/b", repository: "acme/web" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: repository === "pingdotgg/t3code",
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(result.nextCursors, {
      "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|1|1",
    });
  }),
);

it.effect("uses a provider's raw cursor advance when it consumed malformed rows", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: SourceControlProviderKind.make("azure-devops"),
          host: "dev.azure.com",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          ...keyedByCanonicalKey,
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(7, "2026-07-02T00:00:00Z")],
              truncated: true,
              cursorAdvance: 4,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(result.nextCursors, {
      "dev.azure.com dev.azure.com/acme/web": "2026-07-02T00:00:00Z|4|7",
    });
  }),
);

it.effect(
  "continues a timestamp-paged host's listings through tied timestamps and terminates",
  () =>
    Effect.gen(function* () {
      const boundary = "2026-10-12T00:00:00.000Z";
      const older = "2026-10-11T00:00:00.000Z";
      const rows = [1, 2, 3, 4, 5].map((number) =>
        changeRequest(number, number <= 3 ? boundary : older),
      );
      const service = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "web",
            workspaceRoot: "/w",
            repository: "acme/web",
            provider: "bitbucket",
            host: "bitbucket.org",
          }),
        ],
        providers: [
          // Pages the way Bitbucket does: inclusively by update time, excluding rows already sent.
          fakePullRequestProvider(SourceControlProviderKind.make("bitbucket"), {
            listChangeRequests: ({ cursor, limit }) =>
              Effect.sync(() => {
                const seen = new Set(cursor?.seenAt ?? []);
                const matching = rows.filter(
                  (row) =>
                    (cursor === undefined || row.updatedAt <= cursor.updatedBefore) &&
                    !seen.has(row.number),
                );
                return {
                  items: matching.slice(0, limit),
                  truncated: matching.length > limit,
                  continues: true,
                };
              }),
          }),
        ],
      });
      let page = yield* service.list({ state: "open", limit: 2 });
      assert.deepStrictEqual(
        page.entries.map((entry) => entry.number),
        [1, 2],
      );
      for (const expected of [[3, 4], [5]]) {
        assert.isTrue(page.truncated);
        assert.isNotEmpty(page.nextCursors);
        page = yield* service.list({ state: "open", limit: 2, cursors: page.nextCursors });
        assert.deepStrictEqual(
          page.entries.map((entry) => entry.number),
          expected,
        );
      }
      assert.isFalse(page.truncated);
      assert.deepStrictEqual(page.nextCursors, {});
    }),
);

it.effect("cuts a merged page to its limit and still sends every row once", () =>
  Effect.gen(function* () {
    const at = (day: number) => `2026-07-${String(day).padStart(2, "0")}T00:00:00Z`;
    const rows: Record<string, Array<ProviderChangeRequest>> = {
      "acme/web": [9, 7, 6, 5, 4].map((day) => changeRequest(day, at(day))),
      "acme/api": [changeRequest(1, at(8))],
      "acme/docs": [changeRequest(3, at(3)), changeRequest(2, at(1))],
    };
    let docsFails = false;
    const service = yield* makeService({
      projects: Object.keys(rows).map((repository) =>
        project({ id: repository, title: repository, workspaceRoot: `/${repository}`, repository }),
      ),
      providers: [
        // Pages by an opaque token, which cannot name a place inside a page.
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository, cursor, limit }) =>
            Effect.suspend(() => {
              if (repository === "acme/docs" && docsFails) return Effect.fail(requestFailed);
              const held = rows[repository]!;
              const token = cursor?.resumeAfter;
              const start =
                token === undefined
                  ? 0
                  : held.findIndex((row) => `after-${row.number}` === token) + 1;
              const items = held.slice(start, start + limit);
              const truncated = held.length > start + limit;
              return Effect.succeed({
                items,
                truncated,
                continues: true,
                ...(truncated ? { resumeAfter: `after-${items.at(-1)!.number}` } : {}),
              });
            }),
        }),
      ],
    });
    const pages: Array<ReadonlyArray<string>> = [];
    let cursors: PullRequestListInput["cursors"];
    do {
      const page = yield* service.list({
        state: "open",
        limit: 2,
        cutToLimit: true,
        ...(cursors === undefined ? {} : { cursors }),
      });
      pages.push(page.entries.map((entry) => `${entry.repository}#${entry.number}`));
      cursors = page.nextCursors;
      docsFails = pages.length === 1;
      if (pages.length === 1) {
        // Pushes a row already sent out of the slice that is read again.
        rows["acme/web"]!.unshift(changeRequest(11, at(11)), changeRequest(10, at(10)));
      }
    } while (Object.keys(cursors).length > 0 && pages.length < 12);
    assert.deepStrictEqual(pages[0], ["acme/web#9", "acme/api#1"]);
    assert.isTrue(pages.every((page) => page.length <= 2));
    assert.deepStrictEqual(
      pages.flat().toSorted(),
      Object.entries(rows)
        .flatMap(([repository, held]) => held.map((row) => `${repository}#${row.number}`))
        .toSorted(),
    );
  }),
);

it.effect("keeps a row already sent at the boundary instant from arriving twice", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [
                changeRequest(7, "2026-07-02T00:00:00Z"),
                changeRequest(8, "2026-07-02T00:00:00Z"),
                changeRequest(9, "2026-07-01T00:00:00Z"),
              ],
              truncated: true,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({
      state: "open",
      cursors: { "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|1|7" },
    });

    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [8, 9],
    );
    assert.deepStrictEqual(result.nextCursors, {
      "github.com pingdotgg/t3code": "2026-07-01T00:00:00Z|3|9",
    });
  }),
);

it.effect("keeps the earlier exclusions when a slice ends on the instant it began on", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [
                changeRequest(7, "2026-07-02T00:00:00Z"),
                changeRequest(8, "2026-07-02T00:00:00Z"),
              ],
              truncated: true,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({
      state: "open",
      cursors: { "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|1|6" },
    });

    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [7, 8],
    );
    assert.deepStrictEqual(result.nextCursors, {
      "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|3|6,7,8",
    });
  }),
);

it.effect(
  "keeps a repository's cursor when its older slice fails, so the next load retries it",
  () =>
    Effect.gen(function* () {
      let docsReads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
          project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequests: ({ repository }) => {
              if (repository !== "acme/docs") {
                return Effect.succeed({
                  items: [changeRequest(5, "2026-07-01T00:00:00Z")],
                  truncated: false,
                  continues: false,
                });
              }
              docsReads += 1;
              return Effect.fail(requestFailed);
            },
          }),
        ],
      });
      const cursors = {
        "github.com acme/web": "2026-07-02T00:00:00Z|1|6",
        "github.com acme/docs": "2026-07-02T00:00:00Z|1|3",
      };

      const continued = yield* service.list({ state: "open", cursors });
      const retried = yield* service.list({ state: "open", cursors });
      const filtered = yield* service.list({
        state: "open",
        filters: { checks: "failing" },
        cursors: { "github.com acme/docs": cursors["github.com acme/docs"] },
      });
      const first = yield* service.list({ state: "open" });

      for (const result of [continued, retried, filtered]) {
        assert.isTrue(result.truncated);
        assert.deepStrictEqual(result.nextCursors, {
          "github.com acme/docs": "2026-07-02T00:00:00Z|1|3",
        });
      }
      assert.strictEqual(docsReads, 4);
      assert.isFalse(first.truncated);
      assert.deepStrictEqual(first.nextCursors, {});
    }),
);

it.effect("keeps the cursors of a host whose viewer could not be read while loading more", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({
          id: "p2",
          title: "docs",
          workspaceRoot: "/b",
          repository: "acme/docs",
          provider: "gitlab",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(5, "2026-07-01T00:00:00Z")],
              truncated: false,
              continues: false,
            }),
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getViewer: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("gitlab"),
                operation: "getViewer",
                reason: "failed",
                detail: "HTTP 503",
              }),
            ),
        }),
      ],
    });

    const result = yield* service.list({
      state: "open",
      cursors: {
        "github.com acme/web": "2026-07-02T00:00:00Z|1|6",
        "gitlab.com acme/docs": "2026-07-02T00:00:00Z|1|3",
      },
    });

    assert.isTrue(result.truncated);
    assert.deepStrictEqual(result.nextCursors, {
      "gitlab.com acme/docs": "2026-07-02T00:00:00Z|1|3",
    });
  }),
);

it.effect("calls a transient viewer failure a failed operation, not a signed-out CLI", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "getViewer",
                reason: "failed",
                detail: "HTTP 500",
              }),
            ),
        }),
      ],
    });

    const error = yield* Effect.flip(service.list({ state: "open" }));

    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("reports an unusable host over a merely failing one", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({
          id: "p2",
          title: "on gitlab",
          workspaceRoot: "/c",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "getViewer",
                reason: "failed",
                detail: "HTTP 500",
              }),
            ),
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          unavailableRequirement: {
            missing: "Install glab.",
            unauthenticated: "Run glab auth login.",
          },
          getViewer: () =>
            Effect.fail(unusable(SourceControlProviderKind.make("gitlab"), "missing-tool")),
        }),
      ],
    });

    const error = yield* Effect.flip(service.list({ state: "open" }));

    assert.strictEqual(error._tag, "PullRequestUnavailableError");
    if (error._tag === "PullRequestUnavailableError") {
      assert.strictEqual(error.requirement, "Install glab.");
    }
    assert.strictEqual(error.message, "Install glab.");
  }),
);

it.effect("tells two hosts of one kind apart in the switcher and the filter", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "on github.com", workspaceRoot: "/a", repository: "ping/one" }),
        project({
          id: "p2",
          title: "on the enterprise install",
          workspaceRoot: "/b",
          repository: "ping/two",
          host: "ghe.example.com",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ host }) =>
            Effect.succeed({
              items: host === "ghe.example.com" ? [changeRequest(2, "2026-07-05T00:00:00Z")] : [],
              truncated: false,
              continues: true,
            }),
        }),
      ],
    });

    const all = yield* service.list({ state: "open" });
    assert.deepStrictEqual(
      all.providers.map((summary) => [summary.host, summary.kind, summary.projectCount]),
      [
        ["github.com", "github", 1],
        ["ghe.example.com", "github", 1],
      ],
    );

    const scoped = yield* service.list({ state: "open", host: "ghe.example.com" });
    assert.deepStrictEqual(
      scoped.entries.map((entry) => [entry.host, entry.number]),
      [["ghe.example.com", 2]],
    );
  }),
);

it.effect("says when to retry a host whose viewer lookup is rate-limited", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "on github.com", workspaceRoot: "/a", repository: "ping/one" }),
        project({
          id: "p2",
          title: "on the enterprise install",
          workspaceRoot: "/b",
          repository: "ping/two",
          host: "ghe.example.com",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: ({ host }) =>
            host === "ghe.example.com"
              ? Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "getViewer",
                    reason: "rate-limited",
                    detail: "HTTP 429",
                    retryAt: 120_000,
                  }),
                )
              : Effect.succeed("octocat"),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(
      result.errors.map(({ projectId, message }) => [projectId, message]),
      [
        [
          "p2",
          "Reads of ping/two are paused due to a rate limit. Retry at 1970-01-01T00:02:00.000Z.",
        ],
      ],
    );
  }),
);

it.effect("retains an unavailable host's summary when it is the only queried host", () =>
  Effect.gen(function* () {
    for (const reason of ["missing-tool", "unauthenticated"] as const) {
      const service = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "t3code",
            workspaceRoot: "/a",
            repository: "pingdotgg/t3code",
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getViewer: () =>
              Effect.fail(unusable(SourceControlProviderKind.make("github"), reason)),
          }),
        ],
      });

      for (const filter of [{}, { host: "github.com" }]) {
        const error = yield* service.list({ state: "open", ...filter }).pipe(Effect.flip);
        assert.strictEqual(error._tag, "PullRequestUnavailableError");
        assert.strictEqual(
          error._tag === "PullRequestUnavailableError" ? error.reason : null,
          reason === "missing-tool" ? "cli-missing" : "cli-unauthenticated",
        );
        assert.isDefined(error.listResult);
        const result = error.listResult!;
        assert.deepStrictEqual(result.entries, []);
        assert.deepStrictEqual(result.viewers, {});
        assert.deepStrictEqual(
          result.providers.map(({ host, configured, projectIds }) => ({
            host,
            configured,
            projectIds: projectIds?.map(String),
          })),
          [{ host: "github.com", configured: false, projectIds: undefined }],
        );
        assert.strictEqual(result.providers[0]?.detail?.includes("github"), true);
        assert.deepStrictEqual(
          result.errors.map(({ projectId }) => projectId),
          ["p1"],
        );
      }
    }
  }),
);

it.effect("retains a Bitbucket host summary when the provider rejects saved credentials", () =>
  Effect.gen(function* () {
    const provider = fakePullRequestProvider(SourceControlProviderKind.make("bitbucket"), {
      getViewer: () =>
        Effect.fail(
          new PullRequestProviderError({
            provider: SourceControlProviderKind.make("bitbucket"),
            operation: "getViewer",
            reason: "failed",
            detail: "HTTP 403",
          }),
        ),
    });
    const service = yield* makeService({
      projects: [
        project({
          id: "bitbucket",
          title: "Widget",
          workspaceRoot: "/widget",
          repository: "acme/widget",
          provider: "bitbucket",
          host: "bitbucket.org",
        }),
      ],
      providers: [provider],
    });
    for (const filter of [{}, { host: "bitbucket.org" }]) {
      const error = yield* service.list({ state: "open", ...filter }).pipe(Effect.flip);
      assert.strictEqual(error._tag, "PullRequestOperationError");
      assert.isDefined(error.listResult);
      const result = error.listResult!;
      assert.deepStrictEqual(
        result.providers.map(({ host, configured, projectIds }) => ({
          host,
          configured,
          projectIds: projectIds?.map(String),
        })),
        [{ host: "bitbucket.org", configured: false, projectIds: undefined }],
      );
      assert.deepStrictEqual(result.entries, []);
      assert.deepStrictEqual(
        result.errors.map(({ projectId }) => projectId),
        ["bitbucket"],
      );
    }
  }),
);

it.effect.each([
  {
    provider: "forgejo",
    host: "ssh.forge.example",
    remoteUrl: "ssh://git@ssh.forge.example:2222/team/repo.git",
  },
  {
    provider: "unknown",
    host: "forge.example",
    remoteUrl: "http://forge.example:3000/team/repo.git",
  },
])(
  "identifies every worktree behind an unavailable refined Forgejo authority",
  ({ provider, host, remoteUrl }) =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: ["ssh", "ssh-worktree"].map((id) =>
          project({
            id,
            title: id,
            workspaceRoot: `/${id}`,
            repository: "team/repo",
            provider,
            host,
            remoteUrl,
          }),
        ),
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("forgejo"), {
            getViewer: ({ host }) => {
              assert.strictEqual(host, "forge.example:3000");
              return Effect.fail(
                unusable(SourceControlProviderKind.make("forgejo"), "unauthenticated"),
              );
            },
            listChangeRequests: () => Effect.die("An unauthenticated host must not be queried"),
          }),
        ],
        resolveHandle: ({ context }) =>
          Effect.succeed({
            context: {
              ...context!,
              provider: {
                kind: SourceControlProviderKind.make("forgejo"),
                name: "Forgejo",
                baseUrl: "http://forge.example:3000",
              },
            },
            provider: undefined as never,
          }),
      });
      const error = yield* service.list({ state: "open" }).pipe(Effect.flip);
      assert.isDefined(error.listResult);
      const result = error.listResult!;
      assert.deepStrictEqual(
        result.providers.map(({ host, configured, projectIds }) => ({
          host,
          configured,
          projectIds: projectIds?.map(String),
        })),
        [{ host: "forge.example:3000", configured: false, projectIds: ["ssh", "ssh-worktree"] }],
      );
      assert.deepStrictEqual(result.entries, []);
      assert.deepStrictEqual(
        result.errors.map(({ projectId }) => projectId),
        ["ssh"],
      );
    }),
);

it.effect("reads a repository once when several worktrees share it", () =>
  Effect.gen(function* () {
    let calls = 0;
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({
          id: "p2",
          title: "t3code worktree",
          workspaceRoot: "/b",
          repository: "PingDotGG/T3Code",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () => {
            calls += 1;
            return Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            });
          },
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.strictEqual(calls, 1);
    assert.strictEqual(result.entries.length, 1);
    assert.isUndefined(result.providers[0]?.projectIds);
  }),
);

it.effect("keeps healthy repositories when one of them cannot be read", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "broken", workspaceRoot: "/b", repository: "pingdotgg/broken" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: (input) =>
            input.repository === "pingdotgg/broken"
              ? Effect.fail(requestFailed)
              : Effect.succeed({
                  items: [changeRequest(1, "2026-07-02T00:00:00Z")],
                  truncated: false,
                  continues: true,
                }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.strictEqual(result.entries.length, 1);
    assert.deepStrictEqual(
      result.errors.map((error) => error.projectTitle),
      ["broken"],
    );
  }),
);

it.effect("offers each label once across repositories, despite one that cannot be read", () =>
  Effect.gen(function* () {
    const reads: Array<string> = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({
          id: "p5",
          title: "t3code worktree",
          workspaceRoot: "/e",
          repository: "pingdotgg/t3code",
        }),
        project({
          id: "p2",
          title: "uploadthing",
          workspaceRoot: "/b",
          repository: "pingdotgg/ut",
        }),
        project({ id: "p3", title: "broken", workspaceRoot: "/c", repository: "pingdotgg/broken" }),
        project({
          id: "p4",
          title: "elsewhere",
          workspaceRoot: "/d",
          repository: "group/app",
          provider: "gitlab",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listRepositoryLabels: (input) => {
            reads.push(input.repository);
            return input.repository === "pingdotgg/broken"
              ? Effect.fail(requestFailed)
              : Effect.succeed({
                  items:
                    input.repository === "pingdotgg/t3code"
                      ? [
                          { name: "size:XL", color: "d93f0b" },
                          { name: "bug", color: "d73a4a" },
                        ]
                      : [{ name: "Bug", color: "ee0701" }],
                  truncated: false,
                });
          },
        }),
        // A host with no repository labels is left out rather than failing the answer.
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab")),
      ],
    });

    const result = yield* service.filterOptions({ kind: "labels" });

    assert.deepStrictEqual(
      result.labels.map((label) => label.name),
      ["bug", "size:XL"],
    );
    assert.strictEqual(reads.filter((repository) => repository === "pingdotgg/t3code").length, 1);
    assert.strictEqual(result.truncated, false);
  }),
);

it.effect("puts the author a query names exactly ahead of those it only begins", () =>
  Effect.gen(function* () {
    const queries: Array<string | undefined> = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          searchRepositoryAuthors: (input) => {
            queries.push(input.query);
            return Effect.succeed({
              items: [
                { login: "theo-browne", name: null, avatarUrl: null },
                { login: "octocat", name: "Theo", avatarUrl: null },
                { login: "julius", name: "Julius", avatarUrl: null },
                { login: "t3dotgg", name: "theo", avatarUrl: null },
              ],
              truncated: true,
            });
          },
        }),
      ],
    });

    const result = yield* service.filterOptions({ kind: "authors", query: "theo" });

    assert.deepStrictEqual(queries, ["theo"]);
    assert.deepStrictEqual(
      result.authors.map((author) => author.login),
      ["octocat", "t3dotgg", "theo-browne"],
    );
    assert.strictEqual(result.truncated, true);
  }),
);

it.effect("ranks references by number, keeping the host's recent-first order", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "tree", workspaceRoot: "/b", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          searchRepositoryReferences: () =>
            Effect.succeed({
              items: [
                { reference: "#129", kind: "issue", number: 129, title: "Newest", state: "open" },
                {
                  reference: "#7",
                  kind: "issue",
                  number: 7,
                  title: "Fix #12 again",
                  state: "open",
                },
                {
                  reference: "#12",
                  kind: "change-request",
                  number: 12,
                  title: "Exact",
                  state: "merged",
                },
                { reference: "#120", kind: "issue", number: 120, title: "Older", state: "closed" },
              ],
              truncated: false,
            }),
        }),
      ],
    });

    const result = yield* service.filterOptions({ kind: "references", query: "12" });

    assert.deepStrictEqual(
      result.references.map((candidate) => candidate.reference),
      ["#12", "#129", "#120", "#7"],
    );
  }),
);

it.effect("tries another workspace on the same host for the viewer", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "broken", workspaceRoot: "/broken", repository: "acme/one" }),
        project({ id: "p2", title: "healthy", workspaceRoot: "/healthy", repository: "acme/two" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: (input) =>
            input.cwd === "/healthy"
              ? Effect.succeed("bilal")
              : Effect.fail(unusable(SourceControlProviderKind.make("github"), "missing-tool")),
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.strictEqual(result.entries.length, 2);
    assert.strictEqual(result.viewers["github.com"], "bilal");
  }),
);

it.effect("routing verifies the current account on the requested host without caching it", () =>
  Effect.gen(function* () {
    let viewer = "first-account";
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          host: "github.example.test",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getRoutingIdentity: (input) => {
            assert.deepStrictEqual(input, {
              cwd: "/a",
              host: "github.example.test",
              repository: "acme/web",
            });
            return Effect.succeed({
              viewer,
              accountId: viewer === "first-account" ? "123" : "456",
            });
          },
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    assert.deepStrictEqual(yield* service.routing(ref), {
      host: "github.example.test",
      provider: SourceControlProviderKind.make("github"),
      viewer: "first-account",
      accountId: "123",
      projectTitle: "web",
      workspaceRoot: "/a",
    });
    viewer = "second-account";
    assert.strictEqual((yield* service.routing(ref)).viewer, "second-account");
    viewer = " ";
    const failure = yield* service.routing(ref).pipe(Effect.flip);
    assert.strictEqual(failure._tag, "PullRequestOperationError");
    if (failure._tag === "PullRequestOperationError") {
      assert.strictEqual(failure.operation, "routeIdentity");
    }
  }),
);

it.effect("refuses an action the host never claimed it could run", () =>
  Effect.gen(function* () {
    let ran = false;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge", "close"],
            mergeMethods: ["merge"],
            search: true,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          runAction: () => {
            ran = true;
            return Effect.void;
          },
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.runAction({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        action: "reopen",
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.isFalse(ran);
  }),
);

it.effect(
  "asks to remove agent credits on merge only from a host that rewrites merge messages",
  () =>
    Effect.gen(function* () {
      const asked: Array<boolean | undefined> = [];
      const runAction: PullRequestProviderApi["runAction"] = (input) =>
        Effect.sync(() => {
          asked.push(input.removeAgentCreditsOnMerge);
        });
      for (const rewrites of [true, false]) {
        const service = yield* makeService({
          settings: { ...DEFAULT_SERVER_SETTINGS, removeAgentCreditsOnMerge: true },
          projects: [
            project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
          ],
          providers: [
            fakePullRequestProvider(SourceControlProviderKind.make("github"), {
              runAction,
              getChangeRequestSummary: () =>
                Effect.succeed(changeRequest(1, "2026-09-03T00:00:00Z")),
              ...(rewrites ? { mergeMessageRewrite: (message: string) => message } : {}),
            }),
          ],
        });
        yield* service.runAction({
          projectId: "p1" as ProjectId,
          repository: "acme/web",
          number: 1,
          action: "merge",
        });
      }
      assert.deepStrictEqual(asked, [true, undefined]);
    }),
);

it.effect(
  "reads logs of the failing checks, or of the one named, and names the checks it lacks",
  () =>
    Effect.gen(function* () {
      const asked: Array<ReadonlyArray<string>> = [];
      let failing = 0;
      const check = (name: string, status: "success" | "failure" | "cancelled") => ({
        name,
        status,
        description: null,
        url: `https://github.com/acme/web/runs/${name.length}`,
      });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequestChecks: () =>
              Effect.succeed({
                state: "open",
                checks: [
                  check("Lint", "success"),
                  check("Test", "failure"),
                  check("E2E", "cancelled"),
                  ...Array.from({ length: failing }, (_, index) =>
                    check(`Shard ${index}`, "failure"),
                  ),
                ],
              }),
            getCheckLogs: (input) =>
              Effect.sync(() => {
                asked.push(input.checks.map((entry) => entry.name));
                return input.checks.map((entry) => ({
                  ...entry,
                  log: "boom",
                  truncated: false,
                  detail: null,
                }));
              }),
          }),
        ],
      });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      yield* service.checkLogs({ ...reference, tailLines: 50 });
      yield* service.checkLogs({ ...reference, check: "lint", tailLines: 50 });
      const missing = yield* Effect.flip(
        service.checkLogs({ ...reference, check: "Deploy", tailLines: 50 }),
      );
      assert.deepStrictEqual(asked, [["Test", "E2E"], ["Lint"]]);
      assert.include(missing.message, "Lint, Test, E2E");

      failing = 6;
      asked.length = 0;
      const many = yield* service.checkLogs({ ...reference, tailLines: 50 });
      // The host is asked for five; the other three come back unread, by name.
      assert.lengthOf(asked[0] ?? [], 5);
      assert.deepStrictEqual(
        many.map((log) => [log.name, log.log]),
        [
          ["Test", "boom"],
          ["E2E", "boom"],
          ["Shard 0", "boom"],
          ["Shard 1", "boom"],
          ["Shard 2", "boom"],
          ["Shard 3", null],
          ["Shard 4", null],
          ["Shard 5", null],
        ],
      );
      assert.include(many.at(-1)?.detail ?? "", "Ask for this check by name");
    }),
);

it.effect.each([false, true])(
  "re-reads checks after a rerun instead of serving the failed ones (rerun fails: %s)",
  (failAfterRerun) =>
    Effect.gen(function* () {
      let rerun = false;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequestChecks: () =>
              Effect.succeed({
                state: "open" as const,
                checks: [
                  {
                    name: "Test",
                    status: rerun ? ("pending" as const) : ("failure" as const),
                    description: null,
                    url: null,
                  },
                ],
              }),
            // A failure can come after one run already restarted.
            rerunChecks: (input) =>
              Effect.suspend(() => {
                rerun = true;
                return failAfterRerun
                  ? Effect.fail(requestFailed)
                  : Effect.succeed(
                      input.checks.map((check) => ({ ...check, rerun: true, detail: null })),
                    );
              }),
          }),
        ],
      });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      assert.equal((yield* service.checks(reference))?.checks[0]?.status, "failure");
      yield* service.rerunChecks(reference).pipe(Effect.ignore);
      assert.equal((yield* service.checks(reference))?.checks[0]?.status, "pending");
    }),
);

it.effect.each([
  { source: "the permission read", withPermissions: true },
  { source: "a read of the change request", withPermissions: false },
])(
  "refuses a merge or review whose head moved past expectedHeadSha and pins the host, from $source",
  ({ withPermissions }) =>
    Effect.gen(function* () {
      const head = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
      const pinned: Array<string | undefined> = [];
      const reviewed: Array<string | undefined> = [];
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            // The other read of the head dies as unused.
            ...(withPermissions
              ? {
                  getViewerPermissions: () =>
                    Effect.succeed({
                      actions: ["merge"],
                      comment: true,
                      resolve: true,
                      verdicts: ["approve"],
                      requestReviewers: true,
                      headSha: head,
                    }),
                }
              : {
                  getChangeRequest: () =>
                    Effect.succeed({ ...hostedChangeRequest("Body"), headSha: head }),
                }),
            getChangeRequestSummary: () => Effect.succeed(changeRequest(1, "2026-09-03T00:00:00Z")),
            runAction: (input) => Effect.sync(() => void pinned.push(input.expectedHeadSha)),
            submitReview: (input) => Effect.sync(() => void reviewed.push(input.expectedHeadSha)),
          }),
        ],
      });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const approval = { ...reference, verdict: "approve" as const, body: "", comments: [] };
      const unseen = yield* Effect.flip(
        service.submitReview({ ...approval, expectedHeadSha: "0a1b2c4" }),
      );
      assert.include(unseen.message, head);
      yield* service.submitReview({ ...approval, expectedHeadSha: "0a1b2c3d4" });
      assert.deepStrictEqual(reviewed, [head]);
      const refused = yield* Effect.flip(
        service.runAction({ ...reference, action: "merge", expectedHeadSha: "0a1b2c4" }),
      );
      assert.include(refused.message, head);
      const tooShort = yield* Effect.flip(
        service.runAction({ ...reference, action: "merge", expectedHeadSha: "0a1b2c" }),
      );
      assert.include(tooShort.message, head);
      yield* service.runAction({ ...reference, action: "merge", expectedHeadSha: head });
      yield* service.runAction({ ...reference, action: "merge", expectedHeadSha: "0A1B2C3D4" });
      assert.deepStrictEqual(pinned, [head, head]);
    }),
);

it.effect("publishes a merge for immediate settlement only after host confirmation", () =>
  Effect.gen(function* () {
    const mergedAt = "2026-09-03T02:00:00.000Z";
    let state: "open" | "merged" = "open";
    let confirmationFails = false;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            confirmationFails
              ? Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "getChangeRequestSummary",
                    reason: "failed",
                    detail: "HTTP 504",
                  }),
                )
              : Effect.succeed({ ...changeRequest(1, mergedAt), state, mergedAt }),
        }),
      ],
    });
    const merges = yield* service.subscribeMerges;
    const observedMerge = yield* Stream.runHead(merges).pipe(
      Effect.forkChild({ startImmediately: true }),
    );

    assert.isUndefined(yield* service.runAction({ ...reference, action: "merge" }));
    const queuedRefresh = Option.getOrThrow(yield* Stream.runHead(service.subscribeRefreshes));
    confirmationFails = true;
    yield* service.runAction({ ...reference, action: "merge" });
    assert.isAbove(
      Option.getOrThrow(yield* Stream.runHead(service.subscribeRefreshes)),
      queuedRefresh,
    );
    confirmationFails = false;
    state = "merged";
    // The event carries the host's merge time, not the moment the confirmation ran.
    yield* TestClock.setTime(Date.parse(mergedAt) + 60_000);
    const confirmed = yield* service.runAction({
      ...reference,
      repository: " ACME/WEB ",
      action: "merge",
      mergeMethod: "merge",
      replyWithSummary: true,
    });
    assert.equal(confirmed?.state, "merged");
    assert.equal(confirmed?.mergedAt, mergedAt);

    assert.deepStrictEqual(Option.getOrThrow(yield* Fiber.join(observedMerge)), {
      ...reference,
      mergedAt,
    });
  }),
);

it.effect("returns the host's merged reply as a summary and trusts it without another read", () =>
  Effect.gen(function* () {
    const mergedAt = "2026-09-03T02:00:00.000Z";
    const merged = {
      number: 1,
      title: "Change request 1",
      url: "https://host/pull/1",
      headBranch: "feat/1",
      baseBranch: "main",
      state: "merged" as const,
      isDraft: false,
      updatedAt: mergedAt,
      mergedAt,
      headSha: "abc123",
      autoMergeEnabled: false,
    };
    let summaryReads = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          runAction: () => Effect.succeed(merged),
          getChangeRequestSummary: () =>
            Effect.sync(() => {
              summaryReads++;
              return { ...changeRequest(1, mergedAt), state: "merged" as const, mergedAt };
            }),
        }),
      ],
    });
    const merges = yield* service.subscribeMerges;
    const observedMerge = yield* Stream.runHead(merges).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    const observedAt = Date.parse("2026-09-03T02:00:01.000Z");
    yield* TestClock.setTime(observedAt);

    // Clients that did not ask decode the success as void, so they must get nothing back.
    assert.isUndefined(yield* service.runAction({ ...reference, action: "merge" }));
    const result = yield* service.runAction({
      ...reference,
      action: "merge",
      replyWithSummary: true,
    });

    assert.deepStrictEqual(result, {
      ...merged,
      provider: SourceControlProviderKind.make("github"),
      projectId: reference.projectId,
      repository: reference.repository,
      observedAt,
    });
    assert.strictEqual(summaryReads, 0);
    assert.deepStrictEqual(Option.getOrThrow(yield* Fiber.join(observedMerge)), {
      ...reference,
      mergedAt,
    });
  }),
);

it.effect("refreshes every reader before a queued merge confirmation finishes", () =>
  Effect.gen(function* () {
    const confirmationStarted = yield* Deferred.make<void>();
    const confirm = yield* Deferred.make<void>();
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(confirmationStarted, undefined);
              yield* Deferred.await(confirm);
              return changeRequest(1, "2026-09-16T00:00:00.000Z");
            }),
        }),
      ],
    });
    const merges = yield* service.subscribeMerges;
    const observedMerge = yield* Stream.runHead(merges).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    const readers = yield* Effect.forEach([0, 1], () =>
      Stream.runHead(service.subscribeRefreshes).pipe(Effect.forkChild({ startImmediately: true })),
    );
    const action = yield* service
      .runAction({ ...reference, action: "merge" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(confirmationStarted);
    const revisions = yield* Effect.forEach(readers, (reader) =>
      Fiber.join(reader).pipe(Effect.map(Option.getOrThrow)),
    );
    assert.isAbove(revisions[0]!, 0);
    assert.strictEqual(revisions[0], revisions[1]);
    assert.isUndefined(action.pollUnsafe());
    yield* Deferred.succeed(confirm, undefined);
    yield* Fiber.join(action);
    assert.isUndefined(observedMerge.pollUnsafe());
  }),
);

it.effect("runs branch deletion only when the host and viewer support it, never for a stack", () =>
  Effect.gen(function* () {
    let actions = 0;
    let supported = false;
    let allowed = true;
    const base = fakePullRequestProvider(SourceControlProviderKind.make("github"));
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        {
          ...base,
          capabilities: {
            ...base.capabilities,
            actions: ["delete-branch"],
            stackActions: true,
            get deleteBranch() {
              return supported;
            },
          },
          getViewerPermissions: () =>
            Effect.succeed({
              actions: allowed ? ["delete-branch"] : [],
              comment: true,
              resolve: true,
              verdicts: [],
              requestReviewers: false,
            }),
          runAction: (input) =>
            Effect.sync(() => {
              assert.strictEqual(input.action, "delete-branch");
              actions++;
            }),
        },
      ],
    });
    const input = {
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
      action: "delete-branch" as const,
    };
    assert.strictEqual(
      (yield* Effect.flip(service.runAction(input)))._tag,
      "PullRequestOperationError",
    );
    assert.strictEqual(actions, 0);
    supported = true;
    assert.strictEqual(
      (yield* Effect.flip(
        service.runAction({
          ...input,
          stackNumber: 2,
          expectedStackHeads: [{ number: 1, headSha: "abc123" }],
        }),
      ))._tag,
      "PullRequestOperationError",
    );
    assert.strictEqual(actions, 0);
    allowed = false;
    assert.strictEqual(
      (yield* Effect.flip(service.runAction(input)))._tag,
      "PullRequestOperationError",
    );
    assert.strictEqual(actions, 0);
    allowed = true;
    yield* service.runAction(input);
    assert.strictEqual(actions, 1);
  }),
);

it.effect("checks and deletes a branch inside one verified credential", () =>
  Effect.gen(function* () {
    let pinned = false;
    const calls: Array<string> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            ...fakePullRequestProvider("github").capabilities,
            actions: ["delete-branch"],
            deleteBranch: true,
          },
          withVerifiedCredential: (_, use) =>
            Effect.suspend(() => {
              pinned = true;
              return use({ accountId: "101", viewer: "bilal", credentialFingerprint: "a" });
            }).pipe(Effect.ensuring(Effect.sync(() => (pinned = false)))),
          getViewerPermissions: () =>
            Effect.sync(() => {
              calls.push(`permissions pinned=${pinned}`);
              return {
                actions: ["delete-branch"],
                comment: true,
                resolve: true,
                verdicts: [],
                requestReviewers: false,
              };
            }),
          runAction: (input) =>
            Effect.sync(() => {
              calls.push(`${input.action} pinned=${pinned}`);
            }),
        }),
      ],
    });
    yield* service.runAction({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
      action: "delete-branch",
    });
    assert.deepStrictEqual(calls, ["permissions pinned=true", "delete-branch pinned=true"]);
  }),
);

it.effect("refuses an action this viewer may not take, and says what access it takes", () =>
  Effect.gen(function* () {
    let ran: string | null = null;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["ready", "draft", "close", "reopen"],
              comment: true,
              resolve: true,
              verdicts: ["comment", "approve", "request-changes"],
              requestReviewers: false,
            }),
          runAction: (input) => {
            ran = input.action;
            return Effect.void;
          },
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    const error = yield* Effect.flip(service.runAction({ ...reference, action: "merge" }));
    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.include(error.message, "You need write access on this repository to merge.");
    assert.strictEqual(ran, null);

    yield* service.runAction({ ...reference, action: "close" });
    assert.strictEqual(ran, "close");
  }),
);

it.effect("gates arming a merge for later exactly as it gates merging now", () =>
  Effect.gen(function* () {
    let ranWith: { readonly action: string; readonly mergeMethod?: string } | null = null;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge", "close", "enable-auto-merge", "disable-auto-merge"],
            mergeMethods: ["merge", "squash"],
            search: true,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["close"],
              comment: true,
              resolve: true,
              verdicts: ["comment", "approve", "request-changes"],
              requestReviewers: false,
            }),
          runAction: (input) => {
            ranWith = {
              action: input.action,
              ...(input.mergeMethod === undefined ? {} : { mergeMethod: input.mergeMethod }),
            };
            return Effect.void;
          },
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    const refused = yield* Effect.flip(
      service.runAction({ ...reference, action: "enable-auto-merge", mergeMethod: "squash" }),
    );
    assert.strictEqual(refused._tag, "PullRequestOperationError");
    assert.include(refused.message, "the repository has to allow it");
    assert.strictEqual(ranWith, null);

    const wrongStrategy = yield* Effect.flip(
      service.runAction({ ...reference, action: "enable-auto-merge", mergeMethod: "rebase" }),
    );
    assert.strictEqual(wrongStrategy._tag, "PullRequestOperationError");
    assert.strictEqual(ranWith, null);
  }),
);

it.effect("keeps two hosts of one provider kind as two accounts", () =>
  Effect.gen(function* () {
    const cloudSearch = yield* Deferred.make<void>();
    const viewerFor: Record<string, string> = { "/cloud": "bilal", "/enterprise": "b.hassan" };
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "cloud", workspaceRoot: "/cloud", repository: "acme/web" }),
        project({
          id: "p2",
          title: "enterprise",
          workspaceRoot: "/enterprise",
          repository: "acme/web",
          host: "github.acme.dev",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: ({ cwd }) =>
            (cwd === "/enterprise" ? Deferred.await(cloudSearch) : Effect.void).pipe(
              Effect.as(viewerFor[cwd] ?? "unknown"),
            ),
          listChangeRequests: ({ cwd, viewer }) =>
            Effect.gen(function* () {
              assert.equal(viewer, viewerFor[cwd]);
              if (cwd === "/cloud") yield* Deferred.succeed(cloudSearch, undefined);
              return {
                items: [changeRequest(1, "2026-07-02T00:00:00Z")],
                truncated: false,
                continues: true,
              };
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.strictEqual(result.entries.length, 2);
    assert.deepStrictEqual(result.viewers, {
      "github.com": "bilal",
      "github.acme.dev": "b.hassan",
    });
    assert.deepStrictEqual(result.entries.map((entry) => entry.host).toSorted(), [
      "github.acme.dev",
      "github.com",
    ]);
  }),
);

it.effect("stops new reads only for shared rate limits and leaves manual actions available", () =>
  Effect.gen(function* () {
    let listCalls = 0;
    let actionCalls = 0;
    const headSha = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "cloud", workspaceRoot: "/cloud", repository: "acme/web" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["close", "merge"],
              comment: true,
              resolve: true,
              verdicts: [],
              requestReviewers: true,
              headSha,
            }),
          listChangeRequests: () =>
            Effect.sync(() => {
              listCalls += 1;
            }).pipe(
              Effect.andThen(() =>
                Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "listChangeRequests",
                    reason: "rate-limited",
                    rateLimitResource: listCalls === 1 ? "graphql" : undefined,
                    detail: "GitHub API rate limit exceeded.",
                  }),
                ),
              ),
            ),
          runAction: () =>
            Effect.sync(() => {
              actionCalls += 1;
            }),
        }),
      ],
    });

    const scoped = yield* service.list({ state: "closed", involvement: "all" });
    const first = yield* service.list({ state: "open", involvement: "all" });
    const paused = yield* service.list({ state: "open", involvement: "authored" });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    yield* service.runAction({ ...reference, action: "close" });
    const pinned = yield* Effect.flip(
      service.runAction({ ...reference, action: "merge", expectedHeadSha: headSha }),
    );

    assert.include(pinned.message, "paused due to a rate limit");
    assert.lengthOf(scoped.errors, 1);
    assert.strictEqual(listCalls, 2);
    assert.strictEqual(actionCalls, 1);
    assert.lengthOf(first.errors, 1);
    assert.deepStrictEqual(
      paused.errors.map((error) => error.message),
      ["Reads of acme/web are paused due to a rate limit. Retry at 1970-01-01T00:00:30.000Z."],
    );
  }),
);

it.effect(
  "opening a pull request during a rate-limit pause still reads its detail and activity",
  () =>
    Effect.gen(function* () {
      let detailReads = 0;
      let activityReads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "cloud", workspaceRoot: "/cloud", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: ({ number }) =>
              Effect.suspend(() => {
                detailReads += 1;
                return number === 1
                  ? Effect.fail(
                      new PullRequestProviderError({
                        provider: SourceControlProviderKind.make("github"),
                        operation: "getChangeRequest",
                        reason: "rate-limited",
                        detail: "GitHub API rate limit exceeded.",
                      }),
                    )
                  : Effect.succeed({ ...hostedChangeRequest("Body"), number });
              }),
            getChangeRequestActivity: () =>
              Effect.sync(() => {
                activityReads += 1;
                return {
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                };
              }),
          }),
        ],
      });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 2 };

      yield* Effect.result(service.detail({ ...reference, number: 1 }));
      const background = yield* Effect.result(service.detail(reference));
      const opened = yield* Effect.result(
        service
          .detail(reference)
          .pipe(Effect.provideService(SourceControlRateLimit.Interactive, true)),
      );
      const timeline = yield* Effect.result(
        service
          .activity(reference)
          .pipe(Effect.provideService(SourceControlRateLimit.Interactive, true)),
      );

      expect(background).toMatchObject({ _tag: "Failure" });
      expect({ opened, timeline }).toMatchObject({
        opened: { _tag: "Success", success: { number: 2 } },
        timeline: { _tag: "Success", success: { commentCount: 0 } },
      });
      assert.strictEqual(detailReads, 2);
      assert.strictEqual(activityReads, 1);
    }),
);

it.effect("refuses a repository that does not belong to the requested project", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("github"))],
    });

    const error = yield* service
      .diff({ projectId: "p1" as ProjectId, repository: "attacker/repo", number: 1 })
      .pipe(Effect.flip);

    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("routes explicit Forgejo HTTP authorities through SSH checkouts after refinement", () =>
  Effect.gen(function* () {
    for (const provider of ["forgejo", "unknown"] as const) {
      const seen: string[] = [];
      const viewers: Array<string | undefined> = [];
      const service = yield* makeService({
        projects: [
          project({
            id: "ssh",
            title: "ssh",
            workspaceRoot: "/ssh",
            repository: "team/repo",
            provider,
            host: "ssh.code.example",
            remoteUrl: "git@ssh.code.example:team/repo.git",
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("forgejo"), {
            getViewer: (input) => {
              viewers.push(input.host);
              assert.strictEqual(input.host, "code.example:3000");
              return Effect.succeed("bilal");
            },
            listChangeRequests: (input) => {
              assert.strictEqual(input.host, "code.example:3000");
              return Effect.succeed({ items: [], truncated: false, continues: true });
            },
            getChangeRequest: (input) => {
              assert.strictEqual(input.host, "code.example:3000");
              return Effect.succeed({ ...hostedChangeRequest("Forgejo detail"), number: 42 });
            },
            getChangeRequestSummary: (input) =>
              Effect.sync(() => {
                seen.push(input.host);
                return changeRequest(42, "2026-07-02T00:00:00Z");
              }),
          }),
        ],
        resolveHandle: ({ context }) => {
          if (context?.requestedHost === undefined) {
            return Effect.succeed({ context: context!, provider: undefined as never });
          }
          assert.strictEqual(context.requestedHost, "code.example:3000");
          return Effect.succeed({
            context: {
              ...context,
              provider: {
                kind: SourceControlProviderKind.make("forgejo"),
                name: "Forgejo",
                baseUrl: "http://code.example:3000",
              },
            },
            provider: undefined as never,
          });
        },
      });
      yield* service.summary(
        {
          projectId: "ssh" as ProjectId,
          host: "code.example:3000",
          repository: "team/repo",
          number: 42,
        },
        { recoverTransientFailure: false },
      );
      assert.deepStrictEqual(seen, ["code.example:3000"]);
      const listed = yield* service.list({
        projectId: "ssh" as ProjectId,
        host: "code.example:3000",
        state: "open",
      });
      assert.strictEqual(listed.viewers["code.example:3000"], "bilal");
      const preview = yield* service.preview({
        projectId: "ssh" as ProjectId,
        host: "code.example:3000",
        repository: "team/repo",
        number: 42,
      });
      assert.strictEqual(preview.number, 42);
      const detail = yield* service.detail({
        projectId: "ssh" as ProjectId,
        host: "code.example:3000",
        repository: "team/repo",
        number: 42,
      });
      assert.strictEqual(detail.body, "Forgejo detail");
      assert.deepStrictEqual(viewers, ["code.example:3000"]);
    }
  }),
);

it.effect("names an SSH remote's web host from a later checkout when the first cannot", () =>
  Effect.gen(function* () {
    const hosts: Array<string> = [];
    const service = yield* makeService({
      projects: ["/first", "/second"].map((workspaceRoot, index) =>
        project({
          id: `p${index}`,
          title: `checkout ${index}`,
          workspaceRoot,
          repository: "team/repo",
          provider: SourceControlProviderKind.make("forgejo"),
          host: "ssh.code.example",
          remoteUrl: "git@ssh.code.example:team/repo.git",
        }),
      ),
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("forgejo"), {
          listChangeRequests: (input) => {
            hosts.push(input.host);
            return Effect.succeed({ items: [], truncated: false, continues: true });
          },
        }),
      ],
      resolveHandle: ({ cwd, context }) =>
        Effect.succeed({
          context:
            cwd === "/first"
              ? context!
              : {
                  ...context!,
                  provider: {
                    kind: SourceControlProviderKind.make("forgejo"),
                    name: "Forgejo",
                    baseUrl: "http://code.example:3000",
                  },
                },
          provider: undefined as never,
        }),
    });

    yield* service.list({ state: "open" });

    assert.deepStrictEqual(hosts, ["code.example:3000"]);
  }),
);

it.effect("rejects a different Forgejo HTTP port for an HTTP checkout", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "http",
          title: "http",
          workspaceRoot: "/http",
          repository: "team/repo",
          provider: SourceControlProviderKind.make("forgejo"),
          host: "code.example",
          remoteUrl: "http://code.example:4000/team/repo.git",
        }),
      ],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("forgejo"))],
    });
    const failure = yield* service
      .summary(
        {
          projectId: "http" as ProjectId,
          host: "code.example:3000",
          repository: "team/repo",
          number: 42,
        },
        { recoverTransientFailure: false },
      )
      .pipe(Effect.flip);
    assert.strictEqual(failure._tag, "PullRequestUnavailableError");
  }),
);

it.effect("resolves a project's repository identity when its shell has none cached", () =>
  Effect.gen(function* () {
    const resolved = project({
      id: "web",
      title: "web",
      workspaceRoot: "/web",
      repository: "acme/web",
    });
    const service = yield* makeService({
      projects: [{ ...resolved, repositoryIdentity: null }],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () => Effect.succeed(changeRequest(7, "2026-07-02T00:00:00Z")),
        }),
      ],
      resolveRepositoryIdentity: () => Effect.succeed(resolved.repositoryIdentity ?? null),
    });

    const summary = yield* service.summary(
      { projectId: "web" as ProjectId, host: "github.com", repository: "acme/web", number: 7 },
      { recoverTransientFailure: false },
    );

    assert.strictEqual(summary.number, 7);
  }),
);

it.effect("routes a hosted reference to another repository through a project on that host", () =>
  Effect.gen(function* () {
    const seen: Array<{ cwd: string; repository: string; host: string }> = [];
    let projectReads = 0;
    let failNextRead = false;
    const service = yield* makeService({
      onProjectRead: () => {
        projectReads += 1;
        if (failNextRead) {
          failNextRead = false;
          throw new Error("transient project read failure");
        }
      },
      projects: [
        project({ id: "frontend", title: "web", workspaceRoot: "/web", repository: "acme/web" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: (input) =>
            Effect.sync(() => {
              seen.push({ cwd: input.cwd, repository: input.repository, host: input.host });
              return changeRequest(7, "2026-07-02T00:00:00Z");
            }),
        }),
      ],
    });

    const summary = yield* service.summary(
      { projectId: "frontend" as ProjectId, host: "github.com", repository: "acme/api", number: 7 },
      { recoverTransientFailure: false },
    );

    assert.strictEqual(summary.number, 7);
    assert.deepStrictEqual(seen, [{ cwd: "/web", repository: "acme/api", host: "github.com" }]);

    // A sync sweep resolves the project once for all of its references, then reads fresh again.
    const readsPerReference = projectReads;
    const read = (number: number) =>
      service.summary(
        { projectId: "frontend" as ProjectId, host: "github.com", repository: "acme/api", number },
        { recoverTransientFailure: false },
      );
    assert.isAbove(readsPerReference, 2);
    yield* service.withSharedProjectReads(Effect.all([read(8), read(9), read(10)]));
    // One read of the project and one of the host's projects, for all three references.
    assert.strictEqual(projectReads, readsPerReference + 2);
    yield* read(11);
    assert.strictEqual(projectReads, readsPerReference * 2 + 2);

    // A failed read is not replayed to later lookups in the same sweep.
    const recovered = yield* service.withSharedProjectReads(
      Effect.sync(() => {
        failNextRead = true;
      }).pipe(Effect.andThen(Effect.exit(read(12))), Effect.andThen(read(13))),
    );
    assert.strictEqual(recovered.number, 7);
  }),
);

it.effect("an uncached summary reaches the host despite a cached read in another project", () =>
  Effect.gen(function* () {
    const caller = project({
      id: "caller",
      title: "caller",
      workspaceRoot: "/caller",
      repository: "acme/other",
    });
    const target = project({
      id: "gitlab",
      title: "gitlab",
      workspaceRoot: "/gitlab",
      repository: "team/project",
      provider: "gitlab",
    });
    let missing = false;
    let reads = 0;
    const service = yield* makeService({
      projects: [caller, target],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github")),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getChangeRequestSummary: (input) =>
            Effect.suspend(() => {
              reads++;
              assert.strictEqual(input.cwd, target.workspaceRoot);
              assert.strictEqual(input.repository, "team/project");
              assert.strictEqual(input.host, "gitlab.com");
              return missing
                ? Effect.fail(
                    new PullRequestProviderError({
                      provider: SourceControlProviderKind.make("gitlab"),
                      operation: "summary",
                      reason: "missing-tool",
                      detail: "The hosting CLI is unavailable.",
                    }),
                  )
                : Effect.succeed(changeRequest(42, "2026-07-02T00:00:00Z"));
            }),
        }),
      ],
    });
    const reference = {
      projectId: caller.id,
      host: "gitlab.com",
      repository: "team/project",
      number: 42,
      allowStale: false,
    };
    yield* service.summary(reference, { recoverTransientFailure: false });
    missing = true;
    yield* service.summary(reference, { recoverTransientFailure: false });
    assert.strictEqual(reads, 1);

    const error = yield* service
      .summary(reference, { recoverTransientFailure: false, bypassCache: true })
      .pipe(Effect.flip);
    expect(error).toMatchObject({
      _tag: "PullRequestUnavailableError",
      reason: "cli-missing",
      provider: "gitlab",
    });
    assert.strictEqual(reads, 2);
  }),
);

it.effect("replies to and resolves a thread on one permission read made for that thread", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    let resolve = true;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewerPermissions: ({ threadId }) =>
            Effect.gen(function* () {
              calls.push(`permissions ${threadId}`);
              if (threadId !== "PRRT_1") {
                return yield* new PullRequestProviderError({
                  provider: SourceControlProviderKind.make("github"),
                  operation: "getViewerPermissions",
                  reason: "failed",
                  detail: "On another pull request.",
                });
              }
              return {
                comment: true,
                review: true,
                resolve,
                verdicts: [],
                edit: true,
                requestReviewers: false,
                actions: [],
                threadVerified: true,
              };
            }),
          replyToThread: ({ threadVerified }) =>
            Effect.sync(() => void calls.push(`reply ${threadVerified}`)),
          setThreadResolution: ({ threadVerified }) =>
            Effect.sync(() => void calls.push(`resolve ${threadVerified}`)),
        }),
      ],
    });
    const respond = (threadId: string) => {
      calls.length = 0;
      return service.respondToThread({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        threadId,
        body: "Fixed",
        resolved: true,
      });
    };

    assert.deepStrictEqual(yield* respond("PRRT_1"), {});
    assert.deepStrictEqual(calls, ["permissions PRRT_1", "reply true", "resolve true"]);

    yield* Effect.flip(respond("PRRT_other"));
    assert.deepStrictEqual(calls, ["permissions PRRT_other"]);

    resolve = false;
    const { resolutionError } = yield* respond("PRRT_1");
    assert.include(resolutionError?.message, "to resolve a review conversation");
    assert.deepStrictEqual(calls, ["permissions PRRT_1", "reply true"]);
  }),
);

it.effect("routes Azure reads and writes through the requested organization's checkout", () =>
  Effect.gen(function* () {
    const seen: string[] = [];
    const service = yield* makeService({
      projects: ["org-a", "org-b"].map((organization) =>
        project({
          id: organization,
          title: organization,
          workspaceRoot: `/${organization}`,
          repository: `${organization}/project/_git/web`,
          provider: SourceControlProviderKind.make("azure-devops"),
          host: "dev.azure.com",
        }),
      ),
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          ...keyedByCanonicalKey,
          getChangeRequestSummary: (input) =>
            Effect.sync(() => {
              seen.push(`read ${input.cwd} ${input.repository}`);
              return changeRequest(7, "2026-07-02T00:00:00Z");
            }),
          runAction: (input) =>
            Effect.sync(() => {
              seen.push(`write ${input.cwd} ${input.repository}`);
            }),
        }),
      ],
    });
    const reference = {
      projectId: "org-a" as ProjectId,
      host: "dev.azure.com",
      repository: "org-b/project/_git/web",
      number: 7,
    };
    yield* service.summary(reference, { recoverTransientFailure: false });
    yield* service.runAction({ ...reference, action: "merge" });
    assert.deepStrictEqual(seen, ["read /org-b web", "write /org-b web", "read /org-b web"]);
  }),
);

it.effect.each([
  {
    host: "ssh.dev.azure.com",
    repository: "v3/org-b/project/web",
    remoteUrl: "git@ssh.dev.azure.com:v3/org-b/project/web",
  },
  {
    host: "vs-ssh.visualstudio.com",
    repository: "v3/org-b/project/web",
    remoteUrl: "git@vs-ssh.visualstudio.com:v3/org-b/project/web",
  },
  {
    host: "org-b.visualstudio.com",
    repository: "DefaultCollection/project/_git/web",
    remoteUrl: "https://org-b.visualstudio.com/DefaultCollection/project/_git/web",
  },
])("routes Azure URL reads and writes through a $host checkout", (checkout) =>
  Effect.gen(function* () {
    const seen: string[] = [];
    const target = project({
      id: "target",
      title: "target",
      workspaceRoot: "/target",
      provider: SourceControlProviderKind.make("azure-devops"),
      ...checkout,
    });
    const service = yield* makeService({
      projects: [
        ...["org-a/project/_git/web", "org-b/other-project/_git/web"].map((repository) =>
          project({
            id: repository,
            title: repository,
            workspaceRoot: `/${repository}`,
            provider: SourceControlProviderKind.make("azure-devops"),
            host: "dev.azure.com",
            repository,
          }),
        ),
        target,
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          ...keyedByCanonicalKey,
          getChangeRequestSummary: (input) =>
            Effect.sync(() => {
              seen.push(`read ${input.cwd} ${input.repository}`);
              return changeRequest(7, "2026-07-02T00:00:00Z");
            }),
          runAction: (input) =>
            Effect.sync(() => {
              seen.push(`write ${input.cwd} ${input.repository}`);
            }),
        }),
      ],
    });
    const reference = {
      projectId: "org-a/project/_git/web" as ProjectId,
      host: "dev.azure.com",
      repository: "org-b/project/_git/web",
      number: 7,
    };
    yield* service.summary(reference, { recoverTransientFailure: false });
    yield* service.runAction({ ...reference, action: "merge" });
    assert.deepStrictEqual(seen, ["read /target web", "write /target web", "read /target web"]);
  }),
);

it.effect.each([
  { case: "another organization", repository: "org-b/project/_git/web" },
  { case: "a sibling repository", repository: "org-a/project/_git/web-e2e" },
])("refuses Azure reads and writes in $case without its checkout", ({ repository }) =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "org-a",
          title: "org-a",
          workspaceRoot: "/org-a",
          repository: "org-a/project/_git/web",
          provider: SourceControlProviderKind.make("azure-devops"),
          host: "dev.azure.com",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          ...keyedByCanonicalKey,
          getChangeRequestSummary: () => Effect.die("must not read the wrong organization"),
          runAction: () => Effect.die("must not modify the wrong organization"),
        }),
      ],
    });
    const reference = {
      projectId: "org-a" as ProjectId,
      host: "dev.azure.com",
      repository,
      number: 7,
    };
    const readError = yield* Effect.flip(
      service.summary(reference, { recoverTransientFailure: false }),
    );
    const writeError = yield* Effect.flip(service.runAction({ ...reference, action: "close" }));
    for (const error of [readError, writeError]) {
      expect(error).toMatchObject({
        _tag: "PullRequestUnavailableError",
        reason: "repository-without-project",
        message: `${repository} is not a project in AgentVela. Add it as a project to read its change requests.`,
      });
    }
  }),
);

// regression: #37633 any checkout on the host routes the read, so name the host, not the repository
it.effect("names the host when no project has a checkout on it for a host-routed read", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [project({ id: "wrapper", title: "Wrapper", workspaceRoot: "/work" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getChangeRequestSummary: () => Effect.die("no checkout to read through"),
        }),
      ],
    });
    const error = yield* Effect.flip(
      service.summary(
        {
          projectId: "wrapper" as ProjectId,
          host: "gitlab.com",
          repository: "acme/web",
          number: 7,
        },
        { recoverTransientFailure: false },
      ),
    );
    assert.strictEqual(error._tag, "PullRequestUnavailableError");
    expect(error.message).not.toContain("acme/web is not a project");
    expect(error.message).toContain("gitlab.com");
  }),
);

it.effect("prefers a matching checkout over a non-repository project's directory", () =>
  Effect.gen(function* () {
    const seen: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "inbox", title: "Inbox", workspaceRoot: "/home/alex" }),
        project({ id: "repo", title: "API", workspaceRoot: "/api", repository: "acme/api" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: (input) =>
            Effect.sync(() => {
              seen.push(input.cwd);
              return changeRequest(7, "2026-07-02T00:00:00Z");
            }),
        }),
      ],
    });
    yield* service.summary(
      {
        projectId: "inbox" as ProjectId,
        host: "github.com",
        repository: "acme/api",
        number: 7,
      },
      { recoverTransientFailure: false },
    );
    assert.deepStrictEqual(seen, ["/api"]);
  }),
);

// regression: #17167 refresh linked PRs without a checkout
it.effect("requires an explicit host for a non-repository project's linked PR", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [project({ id: "inbox", title: "Inbox", workspaceRoot: "/home/alex" })],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("github"))],
    });
    const error = yield* service
      .summary(
        {
          projectId: "inbox" as ProjectId,
          repository: "acme/api",
          number: 7,
        },
        { recoverTransientFailure: false },
      )
      .pipe(Effect.flip);
    assert.strictEqual(error._tag, "PullRequestUnavailableError");
  }),
);

it.effect("refuses a review request this viewer may not make, and says what access it takes", () =>
  Effect.gen(function* () {
    let sent = false;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["ready", "draft", "close", "reopen"],
              comment: true,
              resolve: true,
              verdicts: ["comment", "approve", "request-changes"],
              requestReviewers: false,
            }),
          setReviewerRequest: () => {
            sent = true;
            return Effect.void;
          },
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.requestReviewers({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        reviewers: [{ id: "octocat", kind: "user" }],
        requested: true,
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.include(error.message, "You need write access on this repository to ask for a review.");
    assert.isFalse(sent);
  }),
);

it.effect.each(["list", "listStats"] as const)(
  "retries a replacement %s read that joins a canceled lookup",
  (operation) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const stopping = yield* Deferred.make<void>();
      const finishShutdown = yield* Deferred.make<void>();
      let hostCalls = 0;
      const lookup = Effect.gen(function* () {
        if (++hostCalls !== 1) return;
        yield* Deferred.succeed(started, undefined);
        return yield* Effect.never.pipe(
          Effect.onInterrupt(() =>
            Deferred.succeed(stopping, undefined).pipe(
              Effect.andThen(Deferred.await(finishShutdown)),
            ),
          ),
        );
      });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequests: () =>
              lookup.pipe(
                Effect.as({
                  items: [changeRequest(1, "2026-07-02T00:00:00Z")],
                  truncated: false,
                  continues: false,
                }),
              ),
            listChangeRequestStats: () =>
              lookup.pipe(
                Effect.as([{ repository: "acme/web", number: 1, additions: 3, deletions: 1 }]),
              ),
          }),
        ],
      });
      const read =
        operation === "list"
          ? service
              .list({ state: "open" })
              .pipe(Effect.map((result) => result.entries.map((entry) => entry.number)))
          : service
              .listStats({
                refs: [{ projectId: "p1" as ProjectId, repository: "acme/web", number: 1 }],
              })
              .pipe(Effect.map((result) => result.stats.map((stat) => stat.number)));
      const original = yield* Effect.forkScoped(read);
      yield* Deferred.await(started);
      const cancellation = yield* Effect.forkScoped(Fiber.interrupt(original));
      yield* Deferred.await(stopping);
      const replacement = yield* Effect.forkScoped(read, { startImmediately: true });
      yield* Deferred.succeed(finishShutdown, undefined);
      yield* Fiber.join(cancellation);
      const canceled = yield* Fiber.await(original);
      assert.isTrue(Exit.isFailure(canceled));
      if (Exit.isFailure(canceled)) assert.isTrue(Cause.hasInterruptsOnly(canceled.cause));
      assert.deepStrictEqual(yield* Fiber.join(replacement), [1]);
      assert.strictEqual(hostCalls, 2);
    }),
);

it.effect("shares one cold viewer lookup across distinct concurrent lists", () =>
  Effect.gen(function* () {
    let viewerCalls = 0;
    let listCalls = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: () =>
            Effect.sync(() => {
              viewerCalls += 1;
            }).pipe(Effect.andThen(Effect.yieldNow), Effect.as("bilal")),
          listChangeRequests: () =>
            Effect.sync(() => {
              listCalls += 1;
              return { items: [], truncated: false, continues: true };
            }),
        }),
      ],
    });

    yield* Effect.forEach(
      ["all", "authored", "reviewing"],
      (involvement) =>
        service.list({
          state: "open",
          involvement: involvement as "all" | "authored" | "reviewing",
        }),
      { concurrency: "unbounded" },
    );

    assert.strictEqual(viewerCalls, 1);
    assert.strictEqual(listCalls, 3);
  }),
);

it.effect("a listing narrowed to some projects is its own cache entry", () =>
  Effect.gen(function* () {
    const asked: ReadonlyArray<string>[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequestsAcross: (input) => {
            asked.push(input.repositories);
            return Effect.succeed({
              items: input.repositories.map((repository, index) =>
                batchedChangeRequest(index + 1, repository, "2026-07-02T00:00:00Z"),
              ),
              truncated: false,
            });
          },
        }),
      ],
    });

    yield* service.list({ state: "open" });
    const narrowed = yield* service.list({ state: "open", projectIds: ["p2" as ProjectId] });

    assert.deepStrictEqual(asked, [["acme/web", "acme/docs"], ["acme/docs"]]);
    assert.deepStrictEqual(
      narrowed.entries.map((entry) => entry.repository),
      ["acme/docs"],
    );

    yield* service.list({ state: "open", projectIds: ["p2" as ProjectId] });
    assert.strictEqual(asked.length, 2);
  }),
);

it.effect(
  "keeps listing freshness tied to read start when filtered reads finish out of order",
  () =>
    Effect.gen(function* () {
      const olderStarted = yield* Deferred.make<void>();
      const releaseOlder = yield* Deferred.make<void>();
      let reads = 0;
      const updatedAt = "2026-07-02T00:00:00Z";
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequests: ({ filters }) =>
              Effect.gen(function* () {
                reads += 1;
                const older = filters?.checks === "failing";
                if (older) {
                  yield* Deferred.succeed(olderStarted, undefined);
                  yield* Deferred.await(releaseOlder);
                }
                return {
                  items: [
                    {
                      ...changeRequest(1, updatedAt),
                      checksState: older ? ("failing" as const) : ("passing" as const),
                      mergeability: older ? ("mergeable" as const) : ("conflicting" as const),
                    },
                  ],
                  truncated: false,
                  continues: false,
                };
              }),
          }),
        ],
      });
      const olderInput = { state: "open" as const, filters: { checks: "failing" as const } };
      const newerInput = { state: "open" as const, filters: { checks: "passing" as const } };

      const olderRead = yield* service.list(olderInput).pipe(Effect.forkChild());
      yield* Deferred.await(olderStarted);
      yield* TestClock.adjust("1 second");
      const newer = yield* service.list(newerInput);
      yield* Deferred.succeed(releaseOlder, undefined);
      const older = yield* Fiber.join(olderRead);

      assert.strictEqual(older.entries[0]?.checksState, "failing");
      assert.strictEqual(older.entries[0]?.mergeability, "mergeable");
      assert.strictEqual(newer.entries[0]?.checksState, "passing");
      assert.strictEqual(newer.entries[0]?.mergeability, "conflicting");
      assert.strictEqual(typeof older.entries[0]?.observedAt, "number");
      assert.strictEqual(typeof newer.entries[0]?.observedAt, "number");
      assert.isBelow(older.entries[0]!.observedAt!, newer.entries[0]!.observedAt!);

      const cachedOlder = yield* service.list(olderInput);
      assert.strictEqual(cachedOlder.entries[0]?.observedAt, older.entries[0]?.observedAt);
      assert.strictEqual(reads, 2);
    }),
);

it.effect("does not revive old summaries when project epochs are evicted", () =>
  Effect.gen(function* () {
    let title = "old";
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () => Effect.succeed({ ...hostedChangeRequest("body"), title }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    assert.strictEqual((yield* service.summary(ref))?.title, "old");
    title = "new";
    yield* service.refreshAfterTurn(ref.projectId);
    assert.strictEqual((yield* service.summary(ref))?.title, "new");
    for (let index = 0; index < 2048; index++)
      yield* service.refreshAfterTurn(`project-${index}` as ProjectId);
    assert.strictEqual((yield* service.summary(ref))?.title, "new");
  }),
);

it.effect("a finished turn leaves another project's cached listing in place", () =>
  Effect.gen(function* () {
    const reads: string[] = [];
    let forgotten = 0;
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "api", workspaceRoot: "/b", repository: "acme/api" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) => {
            reads.push(repository);
            return Effect.succeed({ items: [], truncated: false, continues: false });
          },
          forgetListedChangeRequests: Effect.sync(() => void forgotten++),
        }),
      ],
    });
    const webListing = { state: "open" as const, projectId: "p1" as ProjectId };
    const everyListing = { state: "open" as const };

    yield* service.list(webListing);
    yield* service.list(everyListing);
    reads.length = 0;
    yield* service.refreshAfterTurn("p2" as ProjectId);
    yield* service.list(webListing);
    yield* service.list(everyListing);
    assert.deepStrictEqual(reads, []);

    yield* service.refreshAfterTurn("p2" as ProjectId, { pushed: true });
    yield* service.list(everyListing);
    assert.deepStrictEqual(reads.toSorted(), ["acme/api", "acme/web"]);

    // Only somebody who refreshes makes the provider ask for rows again that did not move.
    assert.strictEqual(forgotten, 0);
    yield* service.invalidate({});
    assert.strictEqual(forgotten, 1);
  }),
);

it.effect("a refresh or a finished turn drops the provider's own change request reads", () =>
  Effect.gen(function* () {
    const forgotten: Array<{ readonly repository: string; readonly number?: number } | undefined> =
      [];
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: "gitlab",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          forgetChangeRequestReads: (scope) => Effect.sync(() => void forgotten.push(scope)),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    yield* service.invalidate({ reference });
    yield* service.refreshAfterTurn(reference.projectId);
    yield* service.invalidate({});

    assert.deepStrictEqual(forgotten, [
      { repository: "acme/web", number: 1 },
      undefined,
      undefined,
    ]);
  }),
);

it.effect("a read during a refresh cannot keep the provider's old change request", () =>
  Effect.gen(function* () {
    let hostTitle = "old";
    let held: string | undefined;
    let gate:
      | { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
      | undefined;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: "gitlab",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getChangeRequest: () =>
            Effect.sync(() => {
              held ??= hostTitle;
              return { ...hostedChangeRequest("body"), title: held };
            }),
          forgetChangeRequestReads: () =>
            Effect.gen(function* () {
              if (gate !== undefined) {
                yield* Deferred.succeed(gate.entered, undefined);
                yield* Deferred.await(gate.release);
              }
              held = undefined;
            }),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const refreshWithReadInBetween = (refresh: Effect.Effect<void>) =>
      Effect.gen(function* () {
        gate = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
        const running = yield* refresh.pipe(Effect.forkChild());
        yield* Deferred.await(gate.entered);
        yield* service.detail(reference);
        yield* Deferred.succeed(gate.release, undefined);
        yield* Fiber.join(running);
        gate = undefined;
      });

    assert.strictEqual((yield* service.detail(reference)).title, "old");
    hostTitle = "after turn";
    yield* refreshWithReadInBetween(service.refreshAfterTurn(reference.projectId));
    assert.strictEqual((yield* service.detail(reference)).title, "after turn");

    hostTitle = "after refresh";
    yield* refreshWithReadInBetween(service.invalidate({ reference }));
    assert.strictEqual((yield* service.detail(reference)).title, "after refresh");
  }),
);

it.effect("close, reopen, and manual refresh invalidate the state returned to readers", () =>
  Effect.gen(function* () {
    let hostCalls = 0;
    let state: "open" | "closed" = "open";
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            Effect.succeed({ ...changeRequest(1, "2026-09-16T00:00:00.000Z"), state }),
          runAction: (input) =>
            Effect.sync(() => {
              state = input.action === "close" ? "closed" : "open";
            }),
          listChangeRequests: () => {
            hostCalls += 1;
            return Effect.succeed({ items: [], truncated: false, continues: false });
          },
        }),
      ],
    });

    yield* service.refreshAfterTurn(reference.projectId);
    yield* service.list({ state: "open" });
    assert.strictEqual((yield* service.summary(reference)).state, "open");
    for (const action of ["close", "reopen"] as const) {
      const refreshed = yield* service.subscribeRefreshes.pipe(
        Stream.drop(1),
        Stream.take(1),
        Stream.mapEffect(() =>
          Effect.gen(function* () {
            yield* service.list({ state: "open" });
            return yield* service.summary(reference);
          }),
        ),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* service.runAction({ ...reference, action });
      assert.strictEqual(
        Option.getOrThrow(yield* Fiber.join(refreshed)).state,
        action === "close" ? "closed" : "open",
      );
    }
    assert.strictEqual(hostCalls, 3);

    state = "closed";
    yield* service.invalidate({}, { notifyReaders: true });
    assert.strictEqual((yield* service.summary(reference)).state, "closed");
  }),
);

it.effect("a refused merge notifies readers so they re-read the conflicting state", () =>
  Effect.gen(function* () {
    let mergeable = true;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            Effect.succeed({
              ...changeRequest(1, "2026-09-16T00:00:00.000Z"),
              mergeability: mergeable ? "mergeable" : "conflicting",
            }),
          runAction: () =>
            Effect.suspend(() => {
              mergeable = false;
              return Effect.fail(
                new PullRequestProviderError({
                  provider: SourceControlProviderKind.make("github"),
                  operation: "runAction",
                  reason: "failed",
                  detail: "Pull Request has merge conflicts",
                }),
              );
            }),
        }),
      ],
    });

    assert.strictEqual((yield* service.summary(reference)).mergeability, "mergeable");
    const refreshed = yield* service.subscribeRefreshes.pipe(
      Stream.take(1),
      Stream.mapEffect(() => service.summary(reference)),
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.flip(service.runAction({ ...reference, action: "merge" }));
    assert.strictEqual(Option.getOrThrow(yield* Fiber.join(refreshed)).mergeability, "conflicting");
  }),
);

it.effect("reads a host's repositories in one search, and files the rows back under each", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const separately: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "web", workspaceRoot: "/b", repository: "acme/web" }),
        project({
          id: "p3",
          title: "on gitlab",
          workspaceRoot: "/c",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) => {
            separately.push(repository);
            return Effect.succeed({ items: [], truncated: false, continues: true });
          },
          listChangeRequestsAcross: (input) => {
            asked.push(input.repositories);
            return Effect.succeed({
              items: [
                batchedChangeRequest(1, "acme/web", "2026-07-03T00:00:00Z"),
                batchedChangeRequest(2, "pingdotgg/t3code", "2026-07-02T00:00:00Z"),
              ],
              truncated: false,
            });
          },
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: ({ repository }) => {
            separately.push(repository);
            return Effect.succeed({
              items: [changeRequest(3, "2026-07-01T00:00:00Z")],
              truncated: false,
              continues: true,
            });
          },
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(asked, [["pingdotgg/t3code", "acme/web"]]);
    assert.deepStrictEqual(separately, ["group/project"]);
    assert.deepStrictEqual(
      result.entries.map((entry) => [entry.projectId, entry.number]),
      [
        ["p2", 1],
        ["p1", 2],
        ["p3", 3],
      ],
    );
  }),
);
it.effect("carries every repository of a slice on from the oldest row in it", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "web", workspaceRoot: "/b", repository: "acme/web" }),
        project({ id: "p3", title: "docs", workspaceRoot: "/c", repository: "acme/docs" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequestsAcross: () =>
            Effect.succeed({
              items: [
                batchedChangeRequest(1, "acme/web", "2026-07-03T00:00:00Z"),
                batchedChangeRequest(2, "pingdotgg/t3code", "2026-07-02T00:00:00Z"),
                batchedChangeRequest(3, "acme/web", "2026-07-02T00:00:00Z"),
              ],
              truncated: true,
              unresolved: ["acme/docs"],
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.isTrue(result.truncated);
    assert.deepStrictEqual(result.nextCursors, {
      "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|1|2",
      "github.com acme/web": "2026-07-02T00:00:00Z|2|3",
    });
  }),
);
it.effect("carries a slice on without sending the rows it already sent", () =>
  Effect.gen(function* () {
    const cursors: Array<unknown> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequestsAcross: (input) => {
            cursors.push(input.cursor);
            return Effect.succeed({
              items: [
                batchedChangeRequest(3, "acme/web", "2026-07-02T00:00:00Z"),
                batchedChangeRequest(4, "acme/web", "2026-07-02T00:00:00Z"),
              ],
              truncated: true,
            });
          },
        }),
      ],
    });

    const result = yield* service.list({
      state: "open",
      cursors: { "github.com acme/web": "2026-07-02T00:00:00Z|1|3" },
    });

    assert.deepStrictEqual(cursors, [
      {
        updatedBefore: "2026-07-02T00:00:00Z",
        delivered: 1,
        seenAt: [{ repository: "acme/web", number: 3 }],
      },
    ]);
    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [4],
    );
    assert.deepStrictEqual(result.nextCursors, {
      "github.com acme/web": "2026-07-02T00:00:00Z|2|3,4",
    });
  }),
);
it.effect("reads a workspace larger than one search in chunks, and merges them", () =>
  Effect.gen(function* () {
    const asked: Array<number> = [];
    const service = yield* makeService({
      projects: Array.from({ length: 101 }, (_, index) =>
        project({
          id: `p${index}`,
          title: `repo ${index}`,
          workspaceRoot: `/w${index}`,
          repository: `acme/repo${index}`,
        }),
      ),
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequestsAcross: (input) => {
            asked.push(input.repositories.length);
            return Effect.succeed({
              items: input.repositories.map((repository, index) =>
                batchedChangeRequest(index + 1, repository, "2026-07-02T00:00:00Z"),
              ),
              truncated: false,
            });
          },
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(asked, [100, 1]);
    assert.strictEqual(result.entries.length, 101);
  }),
);
it.effect("asks on its own for a repository a search could not vouch for", () =>
  Effect.gen(function* () {
    const separately: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) => {
            separately.push(repository);
            return repository === "acme/docs"
              ? Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "listChangeRequests",
                    reason: "rate-limited",
                    detail: "HTTP 429",
                  }),
                )
              : Effect.succeed({ items: [], truncated: false, continues: true });
          },
          listChangeRequestsAcross: () =>
            Effect.succeed({
              items: [batchedChangeRequest(1, "acme/web", "2026-07-03T00:00:00Z")],
              truncated: false,
              unresolved: ["acme/docs"],
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(separately, ["acme/docs"]);
    assert.deepStrictEqual(result.errors, [
      {
        projectId: "p2" as ProjectId,
        projectTitle: "docs",
        message: "acme/docs could not be read due to a rate limit. Try again later.",
      },
    ]);
    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [1],
    );
  }),
);
it.effect("believes a search's silence about a repository it vouches for", () =>
  Effect.gen(function* () {
    const separately: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) => {
            separately.push(repository);
            return Effect.succeed({ items: [], truncated: false, continues: true });
          },
          listChangeRequestsAcross: () =>
            Effect.succeed({
              items: [batchedChangeRequest(1, "acme/web", "2026-07-03T00:00:00Z")],
              truncated: false,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(separately, []);
    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [1],
    );
  }),
);
it.effect("fills in the line counts for the rows it is given", () =>
  Effect.gen(function* () {
    const asked: Array<unknown> = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({
          id: "p2",
          title: "on gitlab",
          workspaceRoot: "/b",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequestStats: (input) => {
            asked.push(input.changeRequests);
            return Effect.succeed([
              { repository: "acme/web", number: 1, additions: 12, deletions: 3 },
            ]);
          },
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab")),
      ],
    });

    const result = yield* service.listStats({
      refs: [
        { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 },
        { projectId: "p1" as ProjectId, repository: "acme/web", number: 2 },
        { projectId: "p2" as ProjectId, repository: "group/project", number: 3 },
        { projectId: "p1" as ProjectId, repository: "evil/repo", number: 4 },
      ],
    });

    assert.deepStrictEqual(asked, [
      [
        { repository: "acme/web", number: 1 },
        { repository: "acme/web", number: 2 },
      ],
    ]);
    assert.deepStrictEqual(result.stats, [
      {
        projectId: "p1" as ProjectId,
        host: "github.com",
        repository: "acme/web",
        number: 1,
        additions: 12,
        deletions: 3,
      },
    ]);
  }),
);

it.effect("reads the fresh diff when detail or summary discovers a changed revision", () =>
  Effect.gen(function* () {
    const summaryStarted = yield* Deferred.make<void>();
    const releaseSummary = yield* Deferred.make<void>();
    let revision = "2026-07-02T00:00:00Z";
    let patch = "old patch";
    let diffCalls = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.sync(() => ({ ...hostedChangeRequest("body"), updatedAt: revision })),
          getChangeRequestSummary: () =>
            Effect.gen(function* () {
              const result = changeRequest(1, revision);
              yield* Deferred.succeed(summaryStarted, undefined);
              yield* Deferred.await(releaseSummary);
              return result;
            }),
          getDiff: () =>
            Effect.sync(() => {
              diffCalls += 1;
              return { patch, truncated: false, nextCursor: null };
            }),
        }),
      ],
    });

    const coldSummary = yield* service.summary(reference).pipe(Effect.forkChild());
    yield* Deferred.await(summaryStarted);
    yield* service.detail(reference);
    assert.strictEqual((yield* service.diff(reference)).patch, "old patch");
    revision = "2026-07-02T00:01:00Z";
    patch = "new patch";
    yield* TestClock.adjust("61 seconds");
    yield* service.detail(reference);
    yield* Effect.yieldNow;
    assert.strictEqual((yield* service.detail(reference)).updatedAt, revision);
    yield* Deferred.succeed(releaseSummary, undefined);
    yield* Fiber.join(coldSummary);
    yield* service.summary(reference, { recoverTransientFailure: false });
    assert.strictEqual((yield* service.diff(reference)).patch, "new patch");
    assert.strictEqual(diffCalls, 2);

    revision = "2026-07-02T00:02:00Z";
    patch = "summary-discovered patch";
    yield* TestClock.adjust("61 seconds");
    yield* service.summary(reference, { recoverTransientFailure: false });
    assert.strictEqual((yield* service.diff(reference)).patch, patch);
    assert.strictEqual(diffCalls, 3);
  }),
);

it.effect("keeps a withheld file's read out of the page's cached diff", () =>
  Effect.gen(function* () {
    const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
      getDiff: (input) =>
        Effect.succeed({
          patch: input.path === undefined ? "page" : `file ${input.path}`,
          truncated: input.path === undefined,
          nextCursor: null,
        }),
    });
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [provider],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 10 };
    assert.strictEqual((yield* service.diff(ref)).patch, "page");
    assert.strictEqual(
      (yield* service.diff({ ...ref, path: "sdk.patch" })).patch,
      "file sdk.patch",
    );
    assert.strictEqual((yield* service.diff(ref)).patch, "page");

    // A host that would answer with its whole diff must not be cached as one file's.
    const wholeDiffOnly = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        { ...provider, capabilities: { ...provider.capabilities, withheldFileDiff: false } },
      ],
    });
    const error = yield* Effect.flip(wholeDiffOnly.diff({ ...ref, path: "sdk.patch" }));
    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("keeps routed reads separate when the GitHub account changes", () =>
  Effect.gen(function* () {
    for (const operation of ["summary", "detail", "checks", "diff", "filesViewed"] as const) {
      let failing = false;
      let calls = 0;
      const read = () =>
        Effect.suspend(() => {
          calls += 1;
          return failing
            ? Effect.fail(requestFailed)
            : Effect.succeed(hostedChangeRequest("account A content"));
        });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            capabilities: {
              ...fakePullRequestProvider(SourceControlProviderKind.make("github")).capabilities,
              viewedFiles: "host",
            },
            getFilesViewed: () =>
              read().pipe(
                Effect.as({
                  files: [{ path: "private.ts", state: "viewed" as const }],
                  truncated: false,
                }),
              ),
            getChangeRequestSummary: read,
            getChangeRequestChecks: read,
            getChangeRequest: read,
            getDiff: () =>
              read().pipe(
                Effect.as({ patch: "private patch", truncated: false, nextCursor: null }),
              ),
          }),
        ],
      });
      const readOperation = (input: Parameters<typeof service.diff>[0]) =>
        // @effect-diagnostics-next-line unnecessaryEffectGen:off - the generator unifies the per-operation union of Effect types, which Effect.asVoid cannot infer through.
        Effect.gen(function* () {
          yield* service[operation](input);
        });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      yield* readOperation({ ...reference, expectedAccountId: "101" });
      failing = true;

      for (const allowStale of [false, true]) {
        const error = yield* Effect.flip(
          readOperation({ ...reference, expectedAccountId: "202", allowStale }),
        );
        assert.strictEqual(error._tag, "PullRequestOperationError");
      }
      assert.strictEqual(calls, 3);
    }
  }),
);

it.effect("isolates routed caches for two credentials belonging to the same account", () =>
  Effect.gen(function* () {
    for (const operation of [
      "summary",
      "detail",
      "checks",
      "diff",
      "preview",
      "filesViewed",
    ] as const) {
      let credential = "broad";
      let calls = 0;
      const read = () =>
        Effect.suspend(() => {
          calls += 1;
          return credential === "broad"
            ? Effect.succeed(hostedChangeRequest("private content"))
            : Effect.fail(requestFailed);
        });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            capabilities: {
              ...fakePullRequestProvider(SourceControlProviderKind.make("github")).capabilities,
              viewedFiles: "host",
            },
            getFilesViewed: () =>
              read().pipe(
                Effect.as({
                  files: [{ path: "private.ts", state: "viewed" as const }],
                  truncated: false,
                }),
              ),
            withVerifiedCredential: (_, use) =>
              Effect.suspend(() =>
                use({
                  accountId: "101",
                  viewer: "octocat",
                  credentialFingerprint: credential,
                }),
              ),
            getChangeRequest: read,
            getChangeRequestChecks: read,
            getChangeRequestSummary: read,
            getDiff: () =>
              read().pipe(
                Effect.as({ patch: "private patch", truncated: false, nextCursor: null }),
              ),
            getChangeRequestPreview: read,
          }),
        ],
      });
      const readOperation = (input: Parameters<typeof service.diff>[0]) =>
        // @effect-diagnostics-next-line unnecessaryEffectGen:off - the generator unifies the per-operation union of Effect types, which Effect.asVoid cannot infer through.
        Effect.gen(function* () {
          yield* service[operation](input);
        });
      const reference = {
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        host: "github.com",
        expectedAccountId: "101",
      };
      if (operation === "checks") {
        yield* service.withRoutingCredential(reference, service.detail(reference));
      }
      yield* service.withRoutingCredential(reference, readOperation(reference));
      credential = "restricted";
      for (const allowStale of [false, true]) {
        const error = yield* Effect.flip(
          service.withRoutingCredential(reference, readOperation({ ...reference, allowStale })),
        );
        assert.strictEqual(error._tag, "PullRequestOperationError");
      }
      assert.strictEqual(calls, 3);
    }
  }),
);

it.effect("rejects mismatched routing credentials before use and preserves action errors", () =>
  Effect.gen(function* () {
    let operations = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getRoutingIdentity: () => Effect.succeed({ accountId: "101", viewer: "octocat" }),
          withVerifiedCredential: (_, use) =>
            use({
              accountId: "101",
              viewer: "octocat",
              credentialFingerprint: "credential-a",
            }),
        }),
      ],
    });
    const reference = {
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
      host: "github.com",
      expectedAccountId: "202",
    };
    const actionError = new PullRequestOperationError({
      operation: "runAction",
      detail: "ambiguous",
    });
    const operation = Effect.sync(() => {
      operations += 1;
    }).pipe(Effect.andThen(Effect.fail(actionError)));
    const rejected = yield* Effect.flip(service.withRoutingCredential(reference, operation));
    assert.strictEqual(rejected._tag, "PullRequestOperationError");
    if (rejected._tag === "PullRequestOperationError")
      assert.strictEqual(rejected.operation, "routeIdentity");
    assert.strictEqual(operations, 0);
    assert.strictEqual(
      yield* Effect.flip(
        service.withRoutingCredential({ ...reference, expectedAccountId: "101" }, operation),
      ),
      actionError,
    );
    assert.strictEqual(operations, 1);
    assert.deepStrictEqual(yield* service.routingIdentity({ host: "github.com" }), {
      accountId: "101",
      viewer: "octocat",
      host: "github.com",
      provider: "github",
    });
  }),
);

it.effect(
  "opening detail preserves enriched linked summaries and updates draft and diff fields",
  () =>
    Effect.gen(function* () {
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequestSummary: () =>
              Effect.succeed({
                ...changeRequest(1, "2026-07-02T00:00:00Z"),
                isDraft: true,
                rebaseRequired: false,
                reviewDecision: "approved",
                checksState: "passing",
              }),
            getChangeRequest: () =>
              Effect.succeed({
                ...hostedChangeRequest("body", 14),
                deletions: 3,
                changedFiles: 5,
                mergeability: "conflicting",
                rebaseRequired: true,
              }),
          }),
        ],
      });
      yield* service.summary(reference);
      const detail = yield* service.detail(reference);
      const summary = yield* service.summary(reference);
      assert.strictEqual(detail.rebaseRequired, true);
      assert.strictEqual(summary.rebaseRequired, true);
      assert.strictEqual(summary.isDraft, false);
      assert.deepStrictEqual(summary.author, detail.author);
      assert.strictEqual(summary.additions, 14);
      assert.strictEqual(summary.deletions, 3);
      assert.strictEqual(summary.changedFiles, 5);
      assert.strictEqual(summary.mergeability, "conflicting");
      assert.strictEqual(summary.reviewDecision, "approved");
      assert.strictEqual(summary.checksState, "passing");
    }),
);

it.effect("preserves merge queue removal details from the provider", () =>
  Effect.gen(function* () {
    const removal = { id: "RMQE_1", removedAt: "2026-07-02T00:00:00Z", reason: "CI failed" };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.succeed({ ...hostedChangeRequest("body"), mergeQueueRemoval: removal }),
        }),
      ],
    });
    const detail = yield* service.detail({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
    });
    assert.deepStrictEqual(detail.mergeQueueRemoval, removal);
  }),
);

it.effect("notifies linked threads when detail changes draft status in either direction", () =>
  Effect.gen(function* () {
    let isDraft = true;
    let updatedAt = "2026-07-02T00:00:00Z";
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.sync(() => ({ ...hostedChangeRequest("body"), isDraft, updatedAt })),
        }),
      ],
    });
    const changes = yield* service.subscribeStateChanges;
    const read = () => service.detail({ ...reference, allowStale: false });
    yield* read();
    yield* read();
    isDraft = false;
    yield* service.invalidate({ reference });
    yield* read();
    yield* read();
    isDraft = true;
    yield* service.invalidate({ reference });
    yield* read();

    isDraft = false;
    updatedAt = "2026-07-01T00:00:00Z";
    yield* service.invalidate({ reference });
    yield* read();

    // A different PR ends collection after all the synchronous notifications above.
    yield* service.reportState({ reference: { ...reference, number: 2 }, state: "open" });
    const events = yield* Stream.runCollect(
      changes.pipe(Stream.takeUntil((event) => event.number === 2, { excludeLast: true })),
    );
    assert.deepStrictEqual(events, [
      { host: "github.com", repository: "acme/web", number: 1 },
      { host: "github.com", repository: "acme/web", number: 1 },
      { host: "github.com", repository: "acme/web", number: 1 },
    ]);
  }),
);

it.effect("deduplicates routed PR reports without dropping draft changes", () =>
  Effect.gen(function* () {
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("github"))],
    });
    const changes = yield* service.subscribeStateChanges;
    for (const isDraft of [true, true, false, false, true]) {
      yield* service.reportState({ reference, state: "open", isDraft });
    }
    yield* service.reportState({ reference, state: "open" });
    yield* service.reportState({ reference, state: "open" });
    yield* service.reportState({ reference: { ...reference, number: 2 }, state: "open" });
    const events = yield* Stream.runCollect(
      changes.pipe(Stream.takeUntil((event) => event.number === 2, { excludeLast: true })),
    );
    assert.deepStrictEqual(
      events.map((event) => event.number),
      [1, 1, 1, 1],
    );
  }),
);

it.effect.each(["github", "azure-devops"])(
  "reuses fresh %s detail checks without extending their refresh interval on detail cache hits",
  (provider) =>
    Effect.gen(function* () {
      let reads = 0;
      const repository = provider === "azure-devops" ? "web" : "acme/web";
      const reference = { projectId: "p1" as ProjectId, repository, number: 1 };
      const service = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "web",
            workspaceRoot: "/a",
            repository,
            provider,
            ...(provider === "azure-devops" ? { host: "dev.azure.com" } : {}),
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make(provider), {
            getChangeRequest: () =>
              Effect.succeed({
                ...hostedChangeRequest("Description"),
                checks: [
                  {
                    name: "build",
                    status: provider === "github" ? "action-required" : "success",
                    description: null,
                    url: null,
                  },
                ],
                ...(provider === "github" ? { workflowApprovalsRequired: 1 } : {}),
              }),
            getChangeRequestChecks: () =>
              Effect.sync(() => {
                reads += 1;
                return { state: "closed" as const, checks: [] };
              }),
          }),
        ],
      });
      yield* TestClock.setTime(1_000);
      const detail = yield* service.detail(reference);
      expect(yield* service.checks(reference)).toEqual({
        state: detail.state,
        checks: detail.checks,
        observedAt: detail.observedAt,
        ...(provider === "github" ? { workflowApprovalsRequired: 1 } : {}),
      });
      expect(reads).toBe(0);
      yield* TestClock.adjust("16 seconds");
      yield* service.detail(reference);
      expect(yield* service.checks(reference)).toMatchObject({
        state: "closed",
        observedAt: 17_000,
      });
      expect(reads).toBe(1);
      yield* service.detail(reference);
      expect((yield* service.checks(reference))?.state).toBe("closed");
      expect(reads).toBe(1);
    }),
);

it.effect("asks Azure for checks when its detail came back with none", () =>
  Effect.gen(function* () {
    let reads = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "web", number: 1 };
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "web",
          provider: "azure-devops",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          getChangeRequest: () => Effect.succeed(hostedChangeRequest("Description")),
          getChangeRequestChecks: () =>
            Effect.sync(() => {
              reads += 1;
              return { state: "open" as const, checks: [] };
            }),
        }),
      ],
    });
    yield* service.detail(reference);
    yield* service.checks(reference);
    expect(reads).toBe(1);
  }),
);

it.effect("shares artifact reads only for the same page and revision", () =>
  Effect.gen(function* () {
    let reads = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestArtifacts: () =>
            Effect.sync(() => {
              reads += 1;
              return { items: [], hasNextPage: false };
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1, page: 1 };
    yield* Effect.all([service.artifacts(ref), service.artifacts(ref)], { concurrency: 2 });
    yield* service.artifacts(ref);
    expect(reads).toBe(1);
    yield* service.artifacts({ ...ref, page: 2 });
    yield* service.artifacts({ ...ref, headSha: "a".repeat(40) });
    expect(reads).toBe(3);
  }),
);

it.effect("preserves check observation time on cache hits and advances it on refresh", () =>
  Effect.gen(function* () {
    let reads = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestChecks: () =>
            Effect.sync(() => {
              reads += 1;
              return { state: "open" as const, checks: [] };
            }),
        }),
      ],
    });
    yield* TestClock.setTime(1_000);
    const first = yield* service.checks(reference);
    expect(first).toMatchObject({ observedAt: 1_000 });
    yield* TestClock.adjust("1 second");
    expect(yield* service.checks(reference)).toEqual(first);
    expect(reads).toBe(1);
    yield* TestClock.adjust("15 seconds");
    expect(yield* service.checks(reference)).toMatchObject({ observedAt: 17_000 });
    expect(reads).toBe(2);
  }),
);

it.effect("reuses an observed merged state for strict settlement reads", () =>
  Effect.gen(function* () {
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.succeed({
              ...hostedChangeRequest("merged body", 4),
              state: "merged",
              updatedAt: "2026-07-03T00:00:00Z",
            }),
          getChangeRequestSummary: () => Effect.die("strict merged state must not refresh"),
        }),
      ],
    });

    yield* service.detail(reference);

    const summary = yield* service.summary(reference, { recoverTransientFailure: false });
    assert.strictEqual(summary.state, "merged");
    assert.strictEqual(summary.updatedAt, "2026-07-03T00:00:00Z");
  }),
);

it.effect("does not let a stale detail reopen overwrite a fresher linked summary", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    let detailCalls = 0;
    let summaryTitle = "old title";
    let summaryState: "open" | "merged" = "open";
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.gen(function* () {
              detailCalls += 1;
              if (detailCalls > 1) yield* Deferred.await(gate);
              return hostedChangeRequest("old body", 4);
            }),
          getChangeRequestSummary: () =>
            Effect.succeed({
              ...changeRequest(1, "2026-07-02T00:00:00Z"),
              title: summaryTitle,
              state: summaryState,
            }),
        }),
      ],
    });

    const first = yield* service.detail(reference);
    assert.strictEqual(first.title, "Change request 1");

    summaryTitle = "merged title";
    summaryState = "merged";
    yield* TestClock.adjust("61 seconds");
    const settled = yield* service.summary(reference, { recoverTransientFailure: false });
    assert.strictEqual(settled.title, "merged title");
    assert.strictEqual(settled.state, "merged");

    yield* TestClock.adjust("16 seconds");
    const stale = yield* service.detail(reference);
    assert.strictEqual(stale.title, "Change request 1");
    yield* Effect.yieldNow;

    const display = yield* service.summary(reference);
    assert.strictEqual(display.title, "merged title");
    assert.strictEqual(display.state, "merged");
    assert.strictEqual(detailCalls, 2);

    summaryTitle = "updated after merge";
    yield* TestClock.adjust("61 seconds");
    assert.strictEqual((yield* service.summary(reference)).title, "merged title");
    const refreshed = yield* service.summary({ ...reference, allowStale: false });
    assert.strictEqual(refreshed.title, "updated after merge");
    assert.strictEqual(refreshed.state, "merged");
  }),
);

it.effect("takes the checks of a detail read that runs, unless it fails or is too old", () =>
  Effect.gen(function* () {
    let checksReads = 0;
    let failing = false;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const check = { name: "Test", status: "success" as const, description: null, url: null };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.sleep("1 second").pipe(
              Effect.andThen(
                Effect.suspend(() =>
                  failing
                    ? Effect.fail(requestFailed)
                    : Effect.succeed({ ...hostedChangeRequest("Body"), checks: [check] }),
                ),
              ),
            ),
          getChangeRequestChecks: () =>
            Effect.sync(() => {
              checksReads += 1;
              return { state: "open" as const, checks: [] };
            }),
        }),
      ],
    });
    const startDetail = Effect.gen(function* () {
      yield* Effect.forkChild(Effect.exit(service.detail({ ...reference, allowStale: false })));
      yield* TestClock.adjust("500 millis");
    });
    const checksMeanwhile = Effect.gen(function* () {
      yield* startDetail;
      const checks = yield* Effect.forkChild(service.checks(reference));
      yield* TestClock.adjust("500 millis");
      return yield* Fiber.join(checks);
    });

    // They are from 0 s, when the detail read started, so a newer answer still wins over them.
    expect(yield* checksMeanwhile).toMatchObject({ checks: [check], observedAt: 0 });
    // Asked for at 0.5 s, they last until 15.5 s, like checks that were read then.
    yield* TestClock.adjust("14400 millis");
    yield* service.checks(reference);
    expect(checksReads).toBe(0);
    yield* TestClock.adjust("200 millis");
    yield* service.checks(reference);
    expect(checksReads).toBe(1);

    yield* service.invalidate({ reference });
    failing = true;
    expect(yield* checksMeanwhile).toMatchObject({ checks: [] });
    expect(checksReads).toBe(2);

    yield* service.invalidate({ reference });
    yield* startDetail;
    yield* service.invalidate({ reference });
    yield* service.checks(reference);
    expect(checksReads).toBe(3);
  }),
);

it.effect("keeps a row of a host that ignored the filters if any name of a label group holds", () =>
  Effect.gen(function* () {
    const sized = (number: number, updatedAt: string, ...names: ReadonlyArray<string>) => ({
      ...changeRequest(number, updatedAt),
      labels: names.map((name) => ({ name, color: null })),
    });
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [
                sized(1, "2026-07-04T00:00:00Z", "size:S", "bug"),
                sized(2, "2026-07-03T00:00:00Z", "size:XS", "bug"),
                sized(3, "2026-07-02T00:00:00Z", "size:L", "bug"),
                sized(4, "2026-07-01T00:00:00Z", "size:S"),
              ],
              truncated: false,
              continues: false,
            }),
        }),
      ],
    });

    const result = yield* service.list({
      state: "open",
      filters: { labels: [["size:S", "size:XS"], ["bug"]] },
    });

    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [1, 2],
    );
  }),
);

it.effect.each([false, true])(
  "authorizes stack rebases and refreshes sibling layers (cross-host: %s)",
  (crossHost) =>
    Effect.gen(function* () {
      let taken = 0;
      let summaryReads = 0;
      let mutationFails = false;
      let stackRebase = true;
      let stackActions = true;
      const capabilities = {
        diff: true,
        comment: true,
        actions: ["update-branch"] as const,
        mergeMethods: ["merge"] as const,
        updateMethods: ["rebase"] as const,
        get stackActions() {
          return stackActions;
        },
        search: true,
        reactions: true,
        review: FULL_REVIEW,
        reviewers: FULL_REVIEWERS,
      };
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
          project({
            id: "p2",
            title: "enterprise",
            workspaceRoot: "/b",
            repository: "acme/web",
            host: "enterprise.test",
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            capabilities,
            getViewerPermissions: () =>
              Effect.succeed({
                actions: [],
                stackRebase,
                comment: true,
                resolve: false,
                verdicts: [],
                requestReviewers: false,
              }),
            getChangeRequestSummary: () =>
              Effect.sync(() => {
                summaryReads++;
                return changeRequest(8, "2026-07-01T00:00:00Z");
              }),
            runAction: () =>
              Effect.gen(function* () {
                taken++;
                if (mutationFails) return yield* requestFailed;
              }),
          }),
        ],
      });
      const input = {
        ...(crossHost ? { host: "enterprise.test" } : {}),
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 3,
        action: "update-branch" as const,
        updateMethod: "rebase" as const,
        stackNumber: 50,
        expectedStackHeads: [{ number: 3, headSha: "ccc" }],
      };
      yield* service.runAction(input);
      assert.strictEqual(taken, 1);
      const unrelated = { ...input, number: 8 };
      yield* service.summary(unrelated);
      assert.strictEqual(summaryReads, 1);
      stackRebase = false;
      assert.strictEqual(
        (yield* Effect.flip(service.runAction(input)))._tag,
        "PullRequestOperationError",
      );
      stackRebase = true;
      stackActions = false;
      assert.strictEqual(
        (yield* Effect.flip(service.runAction(input)))._tag,
        "PullRequestOperationError",
      );
      assert.strictEqual(taken, 1);
      yield* service.summary(unrelated);
      assert.strictEqual(summaryReads, 1);
      stackActions = true;
      mutationFails = true;
      yield* Effect.flip(service.runAction(input));
      assert.strictEqual(taken, 2);
      yield* service.summary(unrelated);
      assert.strictEqual(summaryReads, 2);
    }),
);

it.effect("refuses a way of updating a branch that the host or the viewer does not allow", () =>
  Effect.gen(function* () {
    let taken: string | null = null;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge", "close", "update-branch"],
            mergeMethods: ["merge"],
            updateMethods: ["merge"],
            search: true,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["close", "update-branch"],
              comment: true,
              resolve: true,
              verdicts: ["comment"],
              requestReviewers: false,
              updateMethods: ["merge"],
            }),
          runAction: (input) => {
            taken = input.updateMethod ?? "default";
            return Effect.void;
          },
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    const error = yield* Effect.flip(
      service.runAction({ ...reference, action: "update-branch", updateMethod: "rebase" }),
    );
    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.strictEqual(taken, null);

    yield* service.runAction({ ...reference, action: "update-branch", updateMethod: "merge" });
    assert.strictEqual(taken, "merge");
  }),
);

it.effect("keeps reading a host's thinned-out slices until a filtered page is full", () =>
  Effect.gen(function* () {
    const reads: Array<number> = [];
    const rows = Array.from({ length: 40 }, (_, index) => ({
      ...changeRequest(index + 1, `2026-07-${String(40 - index).padStart(2, "0")}T00:00:00Z`),
      labels: index % 2 === 0 ? [{ name: "bug", color: null }] : [],
    }));
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: (input) => {
            const delivered = input.cursor?.delivered ?? 0;
            reads.push(delivered);
            return Effect.succeed({
              items: rows.slice(delivered, delivered + input.limit),
              truncated: delivered + input.limit < rows.length,
              continues: true,
            });
          },
        }),
      ],
    });

    const bugs = yield* service.list({ state: "open", limit: 4, filters: { labels: [["bug"]] } });
    assert.deepStrictEqual(
      bugs.entries.map((entry) => entry.number),
      [1, 3, 5, 7],
    );
    assert.deepStrictEqual(reads, [0, 4]);

    reads.length = 0;
    const none = yield* service.list({
      state: "open",
      limit: 4,
      filters: { labels: [["missing"]] },
    });
    assert.deepStrictEqual(none.entries, []);
    assert.strictEqual(reads.length, 5);
    assert.match(Object.values(none.nextCursors)[0] ?? "", /\|20\|/);
  }),
);

it.effect("refills a page its host thinned, and reads again after a refill failed", () =>
  Effect.gen(function* () {
    const reads: Array<number> = [];
    let refillFails = true;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: (input) => {
            const delivered = input.cursor?.delivered ?? 0;
            reads.push(delivered);
            if (delivered > 0) {
              return refillFails
                ? Effect.fail(requestFailed)
                : Effect.succeed({
                    items: [changeRequest(3, "2026-07-01T00:00:00Z")],
                    truncated: false,
                    continues: true,
                  });
            }
            return Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              cursorAdvance: 2,
              truncated: true,
              thinned: true,
              continues: true,
            });
          },
        }),
      ],
    });
    const list = service.list({ state: "open", limit: 2 });

    const short = yield* list;
    assert.deepStrictEqual(
      short.entries.map((entry) => entry.number),
      [1],
    );
    assert.deepStrictEqual(
      short.errors.map((error) => error.projectTitle),
      ["on gitlab"],
    );
    assert.strictEqual(Object.keys(short.nextCursors).length, 1);

    refillFails = false;
    const full = yield* list;
    assert.deepStrictEqual(
      full.entries.map((entry) => entry.number),
      [1, 3],
    );
    assert.deepStrictEqual(full.errors, []);
    yield* list;
    assert.deepStrictEqual(reads, [0, 2, 0, 2]);
  }),
);

it.effect("hands a host's resume position back, even after a slice it emptied", () =>
  Effect.gen(function* () {
    const resumed: Array<string | undefined> = [];
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: (input) => {
            resumed.push(input.cursor?.resumeAfter);
            return Effect.succeed({
              // The first slice is one the host's own filter emptied.
              items:
                resumed.length === 1 ? [] : [changeRequest(resumed.length, "2026-07-02T00:00:00Z")],
              truncated: true,
              continues: true,
              resumeAfter: `2026-07-01T00:00:00.000Z~${resumed.length}`,
            });
          },
        }),
      ],
    });

    const first = yield* service.list({ state: "open", limit: 1 });
    const second = yield* service.list({ state: "open", limit: 1, cursors: first.nextCursors });
    yield* service.list({ state: "open", limit: 1, cursors: second.nextCursors });
    assert.deepStrictEqual(resumed, [
      undefined,
      "2026-07-01T00:00:00.000Z~1",
      "2026-07-01T00:00:00.000Z~2",
    ]);
  }),
);

it.effect("judges review and checks filters only on a host that summarises them", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({
          id: "p2",
          title: "on gitlab",
          workspaceRoot: "/b",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [
                {
                  ...changeRequest(1, "2026-07-02T00:00:00Z"),
                  reviewDecision: null,
                  checksState: "failing" as const,
                },
                {
                  ...changeRequest(2, "2026-07-02T00:00:00Z"),
                  reviewDecision: "approved" as const,
                  checksState: null,
                },
              ],
              truncated: false,
              continues: true,
            }),
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(3, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            }),
        }),
      ],
    });

    const none = yield* service.list({ state: "open", filters: { review: "none" } });
    assert.deepStrictEqual(none.entries.map((entry) => entry.number).toSorted(), [1, 3]);

    const approved = yield* service.list({ state: "open", filters: { review: "approved" } });
    assert.deepStrictEqual(approved.entries.map((entry) => entry.number).toSorted(), [2, 3]);

    const failing = yield* service.list({ state: "open", filters: { checks: "failing" } });
    assert.deepStrictEqual(failing.entries.map((entry) => entry.number).toSorted(), [1, 3]);

    const passing = yield* service.list({ state: "open", filters: { checks: "passing" } });
    assert.deepStrictEqual(passing.entries.map((entry) => entry.number).toSorted(), [3]);
  }),
);

it.effect("partial host viewed writes invalidate marks but keep the diff cached", () =>
  Effect.gen(function* () {
    let diffReads = 0;
    const states = new Map<string, "viewed" | "unviewed">([
      ["a.ts", "unviewed"],
      ["b.ts", "unviewed"],
    ]);
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            ...fakePullRequestProvider(SourceControlProviderKind.make("github")).capabilities,
            viewedFiles: "host",
          },
          getDiff: () =>
            Effect.sync(() => {
              diffReads += 1;
              return { patch: "@@", truncated: false, nextCursor: null };
            }),
          getFilesViewed: () =>
            Effect.sync(() => ({
              files: [...states].map(([path, state]) => ({ path, state })),
              truncated: false,
            })),
          setFilesViewed: () =>
            Effect.gen(function* () {
              states.set("a.ts", "viewed");
              return yield* new PullRequestProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "setFilesViewed",
                reason: "failed",
                detail: "Second mutation refused",
              });
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 10 };
    yield* service.diff(ref);
    assert.deepStrictEqual((yield* service.filesViewed(ref)).files, [
      { path: "a.ts", state: "unviewed" },
      { path: "b.ts", state: "unviewed" },
    ]);
    yield* Effect.flip(
      service.setFilesViewed({
        ...ref,
        files: [...states.keys()].map((path) => ({ path, viewed: true })),
      }),
    );
    yield* service.diff(ref);
    assert.strictEqual(diffReads, 1);
    assert.deepStrictEqual((yield* service.filesViewed(ref)).files, [
      { path: "a.ts", state: "viewed" },
      { path: "b.ts", state: "unviewed" },
    ]);
  }),
);

const environmentViewedProvider = (
  revisions: Map<string, string>,
  asked: Array<ReadonlyArray<string>>,
  unreadable: ReadonlySet<string> = new Set(),
) =>
  fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
    capabilities: {
      diff: true,
      comment: true,
      actions: ["merge"],
      mergeMethods: ["merge"],
      search: true,
      reactions: true,
      viewedFiles: "environment",
      review: FULL_REVIEW,
      reviewers: FULL_REVIEWERS,
    },
    getFilesViewed: () => Effect.die("the host keeps no marks of its own"),
    setFilesViewed: () => Effect.die("the host keeps no marks of its own"),
    getChangeRequestSummary: () => Effect.succeed(changeRequest(1, "2026-07-02T00:00:00Z")),
    getFileRevisions: (input) => {
      asked.push(input.paths);
      return Effect.succeed({
        revisions: new Map(
          input.paths.flatMap((path) =>
            unreadable.has(path) ? [] : [[path, revisions.get(path) ?? ""] as const],
          ),
        ),
      });
    },
  });

const environmentViewedService = (
  revisions: Map<string, string>,
  asked: Array<ReadonlyArray<string>>,
  unreadable: ReadonlySet<string> = new Set(),
) =>
  makeService({
    projects: [
      project({
        id: "p1",
        title: "on gitlab",
        workspaceRoot: "/a",
        repository: "group/project",
        provider: SourceControlProviderKind.make("gitlab"),
      }),
    ],
    providers: [environmentViewedProvider(revisions, asked, unreadable)],
  });

const GITLAB_REFERENCE = {
  projectId: "p1" as ProjectId,
  repository: "group/project",
  number: 1,
};

it.effect("tracks environment viewed files by revision and refuses a baseline it cannot read", () =>
  Effect.gen(function* () {
    const revisions = new Map([
      ["alpha.ts", "b485fe5"],
      ["beta.ts", "5851425"],
      ["café notes.txt", "6dd9855"],
      ["deleted.txt", "0000000"],
      ["renamed.txt", ""],
    ]);
    let unreadable = false;
    let revisionReads = 0;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        {
          ...environmentViewedProvider(revisions, []),
          getFileRevisions: (input) =>
            Effect.suspend(() => {
              revisionReads++;
              return unreadable
                ? Effect.fail(
                    new PullRequestProviderError({
                      provider: SourceControlProviderKind.make("gitlab"),
                      operation: "getFileRevisions",
                      reason: "failed",
                      detail: "The diff exceeded the output limit.",
                    }),
                  )
                : Effect.succeed({
                    revisions: new Map(
                      input.paths.map((path) => [path, revisions.get(path) ?? ""] as const),
                    ),
                    complete: true,
                  });
            }),
        },
      ],
    });
    const reference = GITLAB_REFERENCE;
    const paths = [...revisions.keys()];
    yield* service.setFilesViewed({
      ...reference,
      files: paths.map((path) => ({ path, viewed: true })),
    });
    assert.deepStrictEqual(
      new Map((yield* service.filesViewed(reference)).files.map((file) => [file.path, file.state])),
      new Map(paths.map((path) => [path, "viewed"])),
    );
    assert.strictEqual(revisionReads, 1);

    revisions.set("alpha.ts", "aabbccd");
    yield* service.invalidate({ reference });
    assert.deepStrictEqual(
      new Map((yield* service.filesViewed(reference)).files.map((file) => [file.path, file.state])),
      new Map(paths.map((path) => [path, path === "alpha.ts" ? "dismissed" : "viewed"])),
    );
    yield* service.setFilesViewed({
      ...reference,
      files: [{ path: "beta.ts", viewed: false }],
    });
    assert.isFalse(
      (yield* service.filesViewed(reference)).files.some((file) => file.path === "beta.ts"),
    );

    unreadable = true;
    yield* service.invalidate({ reference });
    yield* service.setFilesViewed({
      ...reference,
      files: [{ path: "beta.ts", viewed: true }],
    });
    unreadable = false;
    yield* service.invalidate({ reference });
    assert.deepStrictEqual(
      (yield* service.filesViewed(reference)).files.find((file) => file.path === "beta.ts"),
      { path: "beta.ts", state: "viewed" },
    );
  }),
);

it.effect("keeps hosted Forgejo marks with their repository instead of the serving checkout", () =>
  Effect.gen(function* () {
    const projects = [
      project({
        id: "p1",
        title: "first repository",
        workspaceRoot: "/first",
        repository: "reviewer/first",
        provider: SourceControlProviderKind.make("forgejo"),
        host: "forge.example",
        remoteUrl: "https://forge.example:3000/reviewer/first.git",
      }),
    ];
    const service = yield* makeService({
      projects,
      providers: [
        {
          ...environmentViewedProvider(new Map([["same.ts", "blob"]]), []),
          kind: SourceControlProviderKind.make("forgejo"),
        },
      ],
      resolveHandle: ({ context }) =>
        Effect.succeed({
          context: {
            ...context!,
            provider: {
              kind: SourceControlProviderKind.make("forgejo"),
              name: "Forgejo",
              baseUrl: "https://forge.example:3000",
            },
          },
          provider: undefined as never,
        }),
    });
    const first = {
      projectId: "p1" as ProjectId,
      host: "forge.example:3000",
      repository: "reviewer/first",
      number: 1,
    };
    const second = { ...first, repository: "reviewer/second" };
    const files = [{ path: "same.ts", viewed: true }];
    yield* service.setFilesViewed({ ...first, files });
    assert.deepStrictEqual((yield* service.filesViewed(second)).files, []);
    yield* service.setFilesViewed({ ...second, files });
    yield* service.setFilesViewed({ ...first, files: [{ path: "same.ts", viewed: false }] });
    assert.deepStrictEqual((yield* service.filesViewed(second)).files, [
      { path: "same.ts", state: "viewed" },
    ]);

    projects.push(
      project({
        id: "p2",
        title: "second repository",
        workspaceRoot: "/second",
        repository: "reviewer/second",
        provider: SourceControlProviderKind.make("forgejo"),
        host: "forge.example",
        remoteUrl: "https://forge.example:3000/reviewer/second.git",
      }),
    );
    assert.deepStrictEqual(
      (yield* service.filesViewed({ ...second, projectId: "p2" as ProjectId })).files,
      [{ path: "same.ts", state: "viewed" }],
    );
    projects.push(
      project({
        id: "ssh",
        title: "second repository over SSH",
        workspaceRoot: "/ssh",
        repository: "reviewer/second",
        provider: SourceControlProviderKind.make("forgejo"),
        host: "ssh.forge.example",
        remoteUrl: "git@ssh.forge.example:reviewer/second.git",
      }),
    );
    assert.deepStrictEqual(
      (yield* service.filesViewed({ ...second, projectId: "ssh" as ProjectId })).files,
      [{ path: "same.ts", state: "viewed" }],
    );
  }),
);

it.effect("keeps viewed files itself for a host that keeps none of its own", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const service = yield* environmentViewedService(
      new Map([
        ["src/a.ts", "blob-a"],
        ["src/b.ts", "blob-b"],
      ]),
      asked,
    );

    const empty = yield* service.filesViewed(GITLAB_REFERENCE);
    assert.deepStrictEqual(empty, { files: [], truncated: false });
    assert.deepStrictEqual(asked, []);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [
        { path: "src/a.ts", viewed: true },
        { path: "src/b.ts", viewed: true },
      ],
    });
    const marked = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.deepStrictEqual(
      [...marked.files].toSorted((left, right) => left.path.localeCompare(right.path)),
      [
        { path: "src/a.ts", state: "viewed" },
        { path: "src/b.ts", state: "viewed" },
      ],
    );
    assert.strictEqual(marked.truncated, false);
    assert.deepStrictEqual(
      asked.map((paths) => [...paths].toSorted()),
      [["src/a.ts", "src/b.ts"]],
    );
  }),
);

it.effect("records shown revisions until the reader ticks the pushed version", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const revisions = new Map([
      ["src/a.ts", "pushed-a"],
      ["src/b.ts", "current-b"],
    ]);
    const service = yield* environmentViewedService(revisions, asked);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [
        { path: "src/a.ts", viewed: true, revision: "shown-a" },
        { path: "src/b.ts", viewed: true },
      ],
    });
    assert.deepStrictEqual(asked, [["src/b.ts"]]);
    yield* service.invalidate({ reference: GITLAB_REFERENCE });
    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "dismissed" },
      { path: "src/b.ts", state: "viewed" },
    ]);

    const reads = asked.length;
    revisions.set("src/a.ts", "pushed-a-again");
    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true, revision: "pushed-a-again" }],
    });
    assert.strictEqual(asked.length, reads);
    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "viewed" },
      { path: "src/b.ts", state: "viewed" },
    ]);
  }),
);

it.effect("keeps a deleted file cleared, which the head has no version of at all", () =>
  Effect.gen(function* () {
    const service = yield* environmentViewedService(new Map(), []);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/gone.ts", viewed: true }],
    });
    yield* service.invalidate({ reference: GITLAB_REFERENCE });
    const marked = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.deepStrictEqual(marked.files, [{ path: "src/gone.ts", state: "viewed" }]);
  }),
);

it.effect("leaves a mark alone when the host could not say what the head has of it", () =>
  Effect.gen(function* () {
    const revisions = new Map([
      ["src/a.ts", "blob-a"],
      ["src/past-the-cut.ts", "blob-b"],
    ]);
    const service = yield* environmentViewedService(
      revisions,
      [],
      new Set(["src/past-the-cut.ts"]),
    );

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [
        { path: "src/a.ts", viewed: true },
        { path: "src/past-the-cut.ts", viewed: true },
      ],
    });
    revisions.set("src/a.ts", "blob-a-again");
    yield* service.invalidate({ reference: GITLAB_REFERENCE });
    const marked = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.deepStrictEqual(
      [...marked.files].toSorted((left, right) => left.path.localeCompare(right.path)),
      [
        { path: "src/a.ts", state: "dismissed" },
        { path: "src/past-the-cut.ts", state: "viewed" },
      ],
    );
  }),
);

it.effect("reports a file pushed to after the diff the reader ticked was drawn as changed", () =>
  Effect.gen(function* () {
    const revisions = new Map([["src/a.ts", "shown-a"]]);
    const service = yield* environmentViewedService(revisions, []);

    yield* service.filesViewed(GITLAB_REFERENCE);
    yield* TestClock.adjust("61 seconds");
    revisions.set("src/a.ts", "pushed-a");
    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true, revision: "shown-a" }],
    });
    yield* service.invalidate({ reference: GITLAB_REFERENCE });

    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "dismissed" },
    ]);
  }),
);

it.effect("does not reuse an expired revision when the host omits a newly viewed file", () =>
  Effect.gen(function* () {
    const revisions = new Map([["alpha.ts", "old"]]);
    const unreadable = new Set<string>();
    const service = yield* environmentViewedService(revisions, [], unreadable);
    const reference = GITLAB_REFERENCE;
    const mark = (viewed: boolean) =>
      service.setFilesViewed({ ...reference, files: [{ path: "alpha.ts", viewed }] });
    yield* mark(true);
    yield* mark(false);

    yield* TestClock.adjust("61 seconds");
    revisions.set("alpha.ts", "current");
    unreadable.add("alpha.ts");
    yield* mark(true);

    unreadable.clear();
    yield* service.invalidate({ reference });
    assert.deepStrictEqual((yield* service.filesViewed(reference)).files, [
      { path: "alpha.ts", state: "viewed" },
    ]);
  }),
);

it.effect("forgets what the head had of a marked file once a mutation moves the head", () =>
  Effect.gen(function* () {
    const revisions = new Map([["src/a.ts", "blob-a"]]);
    const service = yield* environmentViewedService(revisions, []);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    revisions.set("src/a.ts", "blob-a-again");
    yield* service.runAction({ ...GITLAB_REFERENCE, action: "merge" });

    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "dismissed" },
    ]);
  }),
);

it.effect("finishes two presses on one file in the order they were made", () =>
  Effect.gen(function* () {
    const held = yield* Deferred.make<void>();
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge"],
            mergeMethods: ["merge"],
            search: true,
            reactions: true,
            viewedFiles: "environment",
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getFilesViewed: () => Effect.die("the host keeps no marks of its own"),
          setFilesViewed: () => Effect.die("the host keeps no marks of its own"),
          getFileRevisions: (input) =>
            Deferred.await(held).pipe(
              Effect.as({ revisions: new Map(input.paths.map((path) => [path, "blob-a"])) }),
            ),
        }),
      ],
    });

    const tick = yield* service
      .setFilesViewed({
        ...GITLAB_REFERENCE,
        files: [{ path: "src/a.ts", viewed: true }],
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    const untick = yield* service
      .setFilesViewed({
        ...GITLAB_REFERENCE,
        files: [{ path: "src/a.ts", viewed: false }],
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    yield* Deferred.succeed(held, undefined);
    yield* Fiber.join(tick);
    yield* Fiber.join(untick);

    const marked = yield* service.filesViewed(GITLAB_REFERENCE);
    assert.deepStrictEqual(marked.files, []);
  }),
);

const azureViewedService = (projects: ReadonlyArray<OrchestrationProjectShell>) =>
  makeService({
    projects,
    providers: [
      fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
        ...keyedByCanonicalKey,
        capabilities: {
          diff: true,
          comment: true,
          actions: ["merge"],
          mergeMethods: ["merge"],
          search: true,
          reactions: true,
          viewedFiles: "environment",
          review: FULL_REVIEW,
          reviewers: FULL_REVIEWERS,
        },
        getFilesViewed: () => Effect.die("the host keeps no marks of this environment's own"),
        setFilesViewed: () => Effect.die("the host keeps no marks of this environment's own"),
        getFileRevisions: (input) =>
          Effect.succeed({ revisions: new Map(input.paths.map((path) => [path, "blob-a"])) }),
      }),
    ],
  });

const AZURE_PAIR = [
  project({
    id: "p1",
    title: "platform web",
    workspaceRoot: "/a",
    repository: "acme/platform/_git/web",
    provider: SourceControlProviderKind.make("azure-devops"),
    host: "dev.azure.com",
  }),
  project({
    id: "p2",
    title: "other web",
    workspaceRoot: "/b",
    repository: "acme/other/_git/web",
    provider: SourceControlProviderKind.make("azure-devops"),
    host: "dev.azure.com",
  }),
];

const AZURE_PLATFORM = { projectId: "p1" as ProjectId, repository: "web", number: 1 };
const AZURE_OTHER = { projectId: "p2" as ProjectId, repository: "web", number: 1 };

it.effect("keeps the marks of two Azure repositories of the same name apart", () =>
  Effect.gen(function* () {
    const service = yield* azureViewedService(AZURE_PAIR);

    yield* service.setFilesViewed({
      ...AZURE_PLATFORM,
      files: [{ path: "src/a.ts", viewed: true }],
    });

    assert.deepStrictEqual((yield* service.filesViewed(AZURE_PLATFORM)).files, [
      { path: "src/a.ts", state: "viewed" },
    ]);
    assert.deepStrictEqual((yield* service.filesViewed(AZURE_OTHER)).files, []);
  }),
);

it.effect("keeps environment marks apart from another change request's", () =>
  Effect.gen(function* () {
    const service = yield* environmentViewedService(new Map([["src/a.ts", "blob-a"]]), []);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    const other = yield* service.filesViewed({ ...GITLAB_REFERENCE, number: 2 });

    assert.deepStrictEqual(other.files, []);
  }),
);

const environmentViewedServiceWithViewer = (
  revisions: Map<string, string>,
  getViewer: PullRequestProviderApi["getViewer"],
) =>
  makeService({
    projects: [
      project({
        id: "p1",
        title: "on gitlab",
        workspaceRoot: "/a",
        repository: "group/project",
        provider: SourceControlProviderKind.make("gitlab"),
      }),
    ],
    providers: [{ ...environmentViewedProvider(revisions, []), getViewer }],
  });

it.effect("keeps one reader's marks on a host that names nobody", () =>
  Effect.gen(function* () {
    const service = yield* environmentViewedServiceWithViewer(
      new Map([["src/a.ts", "blob-a"]]),
      () => Effect.succeed(""),
    );

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });

    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "viewed" },
    ]);
  }),
);

const makePartialViewedFixture = (omitted: ReadonlySet<string> = new Set()) =>
  Effect.gen(function* () {
    const revisions = new Map([
      ["a.ts", "rev-a1"],
      ["b.ts", "rev-b1"],
    ]);
    let apiCalls = 0;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        {
          ...environmentViewedProvider(revisions, []),
          getFileRevisions: (input) =>
            Effect.sync(() => {
              apiCalls += 1;
              return {
                revisions: new Map(
                  input.paths.flatMap((filePath) =>
                    omitted.has(filePath)
                      ? []
                      : [[filePath, revisions.get(filePath) ?? ""] as const],
                  ),
                ),
              };
            }),
        },
      ],
    });
    const reference = GITLAB_REFERENCE;
    const flushRefresh = Effect.yieldNow.pipe(Effect.andThen(Effect.yieldNow));
    const readFilesViewed = () =>
      service.invalidate({ reference, filesViewedOnly: true }).pipe(
        Effect.andThen(service.filesViewed(reference)),
        Effect.tap(() => flushRefresh),
      );
    return { service, reference, revisions, readFilesViewed, calls: () => apiCalls };
  });

it.effect("stops refetching viewed-file revisions after unticking on a partial provider", () =>
  Effect.gen(function* () {
    const { service, reference, revisions, readFilesViewed, calls } =
      yield* makePartialViewedFixture();
    yield* service.setFilesViewed({ ...reference, files: [{ path: "a.ts", viewed: true }] });
    yield* TestClock.adjust("10 seconds");
    yield* service.setFilesViewed({ ...reference, files: [{ path: "b.ts", viewed: true }] });
    yield* TestClock.adjust("5 seconds");
    yield* service.setFilesViewed({ ...reference, files: [{ path: "b.ts", viewed: false }] });
    assert.strictEqual(calls(), 2);

    yield* TestClock.adjust("50 seconds");
    yield* readFilesViewed();
    assert.strictEqual(calls(), 3);

    for (let i = 0; i < 5; i += 1) {
      yield* TestClock.adjust("5 seconds");
      yield* readFilesViewed();
    }
    assert.strictEqual(calls(), 3);

    revisions.set("a.ts", "rev-a2");
    yield* TestClock.adjust("36 seconds");
    yield* readFilesViewed();
    assert.strictEqual(calls(), 4);
    assert.deepStrictEqual((yield* readFilesViewed()).files, [
      { path: "a.ts", state: "dismissed" },
    ]);
  }),
);

it.effect("keeps retrying a still-ticked file omitted by a partial revision refresh", () =>
  Effect.gen(function* () {
    const omitted = new Set<string>();
    const { service, reference, revisions, readFilesViewed, calls } =
      yield* makePartialViewedFixture(omitted);
    yield* service.setFilesViewed({ ...reference, files: [{ path: "a.ts", viewed: true }] });
    yield* TestClock.adjust("10 seconds");
    yield* service.setFilesViewed({ ...reference, files: [{ path: "b.ts", viewed: true }] });
    assert.strictEqual(calls(), 2);

    omitted.add("b.ts");
    yield* TestClock.adjust("55 seconds");
    yield* readFilesViewed();
    assert.strictEqual(calls(), 3);

    omitted.clear();
    revisions.set("b.ts", "rev-b2");
    yield* TestClock.adjust("10 seconds");
    yield* readFilesViewed();
    assert.strictEqual(calls(), 4);

    yield* TestClock.adjust("10 seconds");
    const afterRefresh = yield* readFilesViewed();
    assert.strictEqual(calls(), 4);
    assert.deepStrictEqual(afterRefresh.files, [
      { path: "a.ts", state: "viewed" },
      { path: "b.ts", state: "dismissed" },
    ]);
  }),
);

it.effect("carries a bounded number of its own marks and says it held more", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const paths = Array.from(
      { length: PullRequestFilesViewed.MAX_FILES_VIEWED_ROWS + 40 },
      (_, at) => `src/f${String(at).padStart(4, "0")}.ts`,
    );
    const service = yield* environmentViewedService(
      new Map(paths.map((path) => [path, "blob"] as const)),
      asked,
    );

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: paths.map((path) => ({ path, viewed: true })),
    });
    const read = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.lengthOf(read.files, PullRequestFilesViewed.MAX_FILES_VIEWED_ROWS);
    assert.strictEqual(read.truncated, true);
  }),
);

it.effect("keeps Azure continuation cursors separate for repositories with the same name", () =>
  Effect.gen(function* () {
    const seen: string[] = [];
    const service = yield* makeService({
      projects: ["org-a", "org-b"].map((organization) =>
        project({
          id: organization,
          title: organization,
          workspaceRoot: `/${organization}`,
          repository: `${organization}/project/_git/web`,
          provider: SourceControlProviderKind.make("azure-devops"),
          host: "dev.azure.com",
        }),
      ),
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          ...keyedByCanonicalKey,
          listChangeRequests: (input) =>
            Effect.sync(() => {
              seen.push(input.cwd);
              return {
                items: [changeRequest(7, "2026-07-02T00:00:00Z")],
                truncated: true,
                continues: true,
              };
            }),
        }),
      ],
    });
    const first = yield* service.list({ state: "open" });
    assert.lengthOf(Object.keys(first.nextCursors), 2);
    const key = Object.keys(first.nextCursors).find((key) => key.includes("org-b"))!;
    seen.length = 0;
    yield* service.list({ state: "open", cursors: { [key]: first.nextCursors[key]! } });
    assert.deepStrictEqual(seen, ["/org-b"]);
  }),
);

it.effect("pauses uncached activity on a host after one activity read is rate limited", () =>
  Effect.gen(function* () {
    let activityReads = 0;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/repo",
          repository: "acme/web",
          provider: "gitlab",
          host: "gitlab.example.test",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getChangeRequestActivity: () =>
            Effect.suspend(() => {
              activityReads++;
              return Effect.fail(
                new PullRequestProviderError({
                  provider: SourceControlProviderKind.make("gitlab"),
                  operation: "getChangeRequestActivity",
                  reason: "rate-limited",
                  detail: "API rate limit exceeded.",
                }),
              );
            }),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    expect(yield* Effect.result(service.activity(reference))).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "PullRequestOperationError",
        cause: { _tag: "PullRequestProviderError", reason: "rate-limited" },
      },
    });
    assert.strictEqual(activityReads, 1);

    // A different change request cannot reuse the first request's cached failure.
    expect(yield* Effect.result(service.activity({ ...reference, number: 2 }))).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "PullRequestOperationError",
        cause: {
          _tag: "PullRequestProviderError",
          reason: "rate-limited",
          cause: {
            _tag: "SourceControlRateLimitPausedError",
            host: "gitlab.example.test",
          },
        },
      },
    });
    assert.strictEqual(activityReads, 1);
  }),
);

it.effect("authorizes cold source reads with paginated paths without fetching patch hunks", () =>
  Effect.gen(function* () {
    const pages: Array<string | undefined> = [];
    const contents: Array<string> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getDiff: () => Effect.die("Membership must not fetch patch hunks"),
          getDiffFilePaths: (input) =>
            Effect.sync(() => {
              pages.push(input.cursor);
              return input.cursor === undefined
                ? { files: [{ oldPath: "before.ts", newPath: "after.ts" }], nextCursor: "next" }
                : { files: [{ oldPath: "gone.ts", newPath: "gone.ts" }], nextCursor: null };
            }),
          getDiffFileContents: (input) =>
            Effect.sync(() => {
              contents.push(`${input.oldPath}->${input.newPath}`);
              return { oldContents: "before", newContents: "after" };
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    yield* service.diffFileContents({
      ...ref,
      changeType: "rename-changed",
      oldPath: "before.ts",
      newPath: "after.ts",
    });
    yield* service.diffFileContents({
      ...ref,
      changeType: "deleted",
      oldPath: "gone.ts",
      newPath: "gone.ts",
    });
    for (const [oldPath, newPath] of [
      [".env", ".env"],
      ["../after.ts", "../after.ts"],
      ["secret.ts", "after.ts"],
    ] as const) {
      const error = yield* service
        .diffFileContents({ ...ref, changeType: "change", oldPath, newPath })
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "not-found");
    }
    assert.deepStrictEqual(pages, [undefined, "next"]);
    assert.deepStrictEqual(contents, ["before.ts->after.ts", "gone.ts->gone.ts"]);
  }),
);

const activityListing = (
  ...oids: ReadonlyArray<string>
): Pick<PullRequestProviderApi, "getChangeRequestActivity"> => ({
  getChangeRequestActivity: (_, mode) =>
    Effect.succeed({
      comments: [],
      commentCount: 0,
      commentsTruncated: false,
      reviewThreads: [],
      commits: (mode === undefined ? oids : []).map((oid) => ({
        oid,
        messageHeadline: "Change",
        committedDate: "2026-01-01T00:00:00.000Z",
      })),
    }),
});

it.effect("reads a commit's diff only for a commit the change request lists", () =>
  Effect.gen(function* () {
    const listed = "a".repeat(40);
    const read: Array<string | undefined> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          ...activityListing(listed, "b".repeat(40)),
          getDiff: (input) =>
            Effect.sync(() => {
              read.push(input.commit);
              return {
                patch: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n+x\n",
                truncated: false,
                nextCursor: null,
              };
            }),
          getDiffFileContents: (input) =>
            Effect.sync(() => {
              read.push(input.commit);
              return { oldContents: "old", newContents: "new" };
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const file = { changeType: "change" as const, oldPath: "a.ts", newPath: "a.ts" };

    // An agent read without commits must not replace the list used to authorize commit diffs.
    assert.deepStrictEqual((yield* service.activity(ref, "conversation")).commits, []);
    for (const commit of ["c".repeat(40), "abcdef", "A".repeat(41), ""]) {
      const diff = yield* service.diff({ ...ref, commit }).pipe(Effect.flip);
      const contents = yield* service
        .diffFileContents({ ...ref, ...file, commit })
        .pipe(Effect.flip);
      assert.strictEqual(diff.reason, "not-found");
      assert.strictEqual(contents.reason, "not-found");
    }
    assert.deepStrictEqual(read, []);

    yield* service.diff({ ...ref, commit: "AAAAAAA" });
    yield* service.diffFileContents({ ...ref, ...file, commit: "aaaaaaa" });
    assert.deepStrictEqual(read, [listed, listed]);
  }),
);

it.effect.each(["commit", "credential", "expiry", "refresh"] as const)(
  "keeps cold metadata membership in its original scope through an in-flight %s",
  (boundary) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let credential = "broad";
      let pathReads = 0;
      let contentReads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            withVerifiedCredential: (_, use) =>
              Effect.suspend(() =>
                use({ accountId: "101", viewer: "octocat", credentialFingerprint: credential }),
              ),
            ...activityListing("a".repeat(40)),
            getDiff: () => Effect.die("Membership must not fetch patch hunks"),
            getDiffFilePaths: (input) =>
              Effect.gen(function* () {
                assert.strictEqual(input.cwd, "/a");
                assert.strictEqual(input.host, "github.com");
                assert.strictEqual(input.repository, "acme/web");
                if (++pathReads !== 1) return { files: [], nextCursor: null };
                assert.strictEqual(
                  input.commit,
                  boundary === "commit" ? "a".repeat(40) : undefined,
                );
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                return {
                  files: [{ oldPath: "private.ts", newPath: "private.ts" }],
                  nextCursor: null,
                };
              }),
            getDiffFileContents: () =>
              Effect.sync(() => {
                contentReads += 1;
                return { oldContents: "old", newContents: "new" };
              }),
          }),
        ],
      });
      const input = {
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        host: "github.com",
        expectedAccountId: "101",
        changeType: "change" as const,
        oldPath: "private.ts",
        newPath: "private.ts",
      };
      const initial = boundary === "commit" ? { ...input, commit: "a".repeat(40) } : input;
      const loading = yield* Effect.forkChild(
        service.withRoutingCredential(initial, service.diffFileContents(initial)),
      );
      yield* Deferred.await(started);
      if (boundary === "expiry") yield* TestClock.adjust("61 seconds");
      if (boundary === "refresh") yield* service.invalidate({ reference: input });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(loading);
      if (boundary === "credential") credential = "restricted";
      const error = yield* service
        .withRoutingCredential(input, service.diffFileContents(input))
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "not-found");
      assert.strictEqual(pathReads, 2);
      assert.strictEqual(contentReads, 1);
    }),
);

it.effect(
  "reuses loaded oversized diff slices to expand only files the change request changes",
  () =>
    Effect.gen(function* () {
      const read: Array<string> = [];
      const diffReads: Array<string | undefined> = [];
      const service = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "t3code",
            workspaceRoot: "/a",
            repository: "pingdotgg/t3code",
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getDiff: (input) =>
              Effect.sync(() => {
                diffReads.push(input.cursor);
                return input.cursor === undefined
                  ? {
                      patch: [
                        "diff --git a/src/old.ts b/src/new.ts",
                        "rename from src/old.ts",
                        "rename to src/new.ts",
                        "--- a/src/old.ts",
                        "+++ b/src/new.ts",
                        `+${"x".repeat(300_000)}`,
                        "",
                      ].join("\n"),
                      truncated: false,
                      nextCursor: "2",
                    }
                  : {
                      patch: [
                        "diff --git a/gone.md b/gone.md",
                        "deleted file mode 100644",
                        "--- a/gone.md",
                        "+++ /dev/null",
                        `-${"x".repeat(300_000)}`,
                        "",
                      ].join("\n"),
                      truncated: false,
                      nextCursor: null,
                    };
              }),
            getDiffFileContents: (input) =>
              Effect.sync(() => {
                read.push(`${input.oldPath}->${input.newPath}`);
                return { oldContents: "old", newContents: "new" };
              }),
          }),
        ],
      });
      const ref = { projectId: "p1" as ProjectId, repository: "pingdotgg/t3code", number: 1 };

      yield* service.diff(ref);
      yield* service.diff({ ...ref, cursor: "2" });

      yield* service.diffFileContents({
        ...ref,
        changeType: "rename-changed",
        oldPath: "src/old.ts",
        newPath: "src/new.ts",
      });
      yield* service.diffFileContents({
        ...ref,
        changeType: "deleted",
        oldPath: "gone.md",
        newPath: "gone.md",
      });
      const outside = yield* service
        .diffFileContents({ ...ref, changeType: "deleted", oldPath: ".env", newPath: ".env" })
        .pipe(Effect.flip);
      const halfRename = yield* service
        .diffFileContents({
          ...ref,
          changeType: "change",
          oldPath: "src/secret.ts",
          newPath: "src/new.ts",
        })
        .pipe(Effect.flip);

      assert.strictEqual(outside._tag, "PullRequestOperationError");
      assert.strictEqual(halfRename._tag, "PullRequestOperationError");
      assert.deepStrictEqual(read, ["src/old.ts->src/new.ts", "gone.md->gone.md"]);
      assert.deepStrictEqual(diffReads, [undefined, "2"]);
    }),
);

// Refresh and expiry are covered by the in-flight test below; repository and number share the ref key.
it.effect.each(["commit", "credential"] as const)(
  "does not reuse loaded diff membership after changing %s",
  (boundary) =>
    Effect.gen(function* () {
      let credential = "broad";
      let diffReads = 0;
      let contentReads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            withVerifiedCredential: (_, use) =>
              Effect.suspend(() =>
                use({ accountId: "101", viewer: "octocat", credentialFingerprint: credential }),
              ),
            ...activityListing("a".repeat(40)),
            getDiff: () =>
              Effect.sync(() => ({
                patch:
                  ++diffReads === 1
                    ? `diff --git a/private.ts b/private.ts\n--- a/private.ts\n+++ b/private.ts\n+${"x".repeat(300_000)}\n`
                    : "",
                truncated: false,
                nextCursor: null,
              })),
            getDiffFileContents: () =>
              Effect.sync(() => {
                contentReads += 1;
                return { oldContents: "old", newContents: "new" };
              }),
          }),
        ],
      });
      const ref = {
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        host: "github.com",
        expectedAccountId: "101",
      };
      // Load at a commit and expand without one so the commit must be part of the membership key.
      const loaded = boundary === "commit" ? { ...ref, commit: "a".repeat(40) } : ref;
      yield* service.withRoutingCredential(loaded, service.diff(loaded));
      if (boundary === "credential") credential = "restricted";
      const input = {
        ...ref,
        changeType: "change" as const,
        oldPath: "private.ts",
        newPath: "private.ts",
      };
      const error = yield* service
        .withRoutingCredential(input, service.diffFileContents(input))
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "PullRequestOperationError");
      assert.strictEqual(error.reason, "not-found");
      assert.strictEqual(diffReads, 2);
      assert.strictEqual(contentReads, 0);
    }),
);

it.effect.each(["expiry", "commit expiry", "cache hit", "commit cache hit", "refresh"] as const)(
  "keeps a loaded diff's original membership scope through an in-flight %s",
  (boundary) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let diffReads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            ...activityListing("a".repeat(40)),
            getDiff: () =>
              Effect.gen(function* () {
                if (++diffReads !== 1) return { patch: "", truncated: false, nextCursor: null };
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                return {
                  patch: `diff --git a/private.ts b/private.ts\n--- a/private.ts\n+++ b/private.ts\n+${"x".repeat(300_000)}\n`,
                  truncated: false,
                  nextCursor: null,
                };
              }),
            getDiffFileContents: () => Effect.succeed({ oldContents: "old", newContents: "new" }),
          }),
        ],
      });
      const ref = {
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        ...(boundary.includes("commit") ? { commit: "a".repeat(40) } : {}),
      };
      const loading = yield* Effect.forkChild(service.diff(ref));
      yield* Deferred.await(started);
      if (boundary === "expiry") yield* TestClock.adjust("61 seconds");
      else if (boundary === "commit expiry") yield* TestClock.adjust("11 minutes");
      else if (boundary.includes("cache hit")) yield* TestClock.adjust("30 seconds");
      else yield* service.invalidate({ reference: ref });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(loading);
      if (boundary.includes("cache hit")) {
        yield* service.diff(ref);
        yield* service.diff(ref);
        yield* TestClock.adjust(boundary.includes("commit") ? "9 minutes" : "29 seconds");
        assert.deepStrictEqual(
          yield* service.diffFileContents({
            ...ref,
            changeType: "change",
            oldPath: "private.ts",
            newPath: "private.ts",
          }),
          { oldContents: "old", newContents: "new" },
        );
        assert.strictEqual(diffReads, 1);
        yield* TestClock.adjust(boundary.includes("commit") ? "1 minute" : "2 seconds");
      }
      const error = yield* service
        .diffFileContents({
          ...ref,
          changeType: "change",
          oldPath: "private.ts",
          newPath: "private.ts",
        })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "PullRequestOperationError");
      assert.strictEqual(error.reason, "not-found");
      assert.strictEqual(diffReads, 2);
    }),
);

it.effect(
  "does not revive old summaries on a cold sibling checkout when repository ref epochs are evicted",
  () =>
    Effect.gen(function* () {
      let title = "old";
      const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
        getChangeRequest: () => Effect.succeed({ ...hostedChangeRequest("body"), title }),
        updateChangeRequest: () => Effect.void,
      });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web-1", workspaceRoot: "/a", repository: "acme/web" }),
          project({ id: "p2", title: "web-2", workspaceRoot: "/b", repository: "acme/web" }),
        ],
        providers: [
          {
            ...provider,
            capabilities: {
              ...provider.capabilities,
              edit: { changeRequest: true, comment: true },
            },
          },
        ],
      });
      const refP1 = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const refP2 = { projectId: "p2" as ProjectId, repository: "acme/web", number: 1 };
      assert.strictEqual((yield* service.summary(refP2))?.title, "old");
      title = "new";
      yield* service.update({ ...refP1, title });
      assert.strictEqual((yield* service.summary(refP2))?.title, "new");
      for (let index = 0; index < 2048; index++) {
        if (index > 0 && index % 128 === 0) {
          yield* TestClock.adjust("61 seconds");
        }
        yield* service.invalidate({
          reference: { projectId: "p1" as ProjectId, repository: "acme/web", number: index + 2 },
        });
      }
      assert.strictEqual((yield* service.summary(refP2))?.title, "new");
    }),
);

const startRefreshCollector = <A>(stream: Stream.Stream<A>, count: number) =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(
      stream.pipe(
        Stream.tap(() => Deferred.succeed(ready, undefined)),
        Stream.drop(1),
        Stream.take(count),
        Stream.runCollect,
      ),
      { startImmediately: true },
    );
    yield* Deferred.await(ready);
    return fiber;
  });

it.effect(
  "emits scoped refresh events for turns, invalidations, and mutations while preserving legacy bare revisions",
  () =>
    Effect.gen(function* () {
      const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
        getChangeRequest: () => Effect.succeed(hostedChangeRequest("Body")),
        updateChangeRequest: () => Effect.void,
      });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
          project({ id: "p2", title: "api", workspaceRoot: "/b", repository: "acme/api" }),
        ],
        providers: [
          {
            ...provider,
            capabilities: {
              ...provider.capabilities,
              edit: { changeRequest: true, comment: true },
            },
          },
        ],
      });
      const restartedService = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [provider],
      });

      // Seed one setup event so collectors acknowledge subscription readiness via Deferred before
      // any asserted events are published, then warm the passive workspace repo index.
      yield* service.invalidate({}, { notifyReaders: true });
      yield* service.list({ state: "open" });
      const scopedFiber = yield* startRefreshCollector(service.subscribeRefreshEvents, 5);
      const legacyFiber = yield* startRefreshCollector(service.subscribeRefreshes, 5);

      const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      yield* service.refreshAfterTurn("p1" as ProjectId);
      yield* service.refreshAfterTurn("p2" as ProjectId, { pushed: true });
      yield* service.invalidate({ reference: ref }, { notifyReaders: true });
      yield* service.update({ ...ref, title: "Updated" });
      yield* service.invalidate({}, { notifyReaders: true });

      const scoped = Array.from(yield* Fiber.join(scopedFiber));
      const legacy = Array.from(yield* Fiber.join(legacyFiber));

      yield* restartedService.invalidate({}, { notifyReaders: true });
      const restartedInitial = Option.getOrThrow(
        yield* Stream.runHead(restartedService.subscribeRefreshEvents),
      );
      const streamId = scoped[0]?.streamId;
      assert.isString(streamId);
      assert.isAbove(streamId!.length, 0);
      assert.notStrictEqual(restartedInitial.streamId, streamId);

      assert.deepStrictEqual(legacy, [2, 3, 4, 5, 6]);
      assert.deepStrictEqual(scoped, [
        {
          revision: 2,
          streamId,
          scope: {
            projectId: ProjectId.make("p1"),
            projectIds: [ProjectId.make("p1")],
            repositories: [{ host: "github.com", repository: "acme/web" }],
          },
          reason: "turn",
        },
        {
          revision: 3,
          streamId,
          reason: "turn-pushed",
        },
        {
          revision: 4,
          streamId,
          scope: {
            projectId: ProjectId.make("p1"),
            projectIds: [ProjectId.make("p1")],
            repositories: [{ host: "github.com", repository: "acme/web" }],
            reference: {
              projectId: ProjectId.make("p1"),
              host: "github.com",
              repository: "acme/web",
              number: 1,
            },
          },
          reason: "invalidate",
        },
        {
          revision: 5,
          streamId,
          scope: {
            projectId: ProjectId.make("p1"),
            projectIds: [ProjectId.make("p1")],
            repositories: [{ host: "github.com", repository: "acme/web" }],
            reference: {
              projectId: ProjectId.make("p1"),
              host: "github.com",
              repository: "acme/web",
              number: 1,
            },
          },
          reason: "mutation",
        },
        { revision: 6, streamId, reason: "invalidate" },
      ]);
    }),
);

it.effect(
  "invalidates sibling checkouts without workspace discovery on mutation completion and pushed turns",
  () =>
    Effect.gen(function* () {
      let title = "Initial";
      const apiTitle = "API Initial";
      let listShellsCalls = 0;
      const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
        getChangeRequest: ({ repository }) =>
          Effect.succeed({
            ...hostedChangeRequest("Body"),
            title: repository === "acme/api" ? apiTitle : title,
          }),
        updateChangeRequest: () => Effect.void,
      });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web-1", workspaceRoot: "/a", repository: "acme/web" }),
          project({ id: "p2", title: "web-2", workspaceRoot: "/b", repository: "acme/web" }),
          project({ id: "p3", title: "api", workspaceRoot: "/c", repository: "acme/api" }),
        ],
        providers: [
          {
            ...provider,
            capabilities: {
              ...provider.capabilities,
              edit: { changeRequest: true, comment: true },
            },
          },
        ],
        onListShells: () => {
          listShellsCalls += 1;
        },
      });

      yield* service.invalidate({}, { notifyReaders: true });
      const scopedFiber = yield* startRefreshCollector(service.subscribeRefreshEvents, 3);

      const refP1 = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const refP2 = { projectId: "p2" as ProjectId, repository: "acme/web", number: 1 };
      const refP3 = { projectId: "p3" as ProjectId, repository: "acme/api", number: 1 };
      assert.strictEqual((yield* service.summary(refP2))?.title, "Initial");
      assert.strictEqual((yield* service.summary(refP3))?.title, "API Initial");
      assert.strictEqual(listShellsCalls, 0);

      // Before any full workspace scan, mutation skips listShells, still invalidates p2's cache via
      // repo scope, and omits projectIds so clients conservatively refresh same-host lists.
      title = "After cold mutation";
      yield* service.update({ ...refP1, title });
      assert.strictEqual(listShellsCalls, 0);
      assert.strictEqual((yield* service.summary(refP2))?.title, "After cold mutation");

      // Cold pushed turn in p1 skips full workspace discovery, still invalidates sibling p2 via
      // repo scope, and emits unscoped `turn-pushed` so every list refreshes under listingsEpoch.
      title = "After unknown push";
      yield* service.refreshAfterTurn("p1" as ProjectId, { pushed: true });
      assert.strictEqual(listShellsCalls, 0);
      assert.strictEqual((yield* service.summary(refP2))?.title, "After unknown push");

      // Warm the passive workspace index via an unfiltered list read.
      yield* service.list({ state: "open" });
      const scansBeforeWarmMutation = listShellsCalls;
      assert.isAbove(scansBeforeWarmMutation, 0);

      // After the passive workspace index is warm, mutation still avoids workspace discovery and
      // emits exact sibling projectIds [p1, p2] (excluding p3).
      title = "After warm mutation";
      yield* service.update({ ...refP1, title });
      assert.strictEqual(listShellsCalls, scansBeforeWarmMutation);
      assert.strictEqual((yield* service.summary(refP2))?.title, "After warm mutation");

      const scoped = Array.from(yield* Fiber.join(scopedFiber));
      const streamId = scoped[0]?.streamId;
      assert.isString(streamId);
      assert.deepStrictEqual(scoped, [
        {
          revision: 2,
          streamId,
          scope: {
            projectId: ProjectId.make("p1"),
            repositories: [{ host: "github.com", repository: "acme/web" }],
            reference: {
              projectId: ProjectId.make("p1"),
              host: "github.com",
              repository: "acme/web",
              number: 1,
            },
          },
          reason: "mutation",
        },
        {
          revision: 3,
          streamId,
          reason: "turn-pushed",
        },
        {
          revision: 4,
          streamId,
          scope: {
            projectId: ProjectId.make("p1"),
            projectIds: [ProjectId.make("p1"), ProjectId.make("p2")],
            repositories: [{ host: "github.com", repository: "acme/web" }],
            reference: {
              projectId: ProjectId.make("p1"),
              host: "github.com",
              repository: "acme/web",
              number: 1,
            },
          },
          reason: "mutation",
        },
      ]);
    }),
);

it.effect(
  "omits sibling projectIds when workspace project topology changes within the index TTL",
  () =>
    Effect.gen(function* () {
      const workspaceProjects: Array<OrchestrationProjectShell> = [
        project({ id: "p1", title: "web-1", workspaceRoot: "/a", repository: "acme/web" }),
      ];
      let topologyRevision = 0;
      const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
        getChangeRequest: () => Effect.succeed(hostedChangeRequest("Body")),
        updateChangeRequest: () => Effect.void,
      });
      const service = yield* makeService({
        projects: workspaceProjects,
        topologyRevision: () => topologyRevision,
        providers: [
          {
            ...provider,
            capabilities: {
              ...provider.capabilities,
              edit: { changeRequest: true, comment: true },
            },
          },
        ],
      });

      const refP1 = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      yield* service.invalidate({}, { notifyReaders: true });
      const scopedFiber = yield* startRefreshCollector(service.subscribeRefreshEvents, 2);

      // Warm the passive workspace index while only p1 exists.
      yield* service.list({ state: "open" });

      // Adding p2 and reading via a host-filtered list invalidates the warm index within the TTL.
      workspaceProjects.push(
        project({ id: "p2", title: "web-2", workspaceRoot: "/b", repository: "acme/web" }),
      );
      yield* service.list({ state: "open", host: "github.com" });
      yield* service.update({ ...refP1, title: "After host-filtered add" });

      // Re-warm with [p1, p2], then add p3 and bump topologyRevision without any list read.
      yield* service.list({ state: "open" });
      workspaceProjects.push(
        project({ id: "p3", title: "web-3", workspaceRoot: "/c", repository: "acme/web" }),
      );
      topologyRevision += 1;
      yield* service.update({ ...refP1, title: "After topology bump" });

      const scoped = Array.from(yield* Fiber.join(scopedFiber));
      const streamId = scoped[0]?.streamId;
      assert.isString(streamId);
      assert.deepStrictEqual(scoped, [
        {
          revision: 2,
          streamId,
          scope: {
            projectId: ProjectId.make("p1"),
            repositories: [{ host: "github.com", repository: "acme/web" }],
            reference: {
              projectId: ProjectId.make("p1"),
              host: "github.com",
              repository: "acme/web",
              number: 1,
            },
          },
          reason: "mutation",
        },
        {
          revision: 3,
          streamId,
          scope: {
            projectId: ProjectId.make("p1"),
            repositories: [{ host: "github.com", repository: "acme/web" }],
            reference: {
              projectId: ProjectId.make("p1"),
              host: "github.com",
              repository: "acme/web",
              number: 1,
            },
          },
          reason: "mutation",
        },
      ]);
    }),
);

it.effect(
  "clears index completeness when a filtered read observes a changed remote while preserving scoped projectIds when associations match",
  () =>
    Effect.gen(function* () {
      const workspaceProjects: Array<OrchestrationProjectShell> = [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
        project({
          id: "p3",
          title: "gitlab",
          workspaceRoot: "/c",
          repository: "acme/other",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ];
      const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
        getChangeRequest: () => Effect.succeed(hostedChangeRequest("Body")),
        updateChangeRequest: () => Effect.void,
      });
      const gitlabProvider = fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {});
      const service = yield* makeService({
        projects: workspaceProjects,
        providers: [
          {
            ...provider,
            capabilities: {
              ...provider.capabilities,
              edit: { changeRequest: true, comment: true },
            },
          },
          gitlabProvider,
        ],
      });

      const refP1 = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      yield* service.invalidate({}, { notifyReaders: true });
      const scopedFiber = yield* startRefreshCollector(service.subscribeRefreshEvents, 4);

      // Warm the passive workspace index with p1 -> acme/web and p2 -> acme/docs.
      yield* service.list({ state: "open" });

      // Filtered reads whose repository associations still match keep scoped projectIds intact.
      yield* service.list({ state: "open", host: "github.com" });
      yield* service.list({ state: "open", projectId: "p2" as ProjectId });
      yield* service.update({ ...refP1, title: "Matching filtered reads" });

      // Changing p2's remote in place (same ID and paths) and reading via host-filtered list
      // invalidates the completeness marker so mutations do not emit stale sibling projectIds.
      workspaceProjects[1] = project({
        id: "p2",
        title: "docs",
        workspaceRoot: "/b",
        repository: "acme/web",
      });
      yield* service.list({ state: "open", host: "github.com" });
      yield* service.update({ ...refP1, title: "After host-filtered remote change" });

      // Re-warm with p2 on acme/docs, change p2 in place to acme/web, and read via project+host filter.
      workspaceProjects[1] = project({
        id: "p2",
        title: "docs",
        workspaceRoot: "/b",
        repository: "acme/docs",
      });
      yield* service.list({ state: "open" });
      workspaceProjects[1] = project({
        id: "p2",
        title: "docs",
        workspaceRoot: "/b",
        repository: "acme/web",
      });
      yield* service.list({ state: "open", projectId: "p2" as ProjectId, host: "github.com" });
      yield* service.update({ ...refP1, title: "After project+host-filtered remote change" });

      // Re-warm with p2 on acme/docs, change p2 in place to acme/web, and read via project-only filter.
      workspaceProjects[1] = project({
        id: "p2",
        title: "docs",
        workspaceRoot: "/b",
        repository: "acme/docs",
      });
      yield* service.list({ state: "open" });
      workspaceProjects[1] = project({
        id: "p2",
        title: "docs",
        workspaceRoot: "/b",
        repository: "acme/web",
      });
      yield* service.list({ state: "open", projectId: "p2" as ProjectId });
      yield* service.update({ ...refP1, title: "After project-filtered remote change" });

      const scoped = Array.from(yield* Fiber.join(scopedFiber));
      const streamId = scoped[0]?.streamId;
      assert.isString(streamId);
      const unscopedScope = {
        projectId: ProjectId.make("p1"),
        repositories: [{ host: "github.com", repository: "acme/web" }],
        reference: {
          projectId: ProjectId.make("p1"),
          host: "github.com",
          repository: "acme/web",
          number: 1,
        },
      };
      assert.deepStrictEqual(scoped, [
        {
          revision: 2,
          streamId,
          scope: {
            ...unscopedScope,
            projectIds: [ProjectId.make("p1")],
          },
          reason: "mutation",
        },
        {
          revision: 3,
          streamId,
          scope: unscopedScope,
          reason: "mutation",
        },
        {
          revision: 4,
          streamId,
          scope: unscopedScope,
          reason: "mutation",
        },
        {
          revision: 5,
          streamId,
          scope: unscopedScope,
          reason: "mutation",
        },
      ]);
    }),
);

it.effect(
  "resolves only the originating project on refreshAfterTurn when the cached mapping has expired after a remote change",
  () =>
    Effect.gen(function* () {
      let title = "Initial";
      let listShellsCalls = 0;
      let blockUnrelatedDiscovery = false;
      let unrelatedDiscoveryStarted = false;
      const blockedUnrelatedDiscovery = yield* Deferred.make<null>();
      const workspaceProjects: Array<OrchestrationProjectShell> = [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
        project({ id: "p3", title: "slow", workspaceRoot: "/slow" }),
      ];
      const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
        getChangeRequest: () => Effect.succeed({ ...hostedChangeRequest("Body"), title }),
      });
      const service = yield* makeService({
        projects: workspaceProjects,
        providers: [provider],
        resolveRepositoryIdentity: (cwd) =>
          cwd === "/slow" && blockUnrelatedDiscovery
            ? Effect.sync(() => {
                unrelatedDiscoveryStarted = true;
              }).pipe(Effect.andThen(Deferred.await(blockedUnrelatedDiscovery)))
            : Effect.succeed(null),
        onListShells: () => {
          listShellsCalls += 1;
        },
      });

      const refP1 = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

      // Warm the full workspace index at t = 0 with p2 -> acme/docs.
      yield* service.list({ state: "open" });
      const scansAfterWarm = listShellsCalls;
      assert.isAbove(scansAfterWarm, 0);
      blockUnrelatedDiscovery = true;

      // Read p1's summary at t = 30s so its cache stays fresh past the index's 60s TTL.
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* service.summary(refP1))?.title, "Initial");

      // Change p2's remote in place to acme/web and let the workspace index expire (t = 61s).
      workspaceProjects[1] = project({
        id: "p2",
        title: "docs",
        workspaceRoot: "/b",
        repository: "acme/web",
      });
      yield* TestClock.adjust("31 seconds");

      // A turn in p2 must resolve only p2 (never scanning unrelated projects) and invalidate acme/web.
      title = "After P2 turn";
      yield* service.refreshAfterTurn("p2" as ProjectId);

      assert.strictEqual(listShellsCalls, scansAfterWarm);
      assert.strictEqual(unrelatedDiscoveryStarted, false);
      assert.strictEqual((yield* service.summary(refP1))?.title, "After P2 turn");
    }),
);

it.effect(
  "completes stack actions without waiting on unrelated workspace discovery and invalidates sibling checkouts",
  () =>
    Effect.gen(function* () {
      let title = "Initial";
      let listShellsCalls = 0;
      let unrelatedDiscoveryStarted = false;
      const blockedUnrelatedDiscovery = yield* Deferred.make<null>();
      const base = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
        getChangeRequest: () => Effect.succeed({ ...hostedChangeRequest("Body"), title }),
        getViewerPermissions: () =>
          Effect.succeed({
            comment: true,
            review: true,
            resolve: false,
            verdicts: [],
            edit: true,
            requestReviewers: false,
            actions: ["update-branch"] as const,
            updateMethods: ["rebase"] as const,
            stackRebase: true,
          }),
        runAction: () => Effect.undefined,
      });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web-1", workspaceRoot: "/a", repository: "acme/web" }),
          project({ id: "p2", title: "web-2", workspaceRoot: "/b", repository: "acme/web" }),
          project({ id: "p3", title: "slow", workspaceRoot: "/slow" }),
        ],
        providers: [
          {
            ...base,
            capabilities: {
              ...base.capabilities,
              actions: ["update-branch"],
              updateMethods: ["rebase"],
              stackActions: true,
            },
          },
        ],
        resolveRepositoryIdentity: (cwd) =>
          cwd === "/slow"
            ? Effect.sync(() => {
                unrelatedDiscoveryStarted = true;
              }).pipe(Effect.andThen(Deferred.await(blockedUnrelatedDiscovery)))
            : Effect.succeed(null),
        onListShells: () => {
          listShellsCalls += 1;
        },
      });

      const refP1Layer1 = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const refP1Layer2 = { projectId: "p1" as ProjectId, repository: "acme/web", number: 2 };
      const refP2Layer2 = { projectId: "p2" as ProjectId, repository: "acme/web", number: 2 };
      assert.strictEqual((yield* service.summary(refP1Layer2))?.title, "Initial");
      assert.strictEqual((yield* service.summary(refP2Layer2))?.title, "Initial");
      assert.strictEqual(listShellsCalls, 0);

      yield* service.invalidate({}, { notifyReaders: true });
      const scopedFiber = yield* startRefreshCollector(service.subscribeRefreshEvents, 2);

      title = "After stack rebase";
      yield* service.runAction({
        ...refP1Layer1,
        action: "update-branch",
        updateMethod: "rebase",
        stackNumber: 50,
        expectedStackHeads: [{ number: 1, headSha: "aaa" }],
      });

      assert.strictEqual(listShellsCalls, 0);
      assert.strictEqual(unrelatedDiscoveryStarted, false);
      assert.strictEqual((yield* service.summary(refP1Layer2))?.title, "After stack rebase");
      assert.strictEqual((yield* service.summary(refP2Layer2))?.title, "After stack rebase");

      const scoped = Array.from(yield* Fiber.join(scopedFiber));
      const streamId = scoped[0]?.streamId;
      assert.isString(streamId);
      assert.deepStrictEqual(scoped, [
        {
          revision: 2,
          streamId,
          reason: "turn",
        },
        {
          revision: 3,
          streamId,
          scope: {
            projectId: ProjectId.make("p1"),
            repositories: [{ host: "github.com", repository: "acme/web" }],
            reference: {
              projectId: ProjectId.make("p1"),
              host: "github.com",
              repository: "acme/web",
              number: 1,
            },
          },
          reason: "mutation",
        },
      ]);
    }),
);

it.effect(
  "preserves Azure client-addressable repository identity across mutation, rerun, action, and invalidate notifications",
  () =>
    Effect.gen(function* () {
      let title = "Initial Azure PR";
      const base = fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
        ...keyedByCanonicalKey,
        getChangeRequest: () =>
          Effect.succeed({
            ...hostedChangeRequest("Body"),
            title,
            checks: [
              {
                name: "CI",
                url: "https://dev.azure.com/org-b/project/_build/1",
                status: "failure",
                description: null,
              },
            ],
          }),
        getChangeRequestSummary: () =>
          Effect.succeed({
            ...changeRequest(7, "2026-07-02T00:00:00Z"),
            title,
          }),
        updateChangeRequest: () => Effect.void,
        runAction: () => Effect.undefined,
        rerunChecks: ({ checks }) =>
          Effect.succeed(checks.map((check) => ({ ...check, rerun: true, detail: null }))),
      });
      const service = yield* makeService({
        projects: [
          project({
            id: "org-a",
            title: "org-a",
            workspaceRoot: "/org-a",
            repository: "org-a/project/_git/web",
            provider: SourceControlProviderKind.make("azure-devops"),
            host: "dev.azure.com",
          }),
          project({
            id: "org-b",
            title: "org-b",
            workspaceRoot: "/org-b",
            repository: "org-b/project/_git/web",
            provider: SourceControlProviderKind.make("azure-devops"),
            host: "dev.azure.com",
          }),
          project({
            id: "org-b-legacy",
            title: "org-b-legacy",
            workspaceRoot: "/org-b-legacy",
            repository: "DefaultCollection/project/_git/web",
            remoteUrl: "https://org-b.visualstudio.com/DefaultCollection/project/_git/web",
            provider: SourceControlProviderKind.make("azure-devops"),
            host: "org-b.visualstudio.com",
          }),
        ],
        providers: [
          {
            ...base,
            capabilities: {
              ...base.capabilities,
              edit: { changeRequest: true, comment: false },
            },
          },
        ],
      });

      const urlRef = {
        projectId: "org-a" as ProjectId,
        host: "dev.azure.com",
        repository: "org-b/project/_git/web",
        number: 7,
      };
      const selectorRef = {
        projectId: "org-b" as ProjectId,
        host: "dev.azure.com",
        repository: "web",
        number: 7,
      };

      assert.strictEqual((yield* service.summary(selectorRef))?.title, "Initial Azure PR");
      yield* service.invalidate({}, { notifyReaders: true });
      const scopedFiber = yield* startRefreshCollector(service.subscribeRefreshEvents, 5);

      // Cold workspace index (selector ref hits org-b directly without workspace scan): emit
      // canonical repository identity and deterministic legacy visualstudio.com alias while omitting projectIds.
      title = "After cold selector update";
      yield* service.update({ ...selectorRef, title });

      // Cross-project URL ref resolves via unfiltered workspace lookup, warming the index so
      // sibling Azure checkouts (including legacy visualstudio.com) are included while unrelated
      // org-a with the same short repo name `web` stays excluded.
      title = "After url update";
      yield* service.update({ ...urlRef, title });

      title = "After rerun";
      yield* service.rerunChecks(urlRef);
      assert.strictEqual((yield* service.summary(urlRef))?.title, "After rerun");

      title = "After action";
      yield* service.runAction({ ...urlRef, action: "ready" });
      assert.strictEqual((yield* service.summary(urlRef))?.title, "After action");

      yield* service.invalidate({ reference: urlRef }, { notifyReaders: true });

      const scoped = Array.from(yield* Fiber.join(scopedFiber));
      const streamId = scoped[0]?.streamId;
      assert.isString(streamId);

      const expectedReference = {
        projectId: ProjectId.make("org-b"),
        host: "dev.azure.com",
        repository: "org-b/project/_git/web",
        number: 7,
      };
      const expectedWarmScope = {
        projectId: ProjectId.make("org-b"),
        projectIds: [ProjectId.make("org-b"), ProjectId.make("org-b-legacy")],
        repositories: [
          { host: "dev.azure.com", repository: "org-b/project/_git/web" },
          { host: "dev.azure.com", repository: "web" },
          { host: "org-b.visualstudio.com", repository: "web" },
        ],
        reference: expectedReference,
      };
      assert.deepStrictEqual(scoped, [
        {
          revision: 2,
          streamId,
          scope: {
            projectId: ProjectId.make("org-b"),
            repositories: [
              { host: "dev.azure.com", repository: "org-b/project/_git/web" },
              { host: "dev.azure.com", repository: "web" },
              { host: "org-b.visualstudio.com", repository: "web" },
            ],
            reference: expectedReference,
          },
          reason: "mutation",
        },
        {
          revision: 3,
          streamId,
          scope: expectedWarmScope,
          reason: "mutation",
        },
        {
          revision: 4,
          streamId,
          scope: expectedWarmScope,
          reason: "checks-rerun",
        },
        {
          revision: 5,
          streamId,
          scope: expectedWarmScope,
          reason: "mutation",
        },
        {
          revision: 6,
          streamId,
          scope: expectedWarmScope,
          reason: "invalidate",
        },
      ]);
    }),
);

it.effect(
  "refreshes legacy visualstudio.com Azure selector panels when the workspace repo index is cold or stale",
  () =>
    Effect.gen(function* () {
      let orgBTitle = "Initial org-b PR";
      let otherOrgTitle = "Initial otherorg PR";
      const base = fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
        ...keyedByCanonicalKey,
        getChangeRequestSummary: (input) =>
          Effect.succeed({
            ...changeRequest(7, "2026-07-02T00:00:00Z"),
            title: input.cwd === "/other-org-legacy" ? otherOrgTitle : orgBTitle,
          }),
        updateChangeRequest: () => Effect.void,
      });
      const service = yield* makeService({
        projects: [
          project({
            id: "org-b",
            title: "org-b",
            workspaceRoot: "/org-b",
            repository: "org-b/project/_git/web",
            provider: SourceControlProviderKind.make("azure-devops"),
            host: "dev.azure.com",
          }),
          project({
            id: "org-b-legacy",
            title: "org-b-legacy",
            workspaceRoot: "/org-b-legacy",
            repository: "DefaultCollection/project/_git/web",
            remoteUrl: "https://org-b.visualstudio.com/DefaultCollection/project/_git/web",
            provider: SourceControlProviderKind.make("azure-devops"),
            host: "org-b.visualstudio.com",
          }),
          project({
            id: "other-org-legacy",
            title: "other-org-legacy",
            workspaceRoot: "/other-org-legacy",
            repository: "DefaultCollection/project/_git/web",
            remoteUrl: "https://otherorg.visualstudio.com/DefaultCollection/project/_git/web",
            provider: SourceControlProviderKind.make("azure-devops"),
            host: "otherorg.visualstudio.com",
          }),
        ],
        providers: [
          {
            ...base,
            capabilities: {
              ...base.capabilities,
              edit: { changeRequest: true, comment: false },
            },
          },
        ],
      });

      const modernRef = {
        projectId: "org-b" as ProjectId,
        host: "dev.azure.com",
        repository: "web",
        number: 7,
      };
      const legacyRef = {
        projectId: "org-b-legacy" as ProjectId,
        host: "org-b.visualstudio.com",
        repository: "web",
        number: 7,
      };
      const otherOrgLegacyRef = {
        projectId: "other-org-legacy" as ProjectId,
        host: "otherorg.visualstudio.com",
        repository: "web",
        number: 7,
      };

      // Seed one setup event so the collector acknowledges readiness while leaving the repo index cold.
      yield* service.invalidate({}, { notifyReaders: true });
      const eventsFiber = yield* startRefreshCollector(service.subscribeRefreshEvents, 4);

      // Populate per-project caches while leaving the full workspace repo index cold.
      assert.strictEqual((yield* service.summary(legacyRef))?.title, "Initial org-b PR");
      assert.strictEqual((yield* service.summary(otherOrgLegacyRef))?.title, "Initial otherorg PR");

      // Cold index: mutating dev.azure.com still covers org-b.visualstudio.com/web without leaking to otherorg.
      orgBTitle = "After cold modern update";
      otherOrgTitle = "Mutated otherorg on host";
      yield* service.update({ ...modernRef, title: orgBTitle });
      assert.strictEqual((yield* service.summary(legacyRef))?.title, "After cold modern update");
      assert.strictEqual((yield* service.summary(otherOrgLegacyRef))?.title, "Initial otherorg PR");

      // Warm the workspace repo index, then expire its 60s TTL so it becomes stale.
      yield* service.list({ state: "open" });
      yield* TestClock.adjust("61 seconds");

      assert.strictEqual((yield* service.summary(modernRef))?.title, "After cold modern update");
      assert.strictEqual((yield* service.summary(legacyRef))?.title, "After cold modern update");

      // Stale index: dev.azure.com mutation emits deterministic org-b.visualstudio.com/web alias and invalidates cache.
      orgBTitle = "After stale modern update";
      yield* service.update({ ...modernRef, title: orgBTitle });
      assert.strictEqual((yield* service.summary(legacyRef))?.title, "After stale modern update");

      // Stale index reverse direction: legacy visualstudio.com mutation invalidates dev.azure.com/web cache too.
      orgBTitle = "After stale legacy update";
      yield* service.update({ ...legacyRef, title: orgBTitle });
      assert.strictEqual((yield* service.summary(modernRef))?.title, "After stale legacy update");

      // Stale index turn refresh on dev.azure.com invalidates legacy visualstudio.com cache too.
      orgBTitle = "After stale turn";
      yield* service.refreshAfterTurn("org-b" as ProjectId);
      assert.strictEqual((yield* service.summary(legacyRef))?.title, "After stale turn");

      const events = Array.from(yield* Fiber.join(eventsFiber));
      const streamId = events[0]?.streamId;
      assert.isString(streamId);
      assert.deepStrictEqual(events, [
        {
          revision: 2,
          streamId,
          scope: {
            projectId: ProjectId.make("org-b"),
            repositories: [
              { host: "dev.azure.com", repository: "org-b/project/_git/web" },
              { host: "dev.azure.com", repository: "web" },
              { host: "org-b.visualstudio.com", repository: "web" },
            ],
            reference: {
              projectId: ProjectId.make("org-b"),
              host: "dev.azure.com",
              repository: "org-b/project/_git/web",
              number: 7,
            },
          },
          reason: "mutation",
        },
        {
          revision: 3,
          streamId,
          scope: {
            projectId: ProjectId.make("org-b"),
            repositories: [
              { host: "dev.azure.com", repository: "org-b/project/_git/web" },
              { host: "dev.azure.com", repository: "web" },
              { host: "org-b.visualstudio.com", repository: "web" },
            ],
            reference: {
              projectId: ProjectId.make("org-b"),
              host: "dev.azure.com",
              repository: "org-b/project/_git/web",
              number: 7,
            },
          },
          reason: "mutation",
        },
        {
          revision: 4,
          streamId,
          scope: {
            projectId: ProjectId.make("org-b-legacy"),
            repositories: [
              { host: "dev.azure.com", repository: "org-b/project/_git/web" },
              { host: "org-b.visualstudio.com", repository: "DefaultCollection/project/_git/web" },
              { host: "org-b.visualstudio.com", repository: "web" },
              { host: "dev.azure.com", repository: "web" },
            ],
            reference: {
              projectId: ProjectId.make("org-b-legacy"),
              host: "dev.azure.com",
              repository: "org-b/project/_git/web",
              number: 7,
            },
          },
          reason: "mutation",
        },
        {
          revision: 5,
          streamId,
          reason: "turn",
        },
      ]);
    }),
);

it.effect(
  "preserves newer project and repository epochs when overlapping refreshAfterTurn calls finish out of order",
  () =>
    Effect.gen(function* () {
      let currentTitle = "Stale v1";
      let summaryReads = 0;
      const pauseFirstP2 = yield* Deferred.make<void>();
      const releaseFirstP2 = yield* Deferred.make<void>();
      const pauseSecondWaveP1 = yield* Deferred.make<void>();
      const releaseSecondWaveP1 = yield* Deferred.make<void>();
      let pausedFirstP2 = false;
      let pauseWave2Armed = false;
      let pausedWave2P1 = false;

      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web-a", workspaceRoot: "/a", repository: "acme/web" }),
          project({ id: "p2", title: "web-b", workspaceRoot: "/b", repository: "acme/web" }),
        ],
        onReadCacheInvalidate: (scope) =>
          Effect.gen(function* () {
            if (scope === "project:p2" && !pausedFirstP2) {
              pausedFirstP2 = true;
              yield* Deferred.succeed(pauseFirstP2, undefined);
              yield* Deferred.await(releaseFirstP2);
              return;
            }
            if (scope === "project:p1" && pauseWave2Armed && !pausedWave2P1) {
              pausedWave2P1 = true;
              yield* Deferred.succeed(pauseSecondWaveP1, undefined);
              yield* Deferred.await(releaseSecondWaveP1);
            }
          }),
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequests: () =>
              Effect.succeed({ items: [], truncated: false, continues: false }),
            getChangeRequestSummary: () =>
              Effect.sync(() => {
                summaryReads += 1;
                return {
                  ...changeRequest(42, "2026-07-02T00:00:00Z"),
                  title: currentTitle,
                };
              }),
          }),
        ],
      });

      const refP1 = {
        projectId: "p1" as ProjectId,
        host: "github.com",
        repository: "acme/web",
        number: 42,
      };
      const refP2 = {
        projectId: "p2" as ProjectId,
        host: "github.com",
        repository: "acme/web",
        number: 42,
      };

      // Warm the workspace repo index so refreshAfterTurn(p1) covers both p1 and p2.
      yield* service.list({ state: "open" });

      // Start older refresh (epoch 1): bumps p1 and p2, then pauses before bumping repoEpochs.
      const olderRefresh = yield* Effect.forkChild(service.refreshAfterTurn("p1" as ProjectId));
      yield* Deferred.await(pauseFirstP2);

      // Populate p1's lastGoodSummary under epoch 1 with the stale title.
      assert.strictEqual((yield* service.summary(refP1)).title, "Stale v1");

      // Expire the index so the newer refresh on p2 updates p2 and repoEpochs to epoch 2 without touching p1.
      yield* TestClock.adjust("61 seconds");
      currentTitle = "Fresh v2";
      yield* service.refreshAfterTurn("p2" as ProjectId);
      assert.strictEqual((yield* service.summary(refP1)).title, "Fresh v2");

      // Resume the older refresh; its bumpRepoEpoch(repo, 1) must not regress repoEpochs back to 1.
      yield* Deferred.succeed(releaseFirstP2, undefined);
      yield* Fiber.join(olderRefresh);
      assert.strictEqual((yield* service.summary(refP1)).title, "Fresh v2");

      // Also verify bumpProjectEpoch cannot regress: pause an older warm refresh on project:p1
      // before it writes projectEpochs[p2] and repoEpochs, let a newer refresh complete, then resume.
      yield* service.list({ state: "open" });
      pauseWave2Armed = true;
      const olderWave2 = yield* Effect.forkChild(service.refreshAfterTurn("p1" as ProjectId));
      yield* Deferred.await(pauseSecondWaveP1);

      currentTitle = "Fresh v3";
      yield* service.refreshAfterTurn("p2" as ProjectId);
      const readsBeforeV3 = summaryReads;
      assert.strictEqual((yield* service.summary(refP2)).title, "Fresh v3");
      assert.strictEqual(summaryReads, readsBeforeV3 + 1);

      yield* Deferred.succeed(releaseSecondWaveP1, undefined);
      yield* Fiber.join(olderWave2);
      // Epoch for p2 stays at the newer refresh, hitting the cached v3 summary without regressing.
      assert.strictEqual((yield* service.summary(refP2)).title, "Fresh v3");
      assert.strictEqual(summaryReads, readsBeforeV3 + 1);
    }),
);

it.effect(
  "invalidates epochs and emits a scoped refresh uninterruptibly when a PR mutation is interrupted or fails at the provider",
  () =>
    Effect.gen(function* () {
      const writeEntered = yield* Deferred.make<void>();
      let title = "Initial";
      let mode: "interrupt" | "provider-error" = "interrupt";
      const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
        getChangeRequest: () => Effect.succeed({ ...hostedChangeRequest("body"), title }),
        updateChangeRequest: () =>
          mode === "interrupt"
            ? Effect.gen(function* () {
                title = "Interrupted Write";
                yield* Deferred.succeed(writeEntered, undefined);
                return yield* Effect.never;
              })
            : Effect.suspend(() => {
                title = "Partial Provider Write";
                return Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "updateChangeRequest",
                    reason: "failed",
                    detail: "partial write",
                  }),
                );
              }),
      });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          {
            ...provider,
            capabilities: {
              ...provider.capabilities,
              edit: { changeRequest: true, comment: true },
            },
          },
        ],
      });
      const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      // Seed one setup event so startRefreshCollector confirms subscription readiness first.
      yield* service.invalidate({}, { notifyReaders: true });
      const eventsFiber = yield* startRefreshCollector(service.subscribeRefreshEvents, 2);

      // Warm cache with initial summary.
      assert.strictEqual((yield* service.summary(ref)).title, "Initial");

      // 1) Interrupted mutation after remote write invalidates cache/epochs and emits refresh.
      const interruptedUpdate = yield* service
        .update({ ...ref, title: "Interrupted Write" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(writeEntered);
      yield* Fiber.interrupt(interruptedUpdate);
      assert.strictEqual((yield* service.summary(ref)).title, "Interrupted Write");

      // 2) Provider failure after partial remote write also invalidates and emits refresh.
      mode = "provider-error";
      const err = yield* service
        .update({ ...ref, title: "Partial Provider Write" })
        .pipe(Effect.flip);
      assert.strictEqual(err._tag, "PullRequestOperationError");
      assert.strictEqual((yield* service.summary(ref)).title, "Partial Provider Write");

      const collected = Array.from(yield* Fiber.join(eventsFiber));
      assert.deepStrictEqual(
        collected.map((event) => event.reason),
        ["mutation", "mutation"],
      );
    }),
);

it.effect("pollsChecks is true only for providers with check reads and no live event stream", () =>
  Effect.gen(function* () {
    const forgejo = fakePullRequestProvider("forgejo", {
      getChangeRequestChecks: () => Effect.succeed({ state: "open", checks: [] }),
    });
    const github = fakePullRequestProvider("github", {
      changeRequestEvents: () => Stream.never,
      getChangeRequestChecks: () => Effect.succeed({ state: "open", checks: [] }),
    });
    const noChecks = fakePullRequestProvider("custom", {});
    const service = yield* makeService({
      projects: [],
      providers: [forgejo, github, noChecks],
    });
    assert.isTrue(service.pollsChecks?.(SourceControlProviderKind.make("forgejo")));
    assert.isFalse(service.pollsChecks?.(SourceControlProviderKind.make("github")));
    assert.isFalse(service.pollsChecks?.(SourceControlProviderKind.make("custom")));
  }),
);

it.effect("pauses anonymous Bitbucket reads and resumes background reads after connecting", () =>
  Effect.gen(function* () {
    const provider = SourceControlProviderKind.make("bitbucket");
    const host = "bitbucket.org";
    const detail =
      "Bitbucket isn't connected. Add your Bitbucket token in Settings → Source control & issues.";
    const rateLimits = yield* SourceControlRateLimit.make;
    const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
    const authorizations: Array<string | undefined> = [];
    const { pullRequests } = yield* bitbucketDriver.make.pipe(
      Effect.provideService(SourceControlRateLimit.SourceControlRateLimit, rateLimits),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request, url) =>
          Effect.sync(() => {
            const authorization = request.headers.authorization;
            authorizations.push(authorization);
            const response =
              authorization === undefined
                ? new Response(null, { status: 429, headers: { "retry-after": "60" } })
                : url.pathname.endsWith("/user")
                  ? Response.json({ nickname: "bitbucket-user" })
                  : Response.json({ values: [] });
            return HttpClientResponse.fromWeb(request, response);
          }),
        ),
      ),
    );
    assert.isNotNull(pullRequests);
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/repo",
          repository: "acme/web",
          provider: "bitbucket",
          host,
        }),
      ],
      providers: [pullRequests],
      rateLimits,
    });
    const unauthenticated = {
      _tag: "PullRequestUnavailableError",
      reason: "cli-unauthenticated",
      provider,
      requirement: detail,
    };

    expect(yield* Effect.flip(service.list({ state: "open" }))).toMatchObject(unauthenticated);
    expect(yield* Effect.flip(service.list({ state: "open" }))).toMatchObject(unauthenticated);
    expect(
      yield* Effect.flip(
        service.activity({ projectId: "p1" as ProjectId, repository: "acme/web", number: 1 }),
      ),
    ).toMatchObject(unauthenticated);
    expect(authorizations).toEqual([undefined]);
    expect(yield* rateLimits.check({ provider, host })).toBe(0);

    yield* settings.update({
      sourceControlHosts: { bitbucket: { accessToken: "saved-access-token" } },
    });
    expect(yield* service.list({ state: "open" })).toMatchObject({
      viewers: { [host]: "bitbucket-user" },
      errors: [],
    });
    expect(authorizations).toEqual([
      undefined,
      "Bearer saved-access-token",
      "Bearer saved-access-token",
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        TestSourceControlHost.layer(),
        NodeServices.layer,
        NodeCrypto.layer,
        FeatureFlags.layerTest(),
        ConfigProvider.layer(ConfigProvider.fromUnknown({})),
      ),
    ),
  ),
);
