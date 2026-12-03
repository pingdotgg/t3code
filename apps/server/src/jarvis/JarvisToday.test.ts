import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  type JarvisErrorReason,
  type JarvisToday as JarvisTodayValue,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ScheduledTask,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { ClaudeProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import type * as JarvisCli from "./JarvisCli.ts";
import { JarvisCli as JarvisCliService } from "./JarvisCli.ts";
import * as JarvisToday from "./JarvisToday.ts";

const environmentId = EnvironmentId.make("environment-desk");
const projectId = ProjectId.make("project:jarvis");
const MORNING_PROMPT = "Good morning. Read the desk and brief me on what needs a decision today.";
const MORNING_TASK = ScheduledTaskId.make("scheduled-task:jarvis-morning");

const claudeSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
} as const;
const codexSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" } as const;

const adapterFor = (
  instanceId: ProviderInstanceId,
  driver: string,
  capabilities: typeof ClaudeProviderCapabilitiesV2 | typeof CodexProviderCapabilitiesV2,
) =>
  ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("provider execution is disabled in Jarvis tests"),
  }) as ProviderAdapter.ProviderAdapterV2["Service"];

// 2026-12-01 is a Tuesday, so the weekday morning task is due that day and the next.
const localTime = (day: number, hour: number, minute = 0) =>
  DateTime.toEpochMillis(
    DateTime.makeZonedUnsafe(
      { year: 2026, month: 12, day, hour, minute, second: 0, millisecond: 0 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    ),
  );

const readyInfo = (availability: "ready" | "watcher-down"): JarvisCli.JarvisInfoResult => ({
  availability,
  detail: availability === "ready" ? null : "Jarvis's watcher isn't running.",
  info: {
    v: 1,
    type: "jarvis.info",
    contract: 1,
    copy: "test",
    paths: {
      db: "/jarvis/db.sqlite",
      dataDir: "/jarvis",
      runtimeDir: "/jarvis/run",
      socket: "/jarvis/run/socket",
      feedDir: "/jarvis/feed",
    },
    mcp: {
      name: "jarvis",
      command: "bun",
      args: ["/jarvis/src/mcp.ts"],
      threadArgs: ["--rucode-thread", "<threadId>", "--rucode-environment", "<environmentId>"],
    },
    morningPrompt: MORNING_PROMPT,
    watcher: { reachable: availability === "ready", protocol: 1 },
    store: { exists: true },
  },
});

const project = {
  id: projectId,
  title: "Jarvis",
  workspaceRoot: "/projects/jarvis",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: claudeSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  deletedAt: null,
} as const;

const makeWorld = Effect.fnUntraced(function* (options: {
  readonly info: JarvisCli.JarvisInfoResult;
  readonly enabled?: boolean;
}) {
  const info = yield* Ref.make(options.info);
  const projectsCreated = yield* Ref.make(0);
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
    adapterFor(claudeSelection.instanceId, "claudeAgent", ClaudeProviderCapabilitiesV2),
    adapterFor(codexSelection.instanceId, "codex", CodexProviderCapabilitiesV2),
  ]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "jarvis-today" },
    layerRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerSettings = ServerSettings.layerTest({
    jarvis: { enabled: options.enabled ?? true },
  });
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
  const layerThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(layerOrchestrator),
    Layer.provide(layerSettings),
    Layer.provide(layerReceipts),
  );
  const layerProjects = Layer.mock(ProjectService.ProjectService)({
    getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
    getByWorkspaceRoot: () => Effect.succeedSome(project),
  });
  const layerManagedFolders = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/projects",
    isScratchProject: () => Effect.succeed(false),
    folderForThread: () => Effect.succeedNone,
    createNamedProject: () =>
      Ref.update(projectsCreated, (count) => count + 1).pipe(
        Effect.as({ projectId, workspaceRoot: project.workspaceRoot }),
      ),
  });
  const layerExternal = Layer.mergeAll(
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
    Layer.mock(CheckpointStore.CheckpointStore)({ isGitRepository: () => Effect.succeed(true) }),
    layerProjects,
    Layer.mock(GitWorkflow.GitWorkflowService)({
      repositoryRoot: () => Effect.succeed(project.workspaceRoot),
      currentBranch: () => Effect.succeed(null),
      remoteExists: () => Effect.succeed(true),
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: () => Effect.succeed({ status: "no-script" as const }),
    }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateThreadTitle: () => Effect.die("Jarvis threads never generate a title"),
    }),
    layerSettings,
    ProviderRegistryMock.layer(),
    Layer.mock(TaskFolders.TaskFolders)({ plan: () => Effect.succeed(null) }),
    layerManagedFolders,
  );
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerExternal,
        layerThreadManagement,
        layerReceipts,
        layerOrchestrator,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
        NodeServices.layer,
        IdAllocator.layer,
      ),
    ),
  );
  const layerJarvisCli = Layer.succeed(
    JarvisCliService,
    JarvisCliService.of({
      info: Ref.get(info),
      status: Ref.get(info).pipe(
        Effect.map(({ availability, detail }) => ({ availability, detail })),
      ),
      mcpServerFor: () => Effect.succeedNone,
      cards: () => Effect.succeed([]),
      decide: () => Effect.die("decide is not used here"),
    }),
  );
  return {
    info,
    projectsCreated,
    layer: Layer.mergeAll(
      layerLaunch,
      layerThreadManagement,
      layerRegistry,
      layerExternal,
      layerJarvisCli,
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-jarvis-today-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
      layerDatabase,
      NodeServices.layer,
      NodeCrypto.layer,
    ),
  };
});

