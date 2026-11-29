import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import { runMncodeMigrations } from "../persistence/MncodeMigrations.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotHandoffService from "./BotHandoffService.ts";
import * as BotMemoryService from "./BotMemoryService.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

const makeLayer = (
  stateDir: string,
  mocks?: {
    readonly capturedScheduleUpserts?: Array<ScheduledTaskUpsertInput>;
    readonly capturedThreadLaunches?: Array<{
      readonly initialMessage?: { readonly text: string };
    }>;
    readonly preExistingTasks?: ReadonlyArray<ScheduledTask>;
  },
) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
    stateDir,
    secretsDir: stateDir,
  } as ServerConfig.ServerConfig["Service"]);
  const storedTasks = new Map<ScheduledTaskId, ScheduledTask>(
    (mocks?.preExistingTasks ?? []).map((task) => [task.id, task]),
  );
  const scheduledTaskLayer =
    mocks === undefined
      ? Layer.empty
      : Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          list: () => Effect.succeed({ tasks: Array.from(storedTasks.values()) }),
          upsert: (input) => {
            mocks.capturedScheduleUpserts?.push(input);
            const id = input.id ?? ScheduledTaskId.make(`sched-${storedTasks.size + 1}`);
            const task = {
              id,
              title: input.title,
              prompt: input.prompt,
              enabled: input.enabled ?? true,
              schedule: input.schedule,
              projectId: input.projectId,
              threadId: input.threadId ?? null,
              threadMode: input.threadMode ?? "new_thread",
              workspaceStrategy: input.workspaceStrategy ?? { type: "root" },
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              createdAt: "2026-11-29T00:00:00.000Z",
              updatedAt: "2026-11-29T00:00:00.000Z",
              lastRunAt: null,
              nextRunAt: null,
              lastRunStatus: null,
              lastRunThreadId: null,
              lastRunError: null,
            } as unknown as ScheduledTask;
            storedTasks.set(id, task);
            return Effect.succeed({ task });
          },
          runNow: ({ id }) =>
            Effect.succeed({
              task: storedTasks.get(id)!,
              threadId: ThreadId.make(`thread-run-${id}`),
            } as never),
        });
  const providerLayer =
    mocks === undefined
      ? Layer.empty
      : Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            {
              instanceId: ProviderInstanceId.make("codex"),
              status: "ready",
              enabled: true,
              models: [{ slug: "gpt-5", isDefault: true }],
            },
          ] as never),
        });
  const threadLaunchLayer =
    mocks === undefined
      ? Layer.empty
      : Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) => {
            mocks.capturedThreadLaunches?.push(
              input.initialMessage === undefined
                ? {}
                : { initialMessage: { text: input.initialMessage.text } },
            );
            return Effect.succeed({
              threadId: ThreadId.make(`launched-${mocks.capturedThreadLaunches?.length ?? 1}`),
            } as never);
          },
        });
  const deps = Layer.mergeAll(
    sqlite,
    configLayer,
    NodeCrypto.layer,
    NodeServices.layer,
    scheduledTaskLayer,
    providerLayer,
    threadLaunchLayer,
  );
  const base = Layer.mergeAll(BotStore.layer, BotMemoryService.layer).pipe(
    Layer.provideMerge(deps),
  );
  return Layer.mergeAll(BotService.layer, BotHandoffService.layer).pipe(Layer.provideMerge(base));
};

