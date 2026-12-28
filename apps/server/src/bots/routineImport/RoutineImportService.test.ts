import { assert, it } from "@effect/vitest";
import { BotError, type Bot } from "@t3tools/contracts/bots";
import { BotId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ROUTINE_SELF_EXPORT_FORMAT } from "@t3tools/contracts/routineImport";
import {
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { scheduledTaskIdForCommand } from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as BotService from "../BotService.ts";
import * as RoutineImportService from "./RoutineImportService.ts";

const botId = BotId.make("bot:t3-a");
const bot: Bot = {
  id: botId,
  name: "Helper",
  kind: "personal",
  owner: "owner",
  instructions: "",
  rulesRev: 1,
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku-4-5" },
  runtimeMode: "approval-required",
  projectId: ProjectId.make("project-bots"),
  workspaceStrategy: { type: "root" },
  toolPolicy: { mcpServers: [], allow: [], deny: [] },
  wake: { mentions: true, directMessages: true, routines: true },
  enabled: true,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const exportText = JSON.stringify({
  format: ROUTINE_SELF_EXPORT_FORMAT,
  bot: { id: "grok-a", name: "Synthetic Bot" },
  routines: [
    {
      automation_id: "r-1",
      name: "Morning digest",
      enabled: true,
      instruction: "Post the secret morning digest.",
      trigger: { type: "schedule", cron: "30 9 * * 1-5", timezone: "America/Denver" },
    },
    {
      automation_id: "r-2",
      name: "Listen",
      enabled: true,
      instruction: "Answer.",
      trigger: { type: "slack_message" },
    },
  ],
});

const input = { selfExports: [exportText], mappings: [{ sourceBotId: "grok-a", botId }] };

const makeLayer = (options: { readonly recordsOwner: boolean; readonly botsOff?: boolean }) =>
  Effect.gen(function* () {
    const tasks = yield* Ref.make(new Map<string, ScheduledTask>());
    const upserts = yield* Ref.make<Array<ScheduledTaskUpsertInput>>([]);
    const scheduled = Layer.mock(ScheduledTaskService.ScheduledTaskService)({
      list: () => Ref.get(tasks).pipe(Effect.map((all) => ({ tasks: [...all.values()] }))),
      upsert: (task) =>
        Effect.gen(function* () {
          yield* Ref.update(upserts, (all) => [...all, task]);
          const id = scheduledTaskIdForCommand(task.commandId!);
          const { botId: owner, timeZone, ...rest } = task;
          const saved = {
            ...rest,
            id,
            ...(options.recordsOwner && owner !== undefined ? { botId: owner } : {}),
            ...(timeZone === undefined ? {} : { timeZone }),
          } as unknown as ScheduledTask;
          yield* Ref.update(tasks, (all) => new Map(all).set(id, saved));
          return { task: saved };
        }),
      delete: ({ id }) =>
        Ref.update(tasks, (all) => {
          const next = new Map(all);
          next.delete(id);
          return next;
        }).pipe(Effect.as({ id })),
    });
    const bots = Layer.mock(BotService.BotService)({
      list: () =>
        options.botsOff === true
          ? Effect.fail(new BotError({ reason: "disabled-in-settings", message: "Bots are off." }))
          : Effect.succeed({ bots: [bot] }),
    });
    return {
      tasks,
      upserts,
      layer: RoutineImportService.layer.pipe(Layer.provide(Layer.mergeAll(scheduled, bots))),
    };
  });

it.layer(SqlitePersistence.layerMemory)("RoutineImportService", (it) => {
  it.effect("creates routines disabled, owned by the mapped bot, audited, and only once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const world = yield* makeLayer({ recordsOwner: true });
      const result = yield* Effect.gen(function* () {
        const importer = yield* RoutineImportService.RoutineImportService;
        const dryRun = yield* importer.plan(input);
        assert.deepStrictEqual(
          dryRun.bots[0]?.items.map((item) => item.action),
          ["create", "attention"],
        );
        assert.strictEqual((yield* Ref.get(world.upserts)).length, 0);
        const applied = yield* importer.apply(input);
        const again = yield* importer.apply(input);
        return { applied, again };
      }).pipe(Effect.provide(world.layer));

      const [upsert, ...others] = yield* Ref.get(world.upserts);
      assert.strictEqual(others.length, 0);
      assert.deepInclude(upsert, {
        title: "Morning digest",
        prompt: "Post the secret morning digest.",
        enabled: false,
        botId,
        timeZone: "America/Denver",
        projectId: bot.projectId,
        modelSelection: bot.modelSelection,
        runtimeMode: bot.runtimeMode,
        schedule: { type: "fixed_time", timeOfDay: "09:30", weekdays: [1, 2, 3, 4, 5] },
      });
      const taskId = result.applied.created[0]!.taskId;
      assert.deepStrictEqual(result.applied.created, [{ sourceId: "r-1", taskId, botId }]);
      assert.deepStrictEqual(result.again.created, []);
      assert.strictEqual(result.again.plan.bots[0]?.items[0]?.reason, "already_imported");

      const audit = yield* sql<{ kind: string; subject: string; outcome: string }>`
        SELECT kind, subject, outcome FROM bot_audit WHERE bot_id = ${botId}
      `;
      assert.deepStrictEqual(
        audit.map((row) => ({ ...row })),
        [{ kind: "admin", subject: `routine:import:${taskId}`, outcome: "ok" }],
      );
      const leaked =
        yield* sql`SELECT 1 FROM bot_audit WHERE subject LIKE '%secret%' OR ref LIKE '%secret%'`;
      assert.strictEqual(leaked.length, 0);
    }),
  );

  it.effect(
    "refuses, and removes what it made, when this server can't record a routine's bot",
    () =>
      Effect.gen(function* () {
        const world = yield* makeLayer({ recordsOwner: false });
        const exit = yield* Effect.exit(
          RoutineImportService.RoutineImportService.use((importer) => importer.apply(input)).pipe(
            Effect.provide(world.layer),
          ),
        );
        assert.isTrue(Exit.isFailure(exit));
        assert.strictEqual((yield* Ref.get(world.tasks)).size, 0);
      }),
  );

  it.effect("is off while bots are off", () =>
    Effect.gen(function* () {
      const world = yield* makeLayer({ recordsOwner: true, botsOff: true });
      const exit = yield* Effect.exit(
        RoutineImportService.RoutineImportService.use((importer) => importer.plan(input)).pipe(
          Effect.provide(world.layer),
        ),
      );
      assert.isTrue(Exit.isFailure(exit));
    }),
  );
});
