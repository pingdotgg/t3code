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
  EnvironmentId,
  EventId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import {
  makeNode,
  makeThread,
  nodeUpdatedEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import type { Project, ProjectTrackedFolder } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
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
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectOverview from "./ProjectOverview.ts";
import { projectMutationOperation } from "./ProjectMutation.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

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
        updateProjectSettingsOverrides: (id, update, patch) =>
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
            return settings.updateProjectSettingsOverrides(id, update, patch);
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

it.effect(
  "links only a live project conversation and persists and clears its coordinator policy",
  () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const projectId = ProjectId.make("project:coordinator");
      const threadId = ThreadId.make("thread:coordinator");
      const coordinator = { threadId, tokenThreshold: 50000, rolloverOnCacheExpiry: true };
      const cmd = (suffix: string) => CommandId.make(`command:coordinator:${suffix}`);
      yield* service.create({
        commandId: cmd("create"),
        projectId,
        title: "Coordinator",
        workspaceRoot: "/w",
      });
      const missing = yield* service
        .update({ projectId, commandId: cmd("invalid"), coordinator })
        .pipe(Effect.flip);
      assert.equal(missing._tag, "ProjectInvalidError");
      const now = yield* DateTime.now;
      const other = ThreadId.make("thread:other");
      yield* store.apply(threadCreatedEvent("event:other", makeThread(other, now)));
      const foreign = yield* service
        .update({
          projectId,
          commandId: cmd("foreign"),
          coordinator: { ...coordinator, threadId: other },
        })
        .pipe(Effect.flip);
      assert.equal(foreign._tag, "ProjectInvalidError");
      const remote = ThreadId.make("thread:linked");
      yield* store.apply(
        threadCreatedEvent(
          "event:linked",
          makeThread(remote, now, {
            projectId,
            delegatedFrom: {
              environmentId: EnvironmentId.make("origin"),
              threadId: other,
              title: "Origin",
            },
          }),
        ),
      );
      const linked = yield* service
        .update({
          projectId,
          commandId: cmd("linked"),
          coordinator: { ...coordinator, threadId: remote },
        })
        .pipe(Effect.flip);
      assert.equal(linked._tag, "ProjectInvalidError");
      const adopted = ThreadId.make("thread:adopted");
      yield* store.apply(
        threadCreatedEvent(
          "event:adopted",
          makeThread(adopted, now, {
            projectId,
            linkOrigin: { sessionId: "peer", label: "Laptop", adopted: true },
          }),
        ),
      );
      const rejected = yield* service
        .update({
          projectId,
          commandId: cmd("adopted"),
          coordinator: { ...coordinator, threadId: adopted },
        })
        .pipe(Effect.flip);
      assert.equal(rejected._tag, "ProjectInvalidError");
      assert.isNull(Option.getOrThrow(yield* service.getShell(projectId)).coordinator);
      yield* store.apply(
        threadCreatedEvent("event:coordinator", makeThread(threadId, now, { projectId })),
      );
      yield* service.update({ projectId, commandId: cmd("link"), coordinator });
      yield* service.update({ projectId, commandId: cmd("rename"), title: "New title" });
      assert.deepEqual(
        Option.getOrThrow(yield* service.getShell(projectId)).coordinator,
        coordinator,
      );
      yield* service.update({ projectId, commandId: cmd("unlink"), coordinator: null });
      assert.isNull(Option.getOrThrow(yield* service.getShell(projectId)).coordinator);
      const sink = yield* EventSink.EventSinkV2;
      const original = makeThread(threadId, now, { projectId });
      for (const [type, changes] of [
        ["thread.archived", { archivedAt: now }],
        ["thread.metadata-updated", { projectId: ProjectId.make("another") }],
        ["thread.deleted", { deletedAt: now }],
      ] as const) {
        yield* service.update({ projectId, commandId: cmd(type), coordinator });
        yield* sink.write({
          events: [
            {
              id: EventId.make(type),
              type,
              threadId,
              occurredAt: now,
              payload: { ...original, ...changes },
            },
          ],
        });
        assert.isNull(Option.getOrThrow(yield* service.getShell(projectId)).coordinator);
        if (type !== "thread.deleted") {
          yield* sink.write({
            events: [
              {
                id: EventId.make("restore-" + type),
                type: type === "thread.archived" ? "thread.unarchived" : "thread.metadata-updated",
                threadId,
                occurredAt: now,
                payload: original,
              },
            ],
          });
          assert.isNull(Option.getOrThrow(yield* service.getShell(projectId)).coordinator);
        }
      }
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect(
  "persists independent overview links, isolates coordinators and rejects stale or foreign changes",
  () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.make;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const projectId = ProjectId.make("project:workers");
      const now = yield* DateTime.now;
      const a = ThreadId.make("manager-A");
      const b = ThreadId.make("manager-B");
      const first = ThreadId.make("first");
      const second = ThreadId.make("second");
      const foreign = ThreadId.make("foreign");
      const cmd = (id: string) => CommandId.make("worker:" + id);
      yield* projects.create({
        projectId,
        commandId: cmd("create"),
        title: "Workers",
        workspaceRoot: "/w",
      });
      for (const id of [a, b, first, second, foreign]) {
        yield* store.apply(
          threadCreatedEvent(
            "created:" + id,
            makeThread(id, now, {
              projectId: id === foreign ? ProjectId.make("other") : projectId,
            }),
          ),
        );
      }
      const setCoordinator = (threadId: ThreadId, id: string) =>
        projects.update({
          commandId: cmd(id),
          projectId,
          coordinator: { threadId, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
        });
      const setWorker = (
        coordinatorId: ThreadId,
        threadId: ThreadId,
        linked: boolean,
        id: string,
      ) =>
        projectMutationOperation(projects, {
          type: "project.update",
          projectId,
          commandId: cmd(id),
          worker: { coordinatorId, threadId, linked },
        });
      const ids = (id: ThreadId, candidates = false) =>
        ProjectOverview.workers(store, projectId, id, { candidates }).pipe(
          Effect.map(({ workers }) => workers.map((row) => row.threadId).sort()),
        );
      yield* setCoordinator(a, "a");
      for (const id of [a, foreign]) {
        assert.equal(
          (yield* setWorker(a, id, true, "bad-" + id).pipe(Effect.flip))._tag,
          "ProjectInvalidError",
        );
      }
      yield* setWorker(a, first, true, "add-first");
      yield* setWorker(a, second, true, "add-second");
      yield* setWorker(a, first, true, "repeat");
      assert.deepEqual(yield* ids(a), [first, second]);
      assert.deepEqual(yield* ids(a, true), [b]);
      const page = yield* ProjectOverview.workers(store, projectId, a, { limit: 1 });
      const next = yield* ProjectOverview.workers(store, projectId, a, {
        limit: 1,
        cursor: page.nextCursor!,
      });
      assert.deepEqual([...page.workers, ...next.workers].map((row) => row.threadId).sort(), [
        first,
        second,
      ]);
      assert.isNull(next.nextCursor);

      const hidden = next.workers[0]!.threadId;
      const requestId = RuntimeRequestId.make("background-approval");
      const node = makeNode(hidden, NodeId.make("approval"), now, {
        kind: "approval_request",
        status: "waiting",
        completedAt: null,
        runtimeRequestId: requestId,
      });
      yield* store.apply(nodeUpdatedEvent("approval-node", node));
      yield* store.apply({
        id: EventId.make("ask"),
        type: "runtime-request.updated",
        threadId: hidden,
        occurredAt: now,
        payload: {
          id: requestId,
          nodeId: node.id,
          kind: "command",
          status: "pending",
          nativeRequestRef: null,
          providerTurnId: null,
          createdAt: now,
          resolvedAt: null,
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("background"),
          },
        },
      });
      const waiting = yield* ProjectOverview.workers(store, projectId, a, { limit: 1 });
      assert.equal(waiting.workers[0]?.threadId, hidden);
      assert.equal(waiting.workers[0]?.state, "waiting");
      const remaining = yield* ProjectOverview.workers(store, projectId, a, {
        limit: 1,
        cursor: waiting.nextCursor!,
      });
      assert.equal(remaining.workers[0]?.threadId, page.workers[0]?.threadId);
      assert.isNull(remaining.nextCursor);
      yield* setCoordinator(b, "b");
      assert.deepEqual(yield* ids(b), []);
      yield* setWorker(b, first, true, "b-first");
      assert.equal(
        (yield* setWorker(a, first, false, "stale").pipe(Effect.flip))._tag,
        "ProjectInvalidError",
      );
      yield* setCoordinator(a, "back");
      assert.deepEqual(yield* ids(a), [first, second]);
      yield* setWorker(a, first, false, "remove");
      assert.deepEqual(yield* ids(a), [second]);
      assert.include(yield* ids(a, true), first);
      assert.isNull((yield* store.findThread(first))?.deletedAt);
      yield* setCoordinator(b, "back-b");
      assert.deepEqual(yield* ids(b), [first]);
    }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("keeps a separately linked remote decision when its local delegator is unlinked", () =>
  Effect.gen(function* () {
    const projects = yield* ProjectService.make;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const projectId = ProjectId.make("project:independent-remote");
    const coordinatorId = ThreadId.make("lead");
    const local = ThreadId.make("local");
    const remote = ThreadId.make("remote");
    const environmentId = EnvironmentId.make("box");
    const now = yield* DateTime.now;
    yield* projects.create({
      commandId: CommandId.make("create"),
      title: "Workers",
      projectId,
      workspaceRoot: "/workers",
    });
    for (const id of [coordinatorId, local]) {
      yield* store.apply(threadCreatedEvent("create:" + id, makeThread(id, now, { projectId })));
    }
    yield* projects.update({
      commandId: CommandId.make("coordinator"),
      projectId,
      coordinator: { threadId: coordinatorId, tokenThreshold: 7000, rolloverOnCacheExpiry: false },
    });
    const setLink = (id: string, threadId: ThreadId, linked: boolean) =>
      projects.update({
        commandId: CommandId.make(id),
        projectId,
        worker: {
          coordinatorId,
          threadId,
          linked,
          environmentId: threadId === remote ? environmentId : undefined,
        },
      });
    const page = (candidates = false) =>
      ProjectOverview.workers(store, projectId, coordinatorId, { candidates }).pipe(
        Effect.map(({ workers }) => workers),
      );
    yield* setLink("add-local", local, true);
    const taskId = NodeId.make("task:remote");
    const action = "Sign in on the box";
    yield* store.apply({
      id: EventId.make("delegate"),
      type: "subagent.updated",
      threadId: local,
      occurredAt: now,
      payload: {
        id: taskId,
        threadId: local,
        parentNodeId: NodeId.make("parent"),
        runId: null,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        remoteChild: { environmentId, threadId: remote, label: "Box" },
        pendingUserAction: action,
        pendingUserActionOwner: { environmentId, threadId: remote },
        prompt: "review",
        title: "Review",
        model: null,
        status: "waiting",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });
    assert.lengthOf(yield* page(), 2);
    yield* setLink("remove-remote", remote, false);
    assert.equal((yield* page(true))[0]?.threadId, remote);
    yield* setLink("restore-remote", remote, true);
    assert.lengthOf(yield* page(), 2);
    yield* setLink("remove-local", local, false);
    const remaining = yield* page();
    assert.lengthOf(remaining, 1);
    assert.deepInclude(remaining[0], {
      threadId: remote,
      environmentId,
      taskId,
      state: "waiting",
      summary: action,
      pendingUserActionOwner: { environmentId, threadId: remote },
    });
    assert.deepEqual(
      (yield* page(true)).map((worker) => worker.threadId),
      [local],
    );
    yield* setLink("hide-independent", remote, false);
    assert.isEmpty(yield* page());
    assert.sameMembers(
      (yield* page(true)).map((worker) => worker.threadId),
      [local, remote],
    );
    yield* setLink("restore-independent", remote, true);
    assert.equal((yield* page())[0]?.summary, action);
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("preserves a concurrent MCP override when saving project settings", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const projectId = ProjectId.make("project:mcp-race");
    const addMcp = settings.updateProjectMcpServer(projectId, "docs", { enabled: false });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, {
        ...settings,
        getSettings: settings.getSettings.pipe(Effect.tap(() => addMcp)),
        updateProjectSettingsOverrides: (id, update, patch) =>
          addMcp.pipe(Effect.andThen(settings.updateProjectSettingsOverrides(id, update, patch))),
      }),
    );
    const cmd = (suffix: string) => CommandId.make(`command:mcp-race:${suffix}`);
    yield* service.create({ commandId: cmd("c"), projectId, title: "MCP", workspaceRoot: "/w" });
    yield* service.update({ commandId: cmd("u"), projectId, autoPull: true });
    assert.deepEqual((yield* settings.getSettings).projectSettingsOverrides[projectId], {
      defaultAutoPull: true,
      mcpServers: { docs: { enabled: false } },
    });
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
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
          updateProjectSettingsOverrides: (id, update, patch) =>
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
              return yield* settings.updateProjectSettingsOverrides(id, update, patch);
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