describe("BotService end-to-end lifecycle, Hatch, multi-project, nested threads & rate cap", () => {
  it.effect(
    "supports CRUD, archive/restore handle reuse, Hatch setup, nested threads, and hourly cap",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bot-svc-" });

          yield* Effect.gen(function* () {
            yield* runMncodeMigrations();
            const bots = yield* BotService.BotService;
            const memory = yield* BotMemoryService.BotMemoryService;
            const handoffs = yield* BotHandoffService.BotHandoffService;

            const hatch = yield* bots.ensureHatchBot();
            assert.equal(hatch.handle, "hatch");
            assert.equal(hatch.template, "hatch");
            assert.equal(hatch.canCreateBots, true);
            const setup = yield* bots.setupHatchHealthchecks({ botId: hatch.id });
            assert.equal(setup.routines.length, 2);
            const hatchPlaybooks = yield* memory.listPlaybooks(hatch);
            assert.deepEqual(
              hatchPlaybooks.map((p) => p.slug),
              ["friction-scan", "waste-audit"],
            );

            const projA = ProjectId.make("proj-a");
            const projB = ProjectId.make("proj-b");
            const projC = ProjectId.make("proj-c");
            const worker = yield* bots.create({
              name: "Release Scout",
              rolePrompt: "Check releases across projA and projB.",
              assignedProjectIds: [projA, projB],
            });
            assert.equal(worker.handle, "release-scout");
            assert.deepEqual(worker.assignedProjectIds, [projA, projB]);

            const main = yield* bots.ensureMainThread({ botId: worker.id, projectId: projA });
            const child = yield* bots.launchThread({
              botId: worker.id,
              projectId: projB,
              title: "Check projB",
            });
            assert.equal(child.link.parentThreadId, main.threadId);
            assert.equal((yield* bots.listThreads(worker.id)).length, 2);

            const deniedExit = yield* Effect.exit(
              bots.launchThread({ botId: worker.id, projectId: projC, title: "Out of scope" }),
            );
            assert.isTrue(Exit.isFailure(deniedExit));

            const archived = yield* bots.update({ botId: worker.id, archived: true });
            assert.isNotNull(archived.archivedAt);
            const replacement = yield* bots.create({
              name: "Release Scout v2",
              handle: "release-scout",
              rolePrompt: "Replacement scout.",
            });
            assert.equal(replacement.handle, "release-scout");
            const restoreCollision = yield* Effect.exit(
              bots.update({ botId: worker.id, archived: false }),
            );
            assert.isTrue(Exit.isFailure(restoreCollision));

            yield* bots.updateSettings({ maxAutonomousRunsPerHour: 2 });
            const h1 = yield* handoffs.create({
              fromBotId: hatch.id,
              toBotIdOrHandle: replacement.handle,
              sourceThreadId: ThreadId.make("t-1"),
              prompt: "Task 1",
            });
            yield* handoffs.cancel({ handoffId: h1.id });
            const h2 = yield* handoffs.create({
              fromBotId: hatch.id,
              toBotIdOrHandle: replacement.handle,
              sourceThreadId: ThreadId.make("t-2"),
              prompt: "Task 2",
            });
            yield* handoffs.cancel({ handoffId: h2.id });
            const thirdExit = yield* Effect.exit(
              handoffs.create({
                fromBotId: hatch.id,
                toBotIdOrHandle: replacement.handle,
                sourceThreadId: ThreadId.make("t-3"),
                prompt: "Task 3 exceeds cap",
              }),
            );
            assert.isTrue(Exit.isFailure(thirdExit));

            const listed = yield* bots.list();
            assert.equal(listed.bots.length, 2);

            // B-06: Deleting a bot cleans up its memoryRoot directory on disk.
            const workerMemoryRoot = worker.memoryRoot;
            assert.isTrue(yield* fs.exists(workerMemoryRoot));
            assert.isTrue(yield* bots.delete(worker.id));
            assert.isFalse(yield* fs.exists(workerMemoryRoot));
          }).pipe(Effect.provide(makeLayer(tmpDir)));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces Hatch read-only healthchecks (B-01), launch/routine rate caps & parent handoff depth (B-02), and routine ownership & prompt delimiters (B-08)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bot-sec-" });
          const capturedScheduleUpserts: Array<ScheduledTaskUpsertInput> = [];
          const capturedThreadLaunches: Array<{
            readonly initialMessage?: { readonly text: string };
          }> = [];
          const foreignUserTaskId = ScheduledTaskId.make("user-owned-task");
          const preExistingTasks = [
            {
              id: foreignUserTaskId,
              title: "User personal task",
              prompt: "Do user work",
            } as unknown as ScheduledTask,
          ];

          yield* Effect.gen(function* () {
            yield* runMncodeMigrations();
            const bots = yield* BotService.BotService;
            const memory = yield* BotMemoryService.BotMemoryService;
            const handoffs = yield* BotHandoffService.BotHandoffService;

            const projA = ProjectId.make("proj-a");
            const hatch = yield* bots.ensureHatchBot();
            const workerA = yield* bots.create({
              name: "Worker A",
              rolePrompt: "# Worker A role",
              assignedProjectIds: [projA],
            });
            const workerB = yield* bots.create({
              name: "Worker B",
              rolePrompt: "# Worker B role",
              assignedProjectIds: [projA],
            });

            // B-01: setupHatchHealthchecks rejects non-Hatch bots and schedules Hatch routines in approval-required/plan.
            const nonHatchSetupExit = yield* Effect.exit(
              bots.setupHatchHealthchecks({ botId: workerA.id, projectId: projA }),
            );
            assert.isTrue(Exit.isFailure(nonHatchSetupExit));

            const hatchSetup = yield* bots.setupHatchHealthchecks({
              botId: hatch.id,
              projectId: projA,
            });
            assert.equal(hatchSetup.routines.length, 2);
            assert.equal(capturedScheduleUpserts.length, 2);
            for (const scheduled of capturedScheduleUpserts) {
              assert.equal(scheduled.runtimeMode, "approval-required");
              assert.equal(scheduled.interactionMode, "plan");
            }

            // B-08: Routine ownership check blocks hijacking another bot's or non-bot user's scheduledTaskId.
            const botARoutine = yield* bots.upsertRoutine({
              botId: workerA.id,
              title: "Worker A daily",
              prompt: "Check build",
              projectId: projA,
              schedule: { type: "fixed_time", timeOfDay: "08:00", weekdays: [1] },
            });
            const hijackBotTaskExit = yield* Effect.exit(
              bots.upsertRoutine({
                botId: workerB.id,
                scheduledTaskId: botARoutine.scheduledTaskId,
                title: "Hijacked",
                prompt: "Steal schedule",
                projectId: projA,
                schedule: { type: "fixed_time", timeOfDay: "08:00", weekdays: [1] },
              }),
            );
            assert.isTrue(Exit.isFailure(hijackBotTaskExit));

            const hijackUserTaskExit = yield* Effect.exit(
              bots.upsertRoutine({
                botId: workerB.id,
                scheduledTaskId: foreignUserTaskId,
                title: "Hijack user task",
                prompt: "Steal user task",
                projectId: projA,
                schedule: { type: "fixed_time", timeOfDay: "08:00", weekdays: [1] },
              }),
            );
            assert.isTrue(Exit.isFailure(hijackUserTaskExit));

            // B-08: launchThread wraps prompt with explicit trust-boundary delimiters.
            yield* memory.writeFile(workerA, {
              relativePath: "MEMORY.md",
              content: "- Remember release checklist",
            });
            yield* bots.launchThread({
              botId: workerA.id,
              projectId: projA,
              prompt: "Audit PR #42",
            });
            const lastLaunchPrompt = capturedThreadLaunches.at(-1)?.initialMessage?.text ?? "";
            assert.include(lastLaunchPrompt, '<bot_identity trust="trusted">');
            assert.include(lastLaunchPrompt, '<bot_memory trust="untrusted_data">');
            assert.include(lastLaunchPrompt, '<task_prompt trust="untrusted_input">');

            // B-02: launchThread (with enforceRateLimit) and runRoutineTest enforce maxAutonomousRunsPerHour.
            yield* bots.updateSettings({ maxAutonomousRunsPerHour: 2 });
            yield* bots.launchThread(
              { botId: workerA.id, projectId: projA, prompt: "Auto 1" },
              { enforceRateLimit: true, autonomousSource: "routine" },
            );
            yield* bots.runRoutineTest({
              botId: workerA.id,
              scheduledTaskId: botARoutine.scheduledTaskId,
            });
            const cappedLaunchExit = yield* Effect.exit(
              bots.launchThread(
                { botId: workerA.id, projectId: projA, prompt: "Auto 3 should fail" },
                { enforceRateLimit: true, autonomousSource: "routine" },
              ),
            );
            assert.isTrue(Exit.isFailure(cappedLaunchExit));

            // B-02: Omitting parentHandoffId on a handoff target thread still auto-resolves depth & enforces BOT_MAX_HANDOFF_DEPTH (4).
            yield* bots.updateSettings({ maxAutonomousRunsPerHour: 50 });
            const w3 = yield* bots.create({ name: "Worker C", rolePrompt: "C" });
            const w4 = yield* bots.create({ name: "Worker D", rolePrompt: "D" });
            const w5 = yield* bots.create({ name: "Worker E", rolePrompt: "E" });
            const w6 = yield* bots.create({ name: "Worker F", rolePrompt: "F" });
            const chainBots = [workerA, workerB, w3, w4, w5, w6];
            let currentSourceThread = ThreadId.make("t-handoff-root");
            for (let hop = 0; hop < 4; hop += 1) {
              const nextThread = ThreadId.make(`t-handoff-hop-${hop + 1}`);
              const created = yield* handoffs.create({
                fromBotId: chainBots[hop]!.id,
                toBotIdOrHandle: chainBots[hop + 1]!.id,
                sourceThreadId: currentSourceThread,
                prompt: `Hop ${hop + 1}`,
                // Deliberately omit parentHandoffId on hops > 0 to prove server auto-resolves it.
              });
              assert.equal(created.depth, hop + 1);
              yield* handoffs.start({ handoffId: created.id, targetThreadId: nextThread });
              currentSourceThread = nextThread;
            }
            const depth5Exit = yield* Effect.exit(
              handoffs.create({
                fromBotId: w5.id,
                toBotIdOrHandle: w6.id,
                sourceThreadId: currentSourceThread,
                prompt: "Depth 5 must be rejected even when parentHandoffId is omitted",
              }),
            );
            assert.isTrue(Exit.isFailure(depth5Exit));
          }).pipe(
            Effect.provide(
              makeLayer(tmpDir, {
                capturedScheduleUpserts,
                capturedThreadLaunches,
                preExistingTasks,
              }),
            ),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
