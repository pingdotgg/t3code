import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as LinearDriver from "@t3tools/issue-tracker-linear/server/driver";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import {
  EventId,
  IssueTrackerAccountId,
  IssueTrackerKind,
  type IssueTrackerProjectBinding,
  type RepositoryIdentity,
  SourceControlProviderKind,
  type OrchestrationProjectShell,
  ProjectId,
} from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
  type TrackerIssueDetail,
} from "@t3tools/source-control-core/server/IssueTracker";
import {
  IssueTrackerAccount,
  IssueTrackerHost,
} from "@t3tools/source-control-core/server/IssueTrackerHost";

import { pullRequestServiceTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as MeituanExternalStatusCache from "../persistence/MeituanExternalStatusCache.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Settings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { TestClock } from "effect/testing";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";

import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as WorkflowForge from "../workflows/WorkflowForge.ts";
import * as IssueService from "./IssueService.ts";
import { rankScopeProjects } from "./IssueService.ts";
import * as RequirementIssues from "../sourceControl/IssueService.ts";
import { RequirementIssueError } from "@t3tools/contracts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const GITHUB = IssueTrackerKind.make("github");
const LINEAR = IssueTrackerKind.make("linear");

/** A standalone tracker shaped like Linear: its own host, team keys for scopes, `ENG-1` keys. */
function fakeStandaloneTracker(
  overrides: Partial<IssueTrackerApi> = {},
): StandaloneIssueTrackerApi {
  return {
    ...fakeTracker({
      getViewer: () => Effect.succeed("usr_julius"),
      getIssue: (input) =>
        Effect.succeed({
          ...issue(input.key),
          url: `https://linear.app/acme/issue/${input.key}/canonical-title`,
          displayKey: input.key,
          viewer: "usr_julius",
        }),
      ...overrides,
    }),
    kind: LINEAR,
    standalone: {
      tracker: LINEAR,
      displayName: "Linear",
      host: "linear.app",
      scopeNoun: "team",
      credential: { label: "Personal API key", helpUrl: null },
    },
    parseIssueUrl: (url) => {
      const links = new Map([
        ["https://linear.app/acme/issue/ENG-1/old-title", "acme"],
        ["https://linear.app/acme/issue/ENG-1/issue-title", "acme"],
        ["https://linear.app/acme/issue/ENG-1/canonical-title", "acme"],
        ["https://linear.app/other-workspace/issue/ENG-1/old-title", "other-workspace"],
        ["https://linear.app/other-workspace/issue/ENG-1/canonical-title", "other-workspace"],
      ]);
      const workspace = links.get(url.href);
      return workspace === undefined
        ? null
        : { host: "linear.app", workspace, scope: "ENG", key: "ENG-1" };
    },
    snapshotCredential: () => Effect.succeed((effect) => effect),
    probeCredential: () => Effect.succeed({ account: "julius", scopes: [] }),
  };
}

function project(input: {
  readonly id: string;
  readonly repository?: string;
  readonly provider?: string;
  readonly host?: string;
  readonly title?: string;
  readonly workspaceRoot?: string;
  readonly trackedFolders?: OrchestrationProjectShell["trackedFolders"];
  readonly workspaceConfig?: OrchestrationProjectShell["workspaceConfig"];
  readonly pinnedAt?: OrchestrationProjectShell["pinnedAt"];
}): OrchestrationProjectShell {
  const host = input.host ?? "github.com";
  return {
    id: input.id as ProjectId,
    title: input.title ?? input.id,
    workspaceRoot: input.workspaceRoot ?? `/w/${input.id}`,
    ...(input.trackedFolders === undefined ? {} : { trackedFolders: input.trackedFolders }),
    ...(input.workspaceConfig === undefined ? {} : { workspaceConfig: input.workspaceConfig }),
    ...(input.pinnedAt === undefined ? {} : { pinnedAt: input.pinnedAt }),
    ...(input.repository
      ? {
          repositoryIdentity: {
            canonicalKey: normalizeGitRemoteUrl(`https://${host}/${input.repository}.git`),
            locator: {
              source: "git-remote" as const,
              remoteName: "origin",
              remoteUrl: `https://${host}/${input.repository}.git`,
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

function issue(key: string, updatedAt = "2026-07-02T00:00:00Z"): TrackerIssueDetail {
  return {
    key,
    displayKey: `#${key}`,
    title: `Issue ${key}`,
    url: `https://github.com/acme/web/issues/${key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    body: "",
    viewer: "julius",
    viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
    states: [],
    comments: [],
    commentsCursor: null,
    events: [],
    linkedPullRequests: [],
  };
}

function fakeTracker(overrides: Partial<IssueTrackerApi> = {}): IssueTrackerApi {
  return {
    kind: GITHUB,
    capabilities: {
      create: true,
      edit: true,
      comment: true,
      labels: true,
      assignees: true,
      reactions: false,
      templates: false,
      linkedPullRequests: true,
      events: true,
      search: true,
    },
    getViewer: () => Effect.succeed("julius"),
    listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
    getIssue: (input) => Effect.succeed(issue(input.key)),
    getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
    comment: () => Effect.void,
    update: () => Effect.void,
    setState: () => Effect.void,
    ...overrides,
  };
}

interface MakeServiceInput {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly refreshedProject?: () => OrchestrationProjectShell;
  readonly trackers: ReadonlyArray<IssueTrackerApi>;
  readonly bindings?: Record<string, IssueTrackerProjectBinding>;
  readonly bindingsFailure?: PersistenceSqlError;
  readonly spaces?: ReadonlyArray<string>;
  readonly discoveryFailure?: RequirementIssueError;
  readonly readBindings?: ReturnType<
    IssueTrackerBindings.IssueTrackerBindingsRepository["Service"]["list"]
  >;
  readonly cached?: boolean;
}

function projectServiceTestLayer(
  projects: ReadonlyArray<OrchestrationProjectShell>,
  refreshedProject?: () => OrchestrationProjectShell,
) {
  const seededIdentities = new Map<string, RepositoryIdentity | null>();
  for (const project of projects) {
    if (project.repositoryIdentity != null) {
      seededIdentities.set(project.workspaceRoot, project.repositoryIdentity);
    }
  }
  const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const database = SqlitePersistence.layerMemory;
  const workspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
  const identityResolver = Layer.succeed(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
    RepositoryIdentityResolver.RepositoryIdentityResolver.of({
      resolve: (cwd) => Effect.succeed(seededIdentities.get(cwd) ?? null),
    }),
  );
  const enrichmentLayer = ProjectEnrichmentService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        identityResolver,
        ProjectFaviconResolver.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              workspacePaths,
              T3ProjectFileLoader.layer.pipe(Layer.provide(NodeServices.layer)),
              NodeServices.layer,
            ),
          ),
        ),
      ),
    ),
  );
  const projectDeps = Layer.mergeAll(
    ProjectStore.layer,
    enrichmentLayer,
    ServerConfig.layerTest("/w", { prefix: "t3-issue-service-" }),
    Settings.ServerSettingsService.layerTest(),
    workspacePaths,
  ).pipe(Layer.provideMerge(database), Layer.provideMerge(node));
  const seeded = Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      for (const [index, project] of projects.entries()) {
        yield* store
          .apply({
            sequence: index + 1,
            eventId: EventId.make(`issue-fixture-project:${index + 1}`),
            aggregateKind: "project",
            aggregateId: project.id,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            occurredAt: project.createdAt,
            payload: {
              projectId: project.id,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              scripts: project.scripts,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
            },
          })
          .pipe(Effect.orDie);
        if (project.repositoryIdentity != null) {
          yield* enrichment.readRepositoryIdentity(project.workspaceRoot);
        }
      }
    }),
  );
  const baseLayer = RuntimeLayer.layerProjectService.pipe(
    Layer.provide(seeded),
    Layer.provide(projectDeps),
  );
  if (refreshedProject === undefined) return baseLayer;
  return Layer.effect(
    ProjectService.ProjectService,
    Effect.map(ProjectService.ProjectService, (real) =>
      ProjectService.ProjectService.of({
        ...real,
        getShell: (projectId, root, refresh) =>
          refresh
            ? Effect.succeedSome(refreshedProject())
            : real.getShell(projectId, root, refresh),
      }),
    ),
  ).pipe(Layer.provideMerge(baseLayer));
}

function makeServiceLayer(input: MakeServiceInput) {
  const cacheLayer = (input.cached
    ? MeituanExternalStatusCache.layer.pipe(
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(
          Settings.ServerSettingsService.layerTest({
            meituanIntegrationEnabled: true,
            meituanRequirementsEnabled: true,
          }),
        ),
      )
    : Layer.empty) as unknown as Layer.Layer<MeituanExternalStatusCache.MeituanExternalStatusCache>;
  const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const configLayer = ServerConfig.layerTest("/w", { prefix: "t3-issue-req-" }).pipe(
    Layer.provide(nodeLayer),
  );
  const settingsLayer = Settings.ServerSettingsService.layerTest();
  const vcsProcessLayer = VcsProcess.layer.pipe(Layer.provide(nodeLayer));
  const gitDriverLayer = GitVcsDriver.layer.pipe(
    Layer.provide(vcsProcessLayer),
    Layer.provide(configLayer),
    Layer.provide(nodeLayer),
  );
  const vcsRegistryLayer = VcsDriverRegistry.layer.pipe(
    Layer.provide(vcsProcessLayer),
    Layer.provide(configLayer),
    Layer.provide(nodeLayer),
  );
  const gitWorkflowLayer = GitWorkflow.layerGitOnly.pipe(
    Layer.provide(Layer.mergeAll(gitDriverLayer, vcsRegistryLayer, nodeLayer)),
  );
  const projectLayer = projectServiceTestLayer(input.projects, input.refreshedProject);
  const sourceControlRegistryLayer = Layer.effect(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    SourceControlProviderRegistry.makeWithProviders([]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        vcsRegistryLayer,
        TestSourceControlHost.layer(),
        settingsLayer,
        configLayer,
        nodeLayer,
      ),
    ),
  );
  const managedFoldersLayer = ManagedProjectFolders.layer.pipe(
    Layer.provide(
      Layer.mergeAll(configLayer, gitWorkflowLayer, gitDriverLayer, projectLayer, nodeLayer),
    ),
  );
  const requirementIssuesLayer = Layer.effect(
    RequirementIssues.IssueService,
    Effect.map(RequirementIssues.IssueService, (real) =>
      RequirementIssues.IssueService.of({
        ...real,
        trackerSources: Effect.succeed({
          scratchRoot: Option.none<string>(),
          forProject: () =>
            Effect.succeed({
              ...(input.discoveryFailure ? { failure: input.discoveryFailure } : {}),
              sources: (input.spaces ?? []).map((scope) => ({
                provider: "meituan",
                host: "mep.sankuai.com",
                scope,
              })),
            }),
        }),
      }),
    ),
  ).pipe(
    Layer.provide(
      RequirementIssues.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            projectLayer,
            managedFoldersLayer,
            settingsLayer,
            sourceControlRegistryLayer,
            configLayer,
            nodeLayer,
          ),
        ),
      ),
    ),
  );
  const bindingsLayer =
    input.readBindings !== undefined || input.bindingsFailure !== undefined
      ? Layer.effect(
          IssueTrackerBindings.IssueTrackerBindingsRepository,
          Effect.map(IssueTrackerBindings.IssueTrackerBindingsRepository, (repo) =>
            IssueTrackerBindings.IssueTrackerBindingsRepository.of({
              ...repo,
              list: () => input.readBindings ?? Effect.fail(input.bindingsFailure!),
            }),
          ),
        ).pipe(
          Layer.provide(IssueTrackerBindings.layer),
          Layer.provide(SqlitePersistence.layerMemory),
        )
      : Layer.effectDiscard(
          Effect.gen(function* () {
            const repo = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
            for (const [id, binding] of Object.entries(input.bindings ?? {})) {
              yield* repo.set({
                projectId: id as ProjectId,
                binding,
                updatedAt: "2026-07-01T00:00:00Z",
              });
            }
          }),
        ).pipe(
          Layer.provideMerge(IssueTrackerBindings.layer),
          Layer.provide(SqlitePersistence.layerMemory),
        );
  return IssueService.layer.pipe(
    Layer.provideMerge(cacheLayer),
    Layer.provide(
      Layer.mergeAll(
        configLayer,
        requirementIssuesLayer,
        bindingsLayer,
        Layer.succeed(
          IssueTrackerRegistry.IssueTrackerRegistry,
          IssueTrackerRegistry.fromTrackers(input.trackers),
        ),
        projectServiceTestLayer(input.projects, input.refreshedProject),
        Layer.succeed(
          RepositoryIdentityResolver.RepositoryIdentityResolver,
          RepositoryIdentityResolver.RepositoryIdentityResolver.of({
            resolve: () => Effect.succeed(null),
          }),
        ),
      ),
    ),
  );
}

function makeService(input: MakeServiceInput) {
  return Layer.build(makeServiceLayer(input)).pipe(
    Effect.map((services) => Context.get(services, IssueService.IssueService)),
  );
}

describe("IssueService", () => {
  it.effect("rejects writes to an origin replaced by the selected issue remote", () =>
    Effect.gen(function* () {
      const upstream = project({ id: "rewritten", repository: "acme/upstream" });
      const identity = upstream.repositoryIdentity!;
      const writes: string[] = [];
      const service = yield* makeService({
        projects: [
          {
            ...upstream,
            repositoryIdentity: {
              ...identity,
              origin: { canonicalKey: "github.com/me/old-fork" },
              issueRepository: identity,
            },
          },
        ],
        trackers: [
          fakeTracker({
            setState: ({ scope }) =>
              Effect.sync(() => {
                writes.push(scope);
              }),
          }),
        ],
      });
      const close = { projectId: upstream.id, tracker: GITHUB, key: "1", state: "closed" } as const;
      yield* Effect.flip(service.setState({ ...close, scope: "me/old-fork" }));
      yield* service.setState({ ...close, scope: "acme/upstream" });
      expect(writes).toEqual(["acme/upstream"]);
    }).pipe(Effect.scoped),
  );

  it.effect("places a project where its host keeps its issues", () =>
    Effect.gen(function* () {
      const ones = IssueTrackerKind.make("meituan");
      const service = yield* makeService({
        projects: [
          project({
            id: "p",
            provider: "meituan",
            host: "git.sankuai.com",
            repository: "acme/web",
          }),
        ],
        trackers: [fakeTracker({ kind: ones })],
        spaces: ["123", "456"],
      });
      expect((yield* Effect.flip(service.projectScope("p" as ProjectId))).message).toMatch(/URL/);
      const listed = yield* service.list({ state: "all" });
      expect(listed.trackers[0]?.projectCount).toBe(1);
      expect(listed.scopes?.map((target) => target.scope)).toEqual(["123", "456"]);
      const url = (scope: string) =>
        `https://mep.sankuai.com/app/ones/space/${scope}/workItem/requirement/detail/7`;
      const bound = yield* service.resolveUrl(url("456"));
      expect(bound).toMatchObject({ tracker: ones, scope: "456", writable: true });
      expect((yield* service.detail(bound)).writable).toBe(true);
      yield* Effect.flip(service.resolveUrl(url("789")));
      const upstream = project({ id: "p", repository: "acme/upstream" });
      const crossForge = yield* makeService({
        projects: [
          {
            ...upstream,
            repositoryIdentity: {
              ...upstream.repositoryIdentity!,
              issueRepository: project({
                id: "fork",
                repository: "acme/fork",
                provider: "meituan",
                host: "git.sankuai.com",
              }).repositoryIdentity!,
              origin: { canonicalKey: "git.sankuai.com/acme/fork" },
            },
          },
        ],
        trackers: [fakeTracker(), fakeTracker({ kind: ones })],
        spaces: ["123"],
      });
      expect(
        (yield* crossForge.list({ state: "all" })).trackers.map((item) => item.tracker),
      ).toEqual([ones]);
      yield* Effect.flip(
        crossForge.setState({
          projectId: upstream.id,
          tracker: GITHUB,
          scope: "acme/upstream",
          key: "1",
          state: "closed",
        }),
      );
      const otherForge = yield* makeService({
        projects: [
          project({ id: "p", provider: "gitlab", host: "gitlab.com", repository: "vendor/app" }),
        ],
        trackers: [
          fakeTracker({ kind: IssueTrackerKind.make("gitlab") }),
          fakeTracker({ kind: ones }),
        ],
        spaces: ["42"],
      });
      expect(yield* otherForge.projectScope(upstream.id)).toMatchObject({
        tracker: ones,
        scope: "42",
      });
      const failure = new RequirementIssueError({ operation: "discovery", reason: "unavailable" });
      const isolated = yield* makeService({
        projects: [project({ id: "p" })],
        trackers: [fakeStandaloneTracker()],
        bindings: { p: { tracker: LINEAR, scope: "ENG" } },
        discoveryFailure: failure,
      });
      const partial = yield* isolated.list({ state: "all" });
      expect(partial.scopes?.[0]?.tracker).toBe(LINEAR);
      expect(partial.errors.map((error) => error.message)).toEqual([failure.message]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads another repository on the same host but refuses to write to it", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            comment: (input) =>
              Effect.sync(() => {
                writes.push(`${input.scope}#${input.key}`);
              }),
          }),
        ],
      });
      const own = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "1" };
      const external = { ...own, scope: "other/backend", key: "7" };

      expect((yield* service.detail(own)).writable).toBe(true);
      // The external issue is served by the project's checkout and credentials, read-only.
      const detail = yield* service.detail(external);
      expect(detail).toMatchObject({ writable: false, scope: "other/backend", key: "7" });

      yield* service.comment({ ...own, body: "ok" });
      const refused = yield* service.comment({ ...external, body: "no" }).pipe(Effect.result);
      expect(refused).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "IssueOperationError", reason: "read-only" },
      });
      expect(writes).toEqual(["acme/web#1"]);

      expect(
        yield* Effect.flip(service.resolveUrl("https://gitea.test:8443/acme/web/issues/3")),
      ).toMatchObject({ reason: "not-found" });

      // A GitHub Enterprise Server's hostname need not say "github"; its project vouches for it.
      const enterprise = yield* makeService({
        projects: [project({ id: "ghes", repository: "acme/web", host: "code.acme.test" })],
        trackers: [fakeTracker()],
      });
      expect(
        yield* enterprise.resolveUrl("https://code.acme.test/acme/web/issues/7"),
      ).toMatchObject({ projectId: "ghes", host: "code.acme.test", key: "7", writable: true });
      expect(
        yield* Effect.flip(enterprise.resolveUrl("https://code.acme.test:8443/acme/web/issues/7")),
      ).toMatchObject({ reason: "not-found" });
      expect(
        yield* Effect.flip(enterprise.resolveUrl("http://code.acme.test/acme/web/issues/7")),
      ).toMatchObject({ reason: "not-found" });
      const legacy = {
        ...own,
        projectId: ProjectId.make("ghes"),
        host: "code.acme.test:443",
        url: "https://code.acme.test:443/acme/web/issues/1",
      };
      yield* enterprise.comment({ ...legacy, body: "ok" });
      expect((yield* enterprise.list({ state: "open", host: legacy.host })).trackers).toHaveLength(
        1,
      );
      expect(
        yield* Effect.flip(
          enterprise.comment({
            ...legacy,
            host: "code.acme.test",
            url: "https://code.acme.test:8443/acme/web/issues/1",
            body: "no",
          }),
        ),
      ).toMatchObject({ reason: "not-found" });

      const requestedHosts: string[] = [];
      const portedProject = project({
        id: "ported",
        repository: "acme/web",
        host: "code.acme.test:8443",
      });
      const ported = yield* makeService({
        projects: [
          {
            ...portedProject,
            repositoryIdentity: {
              ...portedProject.repositoryIdentity!,
              origin: {
                canonicalKey: "code.acme.test/me/web",
                remoteUrl: "git@code.acme.test:me/web.git",
              },
            },
          },
        ],
        trackers: [
          fakeTracker({
            listIssues: ({ host }) =>
              Effect.sync(() => {
                requestedHosts.push(host);
                return { items: [], nextCursor: null };
              }),
            comment: ({ host }) =>
              Effect.sync(() => {
                requestedHosts.push(host);
              }),
          }),
        ],
      });
      yield* ported.list({ state: "open", involvement: "all" });
      yield* ported.comment({
        ...own,
        projectId: "ported" as ProjectId,
        host: "code.acme.test:8443",
        body: "ok",
      });
      expect(requestedHosts).toEqual(["code.acme.test:8443", "code.acme.test:8443"]);
      expect(yield* ported.resolveUrl("https://code.acme.test:8443/me/web/issues/7")).toMatchObject(
        { writable: false },
      );

      const unsupported = yield* makeService({
        projects: [
          project({
            id: "forge",
            repository: "acme/web",
            provider: "forgejo",
            host: "code.acme.test",
          }),
        ],
        trackers: [fakeTracker({ kind: IssueTrackerKind.make("forgejo") })],
      });
      expect(
        yield* Effect.flip(unsupported.resolveUrl("https://code.acme.test/acme/web/issues/7")),
      ).toMatchObject({ reason: "not-found" });

      // A fork lists its upstream's issues and its own, counted once, and may write to both.
      const fork = project({ id: "fork", repository: "acme/web" });
      const forked = yield* makeService({
        projects: [
          {
            ...fork,
            repositoryIdentity: {
              ...fork.repositoryIdentity!,
              origin: { canonicalKey: "github.com/me/web" },
            },
          },
        ],
        trackers: [
          fakeTracker({
            listIssues: (input) =>
              Effect.succeed({ items: [issue(input.scope)], nextCursor: null }),
            comment: (input) =>
              Effect.sync(() => {
                writes.push(`${input.scope}#${input.key}`);
              }),
          }),
        ],
      });
      const listed = yield* forked.list({ state: "open" });
      expect(listed.entries.map((entry) => entry.scope).sort()).toEqual(["acme/web", "me/web"]);
      expect(listed.trackers).toEqual([expect.objectContaining({ projectCount: 1 })]);
      yield* forked.comment({
        ...own,
        projectId: "fork" as ProjectId,
        scope: "me/web",
        body: "ok",
      });
      expect(writes).toEqual(["acme/web#1", "me/web#1"]);
      const enterpriseFork = project({
        id: "fork",
        host: "code.acme.test",
        repository: "me/web",
      }).repositoryIdentity!;
      const crossHost = yield* makeService({
        projects: [
          {
            ...fork,
            repositoryIdentity: {
              ...fork.repositoryIdentity!,
              origin: { canonicalKey: enterpriseFork.canonicalKey },
              issueRepository: enterpriseFork,
            },
          },
        ],
        trackers: [fakeTracker()],
      });
      expect(yield* crossHost.projectScope(fork.id)).toMatchObject({
        host: "code.acme.test",
        scope: "me/web",
      });

      // Another host is not reachable through this project's credentials at all.
      const elsewhere = yield* Effect.flip(service.detail({ ...own, host: "ghe.example.test" }));
      expect(elsewhere).toMatchObject({
        _tag: "IssueUnavailableError",
        reason: "tracker-unsupported",
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "does not call a GitHub issue URL unbrowsable when no project is a GitHub checkout",
    () =>
      Effect.gen(function* () {
        // A plain folder project, while GitHub itself is a supported tracker.
        const service = yield* makeService({
          projects: [project({ id: "folder" })],
          trackers: [fakeTracker()],
        });
        const resolved = yield* service
          .resolveUrl("https://github.com/acme/web/issues/1", "folder" as ProjectId)
          .pipe(Effect.result);
        if (resolved._tag === "Failure") {
          expect(resolved.failure).not.toMatchObject({
            _tag: "IssueUnavailableError",
            reason: "tracker-unsupported",
          });
        }
      }).pipe(Effect.scoped),
  );

  it.effect("sends writes as interactive requests and reads as background ones", () =>
    Effect.gen(function* () {
      const interactive: Array<readonly [string, boolean]> = [];
      const record = (operation: string) =>
        Effect.gen(function* () {
          interactive.push([operation, yield* SourceControlRateLimit.Interactive]);
        });
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            getComments: () =>
              record("comments").pipe(Effect.as({ comments: [], nextCursor: null })),
            comment: () => record("comment"),
          }),
        ],
      });
      const ref = {
        projectId: "web" as ProjectId,
        tracker: GITHUB,
        scope: "acme/web",
        key: "42",
      };
      yield* service.comments({ ...ref, cursor: "next" });
      yield* service.comment({ ...ref, body: "Repro attached." });
      expect(interactive).toEqual([
        ["comments", false],
        ["comment", true],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads an unowned repository's issue URL through a same-host project, read-only", () =>
    Effect.gen(function* () {
      // `web` tracks acme/web; `group` is a plain folder with no repository identity of its own.
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" }), project({ id: "group" })],
        trackers: [fakeTracker()],
      });
      const resolved = yield* service.resolveUrl(
        "https://github.com/acme/api/issues/5",
        "group" as ProjectId,
      );
      // `web` only lends its tracker; the MCP link tool refuses to store the link under it.
      expect(resolved).toMatchObject({ projectId: "web", scope: "acme/api", writable: false });
      expect(yield* service.detail(resolved)).toMatchObject({ key: "5", writable: false });
    }).pipe(Effect.scoped),
  );

  it.effect("shares one tracker read of an issue until a write or an explicit refresh", () =>
    Effect.gen(function* () {
      let reads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "acme/web" }),
          project({ id: "worktree", repository: "acme/web" }),
        ],
        trackers: [
          fakeTracker({
            snapshotIssueRead: (input) =>
              Effect.succeed({
                credentialFingerprint: "unchanged-credential",
                read: Effect.sync(() => (reads++, issue(input.key))),
              }),
          }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "42" };
      // Every client and project polling one issue costs the tracker one read.
      yield* Effect.all(
        [
          service.detail(ref),
          service.detail(ref),
          service.detail({ ...ref, projectId: "worktree" as ProjectId }),
        ],
        { concurrency: "unbounded" },
      );
      expect((yield* service.detail(ref)).projectId).toBe("web");
      expect(reads).toBe(1);
      yield* service.detail({ ...ref, key: "43" });
      expect(reads).toBe(2);

      yield* service.comment({ ...ref, body: "Repro attached." });
      yield* service.detail(ref);
      expect(reads).toBe(3);

      // An explicit refresh sees what changed on the tracker itself.
      yield* service.detail({ ...ref, refresh: true });
      yield* service.detail(ref);
      expect(reads).toBe(4);
    }).pipe(Effect.scoped),
  );

  it.effect("does not serve cached GitHub details when the host credential changes", () =>
    Effect.gen(function* () {
      let credential = "writer";
      let reads = 0;
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            getIssue: (input) => Effect.sync(() => ({ ...issue(input.key), title: credential })),
            snapshotIssueRead: (input) =>
              Effect.sync(() => {
                const authorizedAs = credential;
                return {
                  credentialFingerprint: authorizedAs,
                  read: Effect.sync(() => {
                    reads++;
                    return { ...issue(input.key), title: authorizedAs };
                  }),
                };
              }),
          }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "42" };
      expect((yield* service.detail(ref)).title).toBe("writer");
      credential = "reader";
      expect((yield* service.detail(ref)).title).toBe("reader");
      expect((yield* service.detail(ref)).title).toBe("reader");
      expect(reads).toBe(2);
      yield* service.comment({ ...ref, body: "Update" });
      credential = "writer";
      expect((yield* service.detail(ref)).title).toBe("writer");
      expect(reads).toBe(3);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses what the tracker did not declare before calling it", () =>
    Effect.gen(function* () {
      let calls = 0;
      let remote = "acme/web";
      const service = yield* makeService({
        projects: [project({ id: "web", repository: remote })],
        refreshedProject: () => project({ id: "web", repository: remote }),
        trackers: [
          fakeTracker({
            setState: () =>
              Effect.sync(() => {
                calls += 1;
              }),
            setReaction: () =>
              Effect.sync(() => {
                calls += 1;
              }),
          }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "1" };

      // The state is the tracker's own name, passed through: the tracker is what proves it.
      yield* service.setState({ ...ref, state: "In Review" });
      const reaction = yield* Effect.flip(
        service.react({ ...ref, content: "heart", reacted: true }),
      );
      expect(reaction._tag).toBe("IssueOperationError");
      remote = "acme/moved";
      yield* Effect.flip(service.setState({ ...ref, state: "Closed" }));
      expect(calls).toBe(1);
      yield* service.setState({ ...ref, scope: remote, state: "Closed" });
      expect(calls).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("deduplicates and pages repositories despite partial failures", () =>
    Effect.gen(function* () {
      const listed: string[] = [];
      let failContinuation = true;
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "Acme/Web" }),
          project({ id: "web-worktree", repository: "acme/web" }),
          project({ id: "api", repository: "acme/api" }),
          project({ id: "docs", repository: "acme/docs" }),
          project({
            id: "gitlab",
            repository: "acme/gl",
            provider: "gitlab",
            host: "gitlab.com",
          }),
          project({ id: "plain" }),
        ],
        trackers: [
          fakeTracker({
            listIssues: (input) =>
              Effect.gen(function* () {
                listed.push(input.scope);
                if (input.scope === "acme/api")
                  return yield* new IssueTrackerError({
                    tracker: GITHUB,
                    operation: "listIssues",
                    reason: "failed",
                    // A tracker may fail without a detail; the wire error still needs one.
                    detail: " ",
                  });
                if (input.scope === "acme/docs")
                  return { items: [issue("3", "2026-07-04T00:00:00Z")], nextCursor: null };
                if (input.cursor === "next" && failContinuation) {
                  failContinuation = false;
                  return yield* new IssueTrackerError({
                    tracker: GITHUB,
                    operation: "listIssues",
                    reason: "failed",
                    detail: "try again",
                  });
                }
                if (input.cursor === "next")
                  return { items: [issue("4", "2026-07-01T00:00:00Z")], nextCursor: null };
                return {
                  items: [issue("1"), issue("2", "2026-07-05T00:00:00Z")],
                  nextCursor: "next",
                };
              }),
          }),
        ],
      });
      const result = yield* service.list({ state: "open" });
      expect(listed.sort()).toEqual(["Acme/Web", "acme/api", "acme/docs"]);
      expect(result.entries.map((entry) => [entry.projectId, entry.key])).toEqual([
        ["web", "2"],
        ["docs", "3"],
        ["web", "1"],
      ]);
      expect(
        result.entries.filter((entry) => entry.projectId === "web").map((entry) => entry.scope),
      ).toEqual(["Acme/Web", "Acme/Web"]);
      expect(result.nextCursors).toEqual({ "github.com acme/web": "next" });
      expect(result.errors).toEqual([
        { projectId: "api", projectTitle: "api", message: "The issue tracker request failed." },
      ]);
      expect(result.viewers).toEqual({});
      expect(result.trackers).toEqual([
        expect.objectContaining({ host: "github.com", projectCount: 4, configured: true }),
        expect.objectContaining({
          host: "gitlab.com",
          tracker: "gitlab",
          projectCount: 1,
          configured: false,
          capabilities: null,
        }),
      ]);

      // Narrowing to one host still names every tracker, so the client can switch between them.
      // Narrowing by involvement reads the account it compares against.
      const narrowed = yield* service.list({
        state: "open",
        host: "github.com",
        involvement: "assigned",
      });
      expect(narrowed.viewers).toEqual({ "github.com": "julius" });
      expect(narrowed.entries.every((entry) => entry.host === "github.com")).toBe(true);
      expect(narrowed.trackers.map((tracker) => tracker.host)).toEqual([
        "github.com",
        "gitlab.com",
      ]);

      // A continuation only reads the scopes it names.
      listed.length = 0;
      const failed = yield* service.list({
        state: "open",
        cursors: result.nextCursors,
      });
      expect(listed).toEqual(["Acme/Web"]);
      expect(failed.nextCursors).toEqual(result.nextCursors);
      expect(failed.errors).toEqual([
        { projectId: "web", projectTitle: "web", message: "try again" },
      ]);
      const next = yield* service.list({ state: "open", cursors: failed.nextCursors });
      expect(next.entries.map((entry) => [entry.projectId, entry.key])).toEqual([["web", "4"]]);
      expect(next.nextCursors).toEqual({});
      expect(next.errors).toEqual([]);

      // The cursor belongs to the scope, not to the project whose spelling first read it.
      listed.length = 0;
      const through = yield* service.list({
        state: "open",
        projectId: "web-worktree" as ProjectId,
        cursors: result.nextCursors,
      });
      expect(listed).toEqual(["acme/web"]);
      expect(through.entries.map((entry) => entry.key)).toEqual(["4"]);
    }).pipe(Effect.scoped),
  );
});

