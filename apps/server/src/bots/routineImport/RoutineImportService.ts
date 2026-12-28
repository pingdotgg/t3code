import {
  RoutineImportError,
  type RoutineImportApplyResult,
  type RoutineImportInput,
  type RoutineImportPlan,
} from "@t3tools/contracts/routineImport";
import { type BotId, type ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as BotService from "../BotService.ts";
import { importCommandId, planRoutineImport, routineInstructions } from "./routineImportPlan.ts";

export class RoutineImportService extends Context.Service<
  RoutineImportService,
  {
    /** The dry run: changes nothing. */
    readonly plan: (
      input: RoutineImportInput,
    ) => Effect.Effect<RoutineImportPlan, RoutineImportError>;
    /**
     * Creates the plan's routines, disabled, for their mapped bots. Routines an earlier apply made
     * are skipped, so applying twice is safe and never resets one its owner has since changed.
     */
    readonly apply: (
      input: RoutineImportInput,
    ) => Effect.Effect<RoutineImportApplyResult, RoutineImportError>;
  }
>()("t3/bots/routineImport/RoutineImportService") {}

const failed = (message: string) => (cause: unknown) =>
  new RoutineImportError({
    message:
      typeof cause === "object" && cause !== null && "message" in cause
        ? `${message} ${String(cause.message)}`
        : message,
    cause,
  });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const bots = yield* BotService.BotService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;

  const planFor = Effect.fnUntraced(function* (input: RoutineImportInput) {
    const { bots: known } = yield* bots
      .list()
      .pipe(Effect.mapError(failed("Could not list bots.")));
    const { tasks } = yield* scheduledTasks
      .list()
      .pipe(Effect.mapError(failed("Could not list routines.")));
    const plan = planRoutineImport(input, {
      mappings: input.mappings,
      knownBotIds: new Set(known.map((bot) => bot.id)),
      existingTaskIds: new Set(tasks.map((task) => task.id)),
    });
    return { plan, known };
  });

  const plan: RoutineImportService["Service"]["plan"] = Effect.fn("RoutineImportService.plan")(
    function* (input) {
      return (yield* planFor(input)).plan;
    },
  );

  const audit = Effect.fn("RoutineImportService.audit")(
    function* (botId: BotId, taskId: ScheduledTaskId) {
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
        VALUES (${at}, ${botId}, NULL, NULL, 'admin', ${`routine:import:${taskId}`}, 'ok', NULL)
      `;
    },
    Effect.mapError(failed("Could not record the import.")),
  );

  const apply: RoutineImportService["Service"]["apply"] = Effect.fn("RoutineImportService.apply")(
    function* (input) {
      const { plan: before, known } = yield* planFor(input);
      const created: Array<RoutineImportApplyResult["created"][number]> = [];
      const instructions = routineInstructions(input);
      for (const planned of before.bots) {
        const owner = known.find((bot) => bot.id === planned.botId);
        if (owner === undefined) continue;
        for (const item of planned.items) {
          const prompt = instructions.get(item.sourceId);
          if (item.action !== "create" || item.schedule === undefined || prompt === undefined) {
            continue;
          }
          const { task } = yield* scheduledTasks
            .upsert({
              commandId: importCommandId(owner.id, item.sourceId),
              title: item.name,
              prompt,
              enabled: false,
              schedule: item.schedule,
              projectId: owner.projectId,
              workspaceStrategy: owner.workspaceStrategy,
              modelSelection: owner.modelSelection,
              runtimeMode: owner.runtimeMode,
              interactionMode: "default",
              createdBy: "user",
              creationSource: "server",
              botId: owner.id,
              ...(item.timeZone === undefined ? {} : { timeZone: item.timeZone }),
            })
            .pipe(Effect.mapError(failed(`Could not create "${item.name}".`)));
          if (task.botId !== owner.id) {
            // An ownerless routine would run as nobody's bot; take it back out.
            yield* scheduledTasks.delete({ id: task.id }).pipe(Effect.ignore);
            return yield* new RoutineImportError({
              message:
                "This server can't record which bot owns a routine yet. Nothing more was imported.",
            });
          }
          yield* audit(owner.id, task.id);
          created.push({ sourceId: item.sourceId, taskId: task.id, botId: owner.id });
        }
      }
      return { created, plan: (yield* planFor(input)).plan };
    },
  );

  return RoutineImportService.of({ plan, apply });
});

export const layer = Layer.effect(RoutineImportService, make);
