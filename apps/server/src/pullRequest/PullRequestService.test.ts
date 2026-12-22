import { SourceControlProviderKind } from "@t3tools/contracts";
import { assert, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import type {
  OrchestrationProjectShell,
  PullRequestReviewCapabilities,
  PullRequestReviewerCapabilities,
  RepositoryOrigin,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  ProjectId,
  PullRequestOperationError,
  PullRequestSummary,
  WorkspaceRootId,
} from "@t3tools/contracts";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as MeituanExternalStatusCache from "../persistence/MeituanExternalStatusCache.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import type { SourceControlProvider } from "@t3tools/source-control-core/server/SourceControlProvider";
import {
  fakePullRequestProvider,
  fakeSourceControlProvider,
} from "@t3tools/source-control-testing/fakeSourceControlDriver";
import {
  PullRequestProviderError,
  PullRequestWebOrigin,
  type ProviderChangeRequest,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as PullRequestService from "./PullRequestService.ts";
import { resolveTarget } from "./pullRequestTarget.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

// This fork bundles only the GitHub, GitLab and Meituan source-control definitions, so the
// Azure DevOps cases below can only run where that definition is present again.
const azureSourceControlBundled =
  sourceControlDefinitions.findByPublicHost("dev.azure.com") !== undefined;

// Like Azure DevOps, whose repository names repeat across organizations and projects.
const keyedByCanonicalKey = {
  repositoryKey: ({ canonicalKey }: { readonly canonicalKey: string }) => canonicalKey,
};

// Mirrors the private bound in PullRequestFilesViewed.ts.
const MAX_FILES_VIEWED_ROWS = 500;
const encodePullRequestSummary = Schema.encodeEffect(Schema.fromJsonString(PullRequestSummary));
const decodePullRequestSummary = Schema.decodeEffect(Schema.fromJsonString(PullRequestSummary));

function project(input: {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repository?: string;
  readonly provider?: string;
  readonly host?: string;
  readonly remoteUrl?: string;
  readonly origin?: RepositoryOrigin;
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
            ...(input.origin === undefined ? {} : { origin: input.origin }),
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

it.effect.each([false, true])(
  "does not reseed refreshed previews from cached repository pages (batched=%s)",
  (batched) =>
    Effect.gen(function* () {
      let previewReads = 0;
      let listReads = 0;
      let title = "Change request 1";
      const readPage = Effect.sync(() => {
        listReads++;
        return {
          items: [{ ...changeRequest(1, "2026-07-02T00:00:00Z"), title, repository: "acme/web" }],
          truncated: false,
          continues: false,
        };
      });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequests: () => readPage,
            ...(batched ? { listChangeRequestsAcross: () => readPage } : {}),
            getChangeRequestPreview: () =>
              Effect.sync(() => {
                previewReads++;
                return { ...changeRequest(1, "2026-07-02T00:00:00Z"), title };
              }),
          }),
        ],
      });
      const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      yield* service.list({ state: "open" });
      assert.strictEqual((yield* service.preview(ref)).title, "Change request 1");
      assert.strictEqual(previewReads, 0);
      title = "Renamed after refresh";
      yield* service.invalidate({ reference: ref });
      yield* service.list({ state: "open", projectId: ref.projectId });
      assert.strictEqual((yield* service.preview(ref)).title, title);
      assert.strictEqual(previewReads, 1);
      title = "Renamed after turn";
      yield* service.refreshAfterTurn(ref.projectId);
      yield* service.list({ state: "open", projectIds: [ref.projectId] });
      assert.strictEqual((yield* service.preview(ref)).title, title);
      assert.strictEqual(previewReads, 2);
      assert.strictEqual(listReads, 1);
      yield* service.list({ state: "open", limit: 1 });
      assert.strictEqual((yield* service.preview(ref)).title, title);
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

function makeService(input: Parameters<typeof makePullRequestServiceHarness>[0]) {
  return makePullRequestServiceHarness(input).pipe(Effect.map((harness) => harness.service));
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
    assert.deepStrictEqual((yield* service.listStats({ refs: [ref] })).stats, []);
  }),
);

it.effect.each([
  "http://127.0.0.1:49941/acme/repo.git",
  "http://localhost:8080/acme/repo.git",
  "http://[::1]:8080/acme/repo.git",
  "ssh://git@127.0.0.1:2222/acme/repo.git",
])("never asks a forge about the local fixture remote %s", (remoteUrl) =>
  Effect.gen(function* () {
    const listed: string[] = [];
    const webReads: string[] = [];
    const service = yield* makeService({
      projects: [
        // An unrecognized local remote and one persisted with a concrete provider both stay local.
        project({
          id: "unknown",
          title: "unknown",
          workspaceRoot: "/unknown",
          repository: "acme/repo",
          provider: "unknown",
          remoteUrl,
        }),
        project({
          id: "github",
          title: "github",
          workspaceRoot: "/github",
          repository: "acme/repo",
          provider: "github",
          remoteUrl,
        }),
        // A persisted loopback host still means this machine, even when the remote is an SSH alias
        // the forge cannot recognize.
        project({
          id: "persisted-loopback",
          title: "persisted-loopback",
          workspaceRoot: "/persisted-loopback",
          repository: "acme/repo",
          provider: "github",
          host: "127.0.0.1:49941",
          remoteUrl: "git@github-loopback:acme/repo.git",
        }),
        project({
          id: "public",
          title: "public",
          workspaceRoot: "/public",
          repository: "acme/ok",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) => {
            listed.push(repository);
            return Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: false,
            });
          },
        }),
      ],
      sourceControlProvider: {
        resolveRemoteWebHost: ({ cwd }: { readonly cwd: string }) => {
          webReads.push(cwd);
          return Effect.succeed(null);
        },
      } as unknown as SourceControlProvider["Service"],
    });

    const result = yield* service.list({ state: "open" });

    // The loopback remotes are dropped before any candidate is built, so only the public one asks.
    assert.deepStrictEqual(
      result.entries.map(({ repository }) => repository),
      ["acme/ok"],
    );
    assert.deepStrictEqual(listed, ["acme/ok"]);
    assert.deepStrictEqual(webReads, ["/public"]);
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
      sourceControlRegistrations: [
        {
          kind: SourceControlProviderKind.make("github"),
          provider: fakeSourceControlProvider("github"),
          discovery: {
            type: "managed-cli",
            kind: SourceControlProviderKind.make("github"),
            label: "GitHub",
            installHint: "Install gh.",
            probe: () => Effect.die("unused"),
            refineUnknownRemote: ({ context }) =>
              Effect.succeed({
                ...context.provider,
                kind: SourceControlProviderKind.make("github"),
                name: "GitHub Self-Hosted",
              }),
          },
        },
      ],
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
    const gitlab = (id: string, host: string) =>
      project({
        id,
        title: host,
        workspaceRoot: `/${id}`,
        repository: "proj/repo",
        provider: SourceControlProviderKind.make("gitlab"),
        host,
      });
    const service = yield* makeService({
      projects: [gitlab("p1", "gitlab.com"), gitlab("p2", "gitlab.example.com")],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          servesHost: (host) => host === "gitlab.com",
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

    assert.deepStrictEqual([...reached], ["gitlab.com"]);
    assert.deepStrictEqual(
      result.providers.map(({ host, configured, detail }) => ({ host, configured, detail })),
      [
        { host: "gitlab.com", configured: true, detail: null },
        {
          host: "gitlab.example.com",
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
      "github https://github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|1|1",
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
          provider: SourceControlProviderKind.make("gitlab"),
          host: "gitlab.com",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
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
      "gitlab https://gitlab.com acme/web": "2026-07-02T00:00:00Z|4|7",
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
            provider: "gitlab",
            host: "gitlab.com",
          }),
        ],
        providers: [
          // Pages inclusively by update time, excluding rows already sent.
          fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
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
      "github https://github.com pingdotgg/t3code": "2026-07-01T00:00:00Z|3|9",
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
      "github https://github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|3|6,7,8",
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

it.effect("reports one Meituan credential failure across the affected checkouts", () =>
  Effect.gen(function* () {
    const kind = SourceControlProviderKind.make("meituan");
    const attempts: string[] = [];
    const service = yield* makeService({
      projects: Array.from({ length: 15 }, (_, index) =>
        project({
          id: `p${index}`,
          title: `service-${index}`,
          workspaceRoot: `/repo-${index}`,
          repository: `team/service-${index}`,
          provider: kind,
          host: "git.sankuai.com",
        }),
      ),
      providers: [
        fakePullRequestProvider(kind, {
          getViewer: ({ cwd }) => {
            attempts.push(cwd);
            return Effect.fail(
              new PullRequestProviderError({
                provider: kind,
                operation: "getViewer",
                reason: "unauthenticated",
                detail: "The credential was rejected.",
                meituanSignIn: "expired",
              }),
            );
          },
        }),
      ],
    });

    const error = yield* Effect.flip(service.list({ state: "open" }));
    assert.strictEqual(error._tag, "PullRequestUnavailableError");
    assert.strictEqual(attempts.length, 1);
    assert.lengthOf(error.listResult?.errors ?? [], 15);
    assert.isTrue(
      error.listResult?.errors.every(({ meituanSignIn }) => meituanSignIn === "expired"),
    );
  }),
);

it.effect("keeps readable repositories when a Meituan list read rejects its cached account", () =>
  Effect.gen(function* () {
    const kind = SourceControlProviderKind.make("meituan");
    const service = yield* makeService({
      projects: [
        project({
          id: "meituan",
          title: "service",
          workspaceRoot: "/service",
          repository: "team/service",
          provider: kind,
          host: "git.sankuai.com",
        }),
        project({ id: "github", title: "docs", workspaceRoot: "/docs", repository: "team/docs" }),
      ],
      providers: [
        fakePullRequestProvider(kind, {
          listChangeRequests: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: kind,
                operation: "listChangeRequests",
                reason: "unauthenticated",
                detail: "The credential was rejected.",
                meituanSignIn: "expired",
              }),
            ),
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(42, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: false,
            }),
        }),
      ],
    });
    const result = yield* service.list({ state: "open" });
    assert.deepStrictEqual(
      result.entries.map(({ projectId, number }) => [projectId, number]),
      [[ProjectId.make("github"), 42]],
    );
    assert.deepStrictEqual(
      result.errors.map(({ projectId, meituanSignIn }) => [projectId, meituanSignIn]),
      [[ProjectId.make("meituan"), "expired"]],
    );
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

it.effect("retains a GitLab host summary when the provider rejects saved credentials", () =>
  Effect.gen(function* () {
    const provider = fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
      getViewer: () =>
        Effect.fail(
          new PullRequestProviderError({
            provider: SourceControlProviderKind.make("gitlab"),
            operation: "getViewer",
            reason: "failed",
            detail: "HTTP 403",
          }),
        ),
    });
    const service = yield* makeService({
      projects: [
        project({
          id: "gitlab",
          title: "Widget",
          workspaceRoot: "/widget",
          repository: "acme/widget",
          provider: "gitlab",
          host: "gitlab.com",
        }),
      ],
      providers: [provider],
    });
    for (const filter of [{}, { host: "gitlab.com" }]) {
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
        [{ host: "gitlab.com", configured: false, projectIds: undefined }],
      );
      assert.deepStrictEqual(result.entries, []);
      assert.deepStrictEqual(
        result.errors.map(({ projectId }) => projectId),
        ["gitlab"],
      );
    }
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

it.effect("asks the host with one Unicode form of the query", () =>
  Effect.gen(function* () {
    const queries: Array<string | undefined> = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: (input) => {
            queries.push(input.query);
            return Effect.succeed({ items: [], truncated: false, continues: false });
          },
        }),
      ],
    });

    yield* service.list({ state: "all", query: "café" });

    assert.deepStrictEqual(queries, ["café"]);
  }),
);

