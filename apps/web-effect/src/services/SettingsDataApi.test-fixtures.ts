import {
  ProjectId,
  ProviderInstanceId,
  ScheduledTask,
  ScheduledTaskId,
  ScheduledTaskWebhookDeliveryId,
  StorageCleanupReport,
  WorktreeLayoutCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";
import { msg } from "gt-i18n";
import { asText } from "../i18n/messages.ts";
import * as DataProjectFoldersApiFixtures from "./settings/DataProjectFoldersApi.test-fixtures.ts";
import * as DataResourceMonitorApiFixtures from "./settings/DataResourceMonitorApi.test-fixtures.ts";
import {
  DataServerSettings,
  DEFAULT_DATA_SETTINGS,
  applyDataSettingsPatch,
  DataProject,
  ArchivedThreadRow,
  DataScheduledTask,
  DataScheduledTasks,
  DataThreadHit,
  DataKeybinding,
  DataStorageReport,
  type DataDatabaseStatus,
  type DataProjectUpdate,
  DataModelOption,
  DataProviderSetup,
  type DataScheduledTaskModelSource,
  SettingsDataApi,
} from "./SettingsDataApi.ts";

const MEMORY_TIMESTAMP = "2026-11-25T22:00:00.000Z";

// The memory server mints its projects' ids.
const memoryProjectId = (n: number) => ProjectId.make(`proj-${n}`);

/** Seeds are the memory environment's own rows; it fills in their `environmentId`. */
export interface SettingsDataMemorySeed {
  readonly settings?: Partial<DataServerSettings>;
  readonly projects?: ReadonlyArray<Omit<DataProject, "environmentId">>;
  readonly archivedThreads?: ReadonlyArray<Omit<ArchivedThreadRow, "environmentId">>;
  readonly scheduledTasks?: ReadonlyArray<ScheduledTask>;
  readonly models?: ReadonlyArray<DataModelOption>;
  readonly scheduledTaskModelSource?: DataScheduledTaskModelSource;
  readonly providerSetups?: ReadonlyArray<DataProviderSetup>;
  readonly threads?: ReadonlyArray<Omit<DataThreadHit, "environmentId">>;
  readonly layoutCommands?: ReadonlyArray<WorktreeLayoutCommand>;
  readonly databaseStorage?: DataDatabaseStatus;
  readonly storageCleanupReport?: StorageCleanupReport;
  /** False for a server that predates scheduled task thread modes. */
  readonly scheduledTaskThreadModes?: boolean;
}

const MEMORY_MODELS: ReadonlyArray<DataModelOption> = [
  {
    // Memory fixture: the server names its provider instances.
    provider: ProviderInstanceId.make("codex"),
    providerLabel: "Codex",
    model: "gpt-5.5",
    modelLabel: "GPT-5.5",
    supportsTextGeneration: true,
    descriptors: [
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium", isDefault: true },
          { id: "high", label: "High" },
        ],
      },
      { id: "fastMode", label: "Fast mode", type: "boolean" },
    ],
  },
  {
    // Memory fixture: the server names its provider instances.
    provider: ProviderInstanceId.make("claudeAgent"),
    providerLabel: "Claude",
    model: "claude-haiku",
    modelLabel: "Claude Haiku",
    supportsTextGeneration: true,
    descriptors: [],
  },
];

export const MEMORY_DATA_PROJECT: DataProject = {
  // The memory environment's project; fixtures mint its id.
  id: ProjectId.make("proj-1"),
  environmentId: memoryEnvironmentId,
  title: "codething-mvp",
  workspaceRoot: "/workspace/codething-mvp",
  repositoryName: "codething-mvp",
  faviconPath: null,
  projectIcon: null,
  pinned: false,
  archived: false,
  autoPull: false,
  defaultThreadEnvMode: null,
  defaultModelSelection: null,
  scripts: [],
  trackedFolders: [],
};

