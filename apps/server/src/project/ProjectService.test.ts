import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Tracer from "effect/Tracer";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  type Project,
  type ProjectTrackedFolder,
  ProjectId,
  ProviderInstanceId,
  ServerSettingsError,
  ThreadId,
  WorkspaceRootId,
} from "@t3tools/contracts";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import { projectMutationOperation } from "./ProjectMutation.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const testMetadata = (providerOffline = false) =>
  Layer.merge(
    Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
      resolve: (workspaceRoot, options) => {
        const remote = {
          canonicalKey: `github.com/t3tools/${workspaceRoot.split("/").at(-1)}`,
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: `git@github.com:t3tools/${workspaceRoot.split("/").at(-1)}.git`,
          },
          rootPath: workspaceRoot,
        };
        return (
          (providerOffline ? options?.onUnavailable?.(remote) : undefined) ?? Effect.succeed(remote)
        );
      },
    }),
    Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
      invalidate: () => Effect.void,
      resolvePath: (workspaceRoot) => Effect.succeed(`${workspaceRoot}/favicon.svg`),
    }),
  );
const layerMetadata = testMetadata();

class EnrichmentCompletions extends Context.Service<EnrichmentCompletions, Queue.Queue<void>>()(
  "t3/project/ProjectService.test/EnrichmentCompletions",
) {}

const layerEnrichmentCompletions = Layer.effectContext(
  Effect.gen(function* () {
    const completions = yield* Queue.unbounded<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (
            span.name === "ProjectEnrichmentService.resolveRepositoryIdentity" ||
            span.name === "ProjectEnrichmentService.resolveFavicon"
          ) {
            Queue.offerUnsafe(completions, undefined);
          }
        };
        return span;
      },
    });
    return Context.make(EnrichmentCompletions, completions).pipe(
      Context.add(Tracer.Tracer, tracer),
    );
  }),
);

const layerTestFor = (
  projectMetadataLayer: Layer.Layer<
    | ProjectFaviconResolver.ProjectFaviconResolver
    | RepositoryIdentityResolver.RepositoryIdentityResolver
  >,
  realPaths = false,
  enrichmentOptions?: ProjectEnrichmentService.ProjectEnrichmentServiceOptions,
) =>
  RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(
      enrichmentOptions === undefined
        ? ProjectEnrichmentService.layer
        : Layer.effect(
            ProjectEnrichmentService.ProjectEnrichmentService,
            ProjectEnrichmentService.make(enrichmentOptions),
          ),
    ),
    Layer.provideMerge(realPaths ? WorkspacePaths.layer : layerWorkspacePaths),
    Layer.provideMerge(projectMetadataLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "project-service-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(layerEnrichmentCompletions),
  );

const layerTest = layerTestFor(layerMetadata);

it.layer(layerTestFor(testMetadata(true), true))("folder import", (it) => {
  it.effect(
    "deduplicates paths and repositories, preserves successes and retries failed folders",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const service = yield* ProjectService.ProjectService;
        const first = `${root}/one/repo`;
        const second = `${root}/two/repo`;
        const missing = `${root}/missing`;
        yield* fs.makeDirectory(first, { recursive: true });
        yield* fs.makeDirectory(second, { recursive: true });
        yield* fs.symlink(first, `${root}/alias`);
        const paths = [first, `${root}/alias`, second, missing];
        const preview = yield* service.inspectFolders({ paths });
        assert.equal(preview[0]?.workspaceRoot, preview[1]?.workspaceRoot);
        assert.isNotNull(preview[0]?.repositoryKey);
        assert.equal(preview[0]?.repositoryKey, preview[2]?.repositoryKey);
        assert.isNotNull(preview[3]?.error);
        const input = { folders: paths.map((path) => ({ path, allowSameRepository: false })) };
        const result = yield* service.importFolders(input);
        assert.deepEqual(
          result.map((entry) => entry.status),
          ["created", "existing", "repository", "failed"],
        );
        assert.equal(result[0]?.projectId, result[1]?.projectId);
        const existing = yield* service.inspectFolders({ paths: [second] });
        assert.equal(existing[0]?.matchingRepositoryProjectId, result[0]?.projectId);
        yield* fs.makeDirectory(missing);
        const retry = yield* service.importFolders(input);
        assert.deepEqual(
          retry.map((entry) => entry.status),
          ["existing", "existing", "repository", "created"],
        );
        const explicit = yield* service.importFolders({
          folders: [{ path: second, allowSameRepository: true }],
        });
        assert.equal(explicit[0]?.status, "created");
        assert.lengthOf((yield* service.snapshot).projects, 3);
      }),
  );
  it.effect("serializes concurrent imports of the same physical folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${root}/repo`);
      yield* fs.symlink(`${root}/repo`, `${root}/alias`);
      const service = yield* ProjectService.ProjectService;
      const results = yield* Effect.forEach(
        ["repo", "alias"],
        (name) =>
          service.importFolders({
            folders: [{ path: `${root}/${name}`, allowSameRepository: true }],
          }),
        { concurrency: 2 },
      );
      assert.deepEqual(
        results
          .flat()
          .map((entry) => entry.status)
          .sort(),
        ["created", "existing"],
      );
      assert.equal(results[0]?.[0]?.projectId, results[1]?.[0]?.projectId);
    }),
  );
});
it.effect("resolves only the requested active project page in creation order", () =>
  Effect.gen(function* () {
    const inspected = yield* Ref.make<ReadonlySet<string>>(new Set());
    const note = (workspaceRoot: string) =>
      Ref.update(inspected, (roots) => new Set([...roots, workspaceRoot]));
    const metadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: (workspaceRoot) =>
          note(workspaceRoot).pipe(
            Effect.as({
              canonicalKey: `example.test${workspaceRoot}`,
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: `https://example.test${workspaceRoot}.git`,
              },
              rootPath: workspaceRoot,
            }),
          ),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: (workspaceRoot) => note(workspaceRoot).pipe(Effect.as(null)),
      }),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ProjectService.ProjectService;
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      const changes = yield* enrichment.subscribeChanges;
      const rows = Arr.makeBy(6, (index) => ({
        project_id: `page:${index}`,
        title: `Project ${index}`,
        workspace_root: `/work/page-${index}`,
        scripts_json: "[]",
        created_at: "2026-10-01T00:00:00.000Z",
        updated_at: "2026-10-01T00:00:00.000Z",
        deleted_at: index === 1 ? "2026-10-02T00:00:00.000Z" : null,
        auto_pull: 0,
      }));
      yield* sql`INSERT INTO projection_projects ${sql.insert(rows)}`;
      const spans = new Set<string>();
      const tracer = Tracer.make({
        span(options) {
          spans.add(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
      const first = yield* service
        .listPage({ cursor: 0, limit: 2 })
        .pipe(Effect.withTracer(tracer));
      assert.deepEqual(
        first.projects.map((project) => project.id),
        ["page:0", "page:2"],
      );
      assert.equal(first.nextCursor, 2);
      assert.deepEqual(
        first.projects.map((project) => project.repositoryIdentity?.canonicalKey),
        ["example.test/work/page-0", "example.test/work/page-2"],
      );
      // A sentinel queued after the page lets the enrichment workers finish
      // earlier requests before checking which workspaces were inspected.
      yield* enrichment.request("/work/page-sentinel");
      for (;;) {
        if ((yield* PubSub.take(changes)).workspaceRoot === "/work/page-sentinel") break;
      }
      // Give any folder sync forked by the page a chance to start.
      yield* Effect.yieldNow;
      assert.isFalse(spans.has("WorkspaceFolders.discover"));
      assert.deepEqual(
        new Set(yield* Ref.get(inspected)),
        new Set(["/work/page-0", "/work/page-2", "/work/page-sentinel"]),
      );
      const second = yield* service.listPage({ cursor: first.nextCursor!, limit: 2 });
      assert.deepEqual(
        second.projects.map((project) => project.id),
        ["page:3", "page:4"],
      );
      assert.equal(second.nextCursor, 4);
      const last = yield* service.listPage({ cursor: second.nextCursor!, limit: 2 });
      assert.deepEqual(
        last.projects.map((project) => project.id),
        ["page:5"],
      );
      assert.isNull(last.nextCursor);
      assert.isFalse((yield* Ref.get(inspected)).has("/work/page-1"));
      assert.deepEqual(yield* service.listPage({ cursor: 99, limit: 2 }), {
        projects: [],
        nextCursor: null,
      });
    }).pipe(Effect.scoped, Effect.provide(layerTestFor(metadata)));
  }),
);