it.effect("isolates the PR list cache for a thread's pinned checkout", () =>
  Effect.gen(function* () {
    const current = project({
      id: "p1",
      title: "Project",
      workspaceRoot: "/new",
      repository: "team/new",
    });
    const previous = project({
      id: "p1",
      title: "Project",
      workspaceRoot: "/old",
      repository: "team/old",
    });
    const listed: string[][] = [];
    const service = yield* makeService({
      projects: [current],
      checkoutProject: previous,
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ cwd, repository }) =>
            Effect.sync(() => {
              listed.push([cwd, repository]);
              return { items: [], truncated: false, continues: false };
            }),
        }),
      ],
    });
    const input = { state: "open", projectId: current.id } as const;
    yield* service.list(input);
    yield* service.list(input, previous.workspaceRoot);
    yield* service.list(input);
    assert.deepStrictEqual(listed, [
      ["/new", "team/new"],
      ["/old", "team/old"],
    ]);
  }),
);

it.effect("reads and updates a GitLab PR through the pinned checkout after a project moves", () =>
  Effect.gen(function* () {
    const current = project({
      id: "p1",
      title: "Project",
      workspaceRoot: "/new",
      repository: "team/new",
    });
    const previous = project({
      id: "p1",
      title: "Project",
      workspaceRoot: "/old",
      repository: "team/old",
      provider: "gitlab",
    });
    const mutations: string[] = [];
    const service = yield* makeService({
      projects: [current],
      checkoutProject: previous,
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getChangeRequest: ({ cwd }) => Effect.succeed(hostedChangeRequest(cwd)),
          updateChangeRequest: ({ cwd }) => Effect.sync(() => void mutations.push(cwd)),
        }),
      ],
    });
    const ref = { projectId: current.id, host: "gitlab.com", repository: "team/old", number: 1 };
    const pinned = { ...ref, [PullRequestService.checkoutRoot]: previous.workspaceRoot };
    assert.strictEqual((yield* service.detail(pinned)).body, "/old");
    yield* service.update({ ...pinned, title: "Updated" });
    assert.deepStrictEqual(mutations, ["/old"]);
    assert.isTrue(Exit.isFailure(yield* Effect.exit(service.detail(ref))));
  }),
);

it.effect.each([false, true])("lists forks independently of their upstream (batch: %s)", (batch) =>
  Effect.gen(function* () {
    const origin = {
      canonicalKey: "github.com/uiliugang/t3code",
      remoteUrl: "https://github.com/uiliugang/t3code.git",
      displayName: "uiliugang/t3code",
    };
    const repositories = ["uiliugang/t3code", "other/t3code", "pingdotgg/t3code"];
    const listed: string[] = [];
    const service = yield* makeService({
      projects: [origin, origin, { canonicalKey: "github.com/other/t3code" }, undefined].map(
        (origin, index) =>
          project({
            id: `p${index}`,
            title: "t3code",
            workspaceRoot: `/w${index}`,
            repository: "pingdotgg/t3code",
            ...(origin === undefined ? {} : { origin }),
          }),
      ),
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) => {
            assert.strictEqual(batch, false);
            listed.push(repository);
            return Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: false,
            });
          },
          ...(batch
            ? ({
                listChangeRequestsAcross: (input) => {
                  listed.push(...input.repositories);
                  return Effect.succeed({
                    items: input.repositories.map((repository) =>
                      batchedChangeRequest(1, repository, "2026-07-02T00:00:00Z"),
                    ),
                    truncated: false,
                    continues: false,
                  });
                },
              } satisfies Pick<PullRequestProviderApi, "listChangeRequestsAcross">)
            : {}),
          getChangeRequest: ({ repository }) =>
            Effect.succeed(hostedChangeRequest(`From ${repository}`)),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });
    assert.deepStrictEqual(listed.toSorted(), repositories.toSorted());
    assert.deepStrictEqual(
      result.entries.map((entry) => entry.repository).toSorted(),
      repositories.toSorted(),
    );
    for (const repository of [origin.displayName, "pingdotgg/t3code"]) {
      const detail = yield* service.detail({
        projectId: "p0" as ProjectId,
        host: "github.com",
        repository,
        number: 1,
      });
      assert.strictEqual(detail.body, `From ${repository}`);
    }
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
      repository: "acme/web",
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

