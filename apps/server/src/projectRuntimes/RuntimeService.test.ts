import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  PROJECT_RUNTIME_PRESETS,
  ProjectId,
  RuntimeCommandError,
  RuntimeMissingError,
  RuntimeStartNotApprovedError,
  RuntimeUnavailableError,
  type ProjectRuntimeConfig,
  type ProjectRuntimeId,
  type ServerSettings,
  type ServerSettingsError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { layer as processRunnerLayer } from "../processRunner.ts";
import * as T3ProjectFileLoaderModule from "../project/T3ProjectFileLoader.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  ProjectRuntimeResolver,
  layer as resolverLayer,
  type ProjectRuntimeResolution,
} from "./ProjectRuntimeResolver.ts";
import { RuntimeService, layer as runtimeServiceLayer } from "./RuntimeService.ts";
import * as RuntimeStartApprovals from "./RuntimeStartApprovals.ts";
import * as RuntimeStartApprovalWrites from "./RuntimeStartApprovalWrites.ts";

const projectId = ProjectId.make("project-a");
const runtimeId = "test-runtime" as ProjectRuntimeId;

const sh = (script: string) => ["sh", "-c", script, "t3-test"] as [string, ...string[]];

const defaultStatus = (dir: string) =>
  `echo x >> ${dir}/statuses; if [ -f ${dir}/up ]; then echo running; else echo stopped; fi`;
const defaultStart = (dir: string) => `echo x >> ${dir}/starts; touch ${dir}/up`;
const defaultStop = (dir: string) => `echo x >> ${dir}/stops; rm -f ${dir}/up`;
const countingExecArgs = (dir: string, runtimeHome?: string) =>
  sh(
    `echo x >> ${dir}/checks; ${runtimeHome === undefined ? "" : `HOME=${runtimeHome} `}exec "$@"`,
  ) as ReadonlyArray<string> as [string, ...string[]];

const { CLAUDE_CONFIG_DIR: _claudeConfigDir, ...hostEnvironment } = process.env;