it.effect("listShells enriches repositoryIdentity without triggering favicon resolution", () =>
  Effect.gen(function* () {
    const faviconCalls = yield* Ref.make<ReadonlyArray<string>>([]);
    const metadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: (workspaceRoot) =>
          Effect.succeed({
            canonicalKey: `example.test${workspaceRoot}`,
            locator: {
              source: "git-remote" as const,
              remoteName: "origin",
              remoteUrl: `https://example.test${workspaceRoot}.git`,
            },
            rootPath: workspaceRoot,
          }),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: (workspaceRoot) =>
          Ref.update(faviconCalls, (calls) => [...calls, workspaceRoot]).pipe(
            Effect.as(`${workspaceRoot}/favicon.svg`),
          ),
      }),
    );

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ProjectService.ProjectService;
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      const completions = yield* EnrichmentCompletions;
      const changes = yield* enrichment.subscribeChanges;
      yield* sql`INSERT INTO projection_projects ${sql.insert([
        {
          project_id: "shell:1",
          title: "Shell Project",
          workspace_root: "/work/shell-only",
          scripts_json: "[]",
          created_at: "2026-10-01T00:00:00.000Z",
          updated_at: "2026-10-01T00:00:00.000Z",
          deleted_at: null,
          auto_pull: 0,
        },
      ])}`;

      const initial = yield* service.listShells();
      assert.equal(initial.length, 1);
      assert.isNull(initial[0]?.repositoryIdentity);

      const resolved = yield* PubSub.take(changes);
      assert.equal(resolved.workspaceRoot, "/work/shell-only");
      assert.isTrue(resolved.repositoryIdentityResolved);

      const enriched = yield* service.listShells();
      assert.equal(enriched[0]?.repositoryIdentity?.canonicalKey, "example.test/work/shell-only");

      yield* enrichment.request("/work/shell-sentinel");
      for (;;) {
        const peeked = yield* enrichment.peek("/work/shell-sentinel");
        if (peeked.faviconPath !== null) break;
        yield* Queue.take(completions);
      }
      assert.deepEqual(yield* Ref.get(faviconCalls), ["/work/shell-sentinel"]);
    }).pipe(Effect.scoped, Effect.provide(layerTestFor(metadata, false, { concurrency: 1 })));
  }),
);

const layerProjectServiceDependencies = Layer.mergeAll(
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  IdAllocator.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provideMerge(LegacyV1ThreadImporter.layer.pipe(Layer.provide(RuntimeLayer.layerEventSink))),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(layerWorkspacePaths),
  Layer.provideMerge(layerMetadata),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "project-service-race-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("a retry finishes saving project actions after a settings write failure", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    let failWrite = true;
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, {
        ...settings,
        updateSettings: (patch) =>
          Effect.suspend(() => {
            if (failWrite) {
              failWrite = false;
              return Effect.fail(
                new ServerSettingsError({
                  settingsPath: "/synthetic/settings.json",
                  operation: "write-file",
                  cause: new Error("Temporary settings write failure"),
                }),
              );
            }
            return settings.updateSettings(patch);
          }),
      }),
    );
    const projectId = ProjectId.make("project:settings-retry");
    yield* service.create({
      commandId: CommandId.make("command:settings-retry:create"),
      projectId,
      title: "Settings retry",
      workspaceRoot: "/work/settings-retry",
    });
    const scripts = [
      {
        id: "setup",
        name: "Setup",
        command: "pnpm install",
        icon: "configure" as const,
        runOnWorktreeCreate: true,
      },
    ];
    const input = {
      commandId: CommandId.make("command:settings-retry:update"),
      projectId,
      scripts,
    };
    const error = yield* service.update(input).pipe(Effect.flip);
    assert.equal(error._tag, "ProjectOperationError");
    const retried = yield* service.update(input);
    assert.deepEqual(resolveProjectScripts(yield* settings.getSettings, retried), scripts);
  }).pipe(
    Effect.provide(
      Layer.merge(
        layerProjectServiceDependencies,
        ServerSettings.layerTest({ projectSettingsFolded: true }),
      ),
    ),
  ),
);

const waitForProject = Effect.fn("ProjectServiceTest.waitForProject")(function* (
  service: ProjectService.ProjectService["Service"],
  projectId: ProjectId,
  predicate: (project: Project) => boolean,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const completions = yield* EnrichmentCompletions;
      for (;;) {
        const project = Option.getOrThrow(yield* service.getById(projectId));
        if (predicate(project)) return project;
        yield* Queue.take(completions);
      }
    }),
  );
});