it.effect.each([false])(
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

it.effect(
  "reuses headSha from getViewerPermissions without calling getChangeRequest and checks permissions first",
  () =>
    Effect.gen(function* () {
      const head = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
      const permissionCalls: Array<{ readonly includeHeadSha?: boolean | undefined }> = [];
      const pinned: Array<string | undefined> = [];
      const reviewed: Array<string | undefined> = [];
      let canMerge = true;
      let allowedVerdicts: ReadonlyArray<"comment" | "approve" | "request-changes"> = [
        "comment",
        "approve",
        "request-changes",
      ];
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getViewerPermissions: (input) =>
              Effect.sync(() => {
                permissionCalls.push({ includeHeadSha: input.includeHeadSha });
                return {
                  actions: canMerge ? ["merge"] : [],
                  comment: true,
                  resolve: true,
                  verdicts: allowedVerdicts,
                  requestReviewers: true,
                  ...(input.includeHeadSha === true ? { headSha: head } : {}),
                };
              }),
            getChangeRequest: () => Effect.die("Unexpected detail read"),
            getChangeRequestSummary: () => Effect.succeed(changeRequest(1, "2026-09-03T00:00:00Z")),
            runAction: (input) => Effect.sync(() => void pinned.push(input.expectedHeadSha)),
            submitReview: (input) => Effect.sync(() => void reviewed.push(input.expectedHeadSha)),
          }),
        ],
      });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const approval = { ...reference, verdict: "approve" as const, body: "", comments: [] };

      yield* service.runAction({ ...reference, action: "merge", expectedHeadSha: "0a1b2c3d4" });
      yield* service.submitReview({ ...approval, expectedHeadSha: "0a1b2c3d4" });
      assert.deepStrictEqual(pinned, [head]);
      assert.deepStrictEqual(reviewed, [head]);

      const actionMismatch = yield* Effect.flip(
        service.runAction({ ...reference, action: "merge", expectedHeadSha: "deadbeef" }),
      );
      assert.include(actionMismatch.message, `The head is now ${head}, not deadbeef.`);

      const reviewMismatch = yield* Effect.flip(
        service.submitReview({ ...approval, expectedHeadSha: "deadbeef" }),
      );
      assert.include(reviewMismatch.message, `The head is now ${head}, not deadbeef.`);

      canMerge = false;
      allowedVerdicts = ["comment"];
      const forbiddenAction = yield* Effect.flip(
        service.runAction({ ...reference, action: "merge", expectedHeadSha: "deadbeef" }),
      );
      assert.include(forbiddenAction.message, "write access");

      const forbiddenReview = yield* Effect.flip(
        service.submitReview({ ...approval, expectedHeadSha: "deadbeef" }),
      );
      assert.include(forbiddenReview.message, "write access");

      assert.deepStrictEqual(
        permissionCalls,
        Array.from({ length: 6 }, () => ({ includeHeadSha: true })),
      );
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
    yield* service.runAction({
      ...reference,
      repository: " ACME/WEB ",
      action: "merge",
      mergeMethod: "merge",
    });

    assert.deepStrictEqual(Option.getOrThrow(yield* Fiber.join(observedMerge)), {
      ...reference,
      host: "github.com",
      target: { provider: SourceControlProviderKind.make("github"), origin: "https://github.com" },
      mergedAt,
      baseBranch: "main",
      headBranch: "feat/1",
      url: "https://host/pull/1",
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
      host: "github.com",
      target: { provider: SourceControlProviderKind.make("github"), origin: "https://github.com" },
      mergedAt,
      baseBranch: merged.baseBranch,
      headBranch: merged.headBranch,
      url: merged.url,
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

it.effect("keeps two hosts of one provider kind as two accounts", () =>
  Effect.gen(function* () {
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
          getViewer: (input) => Effect.succeed(viewerFor[input.cwd] ?? "unknown"),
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
    assert.deepStrictEqual(result.viewers, {
      "github https://github.com": "bilal",
      "github https://github.acme.dev": "b.hassan",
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
    const service = yield* makeService({
      onProjectRead: () => {
        projectReads += 1;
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
    yield* service.withSharedProjectReads(
      Effect.all([read(8), read(9), read(10)], { concurrency: "unbounded" }),
    );
    // The fallback route is already cached on `frontend`, so all three share its single project read.
    assert.strictEqual(projectReads, readsPerReference + 1);
    const readsAfterSharedSweep = projectReads;
    yield* read(11);
    assert.isAbove(projectReads, readsAfterSharedSweep);
    assert.isBelow(projectReads, readsAfterSharedSweep + readsPerReference);
  }),
);

it.effect.each(["github", "gitlab"] as const)(
  "keeps an explicit %s authority when the checkout uses another port",
  (provider) =>
    Effect.gen(function* () {
      const checkout = project({
        id: "custom",
        title: "Custom port",
        workspaceRoot: "/custom",
        host: "forge.test",
        repository: "acme/app",
        remoteUrl: "https://forge.test:8443/acme/app.git",
        provider,
      });
      const target = { repository: "acme/app", number: 7 };
      assert.strictEqual((yield* resolveTarget(target, checkout)).host, "forge.test:8443");
      const explicit = yield* resolveTarget({ ...target, host: "forge.test" }, checkout);
      assert.strictEqual(explicit.host, "forge.test");
      assert.strictEqual(new URL(explicit.url).origin, "https://forge.test");
      const defaultPort = yield* resolveTarget({ ...target, host: "forge.test:443" }, checkout);
      assert.deepStrictEqual(defaultPort, yield* resolveTarget({ url: defaultPort.url }, checkout));
    }),
);

it.effect("borrows the selected checkout's forge and web origin for a sibling repository", () =>
  Effect.gen(function* () {
    const http = project({
      id: "http",
      title: "HTTP GitLab",
      workspaceRoot: "/http",
      host: "forge.test",
      repository: "acme/app",
      remoteUrl: "http://forge.test/acme/app.git",
      provider: "gitlab",
    });
    const github = project({
      id: "github",
      title: "GitHub",
      workspaceRoot: "/github",
      host: "forge.test",
      repository: "acme/app",
    });
    const gitlab = project({
      id: "gitlab",
      title: "HTTPS GitLab",
      workspaceRoot: "/gitlab",
      host: "forge.test",
      repository: "acme/sibling",
      provider: "gitlab",
    });
    const reads: Array<string> = [];
    const actions: Array<string> = [];
    const service = yield* makeService({
      projects: [http, github, gitlab],
      providers: ["gitlab", "github"].map((provider) =>
        fakePullRequestProvider(SourceControlProviderKind.make(provider), {
          getChangeRequest: ({ cwd }) => {
            reads.push(`${provider}:${cwd}`);
            return Effect.succeed(hostedChangeRequest("Sibling repository"));
          },
          runAction: ({ cwd }) =>
            Effect.sync(() => {
              actions.push(`${provider}:${cwd}`);
            }),
        }),
      ),
    });
    yield* service.detail({
      projectId: gitlab.id,
      host: "forge.test",
      repository: "acme/app",
      number: 7,
    });
    assert.deepStrictEqual(reads, ["gitlab:/gitlab"]);
    const target = yield* resolveTarget(
      { url: "http://forge.test/acme/app/-/merge_requests/7" },
      gitlab,
    );
    const ref = { projectId: github.id, ...target };
    assert.strictEqual((yield* service.detail(ref)).projectId, http.id);
    yield* service.runAction({ ...ref, action: "close" });
    assert.deepStrictEqual(actions, ["gitlab:/http"]);
  }),
);

it.effect("does not treat an SSH checkout's guessed HTTPS origin as a verified read endpoint", () =>
  Effect.gen(function* () {
    const checkout = project({
      id: "ssh",
      title: "GitLab over SSH",
      workspaceRoot: "/ssh",
      host: "forge.test",
      repository: "acme/app",
      remoteUrl: "git@forge.test:acme/app.git",
      provider: "gitlab",
    });
    const provider = SourceControlProviderKind.make("gitlab");
    const seen: Array<string | null> = [];
    const service = yield* makeService({
      projects: [checkout],
      providers: [
        fakePullRequestProvider(provider, {
          getChangeRequest: () =>
            Effect.gen(function* () {
              seen.push(yield* PullRequestWebOrigin);
              return {
                ...hostedChangeRequest("SSH checkout"),
                url: "http://forge.test/acme/app/-/merge_requests/7",
              };
            }),
          runAction: () =>
            Effect.gen(function* () {
              seen.push(yield* PullRequestWebOrigin);
            }),
        }),
      ],
    });
    const legacy = {
      projectId: checkout.id,
      host: "forge.test",
      repository: "acme/app",
      number: 7,
    };
    yield* service.detail(legacy);
    yield* service.detail({ ...legacy, target: { provider, origin: "http://forge.test" } });
    yield* service.runAction({ ...legacy, action: "close" });
    assert.deepStrictEqual(seen, [null, "http://forge.test", "https://forge.test"]);
  }),
);

it.effect("routes a projectless watch to the same repository's SSH checkout", () =>
  Effect.gen(function* () {
    const scratch = project({ id: "scratch", title: "No project", workspaceRoot: "/scratch" });
    const checkout = project({
      id: "ssh",
      title: "GitLab over SSH",
      workspaceRoot: "/ssh",
      host: "forge.test",
      repository: "acme/app",
      remoteUrl: "git@forge.test:acme/app.git",
      provider: "gitlab",
    });
    const provider = SourceControlProviderKind.make("gitlab");
    const service = yield* makeService({
      projects: [scratch, checkout],
      providers: [
        fakePullRequestProvider(provider, {
          getChangeRequestWatchFingerprint: ({ cwd, repository }) =>
            Effect.gen(function* () {
              assert.strictEqual(cwd, checkout.workspaceRoot);
              assert.strictEqual(repository, "acme/app");
              assert.strictEqual(yield* PullRequestWebOrigin, "http://forge.test");
              return { status: "steady", remarks: "" };
            }),
        }),
      ],
    });
    const ref = {
      projectId: scratch.id,
      host: "forge.test",
      repository: "acme/app",
      number: 7,
      target: { provider, origin: "http://forge.test" },
    };
    assert.deepStrictEqual(yield* service.watchFingerprint(ref), { status: "steady", remarks: "" });
    assert.isTrue(
      Exit.isFailure(
        yield* Effect.exit(
          service.watchFingerprint({
            ...ref,
            repository: "acme/sibling",
            target: { provider, origin: "https://forge.test" },
          }),
        ),
      ),
    );
  }),
);

it.effect.each(["github", "gitlab"] as const)(
  "routes the same %s repository and change request number to the requested HTTPS authority",
  (provider) =>
    Effect.gen(function* () {
      const standard = project({
        id: "standard",
        title: "Default port",
        workspaceRoot: "/standard",
        host: "forge.test",
        repository: "acme/app",
        provider,
      });
      const custom = project({
        id: "custom",
        title: "Custom port",
        workspaceRoot: "/custom",
        host: "forge.test",
        repository: "acme/app",
        remoteUrl: "https://forge.test:8443/acme/app.git",
        provider,
      });
      const service = yield* makeService({
        projects: [standard, custom],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make(provider), {
            getChangeRequestSummary: ({ host, cwd }) =>
              Effect.succeed({
                ...changeRequest(7, "2026-07-02T00:00:00Z"),
                title: `${host} ${cwd}`,
              }),
          }),
        ],
      });
      for (const [projectId, host, expected] of [
        [standard.id, "forge.test:8443", "forge.test:8443 /custom"],
        [custom.id, "forge.test", "forge.test /standard"],
      ] as const) {
        const summary = yield* service.summary(
          { projectId, host, repository: "acme/app", number: 7 },
          { recoverTransientFailure: false },
        );
        assert.strictEqual(summary.title, expected);
      }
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

it.effect("notifies readers and drops cached reviewers after a partially failed batch", () =>
  Effect.gen(function* () {
    const reviewers: Array<{ login: string; name: null; avatarUrl: null }> = [];
    let cachedReviewers: typeof reviewers | undefined;
    const kind = SourceControlProviderKind.make("meituan");
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: kind,
          host: "git.sankuai.com",
        }),
      ],
      providers: [
        fakePullRequestProvider(kind, {
          getChangeRequest: () =>
            Effect.sync(() => {
              cachedReviewers ??= [...reviewers];
              return { ...hostedChangeRequest("body"), reviewers: cachedReviewers };
            }),
          forgetChangeRequestReads: () =>
            Effect.sync(() => {
              cachedReviewers = undefined;
            }),
          setReviewerRequest: (input) =>
            Effect.gen(function* () {
              reviewers.push({ login: input.reviewers[0]!.id, name: null, avatarUrl: null });
              return yield* new PullRequestProviderError({
                provider: kind,
                operation: "setReviewerRequest",
                reason: "failed",
                detail: "Second reviewer refused",
              });
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    yield* service.invalidate({ reference: ref }, { notifyReaders: true });
    assert.deepStrictEqual((yield* service.detail(ref)).reviewers, []);
    const before = Option.getOrThrow(yield* Stream.runHead(service.subscribeRefreshes));
    const result = yield* Effect.exit(
      service.requestReviewers({
        ...ref,
        reviewers: [
          { id: "alice", kind: "user" },
          { id: "missinguser", kind: "user" },
          { id: "bob", kind: "user" },
        ],
        requested: true,
      }),
    );
    assert.isTrue(Exit.isFailure(result));
    assert.isAbove(Option.getOrThrow(yield* Stream.runHead(service.subscribeRefreshes)), before);
    assert.deepStrictEqual(
      (yield* service.detail(ref)).reviewers.map((reviewer) => reviewer.login),
      ["alice"],
    );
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

it.effect.each([false, true])(
  "reuses repository pages across project selections without extending freshness (empty=%s)",
  (empty) =>
    Effect.gen(function* () {
      const reads: string[] = [];
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
          project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequests: ({ repository }) =>
              Effect.sync(() => {
                reads.push(repository);
                return {
                  items: empty ? [] : [changeRequest(1, "2026-07-02T00:00:00Z")],
                  truncated: false,
                  continues: false,
                };
              }),
          }),
        ],
      });
      const all = yield* service.list({ state: "open" });
      yield* TestClock.adjust("20 seconds");
      const selected = yield* service.list({ state: "open", projectIds: ["p1" as ProjectId] });
      assert.deepStrictEqual(reads, ["acme/web", "acme/docs"]);
      assert.deepStrictEqual(
        selected.entries,
        all.entries.filter((entry) => entry.projectId === "p1"),
      );

      yield* TestClock.adjust("11 seconds");
      yield* service.list({ state: "open", projectIds: ["p1" as ProjectId] });
      assert.deepStrictEqual(reads, ["acme/web", "acme/docs", "acme/web"]);
      yield* service.list({ state: "open" });
      assert.deepStrictEqual(reads, ["acme/web", "acme/docs", "acme/web", "acme/docs"]);
      yield* service.invalidate({});
      yield* service.list({ state: "open" });
      assert.strictEqual(reads.length, 6);
    }),
);

it.effect("shares pending repository reads across concurrent project selections", () =>
  Effect.gen(function* () {
    const reads: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) =>
            Effect.sync(() => reads.push(repository)).pipe(
              Effect.andThen(Effect.yieldNow),
              Effect.as({
                items: [changeRequest(1, "2026-07-02T00:00:00Z")],
                truncated: false,
                continues: false,
              }),
            ),
        }),
      ],
    });
    const [all, selected] = yield* Effect.all(
      [
        service.list({ state: "open" }),
        service.list({ state: "open", projectIds: ["p1" as ProjectId] }),
      ],
      { concurrency: "unbounded" },
    );
    assert.deepStrictEqual(reads.toSorted(), ["acme/docs", "acme/web"]);
    assert.deepStrictEqual(
      selected.entries,
      all.entries.filter((entry) => entry.projectId === "p1"),
    );
  }),
);

it.effect("reuses GitLab origin resolution while an empty assembled listing is fresh", () =>
  Effect.gen(function* () {
    let origins = 0;
    let pages = 0;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: "gitlab",
          host: "forge.test",
          remoteUrl: "git@forge.test:acme/web.git",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          configuredWebOrigin: () =>
            Effect.sync(() => {
              origins += 1;
              return "https://forge.test";
            }),
          listChangeRequests: () =>
            Effect.sync(() => {
              pages += 1;
              return { items: [], truncated: false, continues: false };
            }),
        }),
      ],
    });
    yield* service.list({ state: "open" });
    yield* service.list({ state: "open" });
    assert.strictEqual(origins, 1);
    assert.strictEqual(pages, 1);
    yield* TestClock.adjust("31 seconds");
    yield* service.list({ state: "open" });
    assert.strictEqual(origins, 2);
    assert.strictEqual(pages, 2);
  }),
);

