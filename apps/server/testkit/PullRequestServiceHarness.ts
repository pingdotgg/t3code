import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  type OrchestrationProjectShell,
  type RepositoryIdentity,
  type ServerSettings,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { PullRequestProviderApi } from "@t3tools/source-control-core/server/PullRequestProvider";
import type { SourceControlProvider } from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  fakeDiscovery,
  fakeSourceControlProvider,
} from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../src/config.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../src/orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as MeituanExternalStatusCache from "../src/persistence/MeituanExternalStatusCache.ts";
import * as PullRequestFilesViewed from "../src/persistence/PullRequestFilesViewed.ts";
import * as SourceControlRepositoryReviewers from "../src/persistence/SourceControlRepositoryReviewers.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../src/project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../src/project/ProjectFaviconResolver.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../src/project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../src/project/T3ProjectFileLoader.ts";
import * as PullRequestProviderRegistry from "../src/pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../src/pullRequest/PullRequestReadCache.ts";
import * as PullRequestService from "../src/pullRequest/PullRequestService.ts";
import * as ServerSettingsService from "../src/serverSettings.ts";
import * as SourceControlProviderRegistry from "../src/sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../src/vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";

export interface PullRequestServiceHarnessOptions {
  readonly settings?: ServerSettings;
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly checkoutProject?: OrchestrationProjectShell;
  readonly providers: ReadonlyArray<PullRequestProviderApi>;
  readonly sourceControlRegistrations?: ReadonlyArray<SourceControlProviderRegistry.SourceControlProviderRegistration>;
  readonly sourceControlProvider?: SourceControlProvider["Service"];
  readonly resolveRepositoryIdentity?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"];
  readonly filesViewedStore?: PullRequestFilesViewed.PullRequestFilesViewedRepository["Service"];
  readonly onProjectRead?: () => void;
  readonly onListShells?: () => void;
  readonly onReadCacheInvalidate?: (scope: string) => Effect.Effect<void>;
  readonly meituanCache?: boolean;
  readonly onMeituanCache?: (
    cache: MeituanExternalStatusCache.MeituanExternalStatusCache["Service"],
  ) => void;
}

export interface PullRequestServiceHarness {
  readonly service: PullRequestService.PullRequestService["Service"];
  readonly layer: Layer.Layer<PullRequestService.PullRequestService>;
  readonly projectService: ProjectService.ProjectService["Service"];
  readonly seedProject: (project: OrchestrationProjectShell) => Effect.Effect<void>;
  readonly bumpProjectTopology: (project: OrchestrationProjectShell) => Effect.Effect<void>;
  readonly setProjectIdentity: (
    workspaceRoot: string,
    identity: RepositoryIdentity | null,
  ) => Effect.Effect<void>;
  readonly awaitProjectEnrichment: (workspaceRoot: string) => Effect.Effect<void>;
}

const DEFAULT_PROVIDER_KINDS = [
  "github",
  "gitlab",
  "forgejo",
  "bitbucket",
  "azure-devops",
  "meituan",
];

function defaultSourceControlRegistrations(
  extra: ReadonlyArray<SourceControlProviderRegistry.SourceControlProviderRegistration> = [],
): ReadonlyArray<SourceControlProviderRegistry.SourceControlProviderRegistration> {
  const byKind = new Map<
    SourceControlProviderKind,
    SourceControlProviderRegistry.SourceControlProviderRegistration
  >();
  for (const kindName of DEFAULT_PROVIDER_KINDS) {
    const kind = SourceControlProviderKind.make(kindName);
    byKind.set(kind, {
      kind,
      provider: fakeSourceControlProvider(kindName),
      discovery: fakeDiscovery(kindName),
    });
  }
  for (const registration of extra) {
    byKind.set(registration.kind, registration);
  }
  return Array.from(byKind.values());
}

/**
 * Wires the real `PullRequestService`, `ProjectService`, `ProjectEnrichmentService`,
 * `SourceControlProviderRegistry`, `PullRequestReadCache`, and SQLite persistence, keeping fakes
 * only at the external forge (`PullRequestProviderApi`) and git-identity boundaries.
 */
