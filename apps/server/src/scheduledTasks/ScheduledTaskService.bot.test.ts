import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { BotId, BotProfile, ScheduledTaskUpsertInput } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as BotService from "../bots/BotService.ts";
import * as BotStore from "../bots/BotStore.ts";
import * as TeamStore from "../bots/TeamStore.ts";
import * as UnattendedBudgetService from "../bots/UnattendedBudgetService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const decodeProfile = Schema.decodeUnknownSync(BotProfile);

const botProfile = (id: string, enabled = true): BotProfile =>
  decodeProfile({
    id,
    name: "Night Watch",
    enabled,
    projectId: "project-1",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    approvalMode: "auto-safe",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });

const unattendedBotProfile = (id: string, over: Record<string, unknown> = {}): BotProfile =>
  decodeProfile({
    id,
    name: "Night Watch",
    enabled: true,
    projectId: "project-1",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    approvalMode: "auto-safe",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    unattendedProfile: {
      enabled: true,
      integrationAccess: "read_only",
      maxRunsPerDay: 10,
      maxDurationMinutes: 15,
      maxConcurrentRuns: 1,
      requireApprovalForExternalWrites: true,
      ...over,
    },
  });

const launchedMessages: Array<{
  text: string;
  freshContext?: boolean;
  runtimeMode?: string | undefined;
}> = [];
const sentMessages: Array<{ text: string; freshContext: boolean | undefined }> = [];
const dispatches: Array<Record<string, unknown>> = [];
const interrupts: Array<{
  threadId: string;
  runId?: string | undefined;
  reason?: string | undefined;
}> = [];
const reportFires: Array<{
  readonly dedupeKey: string;
  readonly outcome: string;
  readonly summary: string;
  readonly threadId: string | null;
  readonly evidence: ReadonlyArray<{ readonly kind: string; readonly reference: string }>;
}> = [];
let reportFired: Deferred.Deferred<void> | null = null;
let interruptFired: Deferred.Deferred<void> | null = null;
let lastSentMessageId: string | null = null;
let assistantTextForRun = "Shipped the fixes.";
let sendShouldFail = false;
let runStatusForDeadline = "running";
let lastBaseDir = "";

const botLayer = (baseDir: string) => {
  const botStoreLayer = BotStore.layer.pipe(
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
  const teamStoreLayer = TeamStore.layer.pipe(
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
  const threadManagementMock = Layer.mock(ThreadManagementService.ThreadManagementService)({
    sendToThread: (input) =>
      Effect.sync(() => {
        lastSentMessageId = input.messageId as string;
        sentMessages.push({
          text: input.text,
          freshContext: input.freshContext,
        });
        if (sendShouldFail) {
          throw new Error("dispatch exploded");
        }
        return undefined as never;
      }),
    getThreadShell: () =>
      Effect.succeed({
        projectId: "project-1",
        deletedAt: null,
        archivedAt: null,
      } as never),
    getProjectThreadRecords: (_thread, keys) =>
      Effect.succeed({
        runs:
          (keys as ReadonlyArray<string>).includes("runs") && lastSentMessageId !== null
            ? [{ id: "run-1", userMessageId: lastSentMessageId, status: runStatusForDeadline }]
            : [],
        turnItems: (keys as ReadonlyArray<string>).includes("turnItems")
          ? [{ type: "assistant_message", text: assistantTextForRun }]
          : [],
        messages: [],
      } as never),
    waitForThread: () =>
      Effect.succeed({
        run: { id: "run-1", status: "completed" },
      } as never),
    interruptThread: (input) =>
      Effect.sync(() => {
        interrupts.push({
          threadId: input.threadId as string,
          runId: input.runId as string | undefined,
          reason: input.reason,
        });
        runStatusForDeadline = "interrupted";
        if (interruptFired !== null) {
          Deferred.doneUnsafe(interruptFired, Exit.void);
        }
        return { type: "interrupt_requested" } as never;
      }),
  });
  const budgetLayer = UnattendedBudgetService.layer.pipe(
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
  const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
    getSettings: Effect.succeed({
      ...DEFAULT_SERVER_SETTINGS,
      botUnattendedProfileEnabled: true,
    }),
  });
  const hookLayer = BotService.botHookLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        botStoreLayer,
        teamStoreLayer,
        budgetLayer,
        settingsLayer,
        threadManagementMock,
        Layer.mock(Orchestrator.OrchestratorV2)({
          dispatch: (command) =>
            Effect.sync(() => void dispatches.push(command as Record<string, unknown>) as never),
        }),
      ),
    ),
  );
  const serviceLayer = ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Scheduler.layer,
        ManagedPolicy.layerTest(),
        hookLayer,
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Effect.sync(() => {
              if (input.initialMessage?.messageId !== undefined) {
                lastSentMessageId = input.initialMessage.messageId as string;
              }
              launchedMessages.push({
                text: input.initialMessage?.text ?? "",
                runtimeMode: input.runtimeMode as string | undefined,
              });
              return {
                threadId: `thread-${launchedMessages.length}`,
              } as unknown as ThreadLaunchService.ThreadLaunchResult;
            }),
          isNonGitProject: () => Effect.succeed(false),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        threadManagementMock,
        Layer.succeed(ScheduledTaskService.ScheduledTaskRunReportHook, {
          onTaskRunFinished: (input) =>
            Effect.gen(function* () {
              reportFires.push({
                dedupeKey: input.dedupeKey,
                outcome: input.outcome,
                summary: input.summary,
                threadId: input.threadId as string | null,
                evidence: input.evidence,
              });
              if (reportFired !== null) {
                Deferred.doneUnsafe(reportFired, Exit.void);
              }
            }),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      ),
    ),
  );
  return Layer.merge(serviceLayer, botStoreLayer);
};

