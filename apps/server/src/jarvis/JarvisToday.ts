import {
  CommandId,
  DEFAULT_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  EnvironmentId,
  isJarvisThread,
  JARVIS_THREAD_TAG,
  JarvisError,
  type JarvisErrorReason,
  type JarvisMorning,
  JarvisToday as JarvisTodaySchema,
  type JarvisStartTodayResult,
  jarvisDayOf,
  jarvisDayTag,
  MessageId,
  type ModelSelection,
  ProjectId,
  ProviderDriverKind,
  type ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as JarvisCli from "./JarvisCli.ts";

export class JarvisToday extends Context.Service<
  JarvisToday,
  {
    /** Never creates anything; an unreachable Jarvis is reported in `status`. */
    readonly getToday: Effect.Effect<JarvisTodaySchema>;
    readonly subscribeToday: Stream.Stream<JarvisTodaySchema>;
    /** Ensures today's thread; posts Jarvis's morning prompt only the first time each day. */
    readonly startToday: Effect.Effect<JarvisStartTodayResult, JarvisError>;
    readonly isJarvisThreadId: (threadId: ThreadId) => Effect.Effect<boolean>;
  }
>()("t3/jarvis/JarvisToday") {}

const JARVIS_MORNING_TASK_ID = ScheduledTaskId.make("scheduled-task:jarvis-morning");

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const PREVIOUS_LIMIT = 30;
const disabledStatus = {
  availability: "disabled",
  detail: "Jarvis is turned off in this environment's settings.",
} as const;
const sameToday = Schema.toEquivalence(JarvisTodaySchema);
const StoredProject = Schema.fromJsonString(Schema.Struct({ projectId: ProjectId }));
const decodeStoredProject = Schema.decodeUnknownOption(StoredProject);
const encodeStoredProject = Schema.encodeEffect(StoredProject);

const defaultClaudeSelection: ModelSelection = {
  instanceId: defaultInstanceIdForDriver(CLAUDE_DRIVER),
  model: DEFAULT_MODEL_BY_PROVIDER[CLAUDE_DRIVER] ?? "claude-opus-5-5",
};

const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

const unavailableToday: Effect.Effect<JarvisTodaySchema> = Effect.gen(function* () {
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  return {
    environmentId: Option.isSome(environment)
      ? yield* environment.value.getEnvironmentId
      : EnvironmentId.make("local"),
    day: DateTime.formatIsoDate(yield* localNow),
    today: null,
    previous: [],
    morning: null,
    status: disabledStatus,
  };
});

export const unavailable: JarvisToday["Service"] = {
  getToday: unavailableToday,
  subscribeToday: Stream.fromEffect(unavailableToday),
  startToday: Effect.fail(new JarvisError({ reason: "disabled" })),
  isJarvisThreadId: () => Effect.succeed(false),
};

function morningOf(task: ScheduledTask | undefined): JarvisMorning | null {
  if (task === undefined || task.schedule.type !== "fixed_time") return null;
  return {
    taskId: task.id,
    enabled: task.enabled,
    timeOfDay: task.schedule.timeOfDay,
    weekdays: task.schedule.weekdays ?? null,
    nextRunAt: task.nextRunAt,
  };
}

const make = Effect.gen(function* () {
  const jarvis = yield* JarvisCli.JarvisCli;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const projectFile = path.join(config.stateDir, "jarvis.json");
  const setupLock = yield* Semaphore.make(1);
  const ensureLock = yield* Semaphore.make(1);
  const fail = (reason: JarvisErrorReason, detail?: string) =>
    new JarvisError({ reason, ...(detail === undefined ? {} : { detail }) });
  const launchFailed = (error: { readonly message: string }) =>
    fail("launch-failed", error.message);

  const storedProjectId = fs.readFileString(projectFile).pipe(
    Effect.map((text) => Option.map(decodeStoredProject(text), ({ projectId }) => projectId)),
    Effect.orElseSucceed(() => Option.none<ProjectId>()),
  );

  const liveProjectId = storedProjectId.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeedNone,
        onSome: (projectId) =>
          projects.getById(projectId).pipe(
            Effect.map((project) =>
              Option.isSome(project) && project.value.deletedAt === null
                ? Option.some(projectId)
                : Option.none<ProjectId>(),
            ),
            Effect.orElseSucceed(() => Option.none<ProjectId>()),
          ),
      }),
    ),
  );

  const createProject = Effect.fn("JarvisToday.createProject")(function* () {
    const { projectId } = yield* managedFolders.createNamedProject({ name: "Jarvis" });
    const temporary = `${projectFile}.tmp`;
    yield* fs.writeFileString(temporary, yield* encodeStoredProject({ projectId }));
    yield* fs.rename(temporary, projectFile);
    return projectId;
  });

  const ensureProject = liveProjectId.pipe(
    Effect.flatMap(Option.match({ onSome: Effect.succeed, onNone: createProject })),
  );

  const findMorningTask = scheduledTasks
    .list()
    .pipe(Effect.map(({ tasks }) => tasks.find((task) => task.id === JARVIS_MORNING_TASK_ID)));

  // Creates only what is missing: the owner's edits to the task live in the same row.
  const ensureSetup = Effect.fn("JarvisToday.ensureSetup")(function* (morningPrompt: string) {
    const projectId = yield* ensureProject;
    if ((yield* findMorningTask) !== undefined) return projectId;
    yield* scheduledTasks.upsert({
      id: JARVIS_MORNING_TASK_ID,
      title: "Jarvis morning brief",
      prompt: morningPrompt,
      enabled: true,
      schedule: { type: "fixed_time", timeOfDay: "08:00", weekdays: [1, 2, 3, 4, 5] },
      projectId,
      threadMode: "new_thread",
      workspaceStrategy: { type: "root" },
      modelSelection: defaultClaudeSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "system",
      creationSource: "server",
    });
    return projectId;
  }, setupLock.withPermits(1));

  const readyInfo = Effect.gen(function* () {
    const discovery = yield* jarvis.info;
    if (!("info" in discovery)) return yield* fail(discovery.availability);
    return discovery.info;
  });

  const setupIfReady = readyInfo.pipe(
    Effect.flatMap((info) => ensureSetup(info.morningPrompt)),
    Effect.catchTags({ JarvisError: () => Effect.void }),
    Effect.catchCause((cause) => Effect.logWarning("Could not set up Jarvis.", { cause })),
    Effect.asVoid,
  );

  const jarvisShells = (projectId: ProjectId) =>
    threads.getShellSnapshot({ projectId }).pipe(
      Effect.map(({ threads: shells }) =>
        shells.flatMap((shell) => {
          const day = jarvisDayOf(shell);
          return isJarvisThread(shell) && day !== null ? [{ shell, day }] : [];
        }),
      ),
    );

  const read: Effect.Effect<JarvisTodaySchema> = Effect.gen(function* () {
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const day = DateTime.formatIsoDate(yield* localNow);
    const status = yield* jarvis.status;
    if (status.availability === "disabled") {
      return { environmentId, day, today: null, previous: [], morning: null, status };
    }
    const projectId = yield* storedProjectId;
    const dayThreads = Option.isNone(projectId)
      ? []
      : yield* jarvisShells(projectId.value).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not read Jarvis threads.", { cause }).pipe(Effect.as([])),
          ),
        );
    const morning = yield* findMorningTask.pipe(
      Effect.map(morningOf),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not read Jarvis's morning task.", { cause }).pipe(Effect.as(null)),
      ),
    );
    const previous = dayThreads
      .filter((entry) => entry.day !== day)
      .toSorted((a, b) => b.day.localeCompare(a.day))
      .slice(0, PREVIOUS_LIMIT)
      .map((entry) => ({ day: entry.day, threadId: entry.shell.id }));
    return {
      environmentId,
      day,
      today: dayThreads.find((entry) => entry.day === day)?.shell.id ?? null,
      previous,
      morning,
      status,
    };
  });

  const current = yield* SubscriptionRef.make(yield* read);
  const refresh = read.pipe(
    Effect.flatMap((next) =>
      SubscriptionRef.update(current, (previous) => (sameToday(previous, next) ? previous : next)),
    ),
  );

  const isClaude = (selection: ModelSelection) =>
    adapters.get(selection.instanceId).pipe(
      Effect.map((adapter) => adapter.driver === CLAUDE_DRIVER),
      Effect.mapError(launchFailed),
    );

  const ensureToday = Effect.fn("JarvisToday.ensureToday")(
    function* (selection: ModelSelection) {
      const info = yield* readyInfo;
      if (!(yield* isClaude(selection))) return yield* fail("not-claude");
      const projectId = yield* ensureSetup(info.morningPrompt).pipe(Effect.mapError(launchFailed));
      const environmentId = yield* serverEnvironment.getEnvironmentId;
      const day = DateTime.formatIsoDate(yield* localNow);
      const prefix = `jarvis:today:${environmentId}:${day}`;
      const commandId = (step: string) => CommandId.make(`${prefix}:${step}`);

      const existing = (yield* jarvisShells(projectId).pipe(Effect.mapError(launchFailed))).find(
        (entry) => entry.day === day,
      )?.shell;
      if (existing !== undefined && existing.latestUserMessageAt !== null) {
        return { threadId: existing.id, created: false };
      }

      // Every step's command id is derived from the day, so a retry after a crash
      // between steps replays the finished ones from their receipts.
      const launched =
        existing !== undefined
          ? { threadId: existing.id, resumed: true }
          : yield* launches
              .launch({
                commandId: CommandId.make(prefix),
                projectId,
                title: `Jarvis · ${day}`,
                generateTitle: false,
                modelSelection: selection,
                runtimeMode: "approval-required",
                interactionMode: "default",
                workspaceStrategy: { type: "root" },
                createdBy: "system",
                creationSource: "server",
              })
              .pipe(Effect.mapError(launchFailed));
      const { threadId } = launched;
      const dispatch = (command: Parameters<typeof threads.dispatch>[0]) =>
        threads.dispatch(command).pipe(Effect.mapError(launchFailed));

      yield* dispatch({
        type: "thread.tag.set",
        commandId: commandId("tag"),
        threadId,
        tag: JARVIS_THREAD_TAG,
        tagged: true,
      });
      yield* dispatch({
        type: "thread.tag.set",
        commandId: commandId("tag-day"),
        threadId,
        tag: jarvisDayTag(day),
        tagged: true,
      });

      const pinned = (yield* threads
        .listActiveShellIndex()
        .pipe(Effect.mapError(launchFailed))).filter((entry) => entry.pinnedAt !== null);
      const orderKey = topOfPinnedRunOrderKey(pinned.map((entry) => entry.pinOrderKey));
      yield* dispatch({
        type: "thread.pin",
        commandId: commandId("pin"),
        threadId,
        ...(orderKey === null ? {} : { orderKey }),
      });
      const otherPinned = pinned.filter((entry) => entry.id !== threadId).map(({ id }) => id);
      if (otherPinned.length > 0) {
        const { threads: shells } = yield* threads
          .getShellSnapshot({ threadIds: otherPinned })
          .pipe(Effect.mapError(launchFailed));
        for (const shell of shells.filter(isJarvisThread)) {
          yield* dispatch({
            type: "thread.unpin",
            commandId: commandId(`unpin:${shell.id}`),
            threadId: shell.id,
          });
        }
      }

      yield* dispatch({
        type: "message.dispatch",
        commandId: commandId("message"),
        threadId,
        messageId: MessageId.make(`${prefix}:message`),
        text: info.morningPrompt,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "system",
        creationSource: "server",
      });
      return { threadId, created: !launched.resumed };
    },
    ensureLock.withPermits(1),
    Effect.ensuring(refresh),
  );

  const startToday = Effect.gen(function* () {
    const task = yield* findMorningTask.pipe(Effect.mapError(launchFailed));
    return yield* ensureToday(task?.modelSelection ?? defaultClaudeSelection);
  });

  yield* scheduledTasks.registerRunHandler(JARVIS_MORNING_TASK_ID, ({ task }) =>
    ensureToday(task.modelSelection).pipe(
      Effect.map(({ threadId }) => ({ threadId })),
      Effect.mapError(
        (error) => new ScheduledTaskError({ message: error.message, taskId: task.id }),
      ),
    ),
  );

  const isJarvisCache = yield* Cache.make({
    lookup: (threadId: ThreadId) =>
      threads.getThreadShell(threadId).pipe(
        Effect.map((shell) => shell !== null && isJarvisThread(shell)),
        Effect.orElseSucceed(() => false),
      ),
    capacity: 512,
    timeToLive: "5 seconds",
  });

  const nextLocalMidnight = Effect.gen(function* () {
    const now = yield* localNow;
    const midnight = DateTime.startOf(DateTime.add(now, { days: 1 }), "day");
    yield* Effect.sleep(
      Duration.millis(Math.max(1, DateTime.toEpochMillis(midnight) - DateTime.toEpochMillis(now))),
    );
  });

  const logged = (label: string) =>
    Effect.catchCause((cause) => Effect.logWarning(label, { cause }));

  yield* nextLocalMidnight.pipe(
    Effect.andThen(refresh),
    Effect.forever,
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* scheduledTasks.subscribeList().pipe(
    Stream.runForEach(() => refresh),
    logged("Jarvis stopped following scheduled tasks."),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* threads.streamDomainEvents.pipe(
    Stream.filter((event) => event.type.startsWith("thread.")),
    Stream.runForEach((event) =>
      SubscriptionRef.get(current).pipe(
        Effect.flatMap((value) =>
          event.type === "thread.tags-updated" ||
          value.today === event.threadId ||
          value.previous.some((entry) => entry.threadId === event.threadId)
            ? refresh
            : Effect.void,
        ),
      ),
    ),
    logged("Jarvis stopped following thread changes."),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* settingsService.streamChanges.pipe(
    Stream.map((settings) => settings.jarvis),
    Stream.changesWith(
      (a, b) => a.enabled === b.enabled && a.bunPath === b.bunPath && a.repoPath === b.repoPath,
    ),
    Stream.runForEach((settings) =>
      (settings.enabled ? setupIfReady : Effect.void).pipe(Effect.andThen(refresh)),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );
  const enabledAtStart = yield* settingsService.getSettings.pipe(
    Effect.map((settings) => settings.jarvis.enabled),
    Effect.orElseSucceed(() => false),
  );
  if (enabledAtStart) {
    yield* setupIfReady.pipe(Effect.andThen(refresh), Effect.forkScoped);
  }

  return JarvisToday.of({
    getToday: read,
    subscribeToday: Stream.unwrap(refresh.pipe(Effect.as(SubscriptionRef.changes(current)))).pipe(
      Stream.changesWith(sameToday),
    ),
    startToday,
    isJarvisThreadId: Effect.fn("JarvisToday.isJarvisThreadId")((threadId: ThreadId) =>
      Cache.get(isJarvisCache, threadId),
    ),
  });
});

export const layer = Layer.effect(JarvisToday, make);