export function makePullRequestServiceHarness(
  input: PullRequestServiceHarnessOptions,
): Effect.Effect<PullRequestServiceHarness, never, Scope.Scope> {
  return Effect.gen(function* () {
    const seededIdentities = new Map<string, RepositoryIdentity | null>();

    const layerDatabase = SqlitePersistence.layerMemory;
    const layerServerSettings = ServerSettingsService.layerTest(input.settings);
    const layerServerConfig = ServerConfig.layerTest("/repo", "/tmp").pipe(
      Layer.provide(NodeServices.layer),
    );

    const layerIdentityResolver = Layer.succeed(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
      RepositoryIdentityResolver.RepositoryIdentityResolver.of({
        resolve: (cwd, options) => {
          if (seededIdentities.has(cwd)) {
            return Effect.succeed(seededIdentities.get(cwd) ?? null);
          }
          return input.resolveRepositoryIdentity
            ? input.resolveRepositoryIdentity(cwd, options)
            : Effect.succeed(null);
        },
      }),
    );

    const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));

    const layerProjectEnrichment = ProjectEnrichmentService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerIdentityResolver,
          ProjectFaviconResolver.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                layerWorkspacePaths,
                T3ProjectFileLoader.layer.pipe(Layer.provide(NodeServices.layer)),
                NodeServices.layer,
              ),
            ),
          ),
        ),
      ),
    );

    const layerStores = Layer.mergeAll(
      EventStore.layer,
      ProjectStore.layer,
      CommandReceiptStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      EffectOutbox.layer,
      TurnItemPositionStore.layer,
    );
    const layerEventSink = EventSink.layerFromStores.pipe(
      Layer.provide(Layer.mergeAll(layerStores, ProjectionStore.layer, ThreadViewers.layer)),
    );
    const layerBaseProjectService = ProjectService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ProjectStore.layer,
          ProjectionStore.layer,
          layerEventSink,
          IdAllocator.layer,
          LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerEventSink)),
          layerServerConfig,
          layerServerSettings,
          layerProjectEnrichment,
        ).pipe(
          Layer.provideMerge(layerDatabase),
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(layerWorkspacePaths),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );

    const layerObservedProjectService =
      input.onProjectRead === undefined &&
      input.onListShells === undefined &&
      input.checkoutProject === undefined
        ? layerBaseProjectService
        : Layer.effect(
            ProjectService.ProjectService,
            Effect.map(Effect.service(ProjectService.ProjectService), (projects) =>
              ProjectService.ProjectService.of({
                ...projects,
                listShells: (options) =>
                  Effect.sync(() => {
                    input.onProjectRead?.();
                    input.onListShells?.();
                  }).pipe(Effect.andThen(projects.listShells(options))),
                getShell: (projectId, workspaceRoot, repositoryLookup) =>
                  Effect.sync(() => {
                    input.onProjectRead?.();
                  }).pipe(
                    Effect.andThen(
                      input.checkoutProject?.id === projectId &&
                        input.checkoutProject.workspaceRoot === workspaceRoot
                        ? Effect.succeedSome(input.checkoutProject)
                        : projects.getShell(projectId, workspaceRoot, repositoryLookup),
                    ),
                  ),
              }),
            ),
          ).pipe(Layer.provide(layerBaseProjectService));

    const registrations = defaultSourceControlRegistrations(input.sourceControlRegistrations).map(
      (registration) =>
        input.sourceControlProvider === undefined
          ? registration
          : { ...registration, provider: input.sourceControlProvider },
    );
    const layerSourceControlRegistry = Layer.effect(
      SourceControlProviderRegistry.SourceControlProviderRegistry,
      SourceControlProviderRegistry.makeWithProviders(registrations),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerServerConfig,
          layerServerSettings,
          TestSourceControlHost.layer(),
          VcsDriverRegistry.layer.pipe(
            Layer.provide(VcsProcess.layer),
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
    );

    const onReadCacheInvalidate = input.onReadCacheInvalidate;
    const layerReadCache = Layer.effect(
      PullRequestReadCache.PullRequestReadCache,
      PullRequestReadCache.make.pipe(
        Effect.map((cache) =>
          onReadCacheInvalidate === undefined
            ? cache
            : {
                ...cache,
                invalidate: (scope) =>
                  onReadCacheInvalidate(scope).pipe(Effect.andThen(cache.invalidate(scope))),
              },
        ),
      ),
    ).pipe(
      Layer.provide(KeyValueStore.layerMemory),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerDatabase));

    const meituanCacheLayer = input.meituanCache
      ? MeituanExternalStatusCache.layer.pipe(
          Layer.provide(layerDatabase),
          Layer.provide(layerServerSettings),
        )
      : Layer.empty;

    const layerDeps = Layer.mergeAll(
      layerDatabase,
      layerProjectStore,
      layerProjectEnrichment,
      layerObservedProjectService,
      layerServerSettings,
      meituanCacheLayer,
      layerSourceControlRegistry,
      layerIdentityResolver,
      layerReadCache,
      Layer.succeed(
        PullRequestProviderRegistry.PullRequestProviderRegistry,
        PullRequestProviderRegistry.fromProviders(input.providers),
      ),
      SourceControlRateLimit.layer,
      input.filesViewedStore === undefined
        ? PullRequestFilesViewed.layer.pipe(Layer.provide(layerDatabase))
        : Layer.succeed(
            PullRequestFilesViewed.PullRequestFilesViewedRepository,
            input.filesViewedStore,
          ),
      SourceControlRepositoryReviewers.layer.pipe(Layer.provide(layerDatabase)),
    ).pipe(Layer.provideMerge(NodeCrypto.layer));

    const layerAll = PullRequestService.layer.pipe(Layer.provideMerge(layerDeps));
    const context = yield* Layer.build(layerAll).pipe(Effect.orDie);
    if (input.meituanCache) {
      input.onMeituanCache?.(
        Context.get(context, MeituanExternalStatusCache.MeituanExternalStatusCache),
      );
    }

    const projectStore = Context.get(context, ProjectStore.ProjectStoreV2);
    const enrichment = Context.get(context, ProjectEnrichmentService.ProjectEnrichmentService);
    const projectService = Context.get(context, ProjectService.ProjectService);
    const service = Context.get(context, PullRequestService.PullRequestService);
    let eventCounter = 0;

    const seedProject = (project: OrchestrationProjectShell) =>
      Effect.gen(function* () {
        if (project.repositoryIdentity != null) {
          seededIdentities.set(project.workspaceRoot, project.repositoryIdentity);
        } else {
          seededIdentities.delete(project.workspaceRoot);
        }
        eventCounter += 1;
        yield* projectStore.apply({
          sequence: eventCounter,
          eventId: EventId.make(`pr-fixture-project:${eventCounter}`),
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
            ...(project.defaultThreadEnvMode === undefined
              ? {}
              : { defaultThreadEnvMode: project.defaultThreadEnvMode }),
            ...(project.autoPull === undefined ? {} : { autoPull: project.autoPull }),
            ...(project.faviconPath === undefined ? {} : { faviconPath: project.faviconPath }),
            ...(project.projectIcon === undefined ? {} : { projectIcon: project.projectIcon }),
            scripts: project.scripts,
            ...(project.trackedFolders === undefined
              ? {}
              : { trackedFolders: project.trackedFolders }),
            ...(project.workspaceConfig === undefined
              ? {}
              : { workspaceConfig: project.workspaceConfig }),
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
          },
        });
        if (project.repositoryIdentity != null) {
          yield* enrichment.invalidate([project.workspaceRoot]);
          yield* enrichment.readRepositoryIdentity(project.workspaceRoot);
        }
      }).pipe(Effect.orDie);

    const bumpProjectTopology = (project: OrchestrationProjectShell) =>
      Effect.gen(function* () {
        yield* seedProject(project);
        eventCounter += 1;
        // Updating the seeded project through ProjectService commits via ProjectService.commit
        // and increments its real topologyRevision counter without requiring a real directory.
        yield* projectService
          .update({
            commandId: CommandId.make(`pr-fixture-topology:${eventCounter}`),
            projectId: project.id,
            title: project.title,
            trackedFolders: project.trackedFolders ?? [],
          })
          .pipe(Effect.orDie);
      });

    const setProjectIdentity = (workspaceRoot: string, identity: RepositoryIdentity | null) =>
      Effect.gen(function* () {
        if (identity !== null) {
          seededIdentities.set(workspaceRoot, identity);
        } else {
          seededIdentities.delete(workspaceRoot);
        }
        yield* enrichment.invalidate([workspaceRoot]);
        if (identity !== null) {
          yield* enrichment.readRepositoryIdentity(workspaceRoot);
        }
      }).pipe(Effect.orDie);

    const awaitProjectEnrichment = (workspaceRoot: string) =>
      enrichment.readRepositoryIdentity(workspaceRoot).pipe(Effect.asVoid, Effect.orDie);

    for (const project of input.projects ?? []) {
      yield* seedProject(project);
    }

    return {
      service,
      layer: Layer.succeed(PullRequestService.PullRequestService, service),
      projectService,
      seedProject,
      bumpProjectTopology,
      setProjectIdentity,
      awaitProjectEnrichment,
    } satisfies PullRequestServiceHarness;
  });
}
