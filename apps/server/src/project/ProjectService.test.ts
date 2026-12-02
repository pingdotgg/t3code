import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Tracer from "effect/Tracer";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  type Project,
  ProjectId,
  type ProjectTrackedFolder,
  ProviderInstanceId,
  type ManagedPolicyDocument,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import {
  orchestrationCommandDuration,
  orchestrationCommandsTotal,
} from "../observability/Metrics.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerMetadata = Layer.merge(
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: (workspaceRoot) =>
      Effect.succeed({
        canonicalKey: `github.com/t3tools/${workspaceRoot.split("/").at(-1)}`,
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: `git@github.com:t3tools/${workspaceRoot.split("/").at(-1)}.git`,
        },
        rootPath: workspaceRoot,
      }),
  }),
  Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
    invalidate: () => Effect.void,
    resolvePath: (workspaceRoot) => Effect.succeed(`${workspaceRoot}/favicon.svg`),
  }),
);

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
) =>
  RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(layerWorkspacePaths),
    Layer.provideMerge(projectMetadataLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "project-service-test-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(layerEnrichmentCompletions),
  );

const layerTest = layerTestFor(layerMetadata);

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
      const first = yield* service.listPage({ cursor: 0, limit: 2 });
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

const layerProjectServiceDependencies = Layer.mergeAll(
  RuntimeLayer.layerEventSink,
  RuntimeLayer.layerCommandReceiptStoreProvided,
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
  it.effect("creates, updates, resolves, snapshots, and soft-deletes projects", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:service-test");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex_custom"),
        model: "gpt-5.1-codex",
      } as const;
      yield* TestClock.setTime(Date.parse("2026-06-20T10:00:00.000Z"));

      const created = yield* service.create({
        commandId: CommandId.make("command:project:create"),
        projectId,
        title: "Project",
        workspaceRoot: "/work/project/",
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

      const updated = yield* service.update({
        commandId: CommandId.make("command:project:update"),
        projectId,
        title: "Renamed",
        autoPull: true,
        projectIcon: { kind: "emoji", emoji: "🦊" },
        faviconPath: "/work/project/custom.svg",
        defaultThreadEnvMode: "worktree",
      });
      assert.equal(updated.title, "Renamed");
      assert.equal(updated.createdAt, created.createdAt);
      assert.isTrue(updated.autoPull);
      assert.deepEqual(updated.projectIcon, { kind: "emoji", emoji: "🦊" });
      assert.equal(updated.faviconPath, "/work/project/custom.svg");
      assert.equal(updated.defaultThreadEnvMode, "worktree");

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

  it.effect.skipIf(!symlinksSupported)(
    "checks tracked folder containment and duplicates across symlinks",
    () =>
      Effect.gen(function* () {
        const service = yield* ProjectService.ProjectService;
        const projectId = ProjectId.make("project:tracked-folders-symlink");
        const fileSystem = yield* FileSystem.FileSystem;
        const work = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-tracked-symlink-" }),
        );
        yield* fileSystem.makeDirectory(`${work}/parent/child`, { recursive: true });
        yield* fileSystem.makeDirectory(`${work}/api`);
        yield* fileSystem.symlink(`${work}/parent/child`, `${work}/project-link`);
        yield* fileSystem.symlink(`${work}/api`, `${work}/api-link`);
        const folder = (folderPath: string) => ({ path: folderPath, name: "Folder" });
        const expectInvalid = (error: ProjectService.ProjectServiceError, detail: string) => {
          assert.equal(error._tag, "ProjectInvalidError");
          assert.include(error.message, detail);
        };
        const create = (key: string, trackedFolders: ReadonlyArray<ProjectTrackedFolder>) =>
          service.create({
            commandId: CommandId.make(`command:tracked-symlink:create:${key}`),
            projectId,
            title: "Symlinked",
            workspaceRoot: `${work}/project-link`,
            trackedFolders,
          });

        for (const [key, trackedFolders, detail] of [
          ["own-folder", [folder(`${work}/parent/child`)], "always part of it"],
          ["parent", [folder(`${work}/parent`)], "contains the project's own folder"],
          ["duplicate", [folder(`${work}/api`), folder(`${work}/api-link`)], "listed twice"],
        ] as const) {
          expectInvalid(yield* create(key, trackedFolders).pipe(Effect.flip), detail);
        }

        yield* create("valid", [folder(`${work}/api-link`)]);
        expectInvalid(
          yield* service
            .update({
              commandId: CommandId.make("command:tracked-symlink:update"),
              projectId,
              trackFolders: [folder(`${work}/api`)],
            })
            .pipe(Effect.flip),
          "listed twice",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("records the outcome and duration of a committed project command", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const successes = Metric.value(
        Metric.withAttributes(orchestrationCommandsTotal, {
          commandType: "project.create",
          outcome: "success",
        }),
      );
      const durations = Metric.value(
        Metric.withAttributes(orchestrationCommandDuration, { commandType: "project.create" }),
      );
      const successesBefore = (yield* successes).count;
      const durationsBefore = (yield* durations).count;

      yield* service.create({
        commandId: CommandId.make("command:metrics:create"),
        projectId: ProjectId.make("project:metrics"),
        title: "Metrics",
        workspaceRoot: "/work/metrics",
      });

      assert.strictEqual((yield* successes).count - successesBefore, 1);
      assert.strictEqual((yield* durations).count - durationsBefore, 1);
    }),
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

  it.effect("refuses a WSL share path on Windows and allows it elsewhere", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const onWindows = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provideService(HostProcess.Platform, "win32"));
      const projectId = ProjectId.make("project:wsl-share");
      const refused = yield* onWindows(
        service.create({
          commandId: CommandId.make("command:wsl-share"),
          projectId,
          title: "WSL",
          workspaceRoot: "\\\\wsl$\\Ubuntu\\home\\ubuntu\\repo",
        }),
      ).pipe(Effect.flip);
      assert.equal(refused._tag, "ProjectInvalidError");
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));

      const mover = ProjectId.make("project:wsl-share:mover");
      yield* onWindows(
        service.create({
          commandId: CommandId.make("command:wsl-share:mover"),
          projectId: mover,
          title: "Mover",
          workspaceRoot: "C:\\work\\wsl-share-mover",
        }),
      );
      const move = yield* onWindows(
        service.update({
          commandId: CommandId.make("command:wsl-share:move"),
          projectId: mover,
          workspaceRoot: "\\\\wsl.localhost\\Ubuntu\\home\\ubuntu\\repo",
        }),
      ).pipe(Effect.flip);
      assert.equal(move._tag, "ProjectInvalidError");

      const linux = yield* service
        .create({
          commandId: CommandId.make("command:wsl-share:linux"),
          projectId: ProjectId.make("project:wsl-share:linux"),
          title: "Linux",
          workspaceRoot: "\\\\wsl.localhost\\Ubuntu\\home\\ubuntu\\repo",
        })
        .pipe(Effect.provideService(HostProcess.Platform, "linux"));
      assert.equal(linux.title, "Linux");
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

it.effect("only starts one background folder scan per root while discovery is blocked", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const blocked = ProjectId.make("project:blocked");
    const healthy = ProjectId.make("project:healthy");
    const root = yield* fs.makeTempDirectoryScoped();
    const rows = Arr.map([blocked, healthy] as const, (id) => ({
      project_id: id,
      title: id,
      workspace_root: path.join(root, id === blocked ? "blocked" : "healthy"),
      scripts_json: "[]",
      created_at: "2026-10-01T00:00:00.000Z",
      updated_at: "2026-10-01T00:00:00.000Z",
    }));
    yield* sql`INSERT INTO projection_projects ${sql.insert(rows)}`;
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const healthyScan = yield* Deferred.make<void>();
    const restarted = yield* Deferred.make<void>();
    let starts = 0;
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readFileString: Effect.fnUntraced(function* (file) {
          if (file === path.join(root, "blocked", "t3.json")) {
            starts++;
            if (starts > 1) {
              yield* Deferred.succeed(restarted, undefined);
            } else {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
          } else if (file === path.join(root, "healthy", "t3.json")) {
            yield* Deferred.succeed(healthyScan, undefined);
          }
          return '{"ignoreRepositories":["."]}';
        }),
      }),
    );
    yield* service.getById(blocked);
    yield* Deferred.await(entered);
    yield* TestClock.adjust("31 seconds");
    yield* service.getById(blocked);
    yield* service.getById(healthy);
    yield* Deferred.await(healthyScan);
    assert.equal(starts, 1);
    yield* Deferred.succeed(release, undefined);
    yield* TestClock.adjust("31 seconds");
    yield* service.getById(blocked);
    yield* Deferred.await(restarted);
    assert.equal(starts, 2);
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

const layerProjectServiceUnderPolicy = (
  policy: ManagedPolicyDocument | undefined,
  options: {
    readonly workspacePaths?: Layer.Layer<WorkspacePaths.WorkspacePaths>;
    // A base directory and database kept across layers stand for a server restart.
    readonly baseDir?: string;
  } = {},
) =>
  RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(options.workspacePaths ?? layerWorkspacePaths),
    Layer.provideMerge(layerMetadata),
    Layer.provideMerge(
      ServerSettings.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ManagedPolicy.layerTest(policy)),
      ),
    ),
    Layer.provideMerge(
      options.baseDir === undefined ? SqlitePersistence.layerMemory : SqlitePersistence.layerConfig,
    ),
    Layer.provideMerge(
      options.baseDir === undefined
        ? ServerConfig.layerTest(process.cwd(), { prefix: "project-service-policy-" })
        : ServerConfig.layerTest(process.cwd(), options.baseDir),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(layerEnrichmentCompletions),
  );