const scenario = <A, E>(
  options: {
    readonly running?: boolean;
    readonly commands?: (dir: string) => { status?: string; start?: string; stop?: string };
    readonly exec?: Partial<ProjectRuntimeConfig["exec"]>;
    readonly resolution?: (runtime: ProjectRuntimeConfig) => ProjectRuntimeResolution;
    /** The runtime user's home, under the scenario folder. */
    readonly runtimeHome?: string;
    /** Set to start from no approvals, kept in memory or in this database file. */
    readonly approvals?: { readonly dbPath?: string };
    readonly settings?: (
      runtime: ProjectRuntimeConfig,
    ) => Layer.Layer<ServerSettingsService, ServerSettingsError>;
  },
  body: (context: {
    readonly dir: string;
    readonly service: RuntimeService["Service"];
    readonly count: (file: string) => Effect.Effect<number>;
    readonly replaceRuntime: Effect.Effect<void>;
  }) => Effect.Effect<
    A,
    E,
    | RuntimeService
    | RuntimeStartApprovalWrites.RuntimeStartApprovalWrites
    | ServerSettingsService
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-service-" }),
    );
    const projectRoot = path.join(dir, "app");
    yield* fs.makeDirectory(projectRoot);
    if (options.running) yield* fs.writeFileString(path.join(dir, "up"), "");
    const commands = options.commands?.(dir) ?? {};
    const runtime: ProjectRuntimeConfig = {
      displayName: "Test runtime",
      status: { args: sh(commands.status ?? defaultStatus(dir)), runningPattern: "running" },
      start: { args: sh(commands.start ?? defaultStart(dir)) },
      stop: { args: sh(commands.stop ?? defaultStop(dir)) },
      exec: {
        args: countingExecArgs(
          dir,
          options.runtimeHome === undefined ? undefined : path.join(dir, options.runtimeHome),
        ),
        cwd: "args",
        ...options.exec,
      },
    };
    const current = {
      resolution: options.resolution?.(runtime) ?? {
        kind: "runtime" as const,
        source: "chosen" as const,
        runtimeId,
        runtime,
      },
    };
    const replaceRuntime = Effect.sync(() => {
      if (current.resolution.kind === "runtime") {
        current.resolution = { ...current.resolution, runtime: { ...current.resolution.runtime } };
      }
    });
    const count = (file: string) =>
      fs.readFileString(path.join(dir, file)).pipe(
        Effect.map((text) => text.split("\n").filter((line) => line !== "").length),
        Effect.orElseSucceed(() => 0),
      );
    const row = { projectId, title: "app", workspaceRoot: projectRoot };
    const approvalReads =
      options.approvals === undefined
        ? Layer.succeed(
            RuntimeStartApprovals.RuntimeStartApprovals,
            RuntimeStartApprovals.RuntimeStartApprovals.of({
              isApproved: () => Effect.succeed(true),
            }),
          )
        : RuntimeStartApprovals.layer.pipe(
            Layer.provideMerge(
              options.approvals.dbPath === undefined
                ? SqlitePersistence.layerMemory
                : SqlitePersistence.layerFromPath(options.approvals.dbPath),
            ),
          );
    const approvalWrites =
      options.approvals === undefined
        ? Layer.mock(RuntimeStartApprovalWrites.RuntimeStartApprovalWrites)({})
        : RuntimeStartApprovalWrites.layer;
    const layer = approvalWrites.pipe(
      Layer.provideMerge(runtimeServiceLayer),
      Layer.provideMerge(
        Layer.mergeAll(
          approvalReads,
          Layer.succeed(
            ProjectRuntimeResolver,
            ProjectRuntimeResolver.of({
              resolve: () => Effect.sync(() => current.resolution),
              detect: () => Effect.succeed(null),
            }),
          ),
          Layer.mock(ProjectStoreV2)({
            get: () => Effect.succeedSome(row as never),
            list: () => Effect.succeed([row as never]),
          }),
          options.settings?.(runtime) ??
            ServerSettingsService.layerTest({ runtimes: { [runtimeId]: runtime } }),
          ServerConfig.layerTest(dir, { prefix: "t3-runtime-service-config-" }),
          processRunnerLayer,
          Layer.succeed(HostProcess.HomeDirectory, path.join(dir, "host-home")),
          Layer.succeed(HostProcess.Environment, hostEnvironment),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const service = yield* RuntimeService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(serverConfig.attachmentsDir, { recursive: true });
      return yield* body({ dir, service, count, replaceRuntime });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.live("ensureReady reports starting before start runs, then checks paths", () =>
  scenario({}, ({ service, count }) =>
    Effect.gen(function* () {
      const events: Array<{ readonly tag: string; readonly startsSoFar: number }> = [];
      const ready = yield* service.ensureReady({
        projectId,
        onProgress: (event) =>
          count("starts").pipe(
            Effect.tap((startsSoFar) =>
              Effect.sync(() => events.push({ tag: event._tag, startsSoFar })),
            ),
            Effect.asVoid,
          ),
      });
      assert.deepEqual(events, [
        { tag: "starting", startsSoFar: 0 },
        { tag: "checkingPaths", startsSoFar: 1 },
      ]);
      assert.deepEqual(ready?.pathCheck.problems, []);
      assert.equal(ready?.runtimeId, runtimeId);
    }),
  ),
);

it.live("two concurrent ensureReady calls start the runtime once", () =>
  scenario({}, ({ service, count }) =>
    Effect.gen(function* () {
      yield* Effect.all([service.ensureReady({ projectId }), service.ensureReady({ projectId })], {
        concurrency: "unbounded",
      });
      assert.equal(yield* count("starts"), 1);
    }),
  ),
);

it.live("a start that leaves the runtime stopped sets error and fails", () =>
  scenario({ commands: (dir) => ({ start: `echo x >> ${dir}/starts` }) }, ({ service, count }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(service.ensureReady({ projectId }));
      assert.instanceOf(error, RuntimeCommandError);
      if (error._tag === "RuntimeCommandError") assert.equal(error.step, "start");
      assert.equal(yield* count("starts"), 1);
      const held = yield* service.getProjectRuntime(projectId);
      assert.equal(held?.state?.state, "error");
    }),
  ),
);

it.live("a start that exits 125 surfaces its stderr and is not retried", () =>
  scenario(
    {
      commands: (dir) => ({
        start: `echo x >> ${dir}/starts; echo 'approval needed in 1Password' >&2; exit 125`,
      }),
    },
    ({ service, count }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(service.ensureReady({ projectId }));
        assert.instanceOf(error, RuntimeCommandError);
        if (error._tag === "RuntimeCommandError") {
          assert.equal(error.step, "start");
          assert.equal(error.exitCode, 125);
          assert.include(error.message, "approval needed in 1Password");
        }
        assert.equal(yield* count("starts"), 1);
        const held = yield* service.getProjectRuntime(projectId);
        assert.equal(held?.state?.state, "error");
        assert.include(held?.state?.message ?? "", "approval needed in 1Password");

        yield* Effect.flip(service.ensureReady({ projectId }));
        assert.equal(yield* count("starts"), 2);
        assert.equal(yield* count("statuses"), 2);
      }),
  ),
);

it.live("a failed start falls back to stdout when stderr is empty", () =>
  scenario({ commands: () => ({ start: "echo 'log in first'; exit 1" }) }, ({ service }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(service.ensureReady({ projectId }));
      assert.instanceOf(error, RuntimeCommandError);
      assert.include(error.message, "log in first");
    }),
  ),
);