const bootLayer = JarvisToday.layer.pipe(
  Layer.provideMerge(
    ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          ManagedPolicy.layerTest(),
          Layer.mock(SecretRequests.SecretRequests)({}),
        ),
      ),
    ),
  ),
);

const boot = <A, E, R>(
  body: (server: {
    readonly jarvis: JarvisToday.JarvisToday["Service"];
    readonly tasks: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly activate: Effect.Effect<void>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const activation = yield* Deferred.make<void>();
    return yield* Effect.gen(function* () {
      const jarvis = yield* JarvisToday.JarvisToday;
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      return yield* body({
        jarvis,
        tasks,
        activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
      });
    }).pipe(
      Effect.provide(bootLayer),
      Effect.provideService(ServerActivation, Deferred.await(activation)),
    );
  });

const withWorld = <A, E, R>(
  options: Parameters<typeof makeWorld>[0],
  body: (world: {
    readonly info: Ref.Ref<JarvisCli.JarvisInfoResult>;
    readonly projectsCreated: Ref.Ref<number>;
  }) => Effect.Effect<A, E, R>,
  startAt = localTime(1, 7),
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startAt);
    const world = yield* makeWorld(options);
    return yield* body(world).pipe(Effect.provide(world.layer));
  });

const morningTask = (tasks: ScheduledTaskService.ScheduledTaskService["Service"]) =>
  tasks.subscribeList().pipe(
    Stream.map(({ tasks }) => tasks.find((task) => task.id === MORNING_TASK)),
    Stream.filter((task): task is ScheduledTask => task !== undefined),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const settledRun = (tasks: ScheduledTaskService.ScheduledTaskService["Service"]) =>
  tasks.subscribeList().pipe(
    Stream.map(({ tasks }) => tasks.find((task) => task.id === MORNING_TASK)),
    Stream.filter(
      (task) => task?.lastRunStatus === "succeeded" || task?.lastRunStatus === "failed",
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const editInput = (task: ScheduledTask): ScheduledTaskUpsertInput => {
  if (task.schedule.type !== "fixed_time")
    throw new Error("The morning task runs at a fixed time.");
  return {
    id: task.id,
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    schedule: task.schedule,
    projectId: task.projectId,
    workspaceStrategy: task.workspaceStrategy,
    modelSelection: task.modelSelection,
    runtimeMode: task.runtimeMode,
    interactionMode: task.interactionMode,
  };
};

const allThreads = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  return (yield* threads.getShellSnapshot()).threads;
});

const userMessages = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projection = yield* threads.getThreadProjection(threadId);
    return projection.messages.filter((message) => message.role === "user");
  });