const input = {
  commandId: "bot-task",
  title: "Bot task",
  prompt: "Run the checks.",
  enabled: true,
  projectId: "project-1",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
};

const withBotServices = <A, E>(
  body: Effect.Effect<
    A,
    E,
    ScheduledTaskService.ScheduledTaskService | BotStore.BotStore | FileSystem.FileSystem
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-taskbot-" });
    launchedMessages.length = 0;
    sentMessages.length = 0;
    dispatches.length = 0;
    interrupts.length = 0;
    reportFires.length = 0;
    reportFired = yield* Deferred.make<void>();
    interruptFired = yield* Deferred.make<void>();
    lastSentMessageId = null;
    assistantTextForRun = "Shipped the fixes.";
    sendShouldFail = false;
    runStatusForDeadline = "running";
    lastBaseDir = baseDir;
    return yield* body.pipe(Effect.provide(botLayer(baseDir)));
  }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  );

it.effect("rejects an upsert naming a bot that does not exist", () =>
  withBotServices(
    Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const error = yield* service
        .upsert(
          yield* decodeInput({
            ...input,
            schedule: { type: "interval", everyMs: 60_000 },
            botId: "ghost-bot",
          }),
        )
        .pipe(Effect.flip);
      expect(error.message).toBe("Bot not found.");
    }),
  ),
);

it.effect("wraps the launch prompt and tags the thread for a bot task", () =>
  withBotServices(
    Effect.gen(function* () {
      const store = yield* BotStore.BotStore;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* store.write(botProfile("night-watch"), "Stand guard.");
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          botId: "night-watch",
        }),
      );
      expect(created.task.botId).toBe("night-watch");
      expect(created.task.blockedByBot).toBeUndefined();

      yield* service.runNow({ id: created.task.id });
      expect(launchedMessages).toHaveLength(1);
      expect(launchedMessages[0]?.text).toBe(
        'You are "Night Watch", a SimplyCode bot. Follow these standing instructions:\n\nStand guard.\n\n## Your memory\nThis is your MEMORY.md, kept between runs. When you learn something worth keeping (a user preference, a project fact, a lesson from a mistake), save it with the update_bot_memory tool (on the t3-code MCP server; if your MCP tools are listed separately, look there). Keep it short and current.\n\n(empty)\n\n--- end of standing instructions ---\n\nRun the checks.',
      );
      const tag = dispatches.find((command) => command.type === "thread.tag.set");
      expect(tag?.tag).toBe("bot:night-watch");
    }),
  ),
);