it.live("a failing status sets error and does not try to start", () =>
  scenario(
    { commands: (dir) => ({ status: `echo 'no daemon' >&2; exit 3`, start: defaultStart(dir) }) },
    ({ service, count }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(service.ensureReady({ projectId }));
        assert.instanceOf(error, RuntimeCommandError);
        if (error._tag === "RuntimeCommandError") assert.equal(error.step, "status");
        assert.equal(yield* count("starts"), 0);
      }),
  ),
);

it.live("a missing runtime fails without running a command", () =>
  scenario({ resolution: () => ({ kind: "missing", runtimeId: "gone" }) }, ({ service, count }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(service.ensureReady({ projectId }));
      assert.instanceOf(error, RuntimeMissingError);
      assert.equal(yield* count("statuses"), 0);
      assert.equal(yield* count("starts"), 0);
    }),
  ),
);

it.live("a host project returns null and runs no command", () =>
  scenario({ resolution: () => ({ kind: "host", source: "auto" }) }, ({ service, count }) =>
    Effect.gen(function* () {
      assert.isNull(yield* service.ensureReady({ projectId }));
      assert.equal(yield* count("statuses"), 0);
    }),
  ),
);

it.live("reportExecExit fails only for the runtime failure code", () =>
  scenario(
    {
      exec: { failureExitCode: 125 },
      commands: () => ({ status: "exit 3" }),
    },
    ({ service }) =>
      Effect.gen(function* () {
        yield* service.reportExecExit({ projectId, code: 1, stderr: "" });
        yield* service.reportExecExit({ projectId, code: null, stderr: "" });

        const error = yield* Effect.flip(
          service.reportExecExit({ projectId, code: 125, stderr: "container is gone" }),
        );
        assert.instanceOf(error, RuntimeUnavailableError);
        assert.include(error.message, "container is gone");
        const held = yield* service.getProjectRuntime(projectId);
        assert.equal(held?.state?.state, "error");
      }),
  ),
);

