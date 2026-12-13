import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  KEEPERLESS_ROOM_GUARD_MESSAGE,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as BotsService from "../bots/BotsService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ScheduledRoomSend from "./scheduledRoomSend.ts";

const PROJECT = "/repos/web";
const projectId = ProjectId.make("project:web");
const ROOM = ThreadId.make("bot-room:7d88b54f");

/**
 * Runs a task bound to `threadId` once, with the orchestrator standing in as it answers a message into a keeper-less
 * room (its chokepoint, tested in BotsService.test.ts, refuses every turn start there), and reports what was sent where.
 */
const runBoundTask = (threadId: ThreadId, rooms: Record<string, unknown>) =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<string>>([]);
    const botsSent = yield* Ref.make<
      ReadonlyArray<
        BotsService.BotsService["Service"]["send"] extends (input: infer I) => unknown ? I : never
      >
    >([]);
    const sql = yield* SqlClient.SqlClient;
    for (const [project, room] of Object.entries(rooms)) {
      yield* sql`INSERT INTO workflow_store (key, value_json, updated_at)
        VALUES (${`rooms/${project}`}, ${JSON.stringify(room)}, ${"2026-12-13T00:00:00.000Z"})`;
    }
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) =>
              Ref.update(dispatched, (all) => [...all, input.threadId]).pipe(
                Effect.andThen(
                  input.threadId.startsWith("bot-room:")
                    ? Effect.fail(
                        new Orchestrator.OrchestratorCommandRejectedError({
                          commandId: CommandId.make(input.commandId),
                          commandType: "message.dispatch",
                          cause: KEEPERLESS_ROOM_GUARD_MESSAGE,
                        }),
                      )
                    : Effect.succeed({} as never),
                ),
              ) as never,
            getThreadShell: () =>
              Effect.succeed({ projectId, archivedAt: null, deletedAt: null } as never),
            getProjectThreadRecords: () =>
              Effect.succeed({ runs: [], messages: [], turnItems: [] } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          ScheduledRoomSend.layer.pipe(
            Layer.provide(
              Layer.mock(BotsService.BotsService)({
                send: (input) =>
                  Ref.update(botsSent, (all) => [...all, input]).pipe(
                    Effect.as({ runId: "room-run-1", kind: "message" as const, posted: true }),
                  ),
              }),
            ),
          ),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:morning-docs"),
        title: "Morning docs check",
        prompt: "@docs check the README's setup steps",
        enabled: true,
        schedule: { type: "interval", everyMs: 86_400_000 },
        projectId,
        threadId,
        threadMode: "continue",
        workspaceStrategy: { type: "root" },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-5",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      const settled = yield* service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter(
          (current) =>
            current?.lastRunStatus === "succeeded" || current?.lastRunStatus === "failed",
        ),
        Stream.runHead,
      );
      return {
        task: Option.getOrUndefined(settled),
        dispatched: yield* Ref.get(dispatched),
        botsSent: yield* Ref.get(botsSent),
      };
    }).pipe(Effect.provide(layer));
  });

it.effect(
  "a scheduled task into a Bots panel room reaches its bots through bots.send, once per run",
  () =>
    Effect.gen(function* () {
      const { task, dispatched, botsSent } = yield* runBoundTask(ROOM, {
        [PROJECT]: { threadId: ROOM, keeper: false },
      });
      assert.equal(task?.lastRunStatus, "succeeded");
      assert.equal(task?.lastRunError ?? null, null);
      assert.deepStrictEqual(dispatched, []);
      assert.equal(botsSent.length, 1);
      assert.equal(botsSent[0]?.project, PROJECT);
      assert.equal(botsSent[0]?.text, "@docs check the README's setup steps");
      assert.match(botsSent[0]?.idempotencyKey ?? "", /^scheduled-task:task:morning-docs:/u);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a scheduled task into any other thread, a keeper room's among them, is dispatched as before",
  () =>
    Effect.gen(function* () {
      const keeperRoom = ThreadId.make("thread:keeper-room");
      const { task, dispatched, botsSent } = yield* runBoundTask(keeperRoom, {
        [PROJECT]: { threadId: keeperRoom, keeper: true },
      });
      assert.equal(task?.lastRunStatus, "succeeded");
      assert.deepStrictEqual(dispatched, [keeperRoom]);
      assert.deepStrictEqual(botsSent, []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a scheduled task into a room the store no longer names fails, saying to open the room again",
  () =>
    Effect.gen(function* () {
      const { task, dispatched, botsSent } = yield* runBoundTask(ROOM, {});
      assert.equal(task?.lastRunStatus, "failed");
      assert.match(task?.lastRunError ?? "", /open the room again in the Bots panel/u);
      assert.deepStrictEqual(dispatched, []);
      assert.deepStrictEqual(botsSent, []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