it.layer(layerTest)("ProjectService", (it) => {
  it.effect("rejects another project for a symbolic link to an existing folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${root}/repo`);
      yield* fs.symlink(`${root}/repo`, `${root}/alias`);
      const service = yield* ProjectService.ProjectService;
      const original = yield* service.create({
        commandId: CommandId.make("alias-original"),
        projectId: ProjectId.make("alias-original"),
        title: "Original",
        workspaceRoot: `${root}/repo`,
      });
      const duplicate = yield* service
        .create({
          commandId: CommandId.make("alias-duplicate"),
          projectId: ProjectId.make("alias-duplicate"),
          title: "Duplicate",
          workspaceRoot: `${root}/alias`,
        })
        .pipe(Effect.result);
      assert.equal(duplicate._tag, "Failure");
      assert.equal(
        Option.getOrThrow(yield* service.getByWorkspaceRoot(`${root}/alias`)).id,
        original.id,
      );
      yield* service.delete({ commandId: CommandId.make("alias-cleanup"), projectId: original.id });
    }),
  );
  it.effect("creates, updates, resolves, snapshots, and soft-deletes projects", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:service-test");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex_custom"),
        model: "gpt-5.1-codex",
      } as const;
      yield* TestClock.setTime(Date.parse("2026-06-20T10:00:00.000Z"));

      const created = yield* projectMutationOperation(service, {
        type: "project.create",
        commandId: CommandId.make("command:project:create"),
        projectId,
        title: "Project",
        workspaceRoot: "/work/project/",
        workspaceConfig: {
          primaryRootId: WorkspaceRootId.make("frontend"),
          roots: [
            {
              id: WorkspaceRootId.make("frontend"),
              alias: "frontend",
              sourcePath: "/work/project/",
              description: "Web",
              defaultSelected: true,
              accessIntent: "write",
            },
          ],
        },
        defaultModelSelection: modelSelection,
        scripts: [
          {
            id: "setup",
            name: "Setup",
            command: "vp install",
            icon: "configure",
            runOnWorktreeCreate: true,
          },
        ],
      });
      assert.equal(created.workspaceRoot, "/work/project");
      assert.equal(created.workspaceConfig?.version, 1);
      assert.deepEqual(created.defaultModelSelection, modelSelection);
      assert.deepEqual(
        (yield* (yield* ServerSettings.ServerSettingsService).getSettings).projectSettingsOverrides[
          projectId
        ]?.defaultModelSelection,
        modelSelection,
      );
      assert.isNull(created.repositoryIdentity);
      assert.isNull(created.faviconPath);

      const hydratedCreated = yield* waitForProject(
        service,
        projectId,
        (project) => project.repositoryIdentity !== null && project.faviconPath !== null,
      );
      assert.equal(hydratedCreated?.repositoryIdentity?.canonicalKey, "github.com/t3tools/project");
      assert.equal(hydratedCreated?.faviconPath, "/work/project/favicon.svg");

      const updated = yield* projectMutationOperation(service, {
        type: "project.update",
        commandId: CommandId.make("command:project:update"),
        projectId,
        title: "Renamed",
        autoPull: true,
        projectIcon: { kind: "emoji", emoji: "🦊" },
        faviconPath: "/work/project/custom.svg",
        defaultThreadEnvMode: "worktree",
        expectedWorkspaceVersion: 1,
        workspaceConfig: {
          primaryRootId: WorkspaceRootId.make("frontend"),
          roots: [
            {
              id: WorkspaceRootId.make("frontend"),
              alias: "frontend",
              sourcePath: "/work/project/",
              description: "Web",
              defaultSelected: true,
              accessIntent: "write",
            },
            {
              id: WorkspaceRootId.make("backend"),
              alias: "backend",
              sourcePath: "/work/api/",
              description: "API",
              defaultSelected: true,
              accessIntent: "write",
            },
          ],
        },
      });
      assert.equal(updated.title, "Renamed");
      assert.equal(updated.createdAt, created.createdAt);
      assert.isTrue(updated.autoPull);
      assert.deepEqual(updated.projectIcon, { kind: "emoji", emoji: "🦊" });
      assert.equal(updated.faviconPath, "/work/project/custom.svg");
      assert.equal(updated.defaultThreadEnvMode, "worktree");
      assert.equal(updated.workspaceConfig?.version, 2);
      assert.deepEqual(
        updated.workspaceConfig?.roots.map((root) => root.sourcePath),
        ["/work/project", "/work/api"],
      );
      assert.deepEqual(
        Option.getOrThrow(yield* service.getShell(projectId)).workspaceConfig,
        updated.workspaceConfig,
      );

      const byId = yield* service.getById(projectId);
      const byWorkspace = yield* service.getByWorkspaceRoot("/work/project/");
      assert.isTrue(Option.isSome(byId));
      assert.isTrue(Option.isSome(byWorkspace));
      assert.equal(Option.getOrThrow(byWorkspace).id, projectId);
      assert.isTrue(Option.getOrThrow(byId).autoPull);
      assert.deepEqual(Option.getOrThrow(byId).projectIcon, updated.projectIcon);
      assert.equal(Option.getOrThrow(byId).faviconPath, updated.faviconPath);
      assert.equal(Option.getOrThrow(byId).defaultThreadEnvMode, "worktree");
      const reset = yield* service.update({
        commandId: CommandId.make("command:project:reset-appearance"),
        projectId,
        autoPull: false,
        projectIcon: null,
        faviconPath: null,
        defaultThreadEnvMode: null,
      });
      assert.isFalse(reset.autoPull);
      assert.isNull(reset.projectIcon);
      assert.equal(
        (yield* waitForProject(
          service,
          projectId,
          (project) => project.faviconPath === hydratedCreated.faviconPath,
        )).faviconPath,
        hydratedCreated.faviconPath,
      );
      assert.isNull(reset.defaultThreadEnvMode);
      assert.deepEqual(reset.workspaceConfig, updated.workspaceConfig);
      assert.deepEqual(
        (yield* service.snapshot).projects.map((project) => project.id),
        [projectId],
      );

      const deleted = yield* service.delete({
        commandId: CommandId.make("command:project:delete"),
        projectId,
      });
      assert.isNotNull(deleted.deletedAt);
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));
      assert.isTrue(Option.isSome(yield* service.getById(projectId, { includeDeleted: true })));
      assert.deepEqual((yield* service.snapshot).projects, []);

      const sql = yield* SqlClient.SqlClient;
      const changes = yield* sql<{ readonly event_type: string }>`
        SELECT event_type
        FROM orchestration_events
        WHERE aggregate_kind = 'project' AND stream_id = ${projectId}
        ORDER BY sequence ASC
      `;
      assert.deepEqual(
        changes.map((change) => change.event_type),
        ["project.created", "project.meta-updated", "project.meta-updated", "project.deleted"],
      );
    }),
  );

  it.effect("keeps a valid tracked folder list and refuses the others", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:tracked-folders");
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const work = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-tracked-" }),
      );
      yield* fileSystem.makeDirectory(`${work}/app/packages/web`, { recursive: true });
      yield* fileSystem.makeDirectory(`${work}/api`);
      yield* fileSystem.writeFileString(`${work}/notes.txt`, "not a folder\n");
      const folder = (folderPath: string) => ({ path: folderPath, name: "Folder" });
      const invalid = [
        ["relative", [folder("sibling")]],
        ["own-folder", [folder(`${work}/app/`)]],
        ["parent", [folder(work)]],
        ["duplicate", [folder(`${work}/api`), folder(`${work}/api/`)]],
        ["too-many", Array.from({ length: 129 }, (_, index) => folder(`/work/other/${index}`))],
        ["missing", [folder(`${work}/gone`)]],
        ["file", [folder(`${work}/notes.txt`)]],
      ] as const;
      const create = (key: string, trackedFolders: ReadonlyArray<ProjectTrackedFolder>) =>
        service.create({
          commandId: CommandId.make(`command:tracked:create:${key}`),
          projectId,
          title: "Tracked",
          workspaceRoot: `${work}/app`,
          trackedFolders,
        });
      const update = (key: string, change: Partial<ProjectService.ProjectUpdateInput>) =>
        service.update({
          commandId: CommandId.make(`command:tracked:update:${key}`),
          projectId,
          ...change,
        });

      for (const [key, trackedFolders] of invalid) {
        assert.equal(
          (yield* create(key, trackedFolders).pipe(Effect.flip))._tag,
          "ProjectInvalidError",
        );
      }
      const tracked = [folder(path.join(work, "api")), folder(path.join(work, "app/packages/web"))];
      const created = yield* create("valid", [folder(`${work}/api/`), tracked[1]!]);
      assert.deepEqual(created.trackedFolders, tracked);

      for (const [key, trackedFolders] of invalid) {
        assert.equal(
          (yield* update(key, { trackedFolders }).pipe(Effect.flip))._tag,
          "ProjectInvalidError",
        );
      }
      // The kept list is checked against the new folder, and stays as it was when refused.
      assert.equal(
        (yield* update("move-onto", { workspaceRoot: `${work}/api` }).pipe(Effect.flip))._tag,
        "ProjectInvalidError",
      );
      assert.deepEqual((yield* update("rename", { title: "Renamed" })).trackedFolders, tracked);
      assert.deepEqual(
        Option.getOrThrow(yield* service.getById(projectId)).trackedFolders,
        tracked,
      );
      // One folder out or in applies to the list the project has, not to one a client read.
      assert.deepEqual(
        (yield* update("untrack", { untrackFolders: [`${work}/api/`] })).trackedFolders,
        tracked.slice(1),
      );
      assert.deepEqual(
        (yield* update("track", { trackFolders: tracked })).trackedFolders,
        tracked.toReversed(),
      );
      yield* update("reorder", { trackedFolders: tracked });
      // A folder already tracked may go missing; only one being added has to be there.
      yield* fileSystem.remove(`${work}/api`, { recursive: true });
      assert.deepEqual(
        (yield* update("gone", { trackedFolders: tracked })).trackedFolders,
        tracked,
      );
      assert.deepEqual((yield* update("clear", { trackedFolders: [] })).trackedFolders, []);

      // A moved project lists the repositories of the folder it moved to, without being told.
      const moved = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-moved-" }),
      );
      yield* fileSystem.makeDirectory(`${moved}/web/.git`, { recursive: true });
      assert.deepEqual((yield* update("move", { workspaceRoot: moved })).trackedFolders, [
        { path: path.join(moved, "web"), name: "web", discovered: true },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a finished clone opens at its subfolder when the checkout has it", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkout = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-clone-" }),
      );
      yield* fileSystem.makeDirectory(`${checkout}/apps/web`, { recursive: true });
      const finish = (key: string, subdirectory: string | null) =>
        Effect.gen(function* () {
          const projectId = ProjectId.make(`project:clone-${key}`);
          yield* service.create({
            commandId: CommandId.make(`command:clone:create:${key}`),
            projectId,
            title: "Clone",
            workspaceRoot: checkout,
          });
          const project = yield* service.finishClone({
            projectId,
            workspaceRoot: checkout,
            subdirectory,
          });
          yield* service.delete({
            commandId: CommandId.make(`command:clone:delete:${key}`),
            projectId,
          });
          return project.workspaceRoot;
        });

      assert.equal(yield* finish("nested", "apps/web"), path.join(checkout, "apps/web"));
      assert.equal(yield* finish("missing", "apps/gone"), checkout);
      assert.equal(yield* finish("escape", "../"), checkout);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("auto-bootstraps a workspace exactly once", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      yield* TestClock.setTime(Date.parse("2026-06-20T10:00:00.000Z"));
      const input = {
        commandId: CommandId.make("command:bootstrap:first"),
        projectId: ProjectId.make("project:bootstrap"),
        title: "Bootstrap",
        workspaceRoot: "/work/bootstrap/",
      };
      const first = yield* service.bootstrap(input);
      const second = yield* service.bootstrap({
        ...input,
        commandId: CommandId.make("command:bootstrap:second"),
        projectId: ProjectId.make("project:bootstrap:unused"),
      });
      assert.isTrue(first.created);
      assert.isFalse(second.created);
      assert.equal(second.project.id, first.project.id);
    }),
  );

  it.effect("commits the event, the row and the receipt together, once per command id", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:retry");
      const input = {
        commandId: CommandId.make("command:retry:create"),
        projectId,
        title: "Retry",
        workspaceRoot: "/work/retry",
      };
      const first = yield* service.create(input);
      const retried = yield* service.create(input);
      assert.deepEqual(retried, first);
      const updateInput = {
        commandId: CommandId.make("command:retry:update"),
        projectId,
        autoPull: true,
      };
      yield* service.update(updateInput);
      yield* service.update(updateInput);

      const committed = yield* sql<{
        readonly sequence: number;
        readonly event_type: string;
        readonly receipt_sequence: number;
        readonly status: string;
        readonly aggregate_kind: string;
      }>`
        SELECT events.sequence, events.event_type,
          receipts.result_sequence AS receipt_sequence, receipts.status, receipts.aggregate_kind
        FROM orchestration_events AS events
        JOIN orchestration_command_receipts AS receipts ON receipts.command_id = events.command_id
        WHERE events.stream_id = ${projectId}
        ORDER BY events.sequence
      `;
      assert.deepEqual(
        committed.map((row) => [row.event_type, row.status, row.aggregate_kind]),
        [
          ["project.created", "accepted", "project"],
          ["project.meta-updated", "accepted", "project"],
        ],
      );
      for (const row of committed) assert.equal(row.receipt_sequence, row.sequence);
      assert.isTrue(Option.getOrThrow(yield* service.getById(projectId)).autoPull);
    }),
  );

  it.effect("replays a rejected receipt instead of re-planning the command", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:rejected");
      yield* service.create({
        commandId: CommandId.make("command:rejected:create"),
        projectId,
        title: "Rejected",
        workspaceRoot: "/work/rejected",
      });
      const invalid = {
        commandId: CommandId.make("command:rejected:script"),
        projectId,
        scripts: [
          {
            id: "Not.Valid",
            name: "Invalid",
            command: "true",
            icon: "play" as const,
            runOnWorktreeCreate: false,
          },
        ],
      };
      const first = yield* service.update(invalid).pipe(Effect.flip);
      assert.equal(first._tag, "ProjectInvalidError");
      assert.include(first.message, "Script IDs must be 1-24 lowercase letters");
      const replayed = yield* service
        .update({ ...invalid, scripts: [{ ...invalid.scripts[0]!, id: "valid" }] })
        .pipe(Effect.flip);
      assert.deepEqual(replayed, first);
      const receipts = yield* sql<{ readonly status: string; readonly aggregate_id: string }>`
        SELECT status, aggregate_id FROM orchestration_command_receipts
        WHERE command_id = ${invalid.commandId}
      `;
      assert.deepEqual(receipts, [{ status: "rejected", aggregate_id: projectId }]);
      const events = yield* sql`
        SELECT sequence FROM orchestration_events WHERE command_id = ${invalid.commandId}
      `;
      assert.deepEqual(events, []);
      assert.deepEqual(Option.getOrThrow(yield* service.getById(projectId)).scripts, []);
    }),
  );

  it.effect("saves a project's actions where Settings reads them", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const projectId = ProjectId.make("project:actions");
      const script = {
        id: "likec4-start",
        name: "LikeC4 podgląd",
        command: "npx -y likec4@latest start",
        icon: "play" as const,
        runOnWorktreeCreate: false,
      };
      yield* service.create({
        commandId: CommandId.make("command:actions:create"),
        projectId,
        title: "Actions",
        workspaceRoot: "/work/actions",
        scripts: [script],
      });
      assert.deepEqual(
        (yield* settings.getSettings).projectSettingsOverrides[projectId]?.defaultProjectScripts,
        [script],
      );
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { defaultProjectScripts: [script], defaultThreadEnvMode: "worktree" },
        },
      });
      yield* service.update({
        commandId: CommandId.make("command:actions:update"),
        projectId,
        scripts: [],
      });
      assert.deepEqual((yield* settings.getSettings).projectSettingsOverrides[projectId], {
        defaultProjectScripts: [],
        defaultThreadEnvMode: "worktree",
      });
      // A retried command must not put its old actions back over a later edit.
      yield* settings.updateSettings({
        projectSettingsOverrides: { [projectId]: { defaultProjectScripts: [script] } },
      });
      yield* service.update({
        commandId: CommandId.make("command:actions:update"),
        projectId,
        scripts: [],
      });
      assert.deepEqual(
        (yield* settings.getSettings).projectSettingsOverrides[projectId]?.defaultProjectScripts,
        [script],
      );
    }),
  );

  it.effect("saves a project's default model in its Settings overrides", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const projectId = ProjectId.make("project:default-model");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-5-5",
        options: [{ id: "effort", value: "medium" }],
      };
      yield* settings.updateSettings({
        projectSettingsOverrides: { [projectId]: { defaultThreadEnvMode: "worktree" } },
      });
      yield* service.create({
        commandId: CommandId.make("command:default-model:create"),
        projectId,
        title: "Default model",
        workspaceRoot: "/work/default-model",
      });
      yield* service.update({
        commandId: CommandId.make("command:default-model:update"),
        projectId,
        defaultModelSelection: modelSelection,
      });
      assert.deepEqual((yield* settings.getSettings).projectSettingsOverrides[projectId], {
        defaultThreadEnvMode: "worktree",
        defaultModelSelection: modelSelection,
      });
    }),
  );

  it.effect("rejects a workspace another active project holds", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const other = ProjectId.make("project:conflict:mover");
      yield* service.create({
        commandId: CommandId.make("command:conflict:holder"),
        projectId: ProjectId.make("project:conflict:holder"),
        title: "Holder",
        workspaceRoot: "/work/conflict",
      });
      yield* service.create({
        commandId: CommandId.make("command:conflict:mover"),
        projectId: other,
        title: "Mover",
        workspaceRoot: "/work/conflict-mover",
      });
      const move = yield* service
        .update({
          commandId: CommandId.make("command:conflict:move"),
          projectId: other,
          workspaceRoot: "/work/conflict",
        })
        .pipe(Effect.flip);
      assert.equal(move._tag, "ProjectConflictError");
      assert.equal(
        Option.getOrThrow(yield* service.getById(other)).workspaceRoot,
        "/work/conflict-mover",
      );
    }),
  );

  it.effect.each([
    { slug: "drive", foreignPath: String.raw`C:\work\project` },
    { slug: "wsl-unc", foreignPath: String.raw`\\wsl.localhost\Ubuntu\home\repo` },
  ])(
    "refuses to create or move a project at a Windows path: $foreignPath",
    ({ slug, foreignPath }) =>
      Effect.gen(function* () {
        const service = yield* ProjectService.ProjectService;
        const projectId = ProjectId.make(`project:foreign-path:${slug}`);
        const refused = yield* service
          .create({
            commandId: CommandId.make(`command:foreign-path:${slug}`),
            projectId,
            title: "Foreign path",
            workspaceRoot: foreignPath,
            createWorkspaceRootIfMissing: true,
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "ProjectInvalidError");
        assert.isTrue(Option.isNone(yield* service.getById(projectId)));

        const current = yield* service.create({
          commandId: CommandId.make(`command:local-path:${slug}`),
          projectId,
          title: "Local path",
          workspaceRoot: `/work/local-project-${slug}`,
        });
        const move = yield* service
          .update({
            commandId: CommandId.make(`command:foreign-path:move:${slug}`),
            projectId,
            workspaceRoot: foreignPath,
          })
          .pipe(Effect.flip);
        assert.equal(move._tag, "ProjectInvalidError");
        const retained = yield* service.getById(projectId);
        assert.equal(Option.getOrThrow(retained).workspaceRoot, current.workspaceRoot);
      }),
  );

  it.effect("replays a workspace conflict after the workspace frees up", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const holderId = ProjectId.make("project:freed:holder");
      yield* service.create({
        commandId: CommandId.make("command:freed:holder"),
        projectId: holderId,
        title: "Holder",
        workspaceRoot: "/work/freed",
      });
      const claim = {
        commandId: CommandId.make("command:freed:claim"),
        projectId: ProjectId.make("project:freed:claim"),
        title: "Claim",
        workspaceRoot: "/work/freed",
      };
      const first = yield* service.create(claim).pipe(Effect.flip);
      yield* service.delete({
        commandId: CommandId.make("command:freed:delete"),
        projectId: holderId,
      });
      const replayed = yield* service.create(claim).pipe(Effect.flip);
      assert.deepEqual(replayed, first);
      assert.instanceOf(replayed, ProjectService.ProjectConflictError);
      assert.isTrue(
        Option.isNone(yield* service.getById(claim.projectId, { includeDeleted: true })),
      );
    }),
  );

  it.effect("returns the deleted project when a completed delete is retried", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:delete-retry");
      yield* service.create({
        commandId: CommandId.make("command:delete-retry:create"),
        projectId,
        title: "Delete retry",
        workspaceRoot: "/work/delete-retry",
      });
      // Enrichment landing between the two deletes would change the project the retry reads.
      yield* waitForProject(
        service,
        projectId,
        (project) => project.faviconPath !== null && project.repositoryIdentity !== null,
      );
      const input = { commandId: CommandId.make("command:delete-retry:delete"), projectId };
      const deleted = yield* service.delete(input);
      assert.deepEqual(yield* service.delete(input), deleted);
      const events = yield* sql<{ readonly command_id: string }>`
        SELECT command_id FROM orchestration_events
        WHERE stream_id = ${projectId} AND event_type = 'project.deleted'
      `;
      assert.deepEqual(events, [{ command_id: input.commandId }]);
    }),
  );

  it.effect("treats a deleted project as missing for updates and new deletes", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:deleted-target");
      yield* service.create({
        commandId: CommandId.make("command:deleted-target:create"),
        projectId,
        title: "Deleted target",
        workspaceRoot: "/work/deleted-target",
      });
      yield* service.delete({
        commandId: CommandId.make("command:deleted-target:delete"),
        projectId,
      });
      const again = yield* service
        .delete({ commandId: CommandId.make("command:deleted-target:delete-again"), projectId })
        .pipe(Effect.flip);
      assert.instanceOf(again, ProjectService.ProjectNotFoundError);
      const events = yield* sql<{ readonly event_type: string }>`
        SELECT event_type FROM orchestration_events
        WHERE stream_id = ${projectId} ORDER BY sequence ASC
      `;
      assert.deepEqual(
        events.map((event) => event.event_type),
        ["project.created", "project.deleted"],
      );
    }),
  );

  it.effect("rolls back the event and receipt when the row write fails", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:atomic");
      yield* sql`
        CREATE TRIGGER fail_project_row BEFORE INSERT ON projection_projects
        WHEN NEW.project_id = 'project:atomic'
        BEGIN SELECT RAISE(ABORT, 'injected row failure'); END
      `;
      const input = {
        commandId: CommandId.make("command:atomic:create"),
        projectId,
        title: "Atomic",
        workspaceRoot: "/work/atomic",
      };
      const failure = yield* service.create(input).pipe(Effect.flip);
      assert.equal(failure._tag, "ProjectOperationError");
      const leftovers = yield* sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_events WHERE command_id = ${input.commandId}) +
          (SELECT COUNT(*) FROM orchestration_command_receipts WHERE command_id = ${input.commandId}) +
          (SELECT COUNT(*) FROM projection_projects WHERE project_id = ${projectId}) AS count
      `;
      assert.equal(leftovers[0]?.count, 0);
      yield* sql`DROP TRIGGER fail_project_row`;
      assert.equal((yield* service.create(input)).id, projectId);
    }),
  );
});

it.effect("keeps project snapshots available when optional metadata enrichment fails", () =>
  Effect.gen(function* () {
    const layerFailingMetadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: (workspaceRoot) =>
          Effect.fail(
            new ProjectFaviconResolver.ProjectFaviconResolutionError({
              operation: "stat-candidate",
              workspaceRoot,
              cause: "permission denied",
            }),
          ),
      }),
    );

    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:failed-enrichment");
      yield* service.create({
        commandId: CommandId.make("command:failed-enrichment:create"),
        projectId,
        title: "Still visible",
        workspaceRoot: "/work/failed-enrichment",
      });

      const snapshot = yield* service.snapshot;
      assert.equal(snapshot.projects.length, 1);
      assert.equal(snapshot.projects[0]?.id, projectId);
      assert.equal(snapshot.projects[0]?.title, "Still visible");
      assert.isNull(snapshot.projects[0]?.repositoryIdentity ?? null);
      assert.isNull(snapshot.projects[0]?.faviconPath ?? null);
    }).pipe(Effect.provide(layerTestFor(layerFailingMetadata)));
  }),
);

it.effect("invalidates workspace-derived metadata when a project moves", () =>
  Effect.gen(function* () {
    const metadataVersion = yield* Ref.make(1);
    const layerVersionedMetadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: (workspaceRoot) =>
          Ref.get(metadataVersion).pipe(
            Effect.map((version) => ({
              canonicalKey: `example.test/v${version}${workspaceRoot}`,
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: `https://example.test/v${version}${workspaceRoot}.git`,
              },
              rootPath: workspaceRoot,
            })),
          ),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: (workspaceRoot) =>
          Ref.get(metadataVersion).pipe(
            Effect.map((version) => `${workspaceRoot}/favicon-v${version}.svg`),
          ),
      }),
    );

    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:moved-enrichment");
      yield* service.create({
        commandId: CommandId.make("command:moved-enrichment:create"),
        projectId,
        title: "Moved",
        workspaceRoot: "/work/original",
      });
      assert.equal(
        (yield* waitForProject(
          service,
          projectId,
          (project) => project.faviconPath === "/work/original/favicon-v1.svg",
        )).faviconPath,
        "/work/original/favicon-v1.svg",
      );

      yield* Ref.set(metadataVersion, 2);
      yield* service.update({
        commandId: CommandId.make("command:moved-enrichment:away"),
        projectId,
        workspaceRoot: "/work/temporary",
      });
      const pinned = Option.getOrThrow(yield* service.getShell(projectId, "/work/original"));
      assert.equal(pinned.repositoryIdentity?.canonicalKey, "example.test/v2/work/original");
      yield* service.snapshot;

      yield* Ref.set(metadataVersion, 3);
      yield* service.update({
        commandId: CommandId.make("command:moved-enrichment:return"),
        projectId,
        workspaceRoot: "/work/original",
      });
      assert.equal(
        (yield* waitForProject(
          service,
          projectId,
          (project) => project.faviconPath === "/work/original/favicon-v3.svg",
        )).faviconPath,
        "/work/original/favicon-v3.svg",
      );
    }).pipe(Effect.provide(layerTestFor(layerVersionedMetadata)));
  }),
);