it.live("streamStates emits only when the state changes", () =>
  scenario({}, ({ service, dir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const firstState = yield* Deferred.make<void>();
      const collector = yield* service.streamStates.pipe(
        Stream.filter((states) => states.length > 0),
        Stream.tap(() => Deferred.succeed(firstState, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      // Subscribing starts a refresh of its own; wait for it so the refreshes below never skip a held lock.
      yield* Deferred.await(firstState);
      yield* service.refresh;
      yield* service.refresh;
      yield* fs.writeFileString(path.join(dir, "up"), "");
      yield* service.refresh;
      const emissions = yield* Fiber.join(collector);
      assert.deepEqual(
        emissions.map((states) => states.map((entry) => entry.state)),
        [["stopped"], ["running"]],
      );
    }),
  ),
);

it.live("ensureReady never starts a stopped runtime no person has started for the project", () =>
  scenario({ approvals: {} }, ({ service, count }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(service.ensureReady({ projectId }));
      assert.instanceOf(error, RuntimeStartNotApprovedError);
      if (error._tag === "RuntimeStartNotApprovedError") {
        assert.equal(error.code, "t3_runtime_start_not_approved");
      }
      assert.equal(yield* count("starts"), 0);
    }),
  ),
);

it.live("once a person starts a runtime, ensureReady starts it again on its own", () =>
  scenario({ approvals: {} }, ({ service, count }) =>
    Effect.gen(function* () {
      const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
      yield* writes.start(projectId);
      yield* service.stop(projectId);
      assert.equal((yield* service.ensureReady({ projectId }))?.runtimeId, runtimeId);
      assert.equal(yield* count("starts"), 2);
    }),
  ),
);

it.live("a start that does not come from a person, like the MCP tool's, approves nothing", () =>
  scenario({ approvals: {} }, ({ service, count }) =>
    Effect.gen(function* () {
      yield* service.start(projectId);
      yield* service.stop(projectId);
      const error = yield* Effect.flip(service.ensureReady({ projectId }));
      assert.instanceOf(error, RuntimeStartNotApprovedError);
      assert.equal(yield* count("starts"), 1);
    }),
  ),
);

it.live("a running runtime is used without an approval", () =>
  scenario({ running: true, approvals: {} }, ({ service, count }) =>
    Effect.gen(function* () {
      assert.equal((yield* service.ensureReady({ projectId }))?.runtimeId, runtimeId);
      assert.equal(yield* count("starts"), 0);
    }),
  ),
);

it.live("an approval survives a server restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dbPath = path.join(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-approvals-" }),
      "state.sqlite",
    );
    yield* scenario({ approvals: { dbPath } }, () =>
      Effect.flatMap(RuntimeStartApprovalWrites.RuntimeStartApprovalWrites, (writes) =>
        writes.start(projectId),
      ),
    );
    yield* scenario({ approvals: { dbPath } }, ({ service, count }) =>
      Effect.gen(function* () {
        assert.equal((yield* service.ensureReady({ projectId }))?.runtimeId, runtimeId);
        assert.equal(yield* count("starts"), 1);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "removing a runtime from settings withdraws its approval, so adding it back asks again",
  () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettings>();
      const pulls = yield* Queue.unbounded<void>();
      let pushes = 0;
      let pullsTaken = 0;
      // A pull after an element means the approvals have caught up with it.
      const pushSettings = Effect.fn("pushSettings")(function* (next: ServerSettings) {
        pushes += 1;
        yield* Queue.offer(changes, next);
        while (pullsTaken < pushes + 1) {
          yield* Queue.take(pulls);
          pullsTaken += 1;
        }
      });
      const settings = (runtime: ProjectRuntimeConfig) =>
        Layer.effect(
          ServerSettingsService,
          Effect.map(ServerSettingsService, (base) =>
            ServerSettingsService.of({
              ...base,
              subscribeChanges: Effect.succeed(
                Stream.fromEffectRepeat(
                  Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
                ),
              ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSettingsService.layerTest({ runtimes: { [runtimeId]: runtime } })),
        );
      yield* scenario({ approvals: {}, settings }, ({ service }) =>
        Effect.gen(function* () {
          const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
          yield* writes.start(projectId);
          yield* service.stop(projectId);
          const current = yield* (yield* ServerSettingsService).getSettings;
          yield* pushSettings({ ...current, runtimes: {} });
          yield* pushSettings(current);
          const error = yield* Effect.flip(service.ensureReady({ projectId }));
          assert.instanceOf(error, RuntimeStartNotApprovedError);
        }),
      );
    }),
);

const itScenario = <A, E>(
  name: string,
  body: Parameters<typeof scenario<A, E>>[1],
  options: Parameters<typeof scenario>[0] = {},
) => it.effect(name, () => scenario({ running: true, ...options }, body));

itScenario(
  "a second ensureReady inside the ready window skips the status command",
  ({ service, count }) =>
    Effect.gen(function* () {
      yield* service.ensureReady({ projectId });
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("statuses"), 1);
    }),
);

itScenario(
  "ensureReady runs the status command again once the ready window has passed",
  ({ service, count }) =>
    Effect.gen(function* () {
      yield* service.ensureReady({ projectId });
      yield* TestClock.adjust("4999 millis");
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("statuses"), 1);
      yield* TestClock.adjust("1 millis");
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("statuses"), 2);
    }),
);