it.effect("the morning slot creates one tagged, pinned, restricted thread with the prompt", () =>
  withWorld({ info: readyInfo("ready") }, () =>
    boot(({ tasks, activate }) =>
      Effect.gen(function* () {
        expect(yield* morningTask(tasks)).toMatchObject({
          title: "Jarvis morning brief",
          prompt: MORNING_PROMPT,
          enabled: true,
          schedule: { type: "fixed_time", timeOfDay: "08:00", weekdays: [1, 2, 3, 4, 5] },
          projectId,
          runtimeMode: "approval-required",
          modelSelection: { instanceId: claudeSelection.instanceId },
        });
        yield* activate;
        yield* TestClock.adjust("1 hour");
        // Fibers forked by a sleeper the test clock woke only advance while the clock runs,
        // so the run started by the 08:00 tick needs the scheduler's next ticks to finish.
        yield* TestClock.adjust("1 minute");
        expect(yield* settledRun(tasks)).toMatchObject({
          lastRunStatus: "succeeded",
          lastRunError: null,
          runCount: 1,
        });

        const shells = yield* allThreads;
        expect(shells).toHaveLength(1);
        const [shell] = shells;
        expect(shell).toMatchObject({
          projectId,
          title: "Jarvis · 2026-12-01",
          runtimeMode: "approval-required",
          createdBy: "system",
          creationSource: "server",
        });
        expect([...(shell!.tags ?? [])].toSorted()).toEqual(["jarvis", "jarvis:2026-12-01"]);
        expect(shell!.pinnedAt).not.toBeNull();
        expect((yield* userMessages(shell!.id)).map((message) => message.text)).toEqual([
          MORNING_PROMPT,
        ]);

        const threads = yield* ThreadManagement.ThreadManagementService;
        const events = yield* threads.streamStoredEventsFrom({ threadId: shell!.id }).pipe(
          Stream.takeUntil(
            (stored) =>
              stored.event.type === "message.updated" && stored.event.payload.role === "user",
          ),
          Stream.runCollect,
        );
        const tagSequences = events
          .filter((stored) => stored.event.type === "thread.tags-updated")
          .map((stored) => stored.sequence);
        const messageSequences = events
          .filter(
            (stored) =>
              stored.event.type === "message.updated" && stored.event.payload.role === "user",
          )
          .map((stored) => stored.sequence);
        expect(tagSequences.length).toBeGreaterThanOrEqual(2);
        expect(messageSequences.length).toBeGreaterThanOrEqual(1);
        expect(Math.max(...tagSequences)).toBeLessThan(Math.min(...messageSequences));
      }),
    ),
  ),
);

it.effect("a server that was off at 08:00 and starts at 11:30 creates today's thread once", () =>
  withWorld({ info: readyInfo("ready") }, () =>
    Effect.gen(function* () {
      yield* boot(({ tasks }) => morningTask(tasks));
      yield* TestClock.setTime(localTime(1, 11, 30));
      yield* boot(({ tasks, activate }) =>
        Effect.gen(function* () {
          yield* activate;
          expect(yield* settledRun(tasks)).toMatchObject({
            lastRunStatus: "succeeded",
            lastRunError: null,
          });
          yield* TestClock.adjust("10 minutes");
        }),
      );
      const shells = yield* allThreads;
      expect(shells.map((shell) => shell.title)).toEqual(["Jarvis · 2026-12-01"]);
      expect(yield* userMessages(shells[0]!.id)).toHaveLength(1);
    }),
  ),
);

