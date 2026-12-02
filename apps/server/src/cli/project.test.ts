import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
// @effect-diagnostics nodeBuiltinImport:off - CLI integration uses temporary Node paths.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
  type ProjectId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { cli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);
const runCli = (args: ReadonlyArray<string>) =>
  Command.runWith(cli, { version: "0.0.0" })(args).pipe(Effect.provide(layerCliRuntime));

const makeConfig = (baseDir: string) =>
  Effect.gen(function* () {
    const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
    return {
      logLevel: "Info",
      traceMinLevel: "Info",
      traceTimingEnabled: true,
      traceBatchWindowMs: 200,
      traceMaxBytes: 10 * 1024 * 1024,
      traceMaxFiles: 10,
      otelEnvironment: OtelEnvironment.none,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpLogsUrl: undefined,
      otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
      otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
      otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
      mode: "web",
      port: 0,
      host: "127.0.0.1",
      cwd: process.cwd(),
      baseDir,
      ...derivedPaths,
      staticDir: undefined,
      devUrl: undefined,
      devAllowedOrigins: [],
      noBrowser: true,
      startupPresentation: "browser",
      desktopBootstrapToken: undefined,
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    } satisfies ServerConfig.ServerConfig["Service"];
  });

const withProjectService = <A, E>(
  baseDir: string,
  use: (projects: ProjectService.ProjectService["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const config = yield* makeConfig(baseDir);
    const layer = RuntimeLayer.layerProjectService.pipe(
      Layer.provideMerge(ProjectEnrichmentService.layer),
      Layer.provideMerge(RepositoryIdentityResolver.layer),
      Layer.provideMerge(ProjectFaviconResolver.layer),
      Layer.provideMerge(T3ProjectFileLoader.layer),
      Layer.provideMerge(WorkspacePaths.layer),
      Layer.provideMerge(
        ServerSettings.layer.pipe(
          Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
        ),
      ),
      Layer.provideMerge(SqlitePersistence.layerConfig),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(ServerConfig.layer(config)),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
    );
    return yield* ProjectService.ProjectService.pipe(Effect.flatMap(use), Effect.provide(layer));
  });

const readProjects = (baseDir: string) =>
  withProjectService(baseDir, (projects) => projects.snapshot);

it.live("uses the literal folder when a relative project path starts with a space", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const baseDir = NodePath.join(cwd, "state");
    const intended = NodePath.join(cwd, " notes");
    const tracked = NodePath.join(cwd, " subdir");
    yield* fs.makeDirectory(intended);
    yield* fs.makeDirectory(NodePath.join(cwd, "notes"));
    yield* fs.makeDirectory(tracked);

    const runProject = Effect.fn("test.runProject")(function* (args: ReadonlyArray<string>) {
      const entrypoint = NodePath.join(import.meta.dirname, "../bin.ts");
      const command = ChildProcess.make(
        process.execPath,
        [entrypoint, "project", ...args, "--base-dir", baseDir],
        { cwd },
      );
      assert.equal(Number(yield* spawner.exitCode(command)), 0, args.join(" "));
    });

    yield* runProject(["add", " notes", "--title", "Literal", "--track", " subdir"]);
    yield* runProject(["rename", " notes", "Renamed"]);
    assert.deepEqual(
      (yield* readProjects(baseDir)).projects.map(({ title, workspaceRoot, trackedFolders }) => ({
        title,
        workspaceRoot,
        trackedFolders,
      })),
      [
        {
          title: "Renamed",
          workspaceRoot: intended,
          trackedFolders: [{ path: tracked, name: "subdir" }],
        },
      ],
    );
  }).pipe(Effect.provide(layerCliRuntime)),
);