it.effect("retries failed repository pages while reusing readable repositories", () =>
  Effect.gen(function* () {
    const reads: string[] = [];
    let failed = false;
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) =>
            Effect.suspend(() => {
              reads.push(repository);
              if (repository === "acme/web" && !failed) {
                failed = true;
                return Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "listChangeRequests",
                    reason: "failed",
                    detail: "Temporary failure",
                  }),
                );
              }
              return Effect.succeed({ items: [], truncated: false, continues: false });
            }),
        }),
      ],
    });
    assert.strictEqual((yield* service.list({ state: "open" })).errors.length, 1);
    assert.deepStrictEqual((yield* service.list({ state: "open" })).errors, []);
    assert.deepStrictEqual(reads, ["acme/web", "acme/docs", "acme/web"]);
  }),
);

it.effect("isolates repository pages for verified credentials belonging to the same account", () =>
  Effect.gen(function* () {
    let credential = "broad";
    let reads = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          withVerifiedCredential: (_input, use) =>
            use({ accountId: "101", viewer: "octocat", credentialFingerprint: credential }),
          listChangeRequests: () =>
            Effect.sync(() => {
              reads += 1;
              return {
                items: [{ ...changeRequest(1, "2026-07-02T00:00:00Z"), title: credential }],
                truncated: false,
                continues: false,
              };
            }),
        }),
      ],
    });
    const read = service.withRoutingCredential(
      {
        projectId: "p1" as ProjectId,
        host: "github.com",
        repository: "acme/web",
        number: 1,
        expectedAccountId: "101",
      },
      service.list({ state: "open" }),
    );
    assert.strictEqual((yield* read).entries[0]?.title, "broad");
    credential = "restricted";
    assert.strictEqual((yield* read).entries[0]?.title, "restricted");
    assert.strictEqual((yield* read).entries[0]?.title, "restricted");
    assert.strictEqual(reads, 2);
  }),
);

it.effect("keeps an older in-flight repository page outside a refreshed listing", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let reads = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.gen(function* () {
              const number = ++reads;
              if (number === 1) {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              return {
                items: [changeRequest(number, "2026-07-02T00:00:00Z")],
                truncated: false,
                continues: false,
              };
            }),
        }),
      ],
    });
    const read = service.list({ state: "open" });
    const older = yield* read.pipe(Effect.forkChild());
    yield* Deferred.await(started);
    yield* service.invalidate({});
    assert.strictEqual((yield* read).entries[0]?.number, 2);
    yield* Deferred.succeed(release, undefined);
    assert.strictEqual((yield* Fiber.join(older)).entries[0]?.number, 1);
    assert.strictEqual((yield* read).entries[0]?.number, 2);
    assert.strictEqual(reads, 2);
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

it.effect("a refused merge refreshes a borrowed detail without evicting the other port", () =>
  Effect.gen(function* () {
    let mergeable = true;
    const standard = project({
      id: "standard",
      title: "Default port",
      workspaceRoot: "/standard",
      host: "forge.test",
      repository: "acme/web",
    });
    const custom = project({
      id: "custom",
      title: "Custom port",
      workspaceRoot: "/custom",
      host: "forge.test",
      repository: "acme/web",
      remoteUrl: "https://forge.test:8443/acme/web.git",
    });
    const reads: Array<string> = [];
    const service = yield* makeService({
      projects: [standard, custom],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: ({ host }) => {
            reads.push(host);
            return Effect.succeed({
              ...hostedChangeRequest("Port-specific merge state"),
              url: `https://${host}/acme/web/pull/1`,
              mergeability: mergeable || host === "forge.test" ? "mergeable" : "conflicting",
            });
          },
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
    const defaultRef = {
      projectId: standard.id,
      host: "forge.test",
      repository: "acme/web",
      number: 1,
      allowStale: false,
    };
    const borrowed = { ...defaultRef, host: "forge.test:8443" };
    assert.strictEqual((yield* service.detail(defaultRef)).mergeability, "mergeable");
    const before = yield* service.detail(borrowed);
    assert.strictEqual(before.projectId, custom.id);
    assert.strictEqual(before.mergeability, "mergeable");
    yield* Effect.flip(
      service.runAction({
        ...borrowed,
        target: {
          provider: SourceControlProviderKind.make("github"),
          origin: "https://forge.test:8443",
        },
        action: "merge",
      }),
    );
    const refused = yield* service.detail(borrowed);
    assert.strictEqual(refused.mergeability, "conflicting");
    assert.strictEqual((yield* service.detail(defaultRef)).mergeability, "mergeable");
    assert.strictEqual(reads.filter((host) => host === "forge.test").length, 1);
  }),
);

it.effect("a label change that fails partway notifies readers so they re-read the labels", () =>
  Effect.gen(function* () {
    let labels = ["documentation", "needs review"];
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const base = fakePullRequestProvider(SourceControlProviderKind.make("github"));
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        {
          ...base,
          capabilities: { ...base.capabilities, labels: true },
          getChangeRequest: () =>
            Effect.succeed({
              ...hostedChangeRequest("Body"),
              labels: labels.map((name) => ({ name, color: null })),
            }),
          getViewerPermissions: () =>
            Effect.succeed({ ...hostedChangeRequest("").viewerPermissions, labels: true }),
          setLabels: (input) =>
            Effect.suspend(() => {
              labels = labels.filter((name) => name !== input.labels[0]);
              return Effect.fail(
                new PullRequestProviderError({
                  provider: SourceControlProviderKind.make("github"),
                  operation: "setLabels",
                  reason: "failed",
                  detail: "Temporarily unavailable",
                }),
              );
            }),
        },
      ],
    });

    assert.lengthOf((yield* service.detail(reference)).labels, 2);
    const refreshed = yield* service.subscribeRefreshes.pipe(
      Stream.take(1),
      Stream.mapEffect(() => service.detail(reference)),
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.flip(
      service.setLabels({
        ...reference,
        labels: ["documentation", "needs review"],
        applied: false,
      }),
    );
    assert.deepStrictEqual(
      Option.getOrThrow(yield* Fiber.join(refreshed)).labels.map((label) => label.name),
      ["needs review"],
    );
  }),
);

it.effect("a label change refused before reaching the host keeps the listing", () =>
  Effect.gen(function* () {
    let listReads = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.sync(() => {
              listReads++;
              return {
                items: [changeRequest(1, "2026-07-02T00:00:00Z")],
                truncated: false,
                continues: false,
              };
            }),
        }),
      ],
    });

    yield* service.list({ state: "open" });
    yield* Effect.flip(
      service.setLabels({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        labels: ["documentation"],
        applied: false,
      }),
    );
    yield* service.list({ state: "open" });
    assert.strictEqual(listReads, 1);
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
      "github https://github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|1|2",
      "github https://github.com acme/web": "2026-07-02T00:00:00Z|2|3",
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
      "github https://github.com acme/web": "2026-07-02T00:00:00Z|2|3,4",
    });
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
        message: "acme/docs could not be read.",
        reason: "rate-limited",
      },
    ]);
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
        target: {
          provider: SourceControlProviderKind.make("github"),
          origin: "https://github.com",
        },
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
        // oxlint-disable-next-line effecttsgo/unnecessary-effect-gen -- the generator unifies the per-operation union of Effect types, which Effect.asVoid cannot infer through.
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
        // oxlint-disable-next-line effecttsgo/unnecessary-effect-gen -- the generator unifies the per-operation union of Effect types, which Effect.asVoid cannot infer through.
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
    assert.deepStrictEqual(
      events,
      Array.from({ length: 3 }, () => ({
        host: "github.com",
        target: {
          provider: SourceControlProviderKind.make("github"),
          origin: "https://github.com",
        },
        repository: "acme/web",
        number: 1,
      })),
    );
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