it.effect(
  "explains why archived legacy tasks block changing the primary repository directory",
  () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const projectId = ProjectId.make("project:legacy-root");
      const threadId = ThreadId.make("thread:legacy-root");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const now = DateTime.makeUnsafe("2026-10-30T00:00:00.000Z");
      yield* service.create({
        commandId: CommandId.make("command:legacy-root:create"),
        projectId,
        title: "Legacy",
        workspaceRoot: "/work/original",
      });
      yield* projections.apply({
        id: EventId.make("event:legacy-root:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Archived legacy task",
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "test-model" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: now,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      const failure = yield* service
        .update({
          commandId: CommandId.make("command:legacy-root:move"),
          projectId,
          workspaceConfig: {
            primaryRootId: WorkspaceRootId.make("primary"),
            roots: [
              {
                id: WorkspaceRootId.make("primary"),
                alias: "primary",
                sourcePath: "/work/moved",
                description: "",
                defaultSelected: true,
                accessIntent: "write",
              },
            ],
          },
          expectedWorkspaceVersion: 0,
        })
        .pipe(Effect.flip);
      assert.instanceOf(failure, ProjectService.ProjectWorkspaceRootChangeBlockedError);
      assert.include(failure.message, "including archived tasks");
      assert.include(failure.message, "Create a new project");
      const project = Option.getOrThrow(yield* service.getById(projectId));
      assert.equal(project.workspaceRoot, "/work/original");
      assert.isUndefined(project.workspaceConfig);
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("resolves a restored icon immediately after reselecting its saved path", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-icon-reselect-" });
    const iconPath = `${cwd}/icon.svg`;
    const metadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      ProjectFaviconResolver.layer.pipe(
        Layer.provide(layerWorkspacePaths),
        Layer.provide(T3ProjectFileLoader.layer),
        Layer.provide(NodeServices.layer),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
      const projectId = ProjectId.make("project:icon-reselect");
      yield* service.create({
        commandId: CommandId.make("command:icon-reselect:create"),
        projectId,
        title: "Icon reselection",
        workspaceRoot: cwd,
      });
      yield* service.update({
        commandId: CommandId.make("command:icon-reselect:missing"),
        projectId,
        faviconPath: "icon.svg",
      });
      assert.isNull(yield* resolver.resolvePath(cwd, "icon.svg"));
      yield* fileSystem.writeFileString(iconPath, '<svg xmlns="http://www.w3.org/2000/svg"/>');
      assert.isNull(yield* resolver.resolvePath(cwd, "icon.svg"));
      yield* service.update({
        commandId: CommandId.make("command:icon-reselect:restored"),
        projectId,
        faviconPath: "icon.svg",
      });
      assert.equal(yield* resolver.resolvePath(cwd, "icon.svg"), iconPath);
    }).pipe(Effect.provide(layerTestFor(metadata)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("refuses a worktree container as a new project and as a new workspace root", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const fixture = yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-container-" });
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      processRunner.run({
        command: "git",
        args: ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args],
      });
    const source = `${fixture}/source`;
    const container = `${fixture}/container`;
    yield* fileSystem.makeDirectory(source);
    yield* fileSystem.makeDirectory(container);
    yield* git(source, "init", "-b", "develop");
    yield* fileSystem.writeFileString(`${source}/README.md`, "readme\n");
    yield* git(source, "add", "README.md");
    yield* git(source, "commit", "-m", "init");
    yield* git(fixture, "clone", "--bare", source, `${container}/.bare`);
    yield* fileSystem.writeFileString(`${container}/.git`, "gitdir: ./.bare\n");
    yield* git(container, "worktree", "add", "develop", "develop");

    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      // As cloned the container is bare; Initialize Git or a config edit clears core.bare.
      for (const coreBare of ["true", "false"]) {
        yield* git(container, "config", "core.bare", coreBare);
        const rejected = yield* service
          .create({
            commandId: CommandId.make(`command:container:create:${coreBare}`),
            projectId: ProjectId.make(`project:container:${coreBare}`),
            title: "Container",
            workspaceRoot: container,
          })
          .pipe(Effect.flip);
        assert.equal(rejected._tag, "ProjectInvalidError", `core.bare=${coreBare}`);
        assert.include(rejected.message, "Add one of its worktrees");
        assert.isTrue(Option.isNone(yield* service.getByWorkspaceRoot(container)));
      }

      const projectId = ProjectId.make("project:container:worktree");
      const worktree = yield* service.create({
        commandId: CommandId.make("command:container:worktree"),
        projectId,
        title: "Worktree",
        workspaceRoot: `${container}/develop`,
      });
      const moved = yield* service
        .update({
          commandId: CommandId.make("command:container:move"),
          projectId,
          workspaceRoot: container,
        })
        .pipe(Effect.flip);
      assert.equal(moved._tag, "ProjectInvalidError");
      assert.equal(
        Option.getOrThrow(yield* service.getById(projectId)).workspaceRoot,
        worktree.workspaceRoot,
      );

      const secondaryCreateRejected = yield* service
        .create({
          commandId: CommandId.make("command:container:secondary-create"),
          projectId: ProjectId.make("project:container:secondary"),
          title: "Group with container root",
          workspaceRoot: `${container}/develop`,
          workspaceConfig: {
            primaryRootId: WorkspaceRootId.make("primary"),
            roots: [
              {
                id: WorkspaceRootId.make("primary"),
                alias: "primary",
                sourcePath: `${container}/develop`,
                description: "",
                defaultSelected: true,
                accessIntent: "write",
              },
              {
                id: WorkspaceRootId.make("secondary"),
                alias: "secondary",
                sourcePath: container,
                description: "",
                defaultSelected: true,
                accessIntent: "write",
              },
            ],
          },
        })
        .pipe(Effect.flip);
      assert.equal(secondaryCreateRejected._tag, "ProjectInvalidError");

      const secondaryUpdateRejected = yield* service
        .update({
          commandId: CommandId.make("command:container:secondary-update"),
          projectId,
          expectedWorkspaceVersion: 0,
          workspaceConfig: {
            primaryRootId: WorkspaceRootId.make("primary"),
            roots: [
              {
                id: WorkspaceRootId.make("primary"),
                alias: "primary",
                sourcePath: `${container}/develop`,
                description: "",
                defaultSelected: true,
                accessIntent: "write",
              },
              {
                id: WorkspaceRootId.make("secondary"),
                alias: "secondary",
                sourcePath: container,
                description: "",
                defaultSelected: true,
                accessIntent: "write",
              },
            ],
          },
        })
        .pipe(Effect.flip);
      assert.equal(secondaryUpdateRejected._tag, "ProjectInvalidError");
    }).pipe(Effect.provide(layerTest));
  }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect("serializes two projects claiming the same workspace root", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const firstReachedCommit = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        input.projectId === "project:race:first"
          ? Deferred.succeed(firstReachedCommit, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFirst)),
              Effect.andThen(eventSink.commitProjectCommand(input)),
            )
          : eventSink.commitProjectCommand(input),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const claim = (name: string) =>
      service.create({
        commandId: CommandId.make(`command:race:${name}`),
        projectId: ProjectId.make(`project:race:${name}`),
        title: name,
        workspaceRoot: "/work/race",
      });
    const first = yield* claim("first").pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(firstReachedCommit);
    const second = yield* claim("second").pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.yieldNow;
    assert.isUndefined(second.pollUnsafe());
    yield* Deferred.succeed(releaseFirst, undefined);
    assert.equal((yield* Fiber.join(first)).id, "project:race:first");
    assert.equal((yield* Fiber.join(second))._tag, "ProjectConflictError");
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("keeps a folder added while a scan of the project folder waited to commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-folder-sync-" }),
    );
    const eventSink = yield* EventSink.EventSinkV2;
    const updateReachedCommit = yield* Deferred.make<void>();
    const releaseUpdate = yield* Deferred.make<void>();
    const synced = yield* Deferred.make<void>();
    const trackCommandId = CommandId.make("command:folder-sync:track");
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        input.commandId === trackCommandId
          ? Deferred.succeed(updateReachedCommit, undefined).pipe(
              Effect.andThen(Deferred.await(releaseUpdate)),
              Effect.andThen(eventSink.commitProjectCommand(input)),
            )
          : input.commandId.startsWith("project-folders:")
            ? eventSink
                .commitProjectCommand(input)
                .pipe(Effect.ensuring(Deferred.succeed(synced, undefined)))
            : eventSink.commitProjectCommand(input),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const projectId = ProjectId.make("project:folder-sync");
    yield* service.create({
      commandId: CommandId.make("command:folder-sync:create"),
      projectId,
      title: "Folder sync",
      workspaceRoot: root,
    });
    const added = {
      path: yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-elsewhere-" }),
      ),
      name: "Elsewhere",
    };
    const update = yield* service
      .update({ commandId: trackCommandId, projectId, trackedFolders: [added] })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(updateReachedCommit);
    // The scan starts from a row that does not hold the added folder yet.
    yield* fileSystem.makeDirectory(`${root}/api/.git`, { recursive: true });
    yield* TestClock.adjust("31 seconds");
    yield* service.getById(projectId);
    yield* Deferred.succeed(releaseUpdate, undefined);
    yield* Fiber.join(update);
    yield* Deferred.await(synced);
    assert.deepEqual(Option.getOrThrow(yield* service.getById(projectId)).trackedFolders, [
      { path: path.join(root, "api"), name: "api", discovered: true },
      added,
    ]);
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("keeps syncing other projects when one project folder sync hangs", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-sync-isolation-" }),
    );
    const hungRoot = path.join(base, "hung");
    const okRoot = path.join(base, "ok");
    yield* fileSystem.makeDirectory(hungRoot, { recursive: true });
    yield* fileSystem.makeDirectory(okRoot, { recursive: true });

    const hangEnabled = yield* Ref.make(false);
    const hangStarted = yield* Deferred.make<void>();
    const initialScanCounts = yield* Ref.make<Record<string, number>>({});
    const initialScansComplete = yield* Deferred.make<void>();
    const hungGitPath = path.join(hungRoot, ".git");
    const okGitPath = path.join(okRoot, ".git");
    const fsOverride = {
      ...fileSystem,
      readDirectoryEntries: (directory: string) =>
        Effect.gen(function* () {
          if (directory === hungRoot && (yield* Ref.get(hangEnabled))) {
            yield* Deferred.succeed(hangStarted, undefined);
            return yield* Effect.never;
          }
          return yield* fileSystem.readDirectoryEntries(directory);
        }),
      exists: (target: string) =>
        fileSystem.exists(target).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              if (target !== hungGitPath && target !== okGitPath) return;
              const counts = yield* Ref.updateAndGet(initialScanCounts, (current) => ({
                ...current,
                [target]: (current[target] ?? 0) + 1,
              }));
              if ((counts[hungGitPath] ?? 0) >= 2 && (counts[okGitPath] ?? 0) >= 2) {
                yield* Deferred.succeed(initialScansComplete, undefined);
              }
            }),
          ),
        ),
    };

    const eventSink = yield* EventSink.EventSinkV2;
    const synced = yield* Queue.unbounded<ProjectId>();
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        eventSink
          .commitProjectCommand(input)
          .pipe(
            Effect.tap(() =>
              input.commandId.startsWith("project-folders:")
                ? Queue.offer(synced, input.projectId)
                : Effect.void,
            ),
          ),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
      Effect.provideService(FileSystem.FileSystem, fsOverride),
    );
    const hungId = ProjectId.make("project:sync-isolation:hung");
    const okId = ProjectId.make("project:sync-isolation:ok");
    yield* service.create({
      commandId: CommandId.make("command:sync-isolation:create-hung"),
      projectId: hungId,
      title: "Hung",
      workspaceRoot: hungRoot,
    });
    yield* service.create({
      commandId: CommandId.make("command:sync-isolation:create-ok"),
      projectId: okId,
      title: "Ok",
      workspaceRoot: okRoot,
    });
    yield* Deferred.await(initialScansComplete);
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;

    yield* Ref.set(hangEnabled, true);
    yield* TestClock.adjust("31 seconds");
    yield* service.getById(hungId);
    yield* Deferred.await(hangStarted);

    yield* fileSystem.makeDirectory(path.join(okRoot, "api", ".git"), { recursive: true });
    yield* service.getById(okId);
    assert.equal(yield* Queue.take(synced), okId);
    assert.deepEqual(Option.getOrThrow(yield* service.getById(okId)).trackedFolders, [
      { path: path.join(okRoot, "api"), name: "api", discovered: true },
    ]);

    // Let the hung sync hit its timeout instead of pinning the scan permit.
    yield* TestClock.adjust("5 seconds");
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("rejects an update that waited on the lock while its project was deleted", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const deleteReachedCommit = yield* Deferred.make<void>();
    const releaseDelete = yield* Deferred.make<void>();
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        input.commandType === "project.delete"
          ? Deferred.succeed(deleteReachedCommit, undefined).pipe(
              Effect.andThen(Deferred.await(releaseDelete)),
              Effect.andThen(eventSink.commitProjectCommand(input)),
            )
          : eventSink.commitProjectCommand(input),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:update-race");
    yield* service.create({
      commandId: CommandId.make("command:update-race:create"),
      projectId,
      title: "Update race",
      workspaceRoot: "/work/update-race",
    });
    const deletion = yield* service
      .delete({ commandId: CommandId.make("command:update-race:delete"), projectId })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(deleteReachedCommit);
    const updateCommandId = CommandId.make("command:update-race:update");
    const update = yield* service
      .update({ commandId: updateCommandId, projectId, title: "Too late" })
      .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
    yield* Effect.yieldNow;
    yield* Deferred.succeed(releaseDelete, undefined);
    assert.isNotNull((yield* Fiber.join(deletion)).deletedAt);
    assert.instanceOf(yield* Fiber.join(update), ProjectService.ProjectNotFoundError);
    const receipts = yield* sql<{ readonly status: string }>`
      SELECT status FROM orchestration_command_receipts WHERE command_id = ${updateCommandId}
    `;
    assert.deepEqual(receipts, [{ status: "rejected" }]);
    const events = yield* sql<{ readonly event_type: string }>`
      SELECT event_type FROM orchestration_events
      WHERE stream_id = ${projectId} ORDER BY sequence ASC
    `;
    assert.deepEqual(
      events.map((event) => event.event_type),
      ["project.created", "project.deleted"],
    );
    assert.equal(
      Option.getOrThrow(yield* service.getById(projectId, { includeDeleted: true })).title,
      "Update race",
    );
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect(
  "requires settings:write when project.update clears a setupScript or removes a root with a persisted setupScript",
  () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:nested-setup-removal");
      const frontendId = WorkspaceRootId.make("frontend");
      const backendId = WorkspaceRootId.make("backend");
      const setupScript = {
        id: "setup",
        name: "Setup",
        command: "echo harmless",
        icon: "configure" as const,
        runOnWorktreeCreate: true,
      };
      yield* service.create({
        commandId: CommandId.make("command:nested-setup:create"),
        projectId,
        title: "Workspace Group",
        workspaceRoot: "/work/frontend",
        workspaceConfig: {
          primaryRootId: frontendId,
          roots: [
            {
              id: frontendId,
              alias: "frontend",
              sourcePath: "/work/frontend",
              description: "",
              defaultSelected: true,
              accessIntent: "write",
            },
            {
              id: backendId,
              alias: "backend",
              sourcePath: "/work/backend",
              description: "",
              defaultSelected: true,
              accessIntent: "write",
              setupScript,
            },
          ],
        },
      });

      const operateOnly = new Set(["orchestration:operate"]);
      const withSettingsWrite = new Set(["orchestration:operate", "settings:write"]);

      // Removing a root that holds a setupScript without settings:write is rejected.
      const dropRootRejected = yield* service
        .update({
          commandId: CommandId.make("command:nested-setup:drop-root-denied"),
          projectId,
          expectedWorkspaceVersion: 1,
          workspaceConfig: {
            primaryRootId: frontendId,
            roots: [
              {
                id: frontendId,
                alias: "frontend",
                sourcePath: "/work/frontend",
                description: "",
                defaultSelected: true,
                accessIntent: "write",
              },
            ],
          },
        })
        .pipe(
          Effect.provideService(ProjectService.ProjectMutationCallerScopes, operateOnly),
          Effect.flip,
        );
      assert.instanceOf(dropRootRejected, ProjectService.ProjectSetupScriptAuthorizationError);

      // Clearing setupScript on an existing root without settings:write is also rejected.
      const clearScriptRejected = yield* service
        .update({
          commandId: CommandId.make("command:nested-setup:clear-denied"),
          projectId,
          expectedWorkspaceVersion: 1,
          workspaceConfig: {
            primaryRootId: frontendId,
            roots: [
              {
                id: frontendId,
                alias: "frontend",
                sourcePath: "/work/frontend",
                description: "",
                defaultSelected: true,
                accessIntent: "write",
              },
              {
                id: backendId,
                alias: "backend",
                sourcePath: "/work/backend",
                description: "",
                defaultSelected: true,
                accessIntent: "write",
              },
            ],
          },
        })
        .pipe(
          Effect.provideService(ProjectService.ProjectMutationCallerScopes, operateOnly),
          Effect.flip,
        );
      assert.instanceOf(clearScriptRejected, ProjectService.ProjectSetupScriptAuthorizationError);

      // Updating non-script metadata while no roots carry setupScripts succeeds for operate-only callers on script-free groups,
      // and clearing setupScript succeeds once settings:write is granted.
      const cleared = yield* service
        .update({
          commandId: CommandId.make("command:nested-setup:clear-allowed"),
          projectId,
          expectedWorkspaceVersion: 1,
          workspaceConfig: {
            primaryRootId: frontendId,
            roots: [
              {
                id: frontendId,
                alias: "frontend",
                sourcePath: "/work/frontend",
                description: "",
                defaultSelected: true,
                accessIntent: "write",
              },
              {
                id: backendId,
                alias: "backend",
                sourcePath: "/work/backend",
                description: "Updated description",
                defaultSelected: true,
                accessIntent: "write",
              },
            ],
          },
        })
        .pipe(Effect.provideService(ProjectService.ProjectMutationCallerScopes, withSettingsWrite));
      assert.equal(cleared.workspaceConfig?.version, 2);
      assert.isUndefined(cleared.workspaceConfig?.roots[1]?.setupScript);

      // Now that no roots hold setupScripts, operate-only callers can update repository metadata freely.
      const renamed = yield* service
        .update({
          commandId: CommandId.make("command:nested-setup:rename-allowed"),
          projectId,
          expectedWorkspaceVersion: 2,
          workspaceConfig: {
            primaryRootId: frontendId,
            roots: [
              {
                id: frontendId,
                alias: "web",
                sourcePath: "/work/frontend",
                description: "",
                defaultSelected: true,
                accessIntent: "write",
              },
              {
                id: backendId,
                alias: "api",
                sourcePath: "/work/backend",
                description: "Updated description",
                defaultSelected: true,
                accessIntent: "write",
              },
            ],
          },
        })
        .pipe(Effect.provideService(ProjectService.ProjectMutationCallerScopes, operateOnly));
      assert.equal(renamed.workspaceConfig?.version, 3);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("bumps topologyRevision even when interrupted after a durable project commit", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const committed = yield* Deferred.make<void>();
    const releaseCommit = yield* Deferred.make<void>();
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        Effect.gen(function* () {
          const result = yield* eventSink.commitProjectCommand(input);
          yield* Deferred.succeed(committed, undefined);
          yield* Deferred.await(releaseCommit);
          return result;
        }),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const projectId = ProjectId.make("project:interrupt-topology");
    const commandId = CommandId.make("command:interrupt-topology:create");
    assert.equal(yield* service.topologyRevision, 0);

    const creation = yield* service
      .create({
        commandId,
        projectId,
        title: "Interrupted create",
        workspaceRoot: "/work/interrupted-create",
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(committed);
    const interrupting = yield* Fiber.interrupt(creation).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.succeed(releaseCommit, undefined);
    yield* Fiber.join(interrupting);

    const exit = yield* Fiber.await(creation);
    assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    assert.isTrue(Option.isSome(yield* service.getById(projectId)));
    assert.equal(yield* service.topologyRevision, 1);

    // Retrying the same command id replays the receipt without bumping topologyRevision twice.
    yield* service.create({
      commandId,
      projectId,
      title: "Interrupted create",
      workspaceRoot: "/work/interrupted-create",
    });
    assert.equal(yield* service.topologyRevision, 1);
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect(
  "advances topologyRevision only after real commits, never during beforeCommit or on failed writes",
  () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const eventSink = yield* EventSink.EventSinkV2;
      let failSettingsWrite = true;
      let failCommit = false;
      const observedDuringBeforeCommit: Array<number> = [];
      let serviceRef: Context.Service.Shape<typeof ProjectService.ProjectService> | null = null;

      const service = yield* ProjectService.make.pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, {
          ...settings,
          updateSettings: (patch) =>
            Effect.gen(function* () {
              if (serviceRef !== null) {
                observedDuringBeforeCommit.push(yield* serviceRef.topologyRevision);
              }
              if (failSettingsWrite) {
                failSettingsWrite = false;
                return yield* new ServerSettingsError({
                  settingsPath: "/synthetic/settings.json",
                  operation: "write-file",
                  cause: new Error("Temporary settings write failure"),
                });
              }
              return yield* settings.updateSettings(patch);
            }),
        }),
        Effect.provideService(EventSink.EventSinkV2, {
          ...eventSink,
          commitProjectCommand: (input) =>
            failCommit
              ? Effect.suspend(() => {
                  failCommit = false;
                  return new EventSink.EventSinkWriteError({
                    eventCount: 1,
                    commandId: input.commandId,
                    cause: new Error("Simulated commit rollback"),
                  });
                })
              : eventSink.commitProjectCommand(input),
        }),
      );
      serviceRef = service;

      const projectId = ProjectId.make("project:before-commit-topology");
      assert.equal(yield* service.topologyRevision, 0);

      yield* service.create({
        commandId: CommandId.make("command:before-commit-topology:create"),
        projectId,
        title: "Before commit topology",
        workspaceRoot: "/work/before-commit-a",
      });
      assert.equal(yield* service.topologyRevision, 1);

      // Rename without topology changes keeps topologyRevision unchanged.
      yield* service.update({
        commandId: CommandId.make("command:before-commit-topology:rename"),
        projectId,
        title: "Renamed",
      });
      assert.equal(yield* service.topologyRevision, 1);

      const scripts = [
        {
          id: "setup",
          name: "Setup",
          command: "pnpm install",
          icon: "configure" as const,
          runOnWorktreeCreate: true,
        },
      ];
      const moveWithScripts = {
        commandId: CommandId.make("command:before-commit-topology:move"),
        projectId,
        workspaceRoot: "/work/before-commit-b",
        scripts,
      };

      // 1) Failing beforeCommit (settings write failure) must commit nothing and not bump revision.
      const beforeCommitErr = yield* service.update(moveWithScripts).pipe(Effect.flip);
      assert.equal(beforeCommitErr._tag, "ProjectOperationError");
      assert.deepEqual(observedDuringBeforeCommit, [1]);
      assert.equal(yield* service.topologyRevision, 1);
      assert.equal(
        Option.getOrThrow(yield* service.getById(projectId)).workspaceRoot,
        "/work/before-commit-a",
      );

      // 2) A failed/rolled-back commit must also leave topologyRevision unchanged.
      failCommit = true;
      const commitErr = yield* service.update(moveWithScripts).pipe(Effect.flip);
      assert.equal(commitErr._tag, "ProjectOperationError");
      assert.deepEqual(observedDuringBeforeCommit, [1]);
      assert.equal(yield* service.topologyRevision, 1);

      // 3) Retrying the same commandId succeeds: beforeCommit still observes 1, then post-commit bumps to 2.
      const moved = yield* service.update(moveWithScripts);
      assert.equal(moved.workspaceRoot, "/work/before-commit-b");
      assert.deepEqual(resolveProjectScripts(yield* settings.getSettings, moved), scripts);
      assert.deepEqual(observedDuringBeforeCommit, [1, 1]);
      assert.equal(yield* service.topologyRevision, 2);

      // 4) Replaying the already-committed commandId skips beforeCommit and keeps topologyRevision at 2.
      yield* service.update(moveWithScripts);
      assert.deepEqual(observedDuringBeforeCommit, [1, 1]);
      assert.equal(yield* service.topologyRevision, 2);

      // 5) Deleting the project bumps topologyRevision to 3.
      yield* service.delete({
        commandId: CommandId.make("command:before-commit-topology:delete"),
        projectId,
      });
      assert.equal(yield* service.topologyRevision, 3);
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect(
  "peek shell reads return cached repositoryIdentity after TTL expiry without re-enqueuing enrichment",
  () =>
    Effect.gen(function* () {
      const resolveCalls: Array<string> = [];
      const metadata = Layer.merge(
        Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
          resolve: (workspaceRoot) =>
            Effect.sync(() => {
              resolveCalls.push(workspaceRoot);
              return {
                canonicalKey: `example.test${workspaceRoot}`,
                locator: {
                  source: "git-remote" as const,
                  remoteName: "origin",
                  remoteUrl: `https://example.test${workspaceRoot}.git`,
                },
                rootPath: workspaceRoot,
              };
            }),
        }),
        Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
          invalidate: () => Effect.void,
          resolvePath: (workspaceRoot) => Effect.succeed(`${workspaceRoot}/favicon.svg`),
        }),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ProjectService.ProjectService;
        const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
        const completions = yield* EnrichmentCompletions;
        const changes = yield* enrichment.subscribeChanges;
        const projectId = ProjectId.make("shell:peek-1");
        yield* sql`INSERT INTO projection_projects ${sql.insert([
          {
            project_id: projectId,
            title: "Peek Project",
            workspace_root: "/work/peek-1",
            scripts_json: "[]",
            created_at: "2026-10-01T00:00:00.000Z",
            updated_at: "2026-10-01T00:00:00.000Z",
            deleted_at: null,
            auto_pull: 0,
          },
        ])}`;

        const initial = yield* service.listShells();
        assert.isNull(initial[0]?.repositoryIdentity);
        const initialChange = yield* PubSub.take(changes);
        assert.equal(initialChange.workspaceRoot, "/work/peek-1");
        assert.isTrue(initialChange.repositoryIdentityResolved);
        yield* Queue.take(completions);
        assert.deepEqual(resolveCalls, ["/work/peek-1"]);

        yield* TestClock.adjust("2 minutes");

        const peekedList = yield* service.listShells({ enrichment: "peek" });
        assert.equal(peekedList[0]?.repositoryIdentity?.canonicalKey, "example.test/work/peek-1");

        const peekedShell = yield* service.getShell(projectId, undefined, "peek");
        assert.equal(
          Option.getOrThrow(peekedShell).repositoryIdentity?.canonicalKey,
          "example.test/work/peek-1",
        );

        // Single-worker FIFO drains any work enqueued before this sentinel.
        yield* enrichment.request("/work/peek-sentinel", { includeFavicon: false });
        const sentinelChange = yield* PubSub.take(changes);
        assert.equal(sentinelChange.workspaceRoot, "/work/peek-sentinel");
        yield* Queue.take(completions);
        assert.deepEqual(resolveCalls, ["/work/peek-1", "/work/peek-sentinel"]);

        const defaultList = yield* service.listShells();
        assert.equal(defaultList[0]?.repositoryIdentity?.canonicalKey, "example.test/work/peek-1");
        const listRefreshChange = yield* PubSub.take(changes);
        assert.equal(listRefreshChange.workspaceRoot, "/work/peek-1");
        yield* Queue.take(completions);
        assert.deepEqual(resolveCalls, ["/work/peek-1", "/work/peek-sentinel", "/work/peek-1"]);

        yield* TestClock.adjust("2 minutes");

        const defaultShell = yield* service.getShell(projectId);
        assert.equal(
          Option.getOrThrow(defaultShell).repositoryIdentity?.canonicalKey,
          "example.test/work/peek-1",
        );
        const getRefreshChange = yield* PubSub.take(changes);
        assert.equal(getRefreshChange.workspaceRoot, "/work/peek-1");
        yield* Queue.take(completions);
        assert.deepEqual(resolveCalls, [
          "/work/peek-1",
          "/work/peek-sentinel",
          "/work/peek-1",
          "/work/peek-1",
        ]);
      }).pipe(Effect.scoped, Effect.provide(layerTestFor(metadata, false, { concurrency: 1 })));
    }),
);