it.effect.each([
  { basename: "deps ", name: "deps" },
  { basename: "   ", name: "folder" },
])("tracks the exact absolute folder with basename $basename", ({ basename, name }) =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const baseDir = NodePath.join(cwd, "state");
    const workspaceRoot = NodePath.join(cwd, "proj");
    const trackedPath = NodePath.join(cwd, basename);
    yield* fs.makeDirectory(workspaceRoot);
    yield* fs.makeDirectory(NodePath.join(cwd, "deps"));
    yield* fs.makeDirectory(trackedPath);

    yield* runCli(["project", "add", "--base-dir", baseDir, "--track", trackedPath, workspaceRoot]);

    const project = (yield* readProjects(baseDir)).projects[0];
    if (!project) return assert.fail("Expected the project to be stored.");
    assert.deepEqual(project.trackedFolders, [{ path: trackedPath, name }]);
  }).pipe(Effect.provide(layerCliRuntime)),
);

it.effect.each(["", "   "])(
  "refuses a blank project path (%j) instead of adding this folder",
  (path) =>
    Effect.gen(function* () {
      const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-blank-"));
      const error = yield* runCli(["project", "add", path, "--base-dir", baseDir]).pipe(
        Effect.match({
          onFailure: (failure) => failure,
          onSuccess: () => assert.fail("Expected a blank project path to fail."),
        }),
      );
      assert.equal(error.message, "Project path cannot be empty.");
      assert.deepEqual((yield* readProjects(baseDir)).projects, []);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "adds, renames, and removes projects, and tracks folders on add, through the V2 project CLI domain",
  () =>
    Effect.gen(function* () {
      const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-cli-"));
      const workspaceRoot = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "t3-v2-project-workspace-"),
      );

      yield* runCli(["project", "add", workspaceRoot, "--title", "Alpha", "--base-dir", baseDir]);
      const added = (yield* readProjects(baseDir)).projects[0];
      assert.equal(added?.title, "Alpha");
      assert.equal(added?.workspaceRoot, workspaceRoot);

      yield* runCli(["project", "rename", workspaceRoot, "Beta", "--base-dir", baseDir]);
      assert.equal((yield* readProjects(baseDir)).projects[0]?.title, "Beta");

      yield* runCli(["project", "remove", added?.id ?? "", "--base-dir", baseDir]);
      assert.deepEqual((yield* readProjects(baseDir)).projects, []);

      const shared = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-shared-"));
      const liveBaseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-live-"));
      yield* persistServerRuntimeState({
        path: NodePath.join(liveBaseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      let liveRequests = 0;
      const liveFetch: typeof globalThis.fetch = async () => {
        liveRequests++;
        return Response.json({ projects: [], updatedAt: "2026-01-01T00:00:00.000Z" });
      };
      const localError = yield* runCli([
        "project",
        "add",
        workspaceRoot,
        "--track",
        shared,
        "--track",
        "   ",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected a whitespace-only --track to fail."),
        }),
      );
      assert.equal(localError.message, "--track folder path cannot be empty.");
      const liveError = yield* runCli([
        "project",
        "add",
        workspaceRoot,
        "--track",
        "",
        "--base-dir",
        liveBaseDir,
      ]).pipe(
        Effect.provideService(FetchHttpClient.Fetch, liveFetch),
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected blank --track to fail before live-server RPC."),
        }),
      );
      assert.equal(liveError.message, "--track folder path cannot be empty.");
      assert.deepEqual((yield* readProjects(baseDir)).projects, []);
      assert.equal(liveRequests, 0);

      // Repositories inside the folder are found; `--track` adds one from outside it.
      const homeShared = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-home-"));
      NodeFS.mkdirSync(NodePath.join(workspaceRoot, "api", ".git"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(workspaceRoot, "notes"));
      // Names are cut to 128 UTF-16 units, never between the halves of an emoji.
      const named = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-names-"));
      const straddling = NodePath.join(named, `${"a".repeat(127)}🚀`);
      const fitting = NodePath.join(named, `${"b".repeat(126)}🚀`);
      const padded = NodePath.join(named, `${" ".repeat(127)}🚀`);
      for (const folder of [straddling, fitting, padded]) NodeFS.mkdirSync(folder);
      yield* runCli([
        "project",
        "add",
        workspaceRoot,
        "--track",
        `${shared}${NodePath.sep}`,
        "--track",
        `~/${NodePath.basename(homeShared)}`,
        "--track",
        straddling,
        "--track",
        fitting,
        "--track",
        padded,
        "--base-dir",
        baseDir,
      ]).pipe(Effect.provideService(HostProcess.HomeDirectory, NodeOS.tmpdir()));
      assert.deepEqual((yield* readProjects(baseDir)).projects[0]?.trackedFolders, [
        { path: NodePath.join(workspaceRoot, "api"), name: "api", discovered: true },
        { path: shared, name: NodePath.basename(shared) },
        { path: homeShared, name: NodePath.basename(homeShared) },
        { path: straddling, name: "a".repeat(127) },
        { path: fitting, name: `${"b".repeat(126)}🚀` },
        { path: padded, name: "🚀" },
      ]);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

// A server that is alive but slow must never push a CLI write offline: that
// would write the live database from a second process, and deleting the
// runtime state would keep every later run (e.g. the 15-minute import timer)
// offline for the server's whole lifetime.
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const writeRuntimeState = (baseDir: string, pid: number) =>
  Effect.gen(function* () {
    const config = yield* makeConfig(baseDir);
    NodeFS.mkdirSync(NodePath.dirname(config.serverRuntimeStatePath), { recursive: true });
    NodeFS.writeFileSync(
      config.serverRuntimeStatePath,
      `${encodeJson({
        version: 1,
        pid,
        port: 1,
        // Nothing listens on port 1: the probe fails like a hung server would.
        origin: "http://127.0.0.1:1",
        startedAt: "2026-10-01T00:00:00.000Z",
      })}\n`,
    );
    return config.serverRuntimeStatePath;
  });

it.effect("fails live-or-offline CLI writes while the recorded server pid is alive", () =>
  Effect.gen(function* () {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cli-live-pid-"));
    const workspaceRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cli-live-ws-"));
    const statePath = yield* writeRuntimeState(baseDir, process.pid);

    for (const args of [
      ["project", "add", workspaceRoot, "--base-dir", baseDir],
      ["session", "reset", "thread-live-pid", "--yes", "--base-dir", baseDir],
      ["import", "sync", "--projects-dir", workspaceRoot, "--base-dir", baseDir],
    ]) {
      const error = yield* runCli(args).pipe(Effect.flip);
      // `project add` now goes through upstream's running-server client (RunningServerNoReplyError);
      // the fork's import/session commands keep ProjectLiveServerUnresponsiveError. Both refuse.
      assert.match(String(error), /did not (answer|reply)/, args.join(" "));
      // The runtime state survives, so the next run tries the server again.
      assert.isTrue(NodeFS.existsSync(statePath), args.join(" "));
    }
    // Nothing was written offline.
    assert.deepEqual((yield* readProjects(baseDir)).projects, []);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("runs CLI writes offline and clears the runtime state once its pid is dead", () =>
  Effect.gen(function* () {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cli-dead-pid-"));
    const workspaceRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cli-dead-ws-"));
    // Above Linux's pid_max ceiling (2^22): never a live process.
    const statePath = yield* writeRuntimeState(baseDir, 2 ** 30);

    yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]);
    assert.isFalse(NodeFS.existsSync(statePath));
    assert.equal((yield* readProjects(baseDir)).projects[0]?.workspaceRoot, workspaceRoot);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["snapshot", "mutation"] as const)(
  "waits for a busy live server's %s response",
  (slowRequest) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-live-project-cli-" });
      const baseDir = NodePath.join(root, "state");
      const workspaceRoot = NodePath.join(root, "workspace");
      yield* fs.makeDirectory(workspaceRoot);
      yield* persistServerRuntimeState({
        path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const now = "2026-01-01T00:00:00.000Z";
      const requestReceived = Promise.withResolvers<void>();
      const releaseResponse = Promise.withResolvers<void>();
      let snapshotRequests = 0;
      let mutations = 0;
      const fetch: typeof globalThis.fetch = async (_input, init) => {
        const isMutation = init?.method === "POST";
        if (isMutation) mutations++;
        else snapshotRequests++;
        if (slowRequest === "mutation" ? isMutation : !isMutation) {
          requestReceived.resolve();
          await releaseResponse.promise;
        }
        return Response.json(
          isMutation
            ? {
                id: "live-project",
                title: NodePath.basename(workspaceRoot),
                workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: now,
                updatedAt: now,
                deletedAt: null,
              }
            : { projects: [], updatedAt: now },
        );
      };

      const add = yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.forkChild,
      );
      yield* Effect.promise(() => requestReceived.promise);
      yield* TestClock.adjust("2 seconds");
      releaseResponse.resolve();
      yield* Fiber.join(add);

      assert.equal(snapshotRequests, 1);
      assert.equal(mutations, 1);
      assert.deepEqual((yield* readProjects(baseDir)).projects, []);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not send a token to whatever took over a dead server's port", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dead-project-cli-" });
    const baseDir = NodePath.join(root, "state");
    const workspaceRoot = NodePath.join(root, "workspace");
    yield* fs.makeDirectory(workspaceRoot);
    const state = yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 3_773,
    });
    yield* persistServerRuntimeState({
      path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
      // Above Linux's PID ceiling, as in pair.test.ts: no process can hold it.
      state: { ...state, pid: 4_194_305 },
    });
    let requests = 0;
    const fetch: typeof globalThis.fetch = async () => {
      requests++;
      return Response.json({ projects: [], updatedAt: "2026-01-01T00:00:00.000Z" });
    };

    yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );

    assert.equal(requests, 0);
    assert.equal((yield* readProjects(baseDir)).projects[0]?.workspaceRoot, workspaceRoot);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const makeProjectLookupFixture = Effect.fn("ProjectCliTest.makeProjectLookupFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-project-lookup-" });
  const baseDir = NodePath.join(root, "state");
  const workspaceRoot = NodePath.join(root, "workspace");
  yield* fs.makeDirectory(workspaceRoot);
  yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]);
  const project = (yield* readProjects(baseDir)).projects[0];
  assert.isDefined(project);
  return { baseDir, workspaceRoot, project: project! };
});

it.effect.each([
  { label: "keeps its title", args: [], expectedTitle: undefined, named: false },
  {
    label: "applies --title",
    args: ["--title", " Back again "],
    expectedTitle: "Back again",
    named: false,
  },
  { label: "adds the --track folders to the ones it had", args: [], named: true },
])(
  "adding an archived project's folder again unarchives it and $label",
  ({ args, expectedTitle, named }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
      const kept = { path: NodePath.join(baseDir, "..", "cli-kept"), name: "Kept" };
      const added = { path: NodePath.join(baseDir, "..", "cli-named"), name: "cli-named" };
      yield* fs.makeDirectory(kept.path);
      yield* fs.makeDirectory(added.path);
      yield* withProjectService(baseDir, (projects) =>
        projects.update({
          commandId: CommandId.make("project-cli-archive"),
          projectId: project.id,
          archived: true,
          trackedFolders: [kept],
        }),
      );

      yield* runCli([
        "project",
        "add",
        workspaceRoot,
        ...args,
        ...(named ? ["--track", kept.path, "--track", added.path] : []),
        "--base-dir",
        baseDir,
      ]);

      const projects = (yield* readProjects(baseDir)).projects;
      assert.deepEqual(
        projects.map((entry) => ({
          id: entry.id,
          title: entry.title,
          archivedAt: entry.archivedAt,
          trackedFolders: entry.trackedFolders,
        })),
        [
          {
            id: project.id,
            title: expectedTitle ?? project.title,
            archivedAt: null,
            trackedFolders: named ? [kept, added] : [kept],
          },
        ],
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

const makeThreadPersistenceLayer = Effect.fn("ProjectCliTest.makeThreadPersistenceLayer")(
  function* (baseDir: string) {
    const config = yield* makeConfig(baseDir);
    return Layer.mergeAll(
      RuntimeLayer.layerEventSink,
      ProjectionStore.layer,
      EventStore.layer,
    ).pipe(
      Layer.provideMerge(SqlitePersistence.layerConfig),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(ServerConfig.layer(config)),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
    );
  },
);

const seedNativeThreads = Effect.fn("ProjectCliTest.seedNativeThreads")(function* (
  baseDir: string,
  threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly archived: boolean;
  }>,
) {
  const layer = yield* makeThreadPersistenceLayer(baseDir);
  const createdAt = DateTime.makeUnsafe("2026-09-04T12:00:00.000Z");
  const providerInstanceId = ProviderInstanceId.make("codex");
  yield* Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      commandId: CommandId.make("project-cli-seed-threads"),
      events: threads.map(({ id, projectId, archived }) => {
        const payload: OrchestrationV2AppThread = {
          createdBy: "user",
          creationSource: "web",
          id,
          projectId,
          title: id,
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
          forkedFrom: null,
          createdAt,
          updatedAt: createdAt,
          archivedAt: archived ? createdAt : null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        };
        return {
          id: EventId.make(`project-cli-create-${id}`),
          type: "thread.created" as const,
          threadId: id,
          providerInstanceId,
          occurredAt: createdAt,
          payload,
        };
      }),
    });
  }).pipe(Effect.provide(layer));
});