it.effect(
  "reuses fresh GitHub detail checks without extending their refresh interval on detail cache hits",
  () =>
    Effect.gen(function* () {
      let reads = 0;
      const repository = "acme/web";
      const reference = { projectId: "p1" as ProjectId, repository, number: 1 };
      const service = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "web",
            workspaceRoot: "/a",
            repository,
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: () =>
              Effect.succeed({
                ...hostedChangeRequest("Description"),
                checks: [
                  {
                    name: "build",
                    status: "action-required",
                    description: null,
                    url: null,
                  },
                ],
                workflowApprovalsRequired: 1,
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
        workflowApprovalsRequired: 1,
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

it.effect("asks GitLab for checks when its detail came back with none", () =>
  Effect.gen(function* () {
    let reads = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: "gitlab",
          host: "gitlab.com",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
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

it.effect("refreshes stack membership before a strict read", () =>
  Effect.gen(function* () {
    let inStack = false;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const stack = {
      id: "stack-10",
      number: 10,
      url: "https://github.com/acme/web/stacks/10",
      base: "main",
      layers: [{ number: 1, headBranch: "change", headSha: "abc123", state: "open" as const }],
    };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestStack: () => Effect.sync(() => (inStack ? stack : null)),
        }),
      ],
    });

    expect(yield* service.stack(reference)).toBeNull();
    inStack = true;
    expect(yield* service.stack(reference)).toBeNull();
    expect(yield* service.stack({ ...reference, allowStale: false })).toEqual(stack);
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
    assert.deepStrictEqual(empty, {
      files: [],
      truncated: false,
      target: { provider: SourceControlProviderKind.make("gitlab"), origin: "https://gitlab.com" },
    });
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

it.effect("isolates viewed marks by web origin and retains hidden legacy marks", () =>
  Effect.gen(function* () {
    const host = "forge.test";
    const repository = "group/project";
    const provider = SourceControlProviderKind.make("gitlab");
    const projects = ["http", "https"].map((protocol) =>
      project({
        id: protocol,
        title: protocol,
        workspaceRoot: `/${protocol}`,
        host,
        repository,
        provider,
        remoteUrl: `${protocol}://${host}/${repository}.git`,
      }),
    );
    const filesViewedStore = yield* PullRequestFilesViewed.PullRequestFilesViewedRepository;
    const legacyScope = { provider, host, repository, number: 1, viewer: "bilal" };
    const legacyMark = { path: "src/a.ts", revision: "blob-a" };
    yield* filesViewedStore.set({
      ...legacyScope,
      files: [{ ...legacyMark, viewed: true }],
      viewedAt: "2026-07-02T00:00:00Z",
    });
    const service = yield* makeService({
      projects,
      providers: [environmentViewedProvider(new Map([["src/a.ts", "blob-a"]]), [])],
      filesViewedStore,
    });
    const ref = { projectId: ProjectId.make("https"), host, repository, number: 1 };
    const http = { ...ref, target: { provider, origin: `http://${host}` } };
    const https = { ...ref, target: { provider, origin: `https://${host}` } };
    const marked = [{ path: "src/a.ts", state: "viewed" }] as const;

    assert.deepStrictEqual((yield* service.filesViewed(https)).files, []);
    assert.deepStrictEqual((yield* service.filesViewed(http)).files, []);
    yield* service.setFilesViewed({ ...http, files: [{ path: "src/a.ts", viewed: true }] });
    assert.deepStrictEqual(yield* service.filesViewed(https), {
      files: [],
      truncated: false,
      target: https.target,
    });
    assert.deepStrictEqual(yield* service.filesViewed(http), {
      files: marked,
      truncated: false,
      target: http.target,
    });

    yield* service.setFilesViewed({ ...https, files: [{ path: "src/a.ts", viewed: true }] });
    assert.deepStrictEqual((yield* service.filesViewed(ref)).files, marked);
    yield* service.setFilesViewed({ ...https, files: [{ path: "src/a.ts", viewed: false }] });
    assert.deepStrictEqual((yield* service.filesViewed(https)).files, []);
    yield* service.invalidate({ reference: http });
    assert.deepStrictEqual((yield* service.filesViewed(http)).files, marked);
    assert.deepStrictEqual((yield* filesViewedStore.list(legacyScope)).files, [legacyMark]);
  }).pipe(
    Effect.provide(PullRequestFilesViewed.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
  ),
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

it.effect("carries a bounded number of its own marks and says it held more", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const paths = Array.from(
      { length: MAX_FILES_VIEWED_ROWS + 40 },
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

    assert.lengthOf(read.files, MAX_FILES_VIEWED_ROWS);
    assert.strictEqual(read.truncated, true);
  }),
);

it.effect("keeps continuation cursors separate for repositories with the same name", () =>
  Effect.gen(function* () {
    const seen: string[] = [];
    const service = yield* makeService({
      projects: ["org-a", "org-b"].map((organization) =>
        project({
          id: organization,
          title: organization,
          workspaceRoot: `/${organization}`,
          repository: `${organization}/web`,
          provider: SourceControlProviderKind.make("gitlab"),
          host: "gitlab.com",
        }),
      ),
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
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

it.effect.each(["http", "ssh", "ssh-fallback"] as const)(
  "keeps the viewer and continuation cursor scoped to a GitLab origin with an %s checkout",
  (remoteTransport) =>
    Effect.gen(function* () {
      const reads: Array<{ cwd: string; viewer: string }> = [];
      const service = yield* makeService({
        projects: ["http", "https"].map((protocol) =>
          project({
            id: protocol,
            title: protocol,
            workspaceRoot: `/${protocol}`,
            repository: "acme/web",
            provider: "gitlab",
            host: "forge.test",
            remoteUrl:
              protocol === "http" && remoteTransport !== "http"
                ? "git@forge.test:acme/web.git"
                : `${protocol}://forge.test/acme/web.git`,
          }),
        ),
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
            configuredWebOrigin: ({ cwd }: { cwd: string }) =>
              Effect.succeed(
                cwd === "/http" && remoteTransport === "ssh" ? "http://forge.test" : null,
              ),
            getViewer: ({ cwd }) => Effect.succeed(cwd.slice(1)),
            listChangeRequests: ({ cwd, viewer }) =>
              Effect.sync(() => {
                reads.push({ cwd, viewer });
                return {
                  items: [
                    {
                      ...changeRequest(7, "2026-07-02T00:00:00Z"),
                      url: `${cwd.slice(1)}://forge.test/acme/web/-/merge_requests/7`,
                    },
                  ],
                  truncated: true,
                  continues: true,
                };
              }),
          }),
        ],
      });
      const first = yield* service.list({ state: "open", involvement: "authored" });
      assert.deepStrictEqual(
        reads.sort((left, right) => left.cwd.localeCompare(right.cwd)),
        [
          { cwd: "/http", viewer: "http" },
          { cwd: "/https", viewer: "https" },
        ],
      );
      assert.lengthOf(Object.keys(first.nextCursors), 2);
      assert.deepStrictEqual(first.entries.find((entry) => entry.projectId === "http")?.target, {
        provider: "gitlab",
        origin: "http://forge.test",
      });
      if (remoteTransport === "ssh-fallback") {
        assert.strictEqual(
          first.entries.find((entry) => entry.projectId === "http")?.viewerLogin,
          "http",
        );
      }
      const key = Object.keys(first.nextCursors).find((key) =>
        key.startsWith("gitlab https://forge.test acme/web"),
      )!;
      reads.length = 0;
      yield* service.list({ state: "open", cursors: { [key]: first.nextCursors[key]! } });
      assert.deepStrictEqual(reads, [{ cwd: "/https", viewer: "https" }]);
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
      const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
        getChangeRequest: () => Effect.succeed(hostedChangeRequest("Body")),
        updateChangeRequest: () => Effect.void,
      });
      const { service, seedProject, bumpProjectTopology } = yield* makePullRequestServiceHarness({
        projects: [
          project({ id: "p1", title: "web-1", workspaceRoot: "/a", repository: "acme/web" }),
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
      yield* service.invalidate({}, { notifyReaders: true });
      const scopedFiber = yield* startRefreshCollector(service.subscribeRefreshEvents, 2);

      // Warm the passive workspace index while only p1 exists.
      yield* service.list({ state: "open" });

      // Adding p2 and reading via a host-filtered list invalidates the warm index within the TTL.
      yield* seedProject(
        project({ id: "p2", title: "web-2", workspaceRoot: "/b", repository: "acme/web" }),
      );
      yield* service.list({ state: "open", host: "github.com" });
      yield* service.update({ ...refP1, title: "After host-filtered add" });

      // Re-warm with [p1, p2], then add p3 and bump topologyRevision without any list read.
      yield* service.list({ state: "open" });
      yield* bumpProjectTopology(
        project({ id: "p3", title: "web-3", workspaceRoot: "/c", repository: "acme/web" }),
      );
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
      const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
        getChangeRequest: () => Effect.succeed(hostedChangeRequest("Body")),
        updateChangeRequest: () => Effect.void,
      });
      const gitlabProvider = fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {});
      const { service, setProjectIdentity } = yield* makePullRequestServiceHarness({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
          project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
          project({
            id: "p3",
            title: "gitlab",
            workspaceRoot: "/c",
            repository: "acme/other",
            provider: SourceControlProviderKind.make("gitlab"),
          }),
        ],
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
      yield* setProjectIdentity(
        "/b",
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/web" })
          .repositoryIdentity ?? null,
      );
      yield* service.list({ state: "open", host: "github.com" });
      yield* service.update({ ...refP1, title: "After host-filtered remote change" });

      // Re-warm with p2 on acme/docs, change p2 in place to acme/web, and read via project+host filter.
      yield* setProjectIdentity(
        "/b",
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" })
          .repositoryIdentity ?? null,
      );
      yield* service.list({ state: "open" });
      yield* setProjectIdentity(
        "/b",
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/web" })
          .repositoryIdentity ?? null,
      );
      yield* service.list({ state: "open", projectId: "p2" as ProjectId, host: "github.com" });
      yield* service.update({ ...refP1, title: "After project+host-filtered remote change" });

      // Re-warm with p2 on acme/docs, change p2 in place to acme/web, and read via project-only filter.
      yield* setProjectIdentity(
        "/b",
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" })
          .repositoryIdentity ?? null,
      );
      yield* service.list({ state: "open" });
      yield* setProjectIdentity(
        "/b",
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/web" })
          .repositoryIdentity ?? null,
      );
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
      const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
        getChangeRequest: () => Effect.succeed({ ...hostedChangeRequest("Body"), title }),
      });
      const { service, setProjectIdentity, awaitProjectEnrichment } =
        yield* makePullRequestServiceHarness({
          projects: [
            project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
            project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
            project({ id: "p3", title: "slow", workspaceRoot: "/slow" }),
          ],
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
      yield* awaitProjectEnrichment("/slow");
      const scansAfterWarm = listShellsCalls;
      assert.isAbove(scansAfterWarm, 0);
      blockUnrelatedDiscovery = true;

      // Read p1's summary at t = 30s so its cache stays fresh past the index's 60s TTL.
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* service.summary(refP1))?.title, "Initial");

      // Change p2's remote in place to acme/web and let the workspace index expire (t = 61s).
      yield* setProjectIdentity(
        "/b",
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/web" })
          .repositoryIdentity ?? null,
      );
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

// This fork bundles only the GitHub, GitLab and Meituan source-control definitions, so the
// Azure DevOps provider cannot resolve its host here. Keep the case for when it is bundled.
it.effect.skipIf(!azureSourceControlBundled)(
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

// See the Azure DevOps provider note above: the definition is not bundled in this fork.
it.effect.skipIf(!azureSourceControlBundled)(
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
  "caches Meituan PR summaries in SQLite and invalidates them on writes and global refresh",
  () =>
    Effect.gen(function* () {
      const kind = SourceControlProviderKind.make("meituan");
      let providerReads = 0;
      const provider = fakePullRequestProvider(kind, {
        getViewer: () => Effect.succeed("julius"),
        getChangeRequest: () =>
          Effect.sync(() => {
            providerReads++;
            return hostedChangeRequest("Body");
          }),
      });
      let cache: MeituanExternalStatusCache.MeituanExternalStatusCache["Service"] | undefined;
      const service = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "web",
            workspaceRoot: "/a",
            repository: "acme/web",
            provider: kind,
            host: "git.sankuai.com",
          }),
        ],
        providers: [provider],
        settings: { ...DEFAULT_SERVER_SETTINGS, meituanIntegrationEnabled: true },
        meituanCache: true,
        onMeituanCache: (value) => {
          cache = value;
        },
      });
      const ref = {
        projectId: "p1" as ProjectId,
        host: "git.sankuai.com",
        repository: "acme/web",
        number: 1,
      };
      const canonicalKey = MeituanExternalStatusCache.meituanPrCacheKey({
        host: "git.sankuai.com",
        repository: "acme/web",
        number: 1,
      });
      const readCache = (
        kindValue: MeituanExternalStatusCache.MeituanExternalStatusKind,
        key: string,
        ttlMs: number,
      ) => cache!.get({ service: "sourceControl", kind: kindValue, canonicalKey: key, ttlMs });

      const first = yield* service.summary(ref);
      expect(first.state).toBe("open");
      expect(providerReads).toBe(1);
      const cached = yield* readCache(
        "pr",
        canonicalKey,
        MeituanExternalStatusCache.MEITUAN_PR_OPEN_TTL_MS,
      );
      expect(Option.isSome(cached)).toBe(true);
      if (Option.isSome(cached)) {
        expect(cached.value.state).toBe("open");
        const decoded = yield* decodePullRequestSummary(cached.value.payloadJson);
        expect(decoded.title).toBe(first.title);
      }

      yield* service.detail(ref);
      expect(providerReads).toBe(2);
      expect(
        Option.isSome(
          yield* readCache("pr", canonicalKey, MeituanExternalStatusCache.MEITUAN_PR_OPEN_TTL_MS),
        ),
      ).toBe(true);

      yield* service.invalidate({ reference: ref });
      expect(
        Option.isNone(
          yield* readCache("pr", canonicalKey, MeituanExternalStatusCache.MEITUAN_PR_OPEN_TTL_MS),
        ),
      ).toBe(true);

      const stored: PullRequestSummary = {
        ...first,
        title: "Cached title",
        state: "merged",
        mergedAt: "2026-07-02T00:00:00.000Z",
      };
      const payload = yield* encodePullRequestSummary(stored);
      yield* cache!.put({
        service: "sourceControl",
        kind: "pr",
        canonicalKey,
        state: "merged",
        isTerminal: true,
        payloadJson: payload,
      });
      const fromCache = yield* service.summary(ref, { recoverTransientFailure: false });
      expect(fromCache.title).toBe("Cached title");
      expect(fromCache.state).toBe("merged");
      expect(fromCache.projectId).toBe(ref.projectId);
      expect(providerReads).toBe(2);

      yield* cache!.put({
        service: "sourceControl",
        kind: "pr",
        canonicalKey: "open-pr",
        state: "open",
        isTerminal: false,
        payloadJson: "{}",
      });
      yield* cache!.put({
        service: "sourceControl",
        kind: "pr_branch",
        canonicalKey: "open-branch",
        state: "open",
        isTerminal: false,
        payloadJson: "{}",
      });
      yield* cache!.put({
        service: "sourceControl",
        kind: "pr_branch",
        canonicalKey: "merged-branch",
        state: "merged",
        isTerminal: true,
        payloadJson: "{}",
      });
      yield* service.invalidate({});
      expect(Option.isNone(yield* readCache("pr", "open-pr", 60_000))).toBe(true);
      expect(Option.isSome(yield* readCache("pr", canonicalKey, 0))).toBe(true);
      expect(Option.isNone(yield* readCache("pr_branch", "open-branch", 60_000))).toBe(true);
      expect(Option.isSome(yield* readCache("pr_branch", "merged-branch", 0))).toBe(true);
    }),
);

it.effect("keeps a newer held summary when a stale Meituan SQLite cache entry is returned", () =>
  Effect.gen(function* () {
    const kind = SourceControlProviderKind.make("meituan");
    let providerReads = 0;
    const provider = fakePullRequestProvider(kind, {
      getViewer: () => Effect.succeed("julius"),
      getChangeRequest: () =>
        Effect.sync(() => {
          providerReads++;
          return {
            ...hostedChangeRequest("Body"),
            title: "Fresh",
            updatedAt: "2026-07-05T00:00:00.000Z",
          };
        }),
    });
    let cache: MeituanExternalStatusCache.MeituanExternalStatusCache["Service"] | undefined;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: kind,
          host: "git.sankuai.com",
        }),
      ],
      providers: [provider],
      settings: { ...DEFAULT_SERVER_SETTINGS, meituanIntegrationEnabled: true },
      meituanCache: true,
      onMeituanCache: (value) => {
        cache = value;
      },
    });
    const ref = {
      projectId: "p1" as ProjectId,
      host: "git.sankuai.com",
      repository: "acme/web",
      number: 1,
    };
    const fresh = yield* service.summary(ref, { bypassCache: true });
    expect(fresh.title).toBe("Fresh");
    expect(providerReads).toBe(1);
    const canonicalKey = MeituanExternalStatusCache.meituanPrCacheKey({
      host: "git.sankuai.com",
      repository: "acme/web",
      number: 1,
    });
    const stale: PullRequestSummary = {
      ...fresh,
      title: "Stale",
      state: "open",
      updatedAt: "2026-07-02T00:00:00.000Z",
    };
    yield* cache!.put({
      service: "sourceControl",
      kind: "pr",
      canonicalKey,
      state: "open",
      isTerminal: false,
      payloadJson: yield* encodePullRequestSummary(stale),
    });
    const fromSqlite = yield* service.summary(ref, { recoverTransientFailure: false });
    expect(fromSqlite.title).toBe("Stale");
    const held = yield* service.summary(ref);
    expect(held.title).toBe("Fresh");
    expect(providerReads).toBe(1);
  }),
);