it.effect("ensuring today again by any path returns the same thread and posts nothing", () =>
  withWorld({ info: readyInfo("ready") }, () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(localTime(1, 9));
      const first = yield* boot(({ jarvis, tasks }) =>
        Effect.gen(function* () {
          yield* morningTask(tasks);
          const started = yield* jarvis.startToday;
          const ran = yield* tasks.runNow({ id: MORNING_TASK });
          expect(ran.threadId).toBe(started.threadId);
          expect(yield* jarvis.startToday).toEqual({ threadId: started.threadId, created: false });
          return started;
        }),
      );
      expect(first.created).toBe(true);
      const restarted = yield* boot(({ jarvis }) => jarvis.startToday);
      expect(restarted).toEqual({ threadId: first.threadId, created: false });

      expect((yield* allThreads).map((shell) => shell.id)).toEqual([first.threadId]);
      expect((yield* userMessages(first.threadId)).map((message) => message.text)).toEqual([
        MORNING_PROMPT,
      ]);
    }),
  ),
);

it.effect("each new day's thread is pinned and every earlier Jarvis thread unpinned", () =>
  withWorld({ info: readyInfo("ready") }, () =>
    boot(({ jarvis }) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const pinned = (threadId: ThreadId) =>
          threads.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.pinnedAt !== null));
        const started: Array<ThreadId> = [];
        for (const day of [1, 2, 3]) {
          yield* TestClock.setTime(localTime(day, 9));
          const result = yield* jarvis.startToday;
          expect(result.created).toBe(true);
          started.push(result.threadId);
          expect(yield* pinned(result.threadId)).toBe(true);
          for (const earlier of started.slice(0, -1)) expect(yield* pinned(earlier)).toBe(false);
        }
        expect(new Set(started).size).toBe(3);

        const today = yield* jarvis.getToday;
        expect(today).toMatchObject({
          environmentId,
          day: "2026-12-03",
          today: started[2],
          previous: [
            { day: "2026-12-02", threadId: started[1] },
            { day: "2026-12-01", threadId: started[0] },
          ],
          status: { availability: "ready", detail: null },
          morning: { taskId: MORNING_TASK, enabled: true, timeOfDay: "08:00" },
        });
      }),
    ),
  ),
);

it.effect("at local midnight today is empty and yesterday's thread moves to previous", () =>
  withWorld({ info: readyInfo("ready") }, () =>
    boot(({ jarvis }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(localTime(1, 9));
        const { threadId } = yield* jarvis.startToday;
        const seen = yield* Queue.unbounded<JarvisTodayValue>();
        yield* Stream.runForEach(jarvis.subscribeToday, (value) => Queue.offer(seen, value)).pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        expect(yield* Queue.take(seen)).toMatchObject({
          day: "2026-12-01",
          today: threadId,
          previous: [],
        });

        yield* TestClock.setTime(localTime(2, 0) - 1);
        expect(yield* Queue.poll(seen)).toEqual(Option.none());
        yield* TestClock.adjust("1 millis");
        expect(yield* Queue.take(seen)).toMatchObject({
          day: "2026-12-02",
          today: null,
          previous: [{ day: "2026-12-01", threadId }],
        });
        expect(yield* Queue.poll(seen)).toEqual(Option.none());
      }),
    ),
  ),
);

it.effect.each([
  { reason: "disabled", enabled: false },
  { reason: "not-installed", enabled: true },
  { reason: "needs-update", enabled: true },
] as const)("refuses to start today when Jarvis is $reason and creates nothing", (scenario) =>
  withWorld(
    {
      info: {
        availability: scenario.reason,
        detail: `Jarvis is ${scenario.reason}.`,
      },
      enabled: scenario.enabled,
    },
    ({ projectsCreated }) =>
      boot(({ jarvis, tasks }) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(localTime(1, 9));
          const error = yield* Effect.flip(jarvis.startToday);
          expect(error).toMatchObject({ _tag: "JarvisError", reason: scenario.reason });
          expect(yield* allThreads).toEqual([]);
          expect(yield* Ref.get(projectsCreated)).toBe(0);
          expect((yield* tasks.list()).tasks).toEqual([]);
        }),
      ),
  ),
);

it.effect("a down watcher does not stop today's thread from starting", () =>
  withWorld({ info: readyInfo("watcher-down") }, () =>
    boot(({ jarvis }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(localTime(1, 9));
        const result = yield* jarvis.startToday;
        expect(result.created).toBe(true);
        expect((yield* allThreads).map((shell) => shell.id)).toEqual([result.threadId]);
      }),
    ),
  ),
);