itScenario(
  "a repeated ensureReady runs no path check and reports no checkingPaths",
  ({ service, count }) =>
    Effect.gen(function* () {
      const tags: Array<string> = [];
      const onProgress = (event: { readonly _tag: string }) =>
        Effect.sync(() => void tags.push(event._tag));
      yield* service.ensureReady({ projectId, onProgress });
      const tagsAfterFirst = tags.length;
      const second = yield* service.ensureReady({ projectId, onProgress });
      assert.equal(yield* count("checks"), 1);
      assert.equal(tags.length, tagsAfterFirst);
      assert.deepEqual(second?.pathCheck.problems, []);
    }),
);

itScenario("a cached path check outlives the ready window", ({ service, count }) =>
  Effect.gen(function* () {
    yield* service.ensureReady({ projectId });
    yield* TestClock.adjust("6 seconds");
    yield* service.ensureReady({ projectId });
    assert.equal(yield* count("statuses"), 2);
    assert.equal(yield* count("checks"), 1);
  }),
);

itScenario("a path check is not cached for different extra paths", ({ service, count, dir }) =>
  Effect.gen(function* () {
    yield* service.ensureReady({ projectId });
    yield* service.ensureReady({
      projectId,
      extraPaths: [{ label: "claudeHome", hostPath: dir }],
    });
    assert.equal(yield* count("checks"), 2);
  }),
);

itScenario("the start RPC ends the ready session", ({ service, count }) =>
  Effect.gen(function* () {
    yield* service.ensureReady({ projectId });
    yield* service.ensureReady({ projectId });
    assert.equal(yield* count("statuses"), 1);
    yield* service.start(projectId);
    yield* service.ensureReady({ projectId });
    assert.equal(yield* count("statuses"), 3);
    assert.equal(yield* count("checks"), 2);
  }),
);

itScenario(
  "the stop RPC ends the ready session and the next ensureReady starts again",
  ({ service, count }) =>
    Effect.gen(function* () {
      yield* service.ensureReady({ projectId });
      yield* service.ensureReady({ projectId });
      yield* service.stop(projectId);
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("stops"), 1);
      assert.equal(yield* count("starts"), 1);
      assert.equal(yield* count("checks"), 2);
    }),
);

itScenario(
  "a runtime failure exit ends the ready session",
  ({ service, count }) =>
    Effect.gen(function* () {
      yield* service.ensureReady({ projectId });
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("checks"), 1);
      yield* Effect.flip(service.reportExecExit({ projectId, code: 125, stderr: "gone" }));
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("checks"), 2);
    }),
  { exec: { failureExitCode: 125 } },
);

itScenario(
  "a status that reports the runtime stopped ends the ready session",
  ({ service, count, dir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* service.ensureReady({ projectId });
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("statuses"), 1);
      yield* fs.remove(path.join(dir, "up"));
      yield* service.check(projectId);
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("statuses"), 4);
      assert.equal(yield* count("starts"), 1);
      assert.equal(yield* count("checks"), 2);
    }),
);

itScenario(
  "a settings change that replaces the runtime ends the ready session",
  ({ service, count, replaceRuntime }) =>
    Effect.gen(function* () {
      yield* service.ensureReady({ projectId });
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("statuses"), 1);
      yield* replaceRuntime;
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("statuses"), 2);
      assert.equal(yield* count("checks"), 2);
    }),
);

itScenario(
  "reportWorktreeChange makes the next ensureReady check the paths again without a new status",
  ({ service, count }) =>
    Effect.gen(function* () {
      yield* service.ensureReady({ projectId });
      yield* service.reportWorktreeChange(projectId);
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("checks"), 2);
      assert.equal(yield* count("statuses"), 1);
    }),
);

itScenario(
  "a passing path check records when it ran and how many paths it checked",
  ({ service }) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("1 hour");
      yield* service.ensureReady({ projectId });
      const pathCheck = (yield* service.getProjectRuntime(projectId))?.state?.pathCheck;
      assert.equal(pathCheck?.status, "ok");
      assert.equal(pathCheck?.checkedAt, "1970-01-01T01:00:00.000Z");
      assert.isAbove(pathCheck?.checkedCount ?? 0, 0);
      assert.deepEqual(pathCheck?.problems, []);
    }),
);