it.effect("reads and writes Meituan PR SQLite cache under the canonical host key", () =>
  Effect.gen(function* () {
    const kind = SourceControlProviderKind.make("meituan");
    let providerReads = 0;
    const provider = fakePullRequestProvider(kind, {
      getViewer: () => Effect.succeed("julius"),
      getChangeRequest: () =>
        Effect.sync(() => {
          providerReads++;
          return hostedChangeRequest("Body");
        }),
    });
    let cache: MeituanExternalStatusCache.MeituanExternalStatusCache["Service"] | undefined;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: kind,
          host: "dev.sankuai.com",
        }),
        project({
          id: "p2",
          title: "web-canonical",
          workspaceRoot: "/b",
          repository: "acme/web",
          provider: kind,
          host: "git.sankuai.com",
        }),
      ],
      providers: [provider],
      settings: { ...DEFAULT_SERVER_SETTINGS, meituanIntegrationEnabled: true },
      meituanCache: true,
      onMeituanCache: (value) => {
        cache = value;
      },
    });
    const readCache = (host: string) =>
      cache!.get({
        service: "sourceControl",
        kind: "pr",
        canonicalKey: MeituanExternalStatusCache.meituanPrCacheKey({
          host,
          repository: "acme/web",
          number: 1,
        }),
        ttlMs: MeituanExternalStatusCache.MEITUAN_PR_OPEN_TTL_MS,
      });
    const first = yield* service.summary({
      projectId: "p1" as ProjectId,
      host: "dev.sankuai.com",
      target: { provider: kind, origin: "https://dev.sankuai.com" },
      repository: "acme/web",
      number: 1,
    });
    expect(first.state).toBe("open");
    expect(providerReads).toBe(1);
    expect(Option.isSome(yield* readCache("git.sankuai.com"))).toBe(true);
    expect(Option.isNone(yield* readCache("dev.sankuai.com"))).toBe(true);
    const viaDevHostOnly = yield* service.summary({
      projectId: "p1" as ProjectId,
      host: "dev.sankuai.com",
      repository: "acme/web",
      number: 1,
    });
    expect(viaDevHostOnly.title).toBe(first.title);
    expect(providerReads).toBe(1);
    const viaCanonicalHost = yield* service.summary({
      projectId: "p2" as ProjectId,
      host: "git.sankuai.com",
      repository: "acme/web",
      number: 1,
    });
    expect(viaCanonicalHost.title).toBe(first.title);
    expect(providerReads).toBe(1);
  }),
);

it.effect("does not rewrite Meituan SQLite when detail hits the memory cache", () =>
  Effect.gen(function* () {
    const kind = SourceControlProviderKind.make("meituan");
    let providerReads = 0;
    const provider = fakePullRequestProvider(kind, {
      getViewer: () => Effect.succeed("julius"),
      getChangeRequest: () =>
        Effect.sync(() => {
          providerReads++;
          return hostedChangeRequest("Body");
        }),
    });
    let cache: MeituanExternalStatusCache.MeituanExternalStatusCache["Service"] | undefined;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: kind,
          host: "git.sankuai.com",
        }),
      ],
      providers: [provider],
      settings: { ...DEFAULT_SERVER_SETTINGS, meituanIntegrationEnabled: true },
      meituanCache: true,
      onMeituanCache: (value) => {
        cache = value;
      },
    });
    const ref = {
      projectId: "p1" as ProjectId,
      host: "git.sankuai.com",
      repository: "acme/web",
      number: 1,
    };
    const canonicalKey = MeituanExternalStatusCache.meituanPrCacheKey({
      host: "git.sankuai.com",
      repository: "acme/web",
      number: 1,
    });
    const readCache = () =>
      cache!.get({
        service: "sourceControl",
        kind: "pr",
        canonicalKey,
        ttlMs: MeituanExternalStatusCache.MEITUAN_PR_OPEN_TTL_MS,
      });

    yield* service.detail(ref);
    expect(providerReads).toBe(1);
    const before = yield* readCache();
    expect(Option.isSome(before)).toBe(true);
    yield* TestClock.adjust("20 seconds");
    yield* service.detail(ref);
    expect(providerReads).toBe(1);
    const after = yield* readCache();
    expect(Option.isSome(after)).toBe(true);
    if (Option.isSome(before) && Option.isSome(after)) {
      expect(after.value.fetchedAt).toBe(before.value.fetchedAt);
    }
  }),
);

it.effect("does not overwrite a merged SQLite terminal state with an older detail", () =>
  Effect.gen(function* () {
    const kind = SourceControlProviderKind.make("meituan");
    let merged = true;
    let providerReads = 0;
    const provider = fakePullRequestProvider(kind, {
      getViewer: () => Effect.succeed("julius"),
      getChangeRequest: () =>
        Effect.sync(() => {
          providerReads++;
          return merged
            ? {
                ...hostedChangeRequest("Body"),
                state: "merged" as const,
                mergedAt: "2026-07-05T00:00:00.000Z",
                updatedAt: "2026-07-05T00:00:00.000Z",
              }
            : {
                ...hostedChangeRequest("Body"),
                state: "open" as const,
                mergedAt: null,
                updatedAt: "2026-07-02T00:00:00.000Z",
              };
        }),
    });
    let cache: MeituanExternalStatusCache.MeituanExternalStatusCache["Service"] | undefined;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: kind,
          host: "git.sankuai.com",
        }),
      ],
      providers: [provider],
      settings: { ...DEFAULT_SERVER_SETTINGS, meituanIntegrationEnabled: true },
      meituanCache: true,
      onMeituanCache: (value) => {
        cache = value;
      },
    });
    const ref = {
      projectId: "p1" as ProjectId,
      host: "git.sankuai.com",
      repository: "acme/web",
      number: 1,
    };
    const canonicalKey = MeituanExternalStatusCache.meituanPrCacheKey({
      host: "git.sankuai.com",
      repository: "acme/web",
      number: 1,
    });
    const readCache = () =>
      cache!.get({
        service: "sourceControl",
        kind: "pr",
        canonicalKey,
        ttlMs: MeituanExternalStatusCache.MEITUAN_PR_OPEN_TTL_MS,
      });

    const mergedSummary = yield* service.summary(ref, { bypassCache: true });
    expect(mergedSummary.state).toBe("merged");
    const before = yield* readCache();
    expect(Option.isSome(before)).toBe(true);
    if (Option.isNone(before)) return;
    expect(before.value.state).toBe("merged");

    merged = false;
    yield* service.detail(ref);
    expect(providerReads).toBe(2);
    const after = yield* readCache();
    expect(Option.isSome(after)).toBe(true);
    if (Option.isSome(after)) {
      expect(after.value.state).toBe("merged");
      expect(after.value.fetchedAt).toBe(before.value.fetchedAt);
      const decoded = yield* decodePullRequestSummary(after.value.payloadJson);
      expect(decoded.state).toBe("merged");
    }
  }),
);