const lockedModelPolicy: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Example Corp",
  settings: {
    defaultModelSelection: { value: { instanceId: "codex", model: "gpt-managed" }, locked: true },
    defaultProjectScripts: { value: [], locked: true },
  },
};

it.effect("a project update a policy refuses changes nothing and says why", () =>
  Effect.gen(function* () {
    const service = yield* ProjectService.ProjectService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const projectId = ProjectId.make("project:policy-refused");
    yield* settings.start;
    yield* service.create({
      commandId: CommandId.make("command:policy-refused:create"),
      projectId,
      title: "Before",
      workspaceRoot: "/work/policy-refused",
    });
    const refused = yield* Effect.flip(
      service.update({
        commandId: CommandId.make("command:policy-refused:update"),
        projectId,
        title: "After",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-5-5",
        },
      }),
    );
    assert.strictEqual(Option.getOrThrow(yield* service.getById(projectId)).title, "Before");
    assert.isUndefined((yield* settings.getSettings).projectSettingsOverrides[projectId]);
    // The check reads the settings already loaded, so a refusal saves nothing either.
    const config = yield* ServerConfig.ServerConfig;
    assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(config.settingsPath));
    assert.strictEqual(refused._tag, "ProjectSettingsManagedError");
    assert.include(refused.message, "defaultModelSelection is managed by Example Corp");

    // Changes that leave Settings alone still go through.
    yield* service.update({
      commandId: CommandId.make("command:policy-refused:rename"),
      projectId,
      title: "After",
    });
    assert.strictEqual(Option.getOrThrow(yield* service.getById(projectId)).title, "After");
  }).pipe(Effect.provide(layerProjectServiceUnderPolicy(lockedModelPolicy))),
);