describe("IssueService scope project ranking", () => {
  it.effect(
    "prefers a covering multi-repo project for one ONES scope and lists all candidates",
    () =>
      Effect.gen(function* () {
        const ones = IssueTrackerKind.make("meituan");
        const listedRoots: string[] = [];
        const single = project({
          id: "single",
          title: "单仓",
          repository: "acme/single",
          provider: "meituan",
          host: "git.sankuai.com",
          workspaceRoot: "/w/single",
        });
        const multi = project({
          id: "multi",
          title: "DCIM前后端",
          repository: "acme/multi",
          provider: "meituan",
          host: "git.sankuai.com",
          workspaceRoot: "/w/multi",
          trackedFolders: [{ path: "/w/single", name: "single" }],
        });
        const service = yield* makeService({
          projects: [single, multi],
          spaces: ["1"],
          trackers: [
            fakeTracker({
              kind: ones,
              listIssues: (input) =>
                Effect.sync(() => {
                  listedRoots.push(input.cwd);
                  return { items: [issue("1")], nextCursor: null };
                }),
            }),
          ],
        });

        const listed = yield* service.list({ state: "open", tracker: ones });
        expect(listedRoots).toEqual(["/w/multi"]);
        expect(listed.scopes).toEqual([
          { projectId: "multi", tracker: ones, host: "mep.sankuai.com", scope: "1" },
        ]);
        expect(listed.entries.map((entry) => entry.projectId)).toEqual(["multi"]);

        const candidates = yield* service.projectsForScope({
          tracker: ones,
          host: "mep.sankuai.com",
          scope: "1",
        });
        expect(candidates.map((candidate) => candidate.id)).toEqual(["multi", "single"]);
        const excluded = yield* service.projectsForScope({
          tracker: ones,
          host: "mep.sankuai.com",
          scope: "1",
          excludeProjectIds: [multi.id],
        });
        expect(excluded.map((candidate) => candidate.id)).toEqual(["single"]);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps import order for equivalent single-repository projects", () =>
    Effect.gen(function* () {
      const listedRoots: string[] = [];
      const first = project({
        id: "first",
        repository: "acme/web",
        workspaceRoot: "/w/first",
      });
      const second = project({
        id: "second",
        repository: "acme/web",
        workspaceRoot: "/w/second",
      });
      const service = yield* makeService({
        projects: [first, second],
        trackers: [
          fakeTracker({
            listIssues: (input) =>
              Effect.sync(() => {
                listedRoots.push(input.cwd);
                return { items: [issue("1")], nextCursor: null };
              }),
          }),
        ],
      });

      const listed = yield* service.list({ state: "open" });
      expect(listedRoots).toEqual(["/w/first"]);
      expect(listed.scopes?.map((scope) => scope.projectId)).toEqual(["first"]);

      const candidates = yield* service.projectsForScope({
        tracker: GITHUB,
        host: "github.com",
        scope: "acme/web",
      });
      expect(candidates.map((candidate) => candidate.id)).toEqual(["first", "second"]);
    }).pipe(Effect.scoped),
  );

  it("ranks covering multi-root projects, pinned projects, and folder counts deterministically", () => {
    const plain = project({ id: "plain", workspaceRoot: "/w/plain" });
    const pinned = project({
      id: "pinned",
      workspaceRoot: "/w/pinned",
      pinnedAt: "2026-07-02T00:00:00Z",
    });
    const multi = project({
      id: "multi",
      workspaceRoot: "/w/root",
      workspaceConfig: {
        version: 1,
        primaryRootId: "backend",
        roots: [
          {
            id: "backend",
            alias: "backend",
            sourcePath: "/w/root",
            description: "",
            defaultSelected: true,
            accessIntent: "write",
          },
          {
            id: "frontend",
            alias: "frontend",
            sourcePath: "/w/root/frontend",
            description: "",
            defaultSelected: false,
            accessIntent: "write",
          },
        ],
      } as never,
    });

    const ranked = rankScopeProjects([{ project: plain }, { project: multi }, { project: pinned }]);
    expect(ranked.map((entry) => entry.project.id)).toEqual(["multi", "pinned", "plain"]);
  });

  it("does not double-count duplicate project entries when ranking coverage", () => {
    const parent = project({ id: "parent", workspaceRoot: "/w/root" });
    const child = project({ id: "child", workspaceRoot: "/w/root/child" });
    const rival = project({
      id: "rival",
      workspaceRoot: "/w/rival",
      pinnedAt: "2026-07-02T00:00:00Z",
    });
    const rivalChild = project({ id: "rival-child", workspaceRoot: "/w/rival/sub" });

    const ranked = rankScopeProjects([
      { project: parent },
      { project: child },
      { project: child },
      { project: rival },
      { project: rivalChild },
    ]);
    expect(ranked.map((entry) => entry.project.id)).toEqual([
      "rival",
      "parent",
      "child",
      "child",
      "rival-child",
    ]);
  });
});

describe("IssueService with a standalone tracker", () => {
  it.effect("does not route references for an unavailable Jira tracker to another provider", () =>
    Effect.gen(function* () {
      const jira = IssueTrackerKind.make("jira");
      const projectId = "legacy" as ProjectId;
      const reads: string[] = [];
      const service = yield* makeService({
        projects: [project({ id: projectId, repository: "acme/repo" })],
        trackers: [
          fakeTracker({
            getIssue: ({ key }) =>
              Effect.sync(() => {
                reads.push(key);
                return issue(key);
              }),
          }),
          fakeStandaloneTracker({}),
        ],
        bindings: { [projectId]: { tracker: jira, scope: "ENG" } },
      });
      const ref = { projectId, tracker: jira, scope: "ENG", key: "ENG-1" };

      expect(yield* Effect.flip(service.detail(ref))).toMatchObject({
        reason: "tracker-unsupported",
      });
      expect(
        yield* Effect.flip(service.comment({ ...ref, body: "Not for another provider" })),
      ).toMatchObject({ reason: "tracker-unsupported" });
      expect(reads).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads the current standalone workspace after a credential changes", () =>
    Effect.gen(function* () {
      let workspace = "acme";
      const service = yield* makeService({
        projects: [project({ id: "eng" })],
        trackers: [
          fakeStandaloneTracker({
            getIssue: ({ key }) =>
              Effect.sync(() => ({
                ...issue(key),
                url: `https://linear.app/${workspace}/issue/${key}/canonical-title`,
              })),
          }),
        ],
        bindings: { eng: { tracker: LINEAR, scope: "ENG" } },
      });
      const ref = {
        projectId: "eng" as ProjectId,
        tracker: LINEAR,
        scope: "ENG",
        key: "ENG-1",
      };

      expect((yield* service.detail(ref)).url).toContain("/acme/");
      workspace = "other-workspace";
      expect((yield* service.detail(ref)).url).toContain("/other-workspace/");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a workflow's unqualified issue reference read-only across projects", () =>
    Effect.gen(function* () {
      const otherAccount = IssueTrackerAccountId.make("second");
      const writers: Array<IssueTrackerAccountId | null> = [];
      const service = yield* makeService({
        projects: [project({ id: "ops" }), project({ id: "eng" })],
        trackers: [
          fakeStandaloneTracker({
            comment: () => Effect.map(IssueTrackerAccount, (account) => void writers.push(account)),
          }),
        ],
        bindings: {
          ops: { tracker: LINEAR, scope: "OPS" },
          eng: { tracker: LINEAR, accountId: otherAccount, scope: "ENG" },
        },
      });
      const { issues } = yield* WorkflowForge.WorkflowForge.pipe(
        Effect.provide(
          WorkflowForge.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(IssueService.IssueService, service),
                pullRequestServiceTestLayer({}),
                projectServiceTestLayer([]),
              ),
            ),
          ),
        ),
      );
      const ref = {
        projectId: "ops" as ProjectId,
        tracker: LINEAR,
        host: "linear.app",
        scope: "ENG",
        key: "ENG-1",
      };
      const readable = yield* service.detail(ref);
      expect(readable.writable).toBe(false);
      expect(yield* issues.comment(ref, "Update").pipe(Effect.result)).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "WorkflowForgeError",
          reason: expect.stringContaining("cannot be changed"),
        },
      });
      expect(writers).toEqual([]);

      for (const url of ["https://linear.app/acme/issue", "https://linear.app/acme/issue/ENG-99"]) {
        expect(yield* issues.comment({ ...ref, url }, "Update").pipe(Effect.result)).toMatchObject({
          _tag: "Failure",
          failure: { reason: expect.stringContaining("does not match") },
        });
      }
      expect(writers).toEqual([]);

      yield* issues.comment({ ...ref, url: readable.url }, "Update");
      expect(writers).toEqual([otherAccount]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the issue URL's workspace across writes and reads when credentials change", () =>
    Effect.gen(function* () {
      const accountId = IssueTrackerAccountId.make("rotating");
      const updates: Array<[string | undefined, string]> = [];
      let credential = "acme";
      const credentials = Layer.succeed(IssueTrackerHost, {
        credentials: {
          get: () =>
            Effect.map(IssueTrackerAccount, (account) =>
              account === accountId || account === null ? Option.some(credential) : Option.none(),
            ),
        },
      });
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          if (request.body._tag !== "Uint8Array") throw new Error("Expected a GraphQL body");
          const body = JSON.parse(new TextDecoder().decode(request.body.body)) as {
            query: string;
            variables: { id: string };
          };
          const workspace = request.headers.authorization;
          let data: unknown;
          if (body.query.startsWith("query T3Issue(")) {
            credential = "other-workspace";
            data = {
              issue: {
                id: `issue-${workspace}`,
                identifier: "ENG-1",
                number: 1,
                title: "Old title",
                url: `https://linear.app/${workspace}/issue/ENG-1/old-title`,
                description: null,
                createdAt: "2026-07-01T00:00:00Z",
                updatedAt: "2026-07-01T00:00:00Z",
                completedAt: null,
                canceledAt: null,
                state: { id: "todo", name: "Todo", type: "unstarted", position: 0 },
                team: { key: "ENG", states: { nodes: [] } },
                creator: null,
                botActor: null,
                assignee: null,
                labels: { nodes: [] },
                allLabels: { nodes: [] },
                comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                reactions: [],
                attachments: { nodes: [] },
                history: { nodes: [] },
              },
            };
          } else if (body.query.startsWith("query T3Viewer")) {
            data = {
              viewer: {
                id: "viewer",
                name: "User",
                displayName: "User",
                email: null,
                avatarUrl: null,
              },
              organization: { urlKey: workspace },
              teams: { nodes: [] },
            };
          } else if (body.query.startsWith("query T3Comments(")) {
            data = {
              issue: {
                comments: { nodes: [], pageInfo: { hasNextPage: true, endCursor: workspace } },
              },
            };
          } else if (body.query.startsWith("mutation T3IssueUpdate(")) {
            updates.push([workspace, body.variables.id]);
            data = { issueUpdate: { success: true } };
          } else {
            throw new Error(`Unexpected GraphQL query: ${body.query}`);
          }
          return HttpClientResponse.fromWeb(request, Response.json({ data }));
        }),
      );
      const tracker = yield* LinearDriver.make.pipe(
        Effect.provide(Layer.merge(credentials, Layer.succeed(HttpClient.HttpClient, http))),
      );
      const service = yield* makeService({
        projects: [project({ id: "web" })],
        trackers: [tracker],
        bindings: { web: { tracker: LINEAR, accountId, scope: "ENG" } },
      });
      const input = {
        projectId: "web" as ProjectId,
        tracker: LINEAR,
        scope: "ENG",
        key: "ENG-1",
        title: "New title",
      };
      const explicit = { ...input, url: "https://linear.app/acme/issue/ENG-1/old-title" };
      yield* service.update(explicit);
      expect(updates).toEqual([["acme", "issue-acme"]]);

      yield* service.update(input);
      expect(updates).toEqual([
        ["acme", "issue-acme"],
        ["other-workspace", "issue-other-workspace"],
      ]);

      credential = "acme";
      const comments = yield* service.comments({ ...explicit, cursor: "first-page" });
      expect(comments.nextCursor).toBe("acme");

      credential = "acme";
      const detail = yield* service.detail({ ...explicit, key: "eng-1" });
      expect(detail.url).toBe(explicit.url);

      const unbound = yield* makeService({
        projects: [project({ id: "web" })],
        trackers: [tracker],
      });
      const page = { ...explicit, cursor: "first-page" };
      credential = "acme";
      expect(yield* unbound.comments(page)).toMatchObject({ nextCursor: "acme" });
      expect(yield* Effect.flip(unbound.comments(page))).toMatchObject({ reason: "not-found" });
      credential = "acme";
      for (const mismatch of [{ host: "example.com" }, { scope: "QA" }, { key: "ENG-2" }]) {
        expect(yield* Effect.flip(unbound.comments({ ...page, ...mismatch }))).toMatchObject({
          reason: "not-found",
        });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("reads bindings once per listing and sees changes on the next listing", () =>
    Effect.gen(function* () {
      const web = project({ id: "web", repository: "acme/web" });
      const docs = {
        ...project({ id: "docs", repository: "acme/docs" }),
        createdAt: "2026-07-01T00:00:01Z",
      };
      let reads = 0;
      let scope = "ENG";
      const service = yield* makeService({
        projects: [web, docs],
        trackers: [fakeTracker(), fakeStandaloneTracker()],
        readBindings: Effect.sync(() => {
          reads += 1;
          return new Map([[web.id, { tracker: LINEAR, scope }]]);
        }),
      });

      const first = yield* service.list({ state: "open" });
      expect(first.scopes?.map((entry) => entry.scope)).toEqual(["ENG", "acme/web", "acme/docs"]);
      expect(reads).toBe(1);

      scope = "OPS";
      const next = yield* service.list({ state: "open", refresh: true });
      expect(next.scopes?.map((entry) => entry.scope)).toEqual(["OPS", "acme/web", "acme/docs"]);
      expect(reads).toBe(2);

      const missing = yield* service.list({ state: "open", projectId: "missing" as ProjectId });
      expect(missing.scopes).toEqual([]);
      expect(reads).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("reads each project's team as the account it is bound with", () =>
    Effect.gen(function* () {
      const asWhom = Effect.map(IssueTrackerAccount, (account) => account ?? "first");
      const fail = (reason: IssueTrackerError["reason"], retryAt?: number) =>
        new IssueTrackerError({
          tracker: LINEAR,
          operation: "read",
          reason,
          detail: reason,
          ...(retryAt === undefined ? {} : { retryAt }),
        });
      const twoAccounts = (overrides: Partial<IssueTrackerApi>) =>
        makeService({
          projects: [project({ id: "work" }), project({ id: "home" })],
          trackers: [fakeStandaloneTracker(overrides)],
          bindings: {
            work: { tracker: LINEAR, scope: "ENG" },
            home: {
              tracker: LINEAR,
              accountId: IssueTrackerAccountId.make("second"),
              scope: "ENG",
            },
          },
        });
      const calls: string[] = [];
      const service = yield* twoAccounts({
        getViewer: () => Effect.map(asWhom, (account) => `viewer-${account}`),
        listIssues: (input) =>
          Effect.map(asWhom, (account) => {
            calls.push(`${account} ${input.cursor ?? ""}`);
            return { items: [issue("ENG-1")], nextCursor: `${account}-next` };
          }),
        getIssue: (input) =>
          Effect.map(asWhom, (account) => ({
            ...issue(input.key),
            title: account,
            url: `https://linear.app/${account === "first" ? "acme" : "other-workspace"}/issue/${input.key}/canonical-title`,
          })),
      });

      // The same team key on two accounts is two scopes, each with its own cursor and viewer.
      const listed = yield* service.list({ state: "open", involvement: "assigned" });
      expect(calls.sort()).toEqual(["first ", "second "]);
      expect(listed).toMatchObject({
        viewers: { "linear.app": "viewer-first", "linear.app second": "viewer-second" },
        nextCursors: { "linear.app eng": "first-next", "linear.app second/eng": "second-next" },
      });
      calls.length = 0;
      yield* service.list({ state: "open", cursors: { "linear.app second/eng": "second-next" } });
      expect(calls).toEqual(["second second-next"]);
      const ref = { tracker: LINEAR, scope: "ENG", key: "ENG-1", projectId: "home" as ProjectId };
      expect(yield* service.detail(ref)).toMatchObject({ title: "second" });

      // A link resolves through the account whose workspace it names, whichever is preferred.
      expect(
        yield* service.resolveUrl(
          "https://linear.app/other-workspace/issue/ENG-1/old-title",
          "work" as ProjectId,
        ),
      ).toMatchObject({ projectId: "home", issue: { title: "second" } });

      // Saved thread/workflow references carrying `url` keep resolving to that workspace even when
      // `projectId` names a project now bound to a different Linear workspace.
      expect(
        yield* service.detail({
          projectId: "home" as ProjectId,
          tracker: LINEAR,
          host: "linear.app",
          scope: "ENG",
          key: "ENG-1",
          url: "https://linear.app/acme/issue/ENG-1/old-title",
        }),
      ).toMatchObject({ projectId: "work", title: "first" });

      // One refused key leaves the group usable, even on a continuation that skips the other.
      const refusing = (refused: ReadonlyArray<string>) =>
        twoAccounts({
          listIssues: () =>
            Effect.flatMap(asWhom, (account) =>
              refused.includes(account)
                ? Effect.fail(fail("unauthenticated"))
                : Effect.succeed({ items: [], nextCursor: null }),
            ),
        });
      const partly = yield* (yield* refusing(["second"])).list({ state: "open" });
      expect(partly).toMatchObject({
        trackers: [{ configured: true }],
        errors: [{ projectId: "home" }],
      });
      const continued = yield* (yield* refusing(["second"])).list({
        state: "open",
        cursors: { "linear.app second/eng": "second-next" },
      });
      expect(continued.trackers).toMatchObject([{ configured: true }]);
      const none = yield* (yield* refusing(["first", "second"])).list({ state: "open" });
      expect(none.trackers).toMatchObject([{ configured: false }]);

      // The preferred account missing the key does not hide why the link's own account failed.
      const limited = yield* twoAccounts({
        getIssue: () =>
          Effect.flatMap(asWhom, (account) =>
            Effect.fail(account === "first" ? fail("not-found") : fail("rate-limited", 60)),
          ),
      });
      expect(
        yield* Effect.flip(
          limited.resolveUrl(
            "https://linear.app/other-workspace/issue/ENG-1/old-title",
            "work" as ProjectId,
          ),
        ),
      ).toMatchObject({ reason: "rate-limited", retryAt: 60 });

      // Two users of one workspace: the account bound to the link's exact team serves it.
      const sameWorkspace = yield* makeService({
        projects: [project({ id: "ops" }), project({ id: "eng" })],
        trackers: [fakeStandaloneTracker()],
        bindings: {
          ops: { tracker: LINEAR, scope: "OPS" },
          eng: {
            tracker: LINEAR,
            accountId: IssueTrackerAccountId.make("second"),
            scope: "ENG",
            additionalScopes: ["REL"],
          },
        },
      });
      expect(
        yield* sameWorkspace.resolveUrl(
          "https://linear.app/acme/issue/ENG-1/old-title",
          "ops" as ProjectId,
        ),
      ).toMatchObject({ projectId: "eng", writable: true });
      expect(yield* sameWorkspace.projectScope("eng" as ProjectId)).toMatchObject({ scope: "ENG" });
      expect(yield* sameWorkspace.projectScope("eng" as ProjectId, { key: "REL-7" })).toMatchObject(
        { scope: "REL" },
      );
    }).pipe(Effect.scoped),
  );

  it.effect("lists a bound project's standalone scopes beside its git host and serves them", () =>
    Effect.gen(function* () {
      const listed: string[] = [];
      const record = (tracker: IssueTrackerKind): Partial<IssueTrackerApi> => ({
        listIssues: (input) =>
          Effect.sync(() => {
            listed.push(`${tracker} ${input.host} ${input.scope}`);
            return {
              items: [issue(tracker === LINEAR ? `${input.scope}-1` : "1")],
              nextCursor: null,
            };
          }),
      });
      const projects = [project({ id: "web", repository: "acme/web" }), project({ id: "notes" })];
      const trackers = [fakeTracker(record(GITHUB)), fakeStandaloneTracker(record(LINEAR))];
      const bound = yield* makeService({
        projects: [...projects, project({ id: "api", repository: "acme/api" })],
        trackers,
        bindings: {
          ["web" as ProjectId]: { tracker: LINEAR, scope: "ENG", additionalScopes: ["OPS"] },
        },
      });

      const result = yield* bound.list({ state: "open" });
      expect(listed.sort()).toEqual([
        "github github.com acme/api",
        "github github.com acme/web",
        "linear linear.app ENG",
        "linear linear.app OPS",
      ]);
      expect(result.entries.map((entry) => [entry.tracker, entry.scope, entry.key]).sort()).toEqual(
        [
          ["github", "acme/api", "1"],
          ["github", "acme/web", "1"],
          ["linear", "ENG", "ENG-1"],
          ["linear", "OPS", "OPS-1"],
        ],
      );
      expect(
        result.trackers
          .map((tracker) => [tracker.tracker, tracker.host, tracker.projectCount])
          .sort(),
      ).toEqual([
        ["github", "github.com", 2],
        ["linear", "linear.app", 1],
      ]);
      expect(result.scopes).toContainEqual({
        projectId: "web",
        tracker: "linear",
        host: "linear.app",
        scope: "ENG",
      });
      // Narrowed to one project, both of its trackers are still read.
      listed.length = 0;
      const selected = yield* bound.list({ state: "open", projectId: "web" as ProjectId });
      expect(listed.sort()).toEqual([
        "github github.com acme/web",
        "linear linear.app ENG",
        "linear linear.app OPS",
      ]);
      expect(selected.entries.map((entry) => [entry.projectId, entry.scope]).sort()).toEqual([
        ["web", "ENG"],
        ["web", "OPS"],
        ["web", "acme/web"],
      ]);
      listed.length = 0;
      yield* bound.list({ state: "open", excludeProjectIds: ["web" as ProjectId] });
      expect(listed).toEqual(["github github.com acme/api"]);
      // A reference picks the project's tracker by kind; both are the project's own, so writable.
      const linearRef = {
        projectId: "web" as ProjectId,
        tracker: LINEAR,
        scope: "ENG",
        key: "ENG-1",
      };
      expect(yield* bound.detail(linearRef)).toMatchObject({ host: "linear.app", writable: true });
      expect(yield* bound.detail({ ...linearRef, scope: "OPS", key: "OPS-1" })).toMatchObject({
        writable: true,
      });
      expect(yield* bound.detail({ ...linearRef, scope: "QA", key: "QA-1" })).toMatchObject({
        writable: false,
      });
      expect((yield* bound.projectScope("web" as ProjectId)).scope).toBe("ENG");
      expect((yield* bound.projectScope("web" as ProjectId, { key: "ops-12" })).scope).toBe("OPS");
      expect(yield* bound.projectScope("web" as ProjectId, { scope: "ACME/Web" })).toMatchObject({
        tracker: GITHUB,
        host: "github.com",
        scope: "acme/web",
      });
      expect(
        yield* bound.detail({
          projectId: "web" as ProjectId,
          tracker: GITHUB,
          scope: "acme/web",
          key: "1",
        }),
      ).toMatchObject({ host: "github.com", writable: true });

      const resolved = yield* bound
        .resolveUrl("https://linear.app/acme/issue/ENG-1/issue-title", "web" as ProjectId)
        .pipe(Effect.result);
      expect(resolved).toMatchObject({
        _tag: "Success",
        success: {
          projectId: "web",
          tracker: LINEAR,
          host: "linear.app",
          scope: "ENG",
          key: "ENG-1",
          writable: true,
        },
      });

      // A full URL is readable without a binding, but it does not grant write authority.
      listed.length = 0;
      const unbound = yield* makeService({ projects, trackers });
      const after = yield* unbound.list({ state: "open" });
      expect(listed).toEqual(["github github.com acme/web"]);
      expect(after.trackers.map((tracker) => tracker.tracker)).toEqual(["github"]);
      const noProjectRef = { ...linearRef, projectId: "notes" as ProjectId };
      const url = "https://linear.app/acme/issue/ENG-1/issue-title";
      expect(yield* Effect.result(unbound.detail(noProjectRef))).toMatchObject({ _tag: "Failure" });
      expect(yield* unbound.detail({ ...noProjectRef, url })).toMatchObject({
        projectId: "notes",
        host: "linear.app",
        writable: false,
      });
      expect(
        yield* Effect.result(unbound.detail({ ...noProjectRef, url, key: "ENG-2" })),
      ).toMatchObject({ _tag: "Failure" });
      expect(
        yield* Effect.result(unbound.comment({ ...noProjectRef, url, body: "Follow-up" })),
      ).toMatchObject({ _tag: "Failure" });
      expect(
        yield* Effect.result(unbound.setState({ ...noProjectRef, url, state: "Done" })),
      ).toMatchObject({ _tag: "Failure" });
      expect(yield* unbound.resolveUrl(url, "notes" as ProjectId)).toMatchObject({
        projectId: "notes",
        host: "linear.app",
        key: "ENG-1",
        writable: false,
      });

      // A project with no remote at all can still be bound, and then has only the standalone one.
      const standaloneOnly = yield* makeService({
        projects,
        refreshedProject: () => {
          throw new Error("Checkout is offline");
        },
        trackers: [
          fakeStandaloneTracker({
            ...record(LINEAR),
            create: ({ host, scope }) =>
              Effect.succeed({
                key: `${scope}-1`,
                displayKey: `${scope}-1`,
                url: `https://${host}/acme/issue/${scope}-1`,
              }),
          }),
        ],
        bindings: { ["notes" as ProjectId]: { tracker: LINEAR, scope: "OPS" } },
      });
      const notes = yield* standaloneOnly.list({ state: "open", projectId: "notes" as ProjectId });
      expect(notes.entries.map((entry) => [entry.projectId, entry.scope])).toEqual([
        ["notes", "OPS"],
      ]);
      expect(
        yield* standaloneOnly.create({
          projectId: "notes" as ProjectId,
          tracker: LINEAR,
          scope: "OPS",
          title: "Project issue",
          body: "",
          labels: [],
          assignees: [],
        }),
      ).toMatchObject({ key: "OPS-1", url: "https://linear.app/acme/issue/OPS-1" });

      // Bindings that cannot be read fail the listing; they are not taken for "none bound".
      const unreadable = yield* makeService({
        projects,
        trackers,
        readBindings: Effect.fail(
          new PersistenceSqlError({
            operation: "IssueTrackerBindingsRepository.list",
            detail: "disk I/O error",
          }),
        ),
      });
      expect(yield* Effect.flip(unreadable.list({ state: "open" }))).toMatchObject({
        _tag: "IssueOperationError",
        operation: "listProjects",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("does not send a key its git host cannot hold to that host", () =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" }), project({ id: "notes" })],
        trackers: [fakeTracker(), fakeStandaloneTracker()],
        bindings: { ["notes" as ProjectId]: { tracker: LINEAR, scope: "ENG" } },
      });

      // ENG-7 names a Linear team, not a GitHub issue number, so acme/web's GitHub is the wrong tracker.
      const scope = yield* service
        .projectScope("web" as ProjectId, { key: "ENG-7" })
        .pipe(Effect.result);
      expect(scope).not.toMatchObject({ _tag: "Success", success: { tracker: GITHUB } });
    }).pipe(Effect.scoped),
  );

  it.effect("reads another team's key from a project bound to a named account", () =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [fakeTracker(), fakeStandaloneTracker()],
        bindings: {
          ["web" as ProjectId]: {
            tracker: LINEAR,
            accountId: IssueTrackerAccountId.make("second"),
            scope: "ENG",
          },
        },
      });

      const scope = yield* service.projectScope("web" as ProjectId, { key: "OPS-12" });
      expect(scope).toMatchObject({ tracker: LINEAR, scope: "ENG" });
    }).pipe(Effect.scoped),
  );
});

describe("IssueService Meituan tracker cache", () => {
  const MEITUAN = IssueTrackerKind.make("meituan");
  const reference = {
    projectId: "p" as ProjectId,
    tracker: MEITUAN,
    scope: "123",
    key: "1",
  };
  const meituanProject = project({
    id: "p",
    provider: "meituan",
    host: "git.sankuai.com",
    repository: "acme/web",
  });

  const makeCachedService = (input: { readonly detail: () => TrackerIssueDetail }) => {
    const calls = { reads: 0, setStates: 0 };
    const tracker = fakeTracker({
      kind: MEITUAN,
      getIssue: () =>
        Effect.sync(() => {
          calls.reads++;
          return input.detail();
        }),
      setState: () =>
        Effect.sync(() => {
          calls.setStates++;
        }),
    });
    const layer = makeServiceLayer({
      projects: [meituanProject],
      trackers: [tracker],
      spaces: ["123"],
      cached: true,
    });
    return { layer, calls };
  };

  it.effect(
    "caches closed Meituan tracker issues for 10 minutes, ignores legacy is_terminal=1, and detects reopens",
    () => {
      let detail: TrackerIssueDetail = {
        ...issue("1"),
        state: { category: "closed", name: "closed", boardCategory: "done" },
      };
      const test = makeCachedService({ detail: () => detail });
      return Effect.gen(function* () {
        const service = yield* IssueService.IssueService;
        const cache = yield* MeituanExternalStatusCache.MeituanExternalStatusCache;
        expect((yield* service.detail(reference)).state.category).toBe("closed");
        expect(test.calls.reads).toBe(1);

        yield* TestClock.adjust(MeituanExternalStatusCache.MEITUAN_MEP_ISSUE_DONE_TTL_MS - 1);
        expect((yield* service.detail(reference)).state.category).toBe("closed");
        expect(test.calls.reads).toBe(1);

        detail = issue("1");
        yield* TestClock.adjust(1);
        expect((yield* service.detail(reference)).state.category).toBe("open");
        expect(test.calls.reads).toBe(2);

        const canonicalKey = MeituanExternalStatusCache.meituanMepTrackerIssueCacheKey({
          scope: "123",
          id: "1",
        });
        yield* cache.put({
          service: "requirements",
          kind: "mep_tracker_issue",
          canonicalKey,
          state: "closed",
          isTerminal: true,
          payloadJson: JSON.stringify({
            ...(yield* service.detail(reference)),
            state: { category: "closed", name: "closed", boardCategory: "done" },
          }),
        });
        expect((yield* service.detail(reference)).state.category).toBe("closed");
        expect(test.calls.reads).toBe(2);
        yield* TestClock.adjust(MeituanExternalStatusCache.MEITUAN_MEP_ISSUE_DONE_TTL_MS);
        expect((yield* service.detail(reference)).state.category).toBe("open");
        expect(test.calls.reads).toBe(3);
      }).pipe(Effect.provide(test.layer), Effect.scoped);
    },
  );

  it.effect("expires non-terminal Meituan tracker issues after 45 seconds", () => {
    const detail = issue("1");
    const test = makeCachedService({ detail: () => detail });
    return Effect.gen(function* () {
      const service = yield* IssueService.IssueService;
      yield* service.detail(reference);
      expect(test.calls.reads).toBe(1);
      yield* TestClock.adjust("44 seconds");
      yield* service.detail(reference);
      expect(test.calls.reads).toBe(1);
      yield* TestClock.adjust("1 second");
      yield* service.detail(reference);
      expect(test.calls.reads).toBe(2);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  });

  it.effect("refresh bypasses the cache and setState invalidates it", () => {
    let detail = issue("1");
    const test = makeCachedService({ detail: () => detail });
    return Effect.gen(function* () {
      const service = yield* IssueService.IssueService;
      yield* service.detail(reference);
      expect(test.calls.reads).toBe(1);
      detail = { ...detail, title: "Refreshed" };
      const refreshed = yield* service.detail({ ...reference, refresh: true });
      expect(refreshed.title).toBe("Refreshed");
      expect(test.calls.reads).toBe(2);
      yield* service.detail(reference);
      expect(test.calls.reads).toBe(2);

      detail = { ...detail, title: "After write" };
      yield* service.setState({ ...reference, state: "closed" });
      expect(test.calls.setStates).toBe(1);
      expect((yield* service.detail(reference)).title).toBe("After write");
      expect(test.calls.reads).toBe(3);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  });

  it.effect(
    "detail refresh clears both mep_issue cache variants regardless of terminal state",
    () => {
      let detail: TrackerIssueDetail = {
        ...issue("1"),
        state: { category: "closed", name: "closed" },
      };
      const test = makeCachedService({ detail: () => detail });
      return Effect.gen(function* () {
        const service = yield* IssueService.IssueService;
        const cache = yield* MeituanExternalStatusCache.MeituanExternalStatusCache;
        const basicKey = MeituanExternalStatusCache.meituanMepIssueCacheKey({
          scope: "123",
          id: "1",
          includeTransitions: false,
        });
        const transitionsKey = MeituanExternalStatusCache.meituanMepIssueCacheKey({
          scope: "123",
          id: "1",
          includeTransitions: true,
        });
        const seedVariants = () =>
          Effect.forEach([basicKey, transitionsKey], (canonicalKey) =>
            cache.put({
              service: "requirements",
              kind: "mep_issue",
              canonicalKey,
              state: "doing",
              isTerminal: false,
              payloadJson: "{}",
            }),
          );
        const readVariant = (canonicalKey: string) =>
          cache.get({
            service: "requirements",
            kind: "mep_issue",
            canonicalKey,
            ttlMs: MeituanExternalStatusCache.MEITUAN_MEP_ISSUE_NON_TERMINAL_TTL_MS,
          });
        const expectCleared = () =>
          Effect.gen(function* () {
            expect(Option.isNone(yield* readVariant(basicKey))).toBe(true);
            expect(Option.isNone(yield* readVariant(transitionsKey))).toBe(true);
          });

        yield* seedVariants();
        expect(Option.isSome(yield* readVariant(basicKey))).toBe(true);
        expect(Option.isSome(yield* readVariant(transitionsKey))).toBe(true);
        yield* service.detail({ ...reference, refresh: true });
        yield* expectCleared();

        detail = issue("1");
        yield* seedVariants();
        yield* service.detail({ ...reference, refresh: true });
        yield* expectCleared();

        yield* TestClock.adjust("45 seconds");
        yield* seedVariants();
        yield* service.detail(reference);
        yield* expectCleared();
      }).pipe(Effect.provide(test.layer), Effect.scoped);
    },
  );
});