itScenario("a failed path check records the failing entries", ({ service, dir }) =>
  Effect.gen(function* () {
    const hostPath = `${dir}/does-not-exist`;
    yield* Effect.flip(
      service.ensureReady({ projectId, extraPaths: [{ label: "claudeHome", hostPath }] }),
    );
    const pathCheck = (yield* service.getProjectRuntime(projectId))?.state?.pathCheck;
    assert.equal(pathCheck?.status, "failed");
    assert.isString(pathCheck?.checkedAt);
    assert.isAbove(pathCheck?.checkedCount ?? 0, 0);
    assert.deepEqual(
      pathCheck?.problems?.map((problem) => [problem.label, problem.hostPath]),
      [["claudeHome", hostPath]],
    );
  }),
);

itScenario(
  "a failed path check is never cached and ends the ready session",
  ({ service, count, dir }) =>
    Effect.gen(function* () {
      const missing = {
        projectId,
        extraPaths: [{ label: "claudeHome" as const, hostPath: `${dir}/does-not-exist` }],
      };
      yield* service.ensureReady({ projectId });
      yield* Effect.flip(service.ensureReady(missing));
      yield* Effect.flip(service.ensureReady(missing));
      assert.equal(yield* count("checks"), 3);
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("checks"), 4);
      assert.equal(yield* count("statuses"), 3);
    }),
);

const makeHostHome = (dir: string, folder: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = path.join(dir, "host-home", folder);
    yield* fs.makeDirectory(home, { recursive: true });
    return home;
  });

itScenario(
  "a default Codex home the runtime cannot see is a warning, and is checked once",
  ({ service, count, dir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hostPath = yield* makeHostHome(dir, ".codex");
      yield* fs.makeDirectory(path.join(dir, "runtime-home"));
      const first = yield* service.ensureReady({ projectId, defaultHome: "codexHome" });
      assert.deepEqual(first?.pathCheck.problems, []);
      assert.deepEqual(first?.pathCheck.unsharedHomes, [
        { label: "codexHome", hostPath, runtimePath: "~/.codex", problem: "missing" },
      ]);
      const second = yield* service.ensureReady({ projectId, defaultHome: "codexHome" });
      assert.deepEqual(second?.pathCheck.unsharedHomes, first?.pathCheck.unsharedHomes);
      assert.equal(yield* count("checks"), 1);
    }),
  { runtimeHome: "runtime-home" },
);

itScenario(
  "a default Claude home the runtime shares gives no warning",
  ({ service, dir }) =>
    Effect.gen(function* () {
      yield* makeHostHome(dir, ".claude");
      const ready = yield* service.ensureReady({ projectId, defaultHome: "claudeHome" });
      assert.deepEqual(ready?.pathCheck.problems, []);
      assert.isUndefined(ready?.pathCheck.unsharedHomes);
    }),
  { runtimeHome: "host-home" },
);

const unknownProjectId = ProjectId.make("project-unknown");
const dev = PROJECT_RUNTIME_PRESETS.find((preset) => preset.id === "dev")!.runtime;