it.effect("a project create whose actions a policy refuses creates nothing", () => {
  const preparedRoots: Array<string> = [];
  return Effect.gen(function* () {
    const service = yield* ProjectService.ProjectService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const projectId = ProjectId.make("project:policy-create");
    yield* settings.start;
    const refused = yield* Effect.flip(
      service.create({
        commandId: CommandId.make("command:policy-create:create"),
        projectId,
        title: "Refused",
        workspaceRoot: "/work/policy-create",
        createWorkspaceRootIfMissing: true,
        scripts: [
          { id: "test", name: "Test", command: "true", icon: "test", runOnWorktreeCreate: false },
        ],
      }),
    );
    assert.isTrue(Option.isNone(yield* service.getById(projectId)));
    // Refused before the folder is prepared, which can create it.
    assert.deepEqual(preparedRoots, []);
    assert.strictEqual(refused._tag, "ProjectSettingsManagedError");
  }).pipe(
    Effect.provide(
      layerProjectServiceUnderPolicy(lockedModelPolicy, {
        workspacePaths: Layer.succeed(WorkspacePaths.WorkspacePaths, {
          normalizeWorkspaceRoot: (workspaceRoot) =>
            Effect.sync(() => {
              preparedRoots.push(workspaceRoot);
              return workspaceRoot;
            }),
          resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
            Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
        }),
      }),
    ),
  );
});

it.effect("a project update accepted before a policy lock still replays after it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "project-service-replay-" });
    const projectId = ProjectId.make("project:policy-replay");
    const accepted = {
      commandId: CommandId.make("command:policy-replay:update"),
      projectId,
      title: "After",
      defaultModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-5-5",
      },
    };
    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      yield* (yield* ServerSettings.ServerSettingsService).start;
      yield* service.create({
        commandId: CommandId.make("command:policy-replay:create"),
        projectId,
        title: "Before",
        workspaceRoot: "/work/policy-replay",
      });
      yield* service.update(accepted);
    }).pipe(Effect.provide(layerProjectServiceUnderPolicy(undefined, { baseDir })));

    // After a restart under the policy, the retry returns its first outcome; a new command is refused.
    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      yield* (yield* ServerSettings.ServerSettingsService).start;
      assert.strictEqual((yield* service.update(accepted)).title, "After");
      const refused = yield* Effect.flip(
        service.update({ ...accepted, commandId: CommandId.make("command:policy-replay:new") }),
      );
      assert.strictEqual(refused._tag, "ProjectSettingsManagedError");
    }).pipe(Effect.provide(layerProjectServiceUnderPolicy(lockedModelPolicy, { baseDir })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a project update stops when it can't tell whether it is a replay", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:receipt-read");
    const created = yield* ProjectService.make;
    yield* created.create({
      commandId: CommandId.make("command:receipt-read:create"),
      projectId,
      title: "Before",
      workspaceRoot: "/work/receipt-read",
    });
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(CommandReceiptStore.CommandReceiptStoreV2, {
        ...receipts,
        getProjectByCommandId: (commandId) =>
          Effect.fail(new CommandReceiptStore.CommandReceiptStoreReadError({ commandId })),
      }),
    );
    const failure = yield* Effect.flip(
      service.update({
        commandId: CommandId.make("command:receipt-read:update"),
        projectId,
        title: "After",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-5-5",
        },
      }),
    );
    assert.strictEqual(failure._tag, "ProjectOperationError");
    assert.strictEqual(Option.getOrThrow(yield* service.getById(projectId)).title, "Before");
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);