it.effect(
  "caches cross-project fallback routing per topology revision and falls back to listShells on stale hints",
  () =>
    Effect.gen(function* () {
      const workspaceProjects: Array<OrchestrationProjectShell> = [
        project({ id: "p1", title: "notes", workspaceRoot: "/a" }),
        project({ id: "p2", title: "web", workspaceRoot: "/b", repository: "acme/web" }),
        project({ id: "p3", title: "other", workspaceRoot: "/c", repository: "acme/other" }),
      ];
      let listShellsCalls = 0;
      const summaryCwds: Array<string> = [];
      const githubProvider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
        getChangeRequest: ({ cwd }) =>
          Effect.sync(() => {
            summaryCwds.push(cwd);
            return hostedChangeRequest("Body");
          }),
      });
      const gitlabProvider = fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {});
      const { service, setProjectIdentity, bumpProjectTopology } =
        yield* makePullRequestServiceHarness({
          projects: workspaceProjects,
          providers: [{ ...githubProvider, batchesReads: true }, gitlabProvider],
          onListShells: () => {
            listShellsCalls += 1;
          },
        });

      const ref = {
        projectId: "p1" as ProjectId,
        host: "github.com",
        repository: "acme/web",
        number: 1,
      };
      const readSweep = (bypassCache: boolean) =>
        service.withSharedProjectReads(
          Effect.all([
            service.batchesReads(ref),
            service.summary(ref, bypassCache ? { bypassCache: true } : undefined),
          ]),
        );

      // 1. Initial cross-project resolution scans once and routes to p2; subsequent 5-minute sweeps
      // past the 60s workspace index TTL revalidate only p2 without calling listShells again.
      const [firstBatched, firstSummary] = yield* readSweep(false);
      assert.isTrue(firstBatched);
      assert.strictEqual(firstSummary.title, "Change request 1");
      assert.strictEqual(listShellsCalls, 1);
      assert.deepStrictEqual(summaryCwds, ["/b"]);

      yield* TestClock.adjust("5 minutes");
      const [secondBatched] = yield* readSweep(true);
      assert.isTrue(secondBatched);
      yield* TestClock.adjust("5 minutes");
      const [thirdBatched] = yield* readSweep(true);
      assert.isTrue(thirdBatched);
      assert.strictEqual(listShellsCalls, 1);
      assert.deepStrictEqual(summaryCwds, ["/b", "/b", "/b"]);

      // 2. If p2 loses its matching remote without a topology bump, single-project revalidation
      // misses and falls back to listShells to discover p3.
      yield* setProjectIdentity("/b", null);
      const [reroutedBatched] = yield* readSweep(true);
      assert.isTrue(reroutedBatched);
      assert.strictEqual(listShellsCalls, 2);
      assert.deepStrictEqual(summaryCwds, ["/b", "/b", "/b", "/c"]);

      yield* readSweep(true);
      assert.strictEqual(listShellsCalls, 2);
      assert.deepStrictEqual(summaryCwds, ["/b", "/b", "/b", "/c", "/c"]);

      // An unfiltered workspace scan that observes a remote change clears the fallback route cache
      // even when topologyRevision did not change, so p2 reclaims exact-repository routing over p3.
      yield* setProjectIdentity(
        "/b",
        project({ id: "p2", title: "web", workspaceRoot: "/b", repository: "acme/web" })
          .repositoryIdentity!,
      );
      yield* service.list({ state: "open" });
      assert.strictEqual(listShellsCalls, 3);
      yield* readSweep(true);
      assert.strictEqual(listShellsCalls, 4);
      assert.deepStrictEqual(summaryCwds, ["/b", "/b", "/b", "/c", "/c", "/b"]);

      // 3. Topology revision bumps and full invalidation clear the fallback cache and rescan.
      yield* setProjectIdentity("/b", null);
      yield* bumpProjectTopology(
        project({ id: "p4", title: "web-new", workspaceRoot: "/d", repository: "acme/web" }),
      );
      yield* readSweep(true);
      assert.strictEqual(listShellsCalls, 5);
      assert.deepStrictEqual(summaryCwds, ["/b", "/b", "/b", "/c", "/c", "/b", "/d"]);

      yield* readSweep(true);
      assert.strictEqual(listShellsCalls, 5);
      assert.deepStrictEqual(summaryCwds, ["/b", "/b", "/b", "/c", "/c", "/b", "/d", "/d"]);

      yield* service.invalidate({});
      yield* readSweep(true);
      assert.strictEqual(listShellsCalls, 6);
      assert.deepStrictEqual(summaryCwds, ["/b", "/b", "/b", "/c", "/c", "/b", "/d", "/d", "/d"]);

      // Conflicting endpoint on the same host invalidates on topology bump and is not cached.
      yield* bumpProjectTopology(
        project({
          id: "p5",
          title: "conflict",
          workspaceRoot: "/e",
          repository: "acme/conflict",
          provider: "gitlab",
          host: "github.com",
        }),
      );
      assert.isFalse(yield* service.batchesReads(ref));
      assert.strictEqual(listShellsCalls, 7);
      assert.isFalse(yield* service.batchesReads(ref));
      assert.strictEqual(listShellsCalls, 8);
    }),
);

it.effect(
  "reuses resolved cross-project routes across operations in withSharedProjectReads and re-routes after invalidation or topology change",
  () =>
    Effect.gen(function* () {
      const workspaceProjects: Array<OrchestrationProjectShell> = [
        project({ id: "p1", title: "notes", workspaceRoot: "/a" }),
        project({ id: "p2", title: "web", workspaceRoot: "/b", repository: "acme/web" }),
        project({ id: "p3", title: "other", workspaceRoot: "/c", repository: "acme/other" }),
      ];
      let projectReads = 0;
      let listShellsCalls = 0;
      const summaryCwds: Array<string> = [];
      const githubProvider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
        getChangeRequest: ({ cwd }) =>
          Effect.sync(() => {
            summaryCwds.push(cwd);
            return hostedChangeRequest("Body");
          }),
      });
      const { service, setProjectIdentity, bumpProjectTopology } =
        yield* makePullRequestServiceHarness({
          projects: workspaceProjects,
          providers: [{ ...githubProvider, batchesReads: true }],
          onProjectRead: () => {
            projectReads += 1;
          },
          onListShells: () => {
            listShellsCalls += 1;
          },
        });

      const ref = {
        projectId: "p1" as ProjectId,
        host: "github.com",
        repository: "acme/web",
        number: 1,
      };

      // Cold scan and 15-minute expiry re-scan each resolve p2 once (getShell(p1) + listShells)
      // and reuse the resolved route for summary without a redundant getShell(p2).
      yield* service.withSharedProjectReads(
        Effect.gen(function* () {
          assert.isTrue(yield* service.batchesReads(ref));
          assert.strictEqual(projectReads, 2);
          assert.strictEqual(listShellsCalls, 1);

          const summary = yield* service.summary(ref, { bypassCache: true });
          assert.strictEqual(summary.number, 1);
          assert.strictEqual(projectReads, 2);
          assert.strictEqual(listShellsCalls, 1);
          assert.deepStrictEqual(summaryCwds, ["/b"]);
        }),
      );

      yield* TestClock.adjust("16 minutes");
      yield* service.withSharedProjectReads(
        Effect.gen(function* () {
          assert.isTrue(yield* service.batchesReads(ref));
          assert.strictEqual(projectReads, 4);
          assert.strictEqual(listShellsCalls, 2);

          const summary = yield* service.summary(ref, { bypassCache: true });
          assert.strictEqual(summary.number, 1);
          assert.strictEqual(projectReads, 4);
          assert.strictEqual(listShellsCalls, 2);
          assert.deepStrictEqual(summaryCwds, ["/b", "/b"]);
        }),
      );

      // Invalidation inside the same shared-reads scope after a cold workspace scan must invalidate
      // both shared.projects and shared.reads rather than replaying the pre-invalidation scan.
      yield* TestClock.adjust("16 minutes");
      yield* service.withSharedProjectReads(
        Effect.gen(function* () {
          assert.isTrue(yield* service.batchesReads(ref));
          assert.strictEqual(listShellsCalls, 3);
          const readsAfterBatches = projectReads;
          yield* setProjectIdentity("/b", null);
          yield* service.invalidate({});
          const summary = yield* service.summary(ref, { bypassCache: true });
          assert.strictEqual(summary.number, 1);
          assert.isAbove(projectReads, readsAfterBatches);
          assert.strictEqual(listShellsCalls, 4);
          assert.deepStrictEqual(summaryCwds, ["/b", "/b", "/c"]);
        }),
      );

      // A topology bump inside the same shared-reads scope after a cold workspace scan also
      // invalidates both shared.projects and shared.reads.
      yield* TestClock.adjust("16 minutes");
      yield* service.withSharedProjectReads(
        Effect.gen(function* () {
          assert.isTrue(yield* service.batchesReads(ref));
          assert.strictEqual(listShellsCalls, 5);
          const readsAfterBatches = projectReads;
          yield* bumpProjectTopology(
            project({ id: "p4", title: "web-new", workspaceRoot: "/d", repository: "acme/web" }),
          );
          const summary = yield* service.summary(ref, { bypassCache: true });
          assert.strictEqual(summary.number, 1);
          assert.isAbove(projectReads, readsAfterBatches);
          assert.strictEqual(listShellsCalls, 6);
          assert.deepStrictEqual(summaryCwds, ["/b", "/b", "/c", "/d"]);
        }),
      );
    }),
);