const readNativeThreadState = Effect.fn("ProjectCliTest.readNativeThreadState")(function* (
  baseDir: string,
  threadId: ThreadId,
) {
  const layer = yield* makeThreadPersistenceLayer(baseDir);
  return yield* Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventStore.EventStoreV2;
    return {
      thread: yield* projections.getThread(threadId),
      events: yield* events.read({ threadId }).pipe(Stream.runCollect),
    };
  }).pipe(Effect.provide(layer));
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "project deletion with native V2 threads",
  (it) => {
    it.effect.each([
      { label: "an active thread", archived: false, missing: false },
      {
        label: "an active thread after its workspace disappears",
        archived: false,
        missing: true,
      },
    ])("rejects unforced removal of a project with $label", ({ archived, missing }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
        const threadId = ThreadId.make("project-cli-preserved-thread");
        yield* seedNativeThreads(baseDir, [{ id: threadId, projectId: project.id, archived }]);
        const before = yield* readNativeThreadState(baseDir, threadId);
        if (missing) yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);

        const error = yield* runCli([
          "project",
          "remove",
          missing ? workspaceRoot : project.id,
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.match({
            onFailure: (error) => error,
            onSuccess: () => assert.fail("Removing a nonempty project must require --force."),
          }),
        );

        assert.include(error.message, "not empty");
        assert.deepEqual(
          (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
          [project.id],
        );
        assert.deepEqual(yield* readNativeThreadState(baseDir, threadId), before);
        assert.equal(yield* fs.exists(workspaceRoot), !missing);
      }),
    );

    // Fork (#49): archived threads alone must not block project deletion.
    it.effect.each([
      { label: "an archived thread", missing: false },
      { label: "an archived thread after its workspace disappears", missing: true },
    ])("allows unforced removal of a project with only $label", ({ missing }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
        const threadId = ThreadId.make("project-cli-archived-thread");
        yield* seedNativeThreads(baseDir, [
          { id: threadId, projectId: project.id, archived: true },
        ]);
        if (missing) yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);

        yield* runCli([
          "project",
          "remove",
          missing ? workspaceRoot : project.id,
          "--base-dir",
          baseDir,
        ]);

        assert.deepEqual(
          (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
          [],
        );
      }),
    );

    it.effect.each(["present", "missing"] as const)(
      "force-removes active and archived V2 threads with the workspace %s, preserving unrelated projects",
      (workspace) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
          const otherWorkspace = `${workspaceRoot}-other`;
          yield* fs.makeDirectory(otherWorkspace);
          yield* runCli(["project", "add", otherWorkspace, "--base-dir", baseDir]);
          const otherProject = (yield* readProjects(baseDir)).projects.find(
            (entry) => entry.workspaceRoot === otherWorkspace,
          );
          assert.isDefined(otherProject);
          const activeId = ThreadId.make("project-cli-deleted-active");
          const archivedId = ThreadId.make("project-cli-deleted-archived");
          const unrelatedId = ThreadId.make("project-cli-unrelated-thread");
          yield* seedNativeThreads(baseDir, [
            { id: activeId, projectId: project.id, archived: false },
            { id: archivedId, projectId: project.id, archived: true },
            { id: unrelatedId, projectId: otherProject!.id, archived: false },
          ]);
          const unrelatedBefore = yield* readNativeThreadState(baseDir, unrelatedId);
          if (workspace === "missing") {
            yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);
          }

          yield* runCli([
            "project",
            "remove",
            workspace === "missing" ? workspaceRoot : project.id,
            "--force",
            "--base-dir",
            baseDir,
          ]);

          assert.deepEqual(
            (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
            [otherProject!.id],
          );
          for (const threadId of [activeId, archivedId]) {
            const state = yield* readNativeThreadState(baseDir, threadId);
            assert.isNotNull(state.thread.deletedAt);
            assert.lengthOf(
              state.events.filter((record) => record.event.type === "thread.deleted"),
              1,
            );
          }
          assert.deepEqual(yield* readNativeThreadState(baseDir, unrelatedId), unrelatedBefore);
          assert.equal(yield* fs.exists(workspaceRoot), workspace === "present");
          assert.isTrue(yield* fs.exists(otherWorkspace));
        }),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "project lookup with unavailable workspaces",
  (it) => {
    it.effect.each([
      "id",
      "stored path",
      "relative path",
      "path with a trailing separator",
    ] as const)("removes an empty project by %s after its directory is gone", (identifier) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
        yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);
        const target = {
          id: project.id,
          "stored path": workspaceRoot,
          "relative path": NodePath.relative(process.cwd(), workspaceRoot),
          "path with a trailing separator": `${workspaceRoot}${NodePath.sep}`,
        }[identifier];
        yield* runCli(["project", "remove", target, "--base-dir", baseDir]);
        assert.deepEqual((yield* readProjects(baseDir)).projects, []);
        assert.isFalse(yield* fs.exists(workspaceRoot));
      }),
    );

    it.effect("does not resolve another environment's project ID in an empty database", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
        yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);
        const replacementDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-v2-project-empty-",
        });
        const error = yield* runCli([
          "project",
          "remove",
          project.id,
          "--force",
          "--base-dir",
          replacementDir,
        ]).pipe(Effect.flip);
        assert.include(error.message, "No active project found");
        assert.deepEqual(
          (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
          [project.id],
        );
        assert.deepEqual((yield* readProjects(replacementDir)).projects, []);
      }),
    );

    it.effect("normalizes existing paths without conflating separately registered symlinks", () =>
      Effect.gen(function* () {
        const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
        yield* runCli([
          "project",
          "rename",
          `${workspaceRoot}${NodePath.sep}.`,
          "Normalized",
          "--base-dir",
          baseDir,
        ]);
        assert.equal((yield* readProjects(baseDir)).projects[0]?.title, "Normalized");
        const aliasPath = `${workspaceRoot}-alias`;
        NodeFS.symlinkSync(workspaceRoot, aliasPath, "junction");
        const unknownAlias = yield* runCli([
          "project",
          "remove",
          aliasPath,
          "--base-dir",
          baseDir,
        ]).pipe(Effect.flip);
        assert.include(unknownAlias.message, "No active project found");
        yield* runCli(["project", "add", aliasPath, "--base-dir", baseDir]);
        const added = (yield* readProjects(baseDir)).projects;
        assert.equal(added.length, 2);
        const aliasProject = added.find((entry) => entry.workspaceRoot === aliasPath);
        assert.isDefined(aliasProject);
        assert.notEqual(aliasProject?.id, project.id);
        yield* runCli(["project", "remove", `${aliasPath}${NodePath.sep}.`, "--base-dir", baseDir]);
        assert.deepEqual(
          (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
          [project.id],
        );
        assert.isTrue(NodeFS.existsSync(workspaceRoot));
      }),
    );
  },
);