const checkScenario = <A, E, R>(
  options: {
    readonly status: (dir: string) => string;
    readonly runtimes?: Record<string, ProjectRuntimeConfig>;
  },
  body: (context: {
    readonly projectRoot: string;
    readonly service: RuntimeService["Service"];
    readonly count: (file: string) => Effect.Effect<number>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-check-" }),
    );
    const projectRoot = path.join(dir, "app");
    yield* fs.makeDirectory(projectRoot);
    const runtime: ProjectRuntimeConfig = {
      displayName: "Test runtime",
      status: { args: sh(options.status(dir)), runningPattern: "running" },
      start: { args: sh(`echo x >> ${dir}/starts`) },
      exec: { args: ["env"], cwd: "args" },
    };
    const count = (file: string) =>
      fs.readFileString(path.join(dir, file)).pipe(
        Effect.map((text) => text.split("\n").filter((line) => line !== "").length),
        Effect.orElseSucceed(() => 0),
      );
    const row = { projectId, title: "app", workspaceRoot: projectRoot };
    const settingsLayer = ServerSettingsService.layerTest({
      runtimes: options.runtimes ?? { [runtimeId]: runtime },
    });
    const layer = runtimeServiceLayer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          resolverLayer.pipe(
            Layer.provide(Layer.mergeAll(T3ProjectFileLoaderModule.layer, settingsLayer)),
          ),
          Layer.mock(ProjectStoreV2)({
            get: (id) => (id === projectId ? Effect.succeedSome(row as never) : Effect.succeedNone),
            list: () => Effect.succeed([row as never]),
          }),
          settingsLayer,
          Layer.mock(RuntimeStartApprovals.RuntimeStartApprovals)({}),
          ServerConfig.layerTest(dir, { prefix: "t3-runtime-check-config-" }),
          processRunnerLayer,
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const service = yield* RuntimeService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(serverConfig.attachmentsDir, { recursive: true });
      return yield* body({ projectRoot, service, count });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const runningStatus = (dir: string) => `echo x >> ${dir}/statuses; echo running`;
const stoppedStatus = (dir: string) => `echo x >> ${dir}/statuses; echo stopped`;

it.live("checkRuntime with an unknown runtime id is NotConfigured and runs no command", () =>
  checkScenario({ status: runningStatus }, ({ service, count }) =>
    Effect.gen(function* () {
      const result = yield* service.checkRuntime({
        runtimeId: "other" as ProjectRuntimeId,
        projectId,
        checkPaths: true,
      });
      assert.deepEqual(result, { status: { _tag: "NotConfigured" } });
      assert.equal(yield* count("statuses"), 0);
    }),
  ),
);

it.live("checkRuntime on a running runtime returns the checked paths and never starts it", () =>
  checkScenario({ status: runningStatus }, ({ service, count }) =>
    Effect.gen(function* () {
      const result = yield* service.checkRuntime({ runtimeId, projectId, checkPaths: true });
      assert.equal(result.status._tag, "Running");
      assert.equal(result.pathCheck?._tag, "Checked");
      if (result.pathCheck?._tag === "Checked") {
        assert.isTrue(result.pathCheck.ok);
        assert.isAbove(result.pathCheck.checkedCount, 0);
      }
      assert.equal(yield* count("starts"), 0);
    }),
  ),
);

it.live("checkRuntime without checkPaths returns only the status", () =>
  checkScenario({ status: runningStatus }, ({ service }) =>
    Effect.gen(function* () {
      const result = yield* service.checkRuntime({ runtimeId, projectId, checkPaths: false });
      assert.deepEqual(result, { status: { _tag: "Running" } });
    }),
  ),
);

it.live("checkRuntime on a stopped runtime skips the path check and never starts it", () =>
  checkScenario({ status: stoppedStatus }, ({ service, count }) =>
    Effect.gen(function* () {
      const result = yield* service.checkRuntime({ runtimeId, projectId, checkPaths: true });
      assert.deepEqual(result, {
        status: { _tag: "Stopped" },
        pathCheck: { _tag: "SkippedNotRunning" },
      });
      assert.equal(yield* count("starts"), 0);
    }),
  ),
);

it.live("checkRuntime with a failing status returns Failed capped to the last 2 KB", () =>
  checkScenario(
    { status: () => `yes x | head -c 5000 >&2; echo END-MARKER >&2; exit 3` },
    ({ service, count }) =>
      Effect.gen(function* () {
        const result = yield* service.checkRuntime({ runtimeId, projectId, checkPaths: true });
        assert.equal(result.status._tag, "Failed");
        if (result.status._tag === "Failed") {
          assert.isAtMost(result.status.detail.length, 2048);
          assert.include(result.status.detail, "END-MARKER");
          assert.equal(result.status.exitCode, 3);
        }
        assert.equal(result.pathCheck?._tag, "SkippedStatusFailed");
        assert.equal(yield* count("starts"), 0);
      }),
  ),
);

it.live("detectRuntime returns NoMatch, then Matched with the path once it exists", () =>
  checkScenario(
    { status: runningStatus, runtimes: { [runtimeId]: dev } },
    ({ service, projectRoot }) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* service.detectRuntime(projectId), { _tag: "NoMatch" });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(projectRoot, ".devcontainer"));
        const marker = path.join(projectRoot, ".devcontainer/devcontainer.json");
        yield* fs.writeFileString(marker, "{}");
        assert.deepEqual(yield* service.detectRuntime(projectId), {
          _tag: "Matched",
          runtimeId,
          detectPath: marker,
        });
      }),
  ),
);

it.live("detectRuntime returns ProjectNotFound for an unknown project", () =>
  checkScenario({ status: runningStatus, runtimes: { [runtimeId]: dev } }, ({ service }) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* service.detectRuntime(unknownProjectId), {
        _tag: "ProjectNotFound",
      });
    }),
  ),
);