it.effect.each(["github", "meituan"] as const)(
  "caches a cold fallback route for 15 minutes on %s hosts without extending it on hits",
  (providerName) =>
    Effect.gen(function* () {
      const host = providerName === "github" ? "github.com" : "git.sankuai.com";
      let listShellsCalls = 0;
      const summaryCwds: Array<string> = [];
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "notes", workspaceRoot: "/a" }),
          project({
            id: "p2",
            title: "web",
            workspaceRoot: "/b",
            repository: "acme/web",
            provider: providerName,
            host,
          }),
          project({
            id: "p3",
            title: "other",
            workspaceRoot: "/c",
            repository: "acme/other",
            provider: providerName,
            host,
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make(providerName), {
            ...(providerName === "meituan" ? keyedByCanonicalKey : {}),
            getChangeRequest: ({ cwd }) =>
              Effect.sync(() => {
                summaryCwds.push(cwd);
                return hostedChangeRequest("Body");
              }),
          }),
        ],
        onListShells: () => {
          listShellsCalls += 1;
        },
      });
      const ref = {
        projectId: "p1" as ProjectId,
        host,
        repository: "acme/web",
        number: 1,
      };
      const read = () => service.summary(ref, { bypassCache: true });

      assert.strictEqual((yield* read())?.number, 1);
      assert.strictEqual(listShellsCalls, 1);

      yield* TestClock.adjust("10 minutes");
      yield* read();
      yield* TestClock.adjust("4 minutes");
      yield* read();
      assert.strictEqual(listShellsCalls, 1);
      assert.deepStrictEqual(summaryCwds, ["/b", "/b", "/b"]);

      yield* TestClock.adjust("2 minutes");
      yield* read();
      assert.strictEqual(listShellsCalls, 2);
      assert.deepStrictEqual(summaryCwds, ["/b", "/b", "/b", "/b"]);
    }),
);

it.effect("does not cache a fallback route whose workspace scan raced a full invalidation", () =>
  Effect.gen(function* () {
    const scanStarted = yield* Deferred.make<void>();
    const releaseScan = yield* Deferred.make<void>();
    let paused = false;
    let listShellsCalls = 0;
    const summaryCwds: Array<string> = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "notes", workspaceRoot: "/a" }),
        project({ id: "p2", title: "web", workspaceRoot: "/b", repository: "acme/web" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: ({ cwd }) =>
            Effect.sync(() => {
              summaryCwds.push(cwd);
              return hostedChangeRequest("Body");
            }),
        }),
      ],
      sourceControlProvider: {
        resolveRemoteWebHost: ({ cwd }: { readonly cwd: string }) =>
          Effect.gen(function* () {
            if (cwd === "/b" && !paused) {
              paused = true;
              yield* Deferred.succeed(scanStarted, undefined);
              yield* Deferred.await(releaseScan);
            }
            return null;
          }),
      } as unknown as SourceControlProvider["Service"],
      onListShells: () => {
        listShellsCalls += 1;
      },
    });
    const ref = {
      projectId: "p1" as ProjectId,
      host: "github.com",
      repository: "acme/web",
      number: 1,
    };

    const inFlight = yield* service.summary(ref, { bypassCache: true }).pipe(Effect.forkChild());
    yield* Deferred.await(scanStarted);
    yield* service.invalidate({});
    yield* Deferred.succeed(releaseScan, undefined);

    assert.strictEqual((yield* Fiber.join(inFlight))?.number, 1);
    assert.strictEqual(listShellsCalls, 1);
    assert.deepStrictEqual(summaryCwds, ["/b"]);

    // The invalidated scan was not cached, so the next lookup rescans and caches a fresh route.
    assert.strictEqual((yield* service.summary(ref, { bypassCache: true }))?.number, 1);
    assert.strictEqual(listShellsCalls, 2);
    assert.strictEqual((yield* service.summary(ref, { bypassCache: true }))?.number, 1);
    assert.strictEqual(listShellsCalls, 2);
    assert.deepStrictEqual(summaryCwds, ["/b", "/b", "/b"]);
  }),
);

it.effect(
  "skips background enrichment refresh for unrelated projects during shared fallback sweeps while foreground list still refreshes",
  () =>
    Effect.gen(function* () {
      const completions = yield* Queue.unbounded<void>();
      let requestLaneSpans = 0;
      let resolveIdentitySpans = 0;
      const tracer = Tracer.make({
        span: (options) => {
          if (options.name === "ProjectEnrichmentService.requestLane") {
            requestLaneSpans += 1;
          }
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "ProjectEnrichmentService.resolveRepositoryIdentity") {
              resolveIdentitySpans += 1;
              Queue.offerUnsafe(completions, undefined);
            }
          };
          return span;
        },
      });

      const resolveCounts = new Map<string, number>();
      let listShellsCalls = 0;
      const unrelatedProject = project({
        id: "p3",
        title: "unrelated",
        workspaceRoot: "/unrelated",
        repository: "acme/unrelated",
      });
      const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
        getChangeRequest: () => Effect.succeed(hostedChangeRequest("Body")),
      });

      const { service, awaitProjectEnrichment } = yield* makePullRequestServiceHarness({
        projects: [
          project({ id: "p1", title: "notes", workspaceRoot: "/a" }),
          project({ id: "p2", title: "web", workspaceRoot: "/b", repository: "acme/web" }),
          project({ id: "p3", title: "unrelated", workspaceRoot: "/unrelated" }),
        ],
        providers: [provider],
        resolveRepositoryIdentity: (cwd) =>
          Effect.sync(() => {
            resolveCounts.set(cwd, (resolveCounts.get(cwd) ?? 0) + 1);
            return cwd === "/unrelated" ? (unrelatedProject.repositoryIdentity ?? null) : null;
          }),
        onListShells: () => {
          listShellsCalls += 1;
        },
      }).pipe(Effect.provideService(Tracer.Tracer, tracer));

      yield* Effect.gen(function* () {
        yield* awaitProjectEnrichment("/unrelated");
        assert.strictEqual(resolveCounts.get("/unrelated"), 1);

        const ref = {
          projectId: "p1" as ProjectId,
          host: "github.com",
          repository: "acme/web",
          number: 1,
        };
        yield* service.withSharedProjectReads(service.summary(ref, { bypassCache: true }));
        assert.strictEqual(listShellsCalls, 1);
        assert.strictEqual(requestLaneSpans, 0);
        assert.strictEqual(resolveIdentitySpans, 0);

        // Advance past both the 1-minute enrichment TTL and the 15-minute fallback route cache TTL.
        yield* TestClock.adjust("16 minutes");
        const unrelatedBeforeSweep = resolveCounts.get("/unrelated") ?? 0;

        const summaryAfterExpiry = yield* service.withSharedProjectReads(
          service.summary(ref, { bypassCache: true }),
        );
        assert.strictEqual(summaryAfterExpiry.number, 1);
        assert.strictEqual(listShellsCalls, 2);
        assert.strictEqual(requestLaneSpans, 0);
        assert.strictEqual(resolveIdentitySpans, 0);
        assert.strictEqual(resolveCounts.get("/unrelated"), unrelatedBeforeSweep);

        // A direct foreground list still triggers ProjectEnrichmentService refresh.
        yield* service.list({ state: "open" });
        while ((resolveCounts.get("/unrelated") ?? 0) === unrelatedBeforeSweep) {
          yield* Queue.take(completions);
        }
        assert.isAbove(requestLaneSpans, 0);
        assert.isAbove(resolveIdentitySpans, 0);
        assert.strictEqual(resolveCounts.get("/unrelated"), unrelatedBeforeSweep + 1);
      }).pipe(Effect.provideService(Tracer.Tracer, tracer));
    }),
);

it.effect(
  "discovers and deduplicates repositories from workspaceConfig.roots and resolves GitLab default reviewer IDs",
  () =>
    Effect.gen(function* () {
      const gitlab = SourceControlProviderKind.make("gitlab");
      const identityOf = (repository: string) =>
        project({
          id: "x",
          title: "x",
          workspaceRoot: "/x",
          repository,
          provider: "gitlab",
        }).repositoryIdentity!;
      const identities: Record<string, ReturnType<typeof identityOf>> = {
        "/multi/api": identityOf("team/api"),
        "/multi/web": identityOf("team/web"),
      };
      const requestedPayloads: Array<
        ReadonlyArray<{ readonly id: string; readonly kind: string }>
      > = [];

      const service = yield* makeService({
        projects: [
          {
            ...project({ id: "p1", title: "multi", workspaceRoot: "/multi" }),
            trackedFolders: [{ name: "api", path: "/multi/api", discovered: true }],
            workspaceConfig: {
              version: 1,
              primaryRootId: WorkspaceRootId.make("root-api"),
              roots: [
                {
                  id: WorkspaceRootId.make("root-api"),
                  alias: "api",
                  sourcePath: "/multi/api",
                  description: "",
                  defaultSelected: true,
                  accessIntent: "write",
                },
                {
                  id: WorkspaceRootId.make("root-web"),
                  alias: "web",
                  sourcePath: "/multi/web",
                  description: "",
                  defaultSelected: true,
                  accessIntent: "write",
                },
              ],
            },
          },
        ],
        providers: [
          fakePullRequestProvider(gitlab, {
            capabilities: {
              ...fakePullRequestProvider(gitlab).capabilities,
              reviewers: FULL_REVIEWERS,
            },
            getViewer: () => Effect.succeed("octocat"),
            getChangeRequest: () =>
              Effect.succeed({
                ...hostedChangeRequest("Body"),
                headSha: "sha-gl-1",
                checks: [{ name: "pipeline", status: "success", description: null, url: null }],
              }),
            listReviewerCandidates: ({ query }) =>
              Effect.succeed({
                candidates:
                  query === "alice"
                    ? [
                        {
                          id: "42",
                          kind: "user" as const,
                          login: "alice",
                          name: "Alice",
                          avatarUrl: null,
                          isRequested: false,
                        },
                      ]
                    : [],
                truncated: false,
              }),
            setReviewerRequest: (input) =>
              Effect.sync(() => {
                requestedPayloads.push(input.reviewers);
              }),
          }),
        ],
        resolveRepositoryIdentity: (cwd) => Effect.succeed(identities[cwd] ?? null),
      });

      const listed = yield* service.listRepositoryReviewers({ provider: gitlab });
      assert.deepStrictEqual(
        listed.entries.map((entry) => entry.repository),
        ["team/api", "team/web"],
      );

      yield* service.updateRepositoryReviewers({
        provider: gitlab,
        host: "gitlab.com",
        repository: "team/web",
        manualReviewers: ["alice"],
      });

      const ref = {
        projectId: "p1" as ProjectId,
        host: "gitlab.com",
        repository: "team/web",
        number: 1,
      };
      const assigned = yield* service.assignDefaultReviewers(ref);
      assert.deepStrictEqual(assigned, { assigned: ["alice"] });
      assert.deepStrictEqual(requestedPayloads, [[{ id: "42", kind: "user" }]]);

      // Unknown GitLab username fails explicitly instead of pretending assignment succeeded.
      yield* service.updateRepositoryReviewers({
        provider: gitlab,
        host: "gitlab.com",
        repository: "team/web",
        manualReviewers: ["ghost"],
      });
      const failed = yield* service.assignDefaultReviewers(ref).pipe(Effect.result);
      assert.strictEqual(failed._tag, "Failure");
      assert.strictEqual(requestedPayloads.length, 1);
    }),
);