it.effect("wraps only new-thread and fresh-session sends for a bound task", () =>
  withBotServices(
    Effect.gen(function* () {
      const store = yield* BotStore.BotStore;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* store.write(botProfile("night-watch"), "Stand guard.");
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          botId: "night-watch",
          threadId: "thread-bound",
          threadMode: "continue",
        }),
      );

      yield* service.runNow({ id: created.task.id });
      expect(sentMessages[0]?.text).toBe("Run the checks.");
      expect(sentMessages[0]?.freshContext).toBeUndefined();

      yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          botId: "night-watch",
          threadId: "thread-bound",
          threadMode: "fresh_session",
        }),
      );
      yield* service.runNow({ id: created.task.id });
      expect(sentMessages[1]?.text).toContain("Stand guard.");
      expect(sentMessages[1]?.freshContext).toBe(true);
    }),
  ),
);

it.effect("blocks a task whose bot is disabled until it is re-enabled", () =>
  withBotServices(
    Effect.gen(function* () {
      const store = yield* BotStore.BotStore;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* store.write(botProfile("night-watch", false));
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          botId: "night-watch",
        }),
      );
      const listed = yield* service.list();
      expect(listed.tasks[0]?.blockedByBot).toBe("Its bot is disabled.");

      const blocked = yield* service.runNow({ id: created.task.id }).pipe(Effect.flip);
      expect(blocked.message).toBe("Its bot is disabled.");
      expect(launchedMessages).toHaveLength(0);
      expect(sentMessages).toHaveLength(0);

      const { bot } = yield* store.get(BotId.make("night-watch"));
      const {
        soulBytes: _soulBytes,
        memoryBytes: _memoryBytes,
        skills: _skills,
        threadTag: _threadTag,
        ...profile
      } = bot;
      yield* store.write({ ...profile, enabled: true });
      const fired = yield* service.runNow({ id: created.task.id });
      expect(fired.task.lastRunStatus).toBe("succeeded");
      expect(launchedMessages).toHaveLength(1);
    }),
  ),
);

it.effect("fires the run report hook with delivered classification and thread evidence", () =>
  withBotServices(
    Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      yield* service.runNow({ id: created.task.id });
      expect(reportFired).not.toBeNull();
      yield* Deferred.await(reportFired!);
      expect(reportFires).toHaveLength(1);
      const fire = reportFires[0]!;
      expect(fire.outcome).toBe("delivered");
      expect(fire.dedupeKey).toMatch(
        new RegExp(`^scheduled_task:${created.task.id}:.+:delivered$`),
      );
      expect(fire.threadId).not.toBeNull();
      expect(fire.evidence.some((entry) => entry.kind === "thread")).toBe(true);
    }),
  ),
);

it.effect("classifies a nothing_new final message as nothing_new", () =>
  withBotServices(
    Effect.gen(function* () {
      assistantTextForRun = "Scan complete.\n[nothing_new]";
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      yield* service.runNow({ id: created.task.id });
      yield* Deferred.await(reportFired!);
      expect(reportFires[0]?.outcome).toBe("nothing_new");
      expect(reportFires[0]?.dedupeKey.endsWith(":nothing_new")).toBe(true);
    }),
  ),
);

it.effect("fires the run report hook with failed classification on dispatch failure", () =>
  withBotServices(
    Effect.gen(function* () {
      sendShouldFail = true;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          threadId: "thread-bound",
          threadMode: "continue",
        }),
      );
      yield* service.runNow({ id: created.task.id }).pipe(Effect.ignore);
      yield* Deferred.await(reportFired!);
      const fire = reportFires[0]!;
      expect(fire.outcome).toBe("failed");
      expect(fire.dedupeKey.endsWith(":failed")).toBe(true);
    }),
  ),
);

it.effect("a run past the daily budget never dispatches and the denial is visible", () =>
  withBotServices(
    Effect.gen(function* () {
      const store = yield* BotStore.BotStore;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* store.write(
        unattendedBotProfile("night-watch", { maxRunsPerDay: 1, maxConcurrentRuns: 10 }),
        "Stand guard.",
      );
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          botId: "night-watch",
        }),
      );
      const first = yield* service.runNow({ id: created.task.id });
      expect(first.task.lastRunStatus).toBe("succeeded");
      expect(launchedMessages).toHaveLength(1);

      const second = yield* service.runNow({ id: created.task.id }).pipe(Effect.flip);
      expect(second.message).toContain("already ran 1 times in the last 24 hours");
      // Nothing launched: admission consumed the whole budget on the first run.
      expect(launchedMessages).toHaveLength(1);
    }),
  ),
);