it.effect("a morning task moved to another provider fails not-claude and starts no thread", () =>
  withWorld({ info: readyInfo("ready") }, () =>
    boot(({ jarvis, tasks }) =>
      Effect.gen(function* () {
        const task = yield* morningTask(tasks);
        yield* tasks.upsert({ ...editInput(task), modelSelection: codexSelection });
        const reason: JarvisErrorReason = "not-claude";

        const ran = yield* tasks.runNow({ id: MORNING_TASK });
        expect(ran.threadId).toBeNull();
        expect(ran.task).toMatchObject({
          lastRunStatus: "failed",
          lastRunError:
            "Jarvis threads run on Claude; the morning task's model is another provider.",
        });
        expect(yield* Effect.flip(jarvis.startToday)).toMatchObject({ reason });
        expect(yield* allThreads).toEqual([]);
      }),
    ),
  ),
);

it.effect("the owner's edits to the morning task survive a restart", () =>
  withWorld({ info: readyInfo("ready") }, () =>
    Effect.gen(function* () {
      const edited = { type: "fixed_time", timeOfDay: "06:45", weekdays: [0, 6] } as const;
      yield* boot(({ tasks }) =>
        Effect.gen(function* () {
          const task = yield* morningTask(tasks);
          yield* tasks.upsert({ ...editInput(task), schedule: edited, enabled: false });
        }),
      );
      yield* boot(({ jarvis, tasks }) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(localTime(1, 9));
          yield* jarvis.startToday;
          const [task, ...others] = (yield* tasks.list()).tasks;
          expect(others).toEqual([]);
          expect(task).toMatchObject({ id: MORNING_TASK, schedule: edited, enabled: false });
          expect((yield* jarvis.getToday).morning).toMatchObject({
            taskId: MORNING_TASK,
            enabled: false,
            timeOfDay: "06:45",
            weekdays: [0, 6],
          });
        }),
      );
    }),
  ),
);

it.effect("tells a Jarvis thread from any other thread by its tag", () =>
  withWorld({ info: readyInfo("ready") }, () =>
    boot(({ jarvis }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(localTime(1, 9));
        const { threadId } = yield* jarvis.startToday;
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const other = yield* launches.launch({
          commandId: CommandId.make("command:plain-thread"),
          projectId,
          title: "Plain thread",
          modelSelection: claudeSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          createdBy: "user",
          creationSource: "web",
        });
        expect(yield* jarvis.isJarvisThreadId(threadId)).toBe(true);
        expect(yield* jarvis.isJarvisThreadId(other.threadId)).toBe(false);
        expect(yield* jarvis.isJarvisThreadId(ThreadId.make("thread:missing"))).toBe(false);
      }),
    ),
  ),
);

it.effect("getToday on a disabled environment answers disabled and reads nothing else", () =>
  withWorld(
    {
      info: { availability: "disabled", detail: "Jarvis is turned off." },
      enabled: false,
    },
    () =>
      boot(({ jarvis }) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(localTime(1, 9));
          expect(yield* jarvis.getToday).toEqual({
            environmentId,
            day: "2026-12-01",
            today: null,
            previous: [],
            morning: null,
            status: { availability: "disabled", detail: "Jarvis is turned off." },
          });
        }),
      ),
  ),
);

it.effect("the fallback service answers disabled once and refuses to start", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(localTime(1, 9));
    const fallback = JarvisToday.unavailable;
    const disabled = {
      today: null,
      previous: [],
      morning: null,
      day: "2026-12-01",
      status: { availability: "disabled" },
    };
    expect(yield* fallback.getToday).toMatchObject(disabled);
    const emitted = yield* Stream.runCollect(fallback.subscribeToday);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject(disabled);
    expect(yield* Effect.flip(fallback.startToday)).toMatchObject({
      _tag: "JarvisError",
      reason: "disabled",
    });
    expect(yield* fallback.isJarvisThreadId(ThreadId.make("thread:any"))).toBe(false);
  }),
);