/** In-memory SettingsDataApi for play tests; writes are reflected in later reads and streams. */
export function makeMemory(seed?: SettingsDataMemorySeed) {
  return Layer.effect(
    SettingsDataApi,
    Effect.gen(function* () {
      const settingsRef = yield* SubscriptionRef.make<DataServerSettings>({
        ...DEFAULT_DATA_SETTINGS,
        ...seed?.settings,
      });
      const environmentId = memoryEnvironmentId;
      const projectsRef = yield* Ref.make<ReadonlyArray<DataProject>>(
        seed?.projects?.map((project) => ({ ...project, environmentId })) ?? [MEMORY_DATA_PROJECT],
      );
      const archivedRef = yield* Ref.make<ReadonlyArray<ArchivedThreadRow>>(
        seed?.archivedThreads?.map((thread) => ({ ...thread, environmentId })) ?? [],
      );
      const tasksRef = yield* SubscriptionRef.make<DataScheduledTasks>({
        tasks: (seed?.scheduledTasks ?? []).map((task) => ({ ...task, environmentId })),
        timeZone: "UTC",
        gateScriptEnvironments: [environmentId],
        threadModeEnvironments: seed?.scheduledTaskThreadModes === false ? [] : [environmentId],
        sendModeEnvironments: [environmentId],
      });
      const reportRef = yield* SubscriptionRef.make<DataStorageReport>(
        seed?.storageCleanupReport ?? null,
      );
      const keybindingsRef = yield* SubscriptionRef.make<ReadonlyArray<DataKeybinding>>([]);
      const layoutRef = yield* Ref.make<ReadonlyArray<WorktreeLayoutCommand>>(
        seed?.layoutCommands ?? [],
      );

      const updateProject = (input: DataProjectUpdate) =>
        Ref.update(projectsRef, (projects) =>
          projects.map((project) =>
            project.id === input.projectId
              ? {
                  ...project,
                  ...(input.title !== undefined ? { title: input.title } : {}),
                  ...(input.projectIcon !== undefined ? { projectIcon: input.projectIcon } : {}),
                  ...(input.faviconPath !== undefined ? { faviconPath: input.faviconPath } : {}),
                  ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
                  ...(input.archived !== undefined ? { archived: input.archived } : {}),
                  ...(input.autoPull !== undefined ? { autoPull: input.autoPull } : {}),
                  ...(input.defaultThreadEnvMode !== undefined
                    ? { defaultThreadEnvMode: input.defaultThreadEnvMode }
                    : {}),
                  ...(input.scripts !== undefined ? { scripts: input.scripts } : {}),
                  ...(input.defaultModelSelection !== undefined
                    ? { defaultModelSelection: input.defaultModelSelection }
                    : {}),
                  trackedFolders: [
                    ...project.trackedFolders.filter(
                      (folder) => !input.untrackFolders?.includes(folder.path),
                    ),
                    ...(input.trackFolders ?? []),
                  ],
                }
              : project,
          ),
        );

      const updateTasks = (
        f: (tasks: ReadonlyArray<DataScheduledTask>) => ReadonlyArray<DataScheduledTask>,
      ) => SubscriptionRef.update(tasksRef, (state) => ({ ...state, tasks: f(state.tasks) }));

      return {
        settings: SubscriptionRef.changes(settingsRef),
        providerModels: Effect.succeed(seed?.models ?? MEMORY_MODELS),
        scheduledTaskModelSource: Effect.succeed(seed?.scheduledTaskModelSource ?? null),
        providerSetups: Stream.make(seed?.providerSetups ?? []),
        updateSettings: (patch) =>
          SubscriptionRef.updateAndGet(settingsRef, (current) =>
            applyDataSettingsPatch(current, patch),
          ),
        archiveSnapshot: Effect.map(
          Effect.all([Ref.get(projectsRef), Ref.get(archivedRef)]),
          ([projects, threads]) => ({ projects, threads }),
        ),
        unarchiveThread: ({ threadId }) =>
          Ref.update(archivedRef, (rows) => rows.filter((row) => row.id !== threadId)),
        deleteThread: ({ threadId }) =>
          Ref.update(archivedRef, (rows) => rows.filter((row) => row.id !== threadId)),
        createProject: Effect.fn("SettingsDataApiMemory.createProject")(function* (name: string) {
          const id = memoryProjectId((yield* Ref.get(projectsRef)).length + 1);
          yield* Ref.update(projectsRef, (projects) => [
            ...projects,
            { ...MEMORY_DATA_PROJECT, id, title: name, workspaceRoot: `/workspace/${name}` },
          ]);
          return id;
        }),
        addProject: Effect.fn("SettingsDataApiMemory.addProject")(function* (input: {
          readonly title: string;
          readonly workspaceRoot: string;
        }) {
          const id = memoryProjectId((yield* Ref.get(projectsRef)).length + 1);
          yield* Ref.update(projectsRef, (projects) => [
            ...projects,
            { ...MEMORY_DATA_PROJECT, id, title: input.title, workspaceRoot: input.workspaceRoot },
          ]);
          return id;
        }),
        cloneProject: Effect.fn("SettingsDataApiMemory.cloneProject")(function* (input: {
          readonly title: string;
          readonly remoteUrl: string;
          readonly destinationPath: string;
        }) {
          const id = memoryProjectId((yield* Ref.get(projectsRef)).length + 1);
          yield* Ref.update(projectsRef, (projects) => [
            ...projects,
            {
              ...MEMORY_DATA_PROJECT,
              id,
              title: input.title,
              workspaceRoot: input.destinationPath,
            },
          ]);
          return id;
        }),
        updateProject,
        deleteProject: ({ projectId }) =>
          Ref.update(projectsRef, (projects) => projects.filter((p) => p.id !== projectId)),
        scheduledTasks: SubscriptionRef.changes(tasksRef),
        upsertScheduledTask: (input, secret) =>
          updateTasks((tasks) => {
            const existing = tasks.find((task) => task.id === input.id);
            const upsert = input.schedule;
            const schedule =
              upsert.type === "webhook"
                ? {
                    type: "webhook" as const,
                    signature: upsert.signature
                      ? {
                          header: upsert.signature.header,
                          encoding: upsert.signature.encoding,
                          prefix: upsert.signature.prefix,
                        }
                      : null,
                    ...(upsert.filters ? { filters: upsert.filters } : {}),
                    ...(upsert.dedupe ? { dedupe: upsert.dedupe } : {}),
                    ...(upsert.maxDeliveryAgeMinutes !== undefined
                      ? { maxDeliveryAgeMinutes: upsert.maxDeliveryAgeMinutes }
                      : {}),
                  }
                : upsert;
            const next: DataScheduledTask = {
              ...(existing ?? {
                createdBy: "user",
                creationSource: "web",
                createdAt: MEMORY_TIMESTAMP,
                nextRunAt: null,
                lastRunAt: null,
                lastRunStatus: "never",
                lastRunError: null,
                runCount: 0,
                threadId: null,
              }),
              // The memory server mints a new task's id.
              id: input.id ?? ScheduledTaskId.make(`task-${tasks.length + 1}`),
              title: input.title,
              prompt: input.prompt,
              enabled: input.enabled,
              schedule,
              projectId: input.projectId,
              threadId: input.unbindThread ? null : (input.threadId ?? existing?.threadId ?? null),
              ...(input.threadMode ? { threadMode: input.threadMode } : {}),
              sendMode: input.sendMode ?? existing?.sendMode ?? "queue",
              workspaceStrategy: input.workspaceStrategy,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              updatedAt: MEMORY_TIMESTAMP,
              ...(upsert.type === "webhook"
                ? {
                    webhook: {
                      path: `/hooks/${input.id ?? tasks.length + 1}`,
                      url: null,
                      hasSecret:
                        upsert.signature != null &&
                        (secret !== null || existing?.webhook?.hasSecret === true),
                    },
                  }
                : {}),
              environmentId,
            };
            return existing
              ? tasks.map((task) => (task.id === next.id ? next : task))
              : [...tasks, next];
          }),
        setScheduledTaskEnabled: ({ task: { taskId }, enabled }) =>
          updateTasks((tasks) =>
            tasks.map((task) => (task.id === taskId ? { ...task, enabled } : task)),
          ),
        runScheduledTaskNow: ({ taskId }) =>
          updateTasks((tasks) =>
            tasks.map((task) =>
              task.id === taskId
                ? {
                    ...task,
                    lastRunStatus: "succeeded" as const,
                    lastRunAt: MEMORY_TIMESTAMP,
                    runCount: task.runCount + 1,
                  }
                : task,
            ),
          ),
        deleteScheduledTask: ({ taskId }) =>
          updateTasks((tasks) => tasks.filter((task) => task.id !== taskId)),
        rotateWebhookToken: () => Effect.void,
        webhookDeliveries: ({ taskId }) =>
          Effect.map(SubscriptionRef.get(tasksRef), (state) =>
            state.tasks.some((task) => task.id === taskId && task.schedule.type === "webhook")
              ? [
                  {
                    // The memory server mints its delivery's id.
                    id: ScheduledTaskWebhookDeliveryId.make("delivery-1"),
                    receivedAt: MEMORY_TIMESTAMP,
                    outcome: "accepted",
                    method: "POST",
                    signatureVerified: true,
                    error: null,
                  },
                ]
              : [],
          ),
        processDiagnostics: Effect.succeed({
          serverPid: 4242,
          readAt: MEMORY_TIMESTAMP,
          processCount: 1,
          totalRssBytes: 256 * 1024 ** 2,
          totalCpuPercent: 3.5,
          processes: [
            {
              pid: 4243,
              startTimeMs: 1,
              ppid: 4242,
              status: "S",
              cpuPercent: 3.5,
              rssBytes: 256 * 1024 ** 2,
              elapsed: "01:00",
              command: "node codex app-server",
              depth: 0,
            },
          ],
          error: null,
        }),
        traceDiagnostics: Effect.succeed({
          traceFilePath: "/home/user/.t3/userdata/logs/server.trace.ndjson",
          readAt: MEMORY_TIMESTAMP,
          recordCount: 120,
          parseErrorCount: 0,
          failureCount: 1,
          slowSpanCount: 2,
          slowSpanThresholdMs: 1000,
          topSpans: [
            {
              name: "ws.request",
              count: 100,
              failureCount: 1,
              averageDurationMs: 12,
              maxDurationMs: 900,
            },
          ],
          slowestSpans: [],
          commonFailures: [],
          latestFailures: [
            {
              name: "ws.request",
              cause: "Timed out",
              durationMs: 900,
              endedAt: MEMORY_TIMESTAMP,
            },
          ],
          logs: [],
          error: null,
        }),
        signalProcess: (input) =>
          Effect.succeed(
            asText(msg`Sent ${{ signal: input.signal }} to process ${{ pid: input.pid }}.`),
          ),
        storageCleanupReport: SubscriptionRef.changes(reportRef),
        runStorageCleanup: Effect.gen(function* () {
          const report: StorageCleanupReport = {
            trigger: "manual",
            startedAt: MEMORY_TIMESTAMP,
            finishedAt: MEMORY_TIMESTAMP,
            entries: [],
            counts: { removed: 0, kept: 0, failed: 0 },
            omittedCount: 0,
            bytesFreed: 0,
          };
          yield* SubscriptionRef.set(reportRef, report);
          return report;
        }),
        databaseStorage: Stream.make(seed?.databaseStorage ?? null),
        reclaimDatabaseSpace: Effect.void,
        webhookDelivery: ({ deliveryId }) =>
          Effect.succeed({
            id: deliveryId,
            receivedAt: MEMORY_TIMESTAMP,
            method: "POST",
            outcome: "accepted",
            signatureVerified: true,
            pendingWindow: false,
            missingFields: [],
            error: null,
            query: "",
            headers: { "content-type": "application/json" },
            body: '{"action":"opened"}',
            bodyTruncated: false,
            renderedPrompt: "Handle this webhook",
          }),
        searchThreads: ({ query }) =>
          Effect.succeed(
            (seed?.threads ?? [])
              .filter((thread) => thread.title.toLowerCase().includes(query.trim().toLowerCase()))
              .map((thread) => ({ ...thread, environmentId })),
          ),
        listBranches: () =>
          Effect.succeed({
            refs: [
              { name: "main", isRemote: false, isDefault: true, current: true, worktreePath: null },
              {
                name: "origin/main",
                isRemote: true,
                isDefault: false,
                current: false,
                worktreePath: null,
              },
            ],
            totalCount: 2,
            nextCursor: null,
          }),
        searchImages: ({ query }) =>
          Effect.succeed(
            ["public/favicon.svg", "assets/logo.png"].filter((path) => path.includes(query.trim())),
          ),
        projectFileScripts: () =>
          Effect.succeed({
            status: "valid" as const,
            scripts: [
              {
                name: "Install",
                command: "bun install",
                icon: "configure",
                runOnWorktreeCreate: true,
                async: true,
                runOnSettle: false,
                stopOnSettle: false,
                previewUrl: null,
                autoOpenPreview: false,
              },
            ],
          }),
        keybindings: SubscriptionRef.changes(keybindingsRef),
        setScriptShortcut: ({ scriptId, key }) =>
          SubscriptionRef.update(keybindingsRef, (rules) => [
            ...rules.filter((rule) => rule.command !== `script.${scriptId}.run`),
            ...(key === null ? [] : [{ command: `script.${scriptId}.run`, key }]),
          ]),
        layoutCommands: () => Ref.get(layoutRef),
        approveLayoutCommand: ({ kind, command }) =>
          Ref.updateAndGet(layoutRef, (commands) =>
            commands.map((entry) =>
              entry.kind === kind ? { ...entry, approved: command !== null } : entry,
            ),
          ),
        resourceHistory: ({ windowMs, bucketMs }) =>
          Effect.succeed({
            readAt: MEMORY_TIMESTAMP,
            windowMs,
            bucketMs,
            sampleIntervalMs: 10_000,
            sampleCount: 6,
            totalCpuSeconds: 42,
            buckets: [10, 30, 20].map((cpu, index) => ({
              startedAt: MEMORY_TIMESTAMP,
              avgCpuPercent: cpu,
              maxCpuPercent: cpu + 5 + index,
              maxRssBytes: 200 * 1024 ** 2,
            })),
            processes: [
              {
                key: "4243",
                pid: 4243,
                command: "node codex app-server",
                depth: 0,
                isServerRoot: false,
                currentCpuPercent: 3,
                avgCpuPercent: 12,
                maxCpuPercent: 40,
                cpuSeconds: 30,
                maxRssBytes: 256 * 1024 ** 2,
              },
            ],
            error: null,
          }),
        ...DataResourceMonitorApiFixtures.memory,
        ...DataProjectFoldersApiFixtures.makeMemory((projectId) =>
          Ref.get(projectsRef).pipe(
            Effect.map(
              (projects) =>
                projects.find((project) => project.id === projectId)?.trackedFolders ?? [],
            ),
          ),
        ),
      } satisfies SettingsDataApi["Service"];
    }),
  );
}

export const layerMemory = makeMemory();