it.effect("a recurring bound-thread task counts every occurrence in the ledger", () =>
  withBotServices(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const store = yield* BotStore.BotStore;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* store.write(
        unattendedBotProfile("night-watch", { maxRunsPerDay: 10, maxConcurrentRuns: 10 }),
        "Stand guard.",
      );
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          botId: "night-watch",
          threadId: "thread-bound",
          threadMode: "continue",
        }),
      );
      yield* service.runNow({ id: created.task.id });
      // The occurrence key derives from the fire time; distinct ticks are distinct occurrences.
      yield* TestClock.adjust("1 minute");
      yield* service.runNow({ id: created.task.id });
      expect(sentMessages).toHaveLength(2);
      const ledger = JSON.parse(
        yield* fs.readFileString(lastBaseDir + "/unattended-budgets/night-watch.json"),
      ) as { runTimestampsMs: Array<number> };
      expect(ledger.runTimestampsMs).toHaveLength(2);
    }),
  ),
);

it.effect("a failed dispatch refunds the budget so the retried occurrence can run", () =>
  withBotServices(
    Effect.gen(function* () {
      const store = yield* BotStore.BotStore;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* store.write(
        unattendedBotProfile("night-watch", { maxRunsPerDay: 1, maxConcurrentRuns: 10 }),
        "Stand guard.",
      );
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          botId: "night-watch",
          threadId: "thread-bound",
          threadMode: "continue",
        }),
      );
      sendShouldFail = true;
      yield* service.runNow({ id: created.task.id }).pipe(Effect.ignore);
      expect(sentMessages).toHaveLength(1);

      // The failed dispatch refunded the only daily slot: the retry admits.
      sendShouldFail = false;
      const retry = yield* service.runNow({ id: created.task.id });
      expect(retry.task.lastRunStatus).toBe("succeeded");
      expect(sentMessages).toHaveLength(2);
    }),
  ),
);

it.effect("the profile ceiling narrows the launched runtime mode", () =>
  withBotServices(
    Effect.gen(function* () {
      const store = yield* BotStore.BotStore;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* store.write(unattendedBotProfile("night-watch"), "Stand guard.");
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          botId: "night-watch",
        }),
      );
      yield* service.runNow({ id: created.task.id });
      expect(launchedMessages).toHaveLength(1);
      // The task asks for full-access; the read-only profile ceiling wins.
      expect(launchedMessages[0]?.runtimeMode).toBe("approval-required");
    }),
  ),
);

it.effect("a run past its duration budget is interrupted at the deadline", () =>
  withBotServices(
    Effect.gen(function* () {
      const store = yield* BotStore.BotStore;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* store.write(
        unattendedBotProfile("night-watch", { maxDurationMinutes: 15 }),
        "Stand guard.",
      );
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          botId: "night-watch",
        }),
      );
      yield* service.runNow({ id: created.task.id });
      expect(launchedMessages).toHaveLength(1);

      yield* TestClock.adjust("14 minutes");
      yield* Effect.yieldNow;
      expect(interrupts).toHaveLength(0);
      yield* TestClock.adjust("2 minutes");
      yield* Deferred.await(interruptFired!);
      expect(interrupts).toHaveLength(1);
      expect(interrupts[0]?.reason).toContain("15-minute duration limit");
      expect(interrupts[0]?.runId).toBe("run-1");
    }),
  ),
);

it.effect("the deadline timer no-ops when the run already finished", () =>
  withBotServices(
    Effect.gen(function* () {
      const store = yield* BotStore.BotStore;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* store.write(
        unattendedBotProfile("night-watch", { maxDurationMinutes: 15 }),
        "Stand guard.",
      );
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "interval", everyMs: 60_000 },
          botId: "night-watch",
        }),
      );
      yield* service.runNow({ id: created.task.id });
      expect(launchedMessages).toHaveLength(1);

      // The run reached a terminal state long before the deadline.
      runStatusForDeadline = "completed";
      yield* TestClock.adjust("20 minutes");
      for (let index = 0; index < 8; index += 1) {
        yield* Effect.yieldNow;
      }
      expect(interrupts).toHaveLength(0);
    }),
  ),
);
