// Saved-procedure records live as `<id>.json` under `saved-procedures/` in the
// server home, one file per record.
import {
  type BotProcedureListInput,
  type BotSkillName,
  type BotProcedureListResult,
  type BotProcedureSaveInput,
  type BotProcedureUndoInput,
  BotProcedureError,
  buildProcedureRoutinePrompt,
  normalizeBotSkillName,
  botRuntimeMode,
  isRuntimeModeAbove,
  renderProcedureSkillMarkdown,
  SavedProcedureRecord,
  type ScheduledTaskId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotStore from "./BotStore.ts";
import * as CollectionStore from "./collectionStore.ts";

const error = (message: string): BotProcedureError => new BotProcedureError({ message });

export class ProcedureService extends Context.Service<
  ProcedureService,
  {
    readonly list: (input: BotProcedureListInput) => Effect.Effect<BotProcedureListResult>;
    readonly subscribeList: (input: BotProcedureListInput) => Stream.Stream<BotProcedureListResult>;
    readonly save: (
      input: BotProcedureSaveInput,
    ) => Effect.Effect<{ readonly procedure: SavedProcedureRecord }, BotProcedureError>;
    readonly undo: (
      input: BotProcedureUndoInput,
    ) => Effect.Effect<{ readonly procedure: SavedProcedureRecord }, BotProcedureError>;
  }
>()("simplycode/bots/ProcedureService") {}

const decodeRecord = Schema.decodeUnknownEffect(SavedProcedureRecord);

const filterProcedures = (
  procedures: ReadonlyArray<SavedProcedureRecord>,
  input: BotProcedureListInput,
): ReadonlyArray<SavedProcedureRecord> =>
  procedures
    .filter((procedure) => input.botId === undefined || procedure.botId === input.botId)
    .filter((procedure) => input.includeUndone === true || procedure.status === "saved")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

export const layer = Layer.effect(
  ProcedureService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const settings = yield* ServerSettings.ServerSettingsService;
    const botStore = yield* BotStore.BotStore;
    const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;

    const store = yield* CollectionStore.makeCollectionStore({
      directory: path.join(config.botsDir, "..", "saved-procedures"),
      kind: "saved procedure",
      decode: decodeRecord,
      decodeId: (value) => (value.length > 0 ? (value as SavedProcedureRecord["id"]) : undefined),
    });

    const list: ProcedureService["Service"]["list"] = Effect.fn("ProcedureService.list")(
      function* (input) {
        const items = yield* store.items();
        return { procedures: [...filterProcedures(items, input)] } satisfies BotProcedureListResult;
      },
    );

    const subscribeList: ProcedureService["Service"]["subscribeList"] = (input) =>
      store.changes.pipe(
        Stream.map((current) => ({
          procedures: [...filterProcedures([...current.items.values()], input)],
        })),
      );

    const write = Effect.fn("ProcedureService.write")(function* (procedure: SavedProcedureRecord) {
      yield* store
        .write(procedure)
        .pipe(Effect.mapError((cause) => error(`Could not persist the saved procedure: ${cause}`)));
    });

    const save: ProcedureService["Service"]["save"] = Effect.fn("ProcedureService.save")(
      function* (input) {
        const current = yield* settings.getSettings.pipe(
          Effect.mapError(() => error("Could not read the server settings.")),
        );
        if (!current.botSaveProcedureEnabled) {
          return yield* error("Saving runs as procedures is turned off in Labs settings.");
        }
        const bot = yield* botStore.find(input.botId);
        if (bot === undefined) return yield* error("The bot was not found.");

        // The procedure claims to capture a real run, so the source must be
        // real too: an existing thread of this bot, and — when a run is
        // cited — a completed run inside it.
        const sourceShell = yield* threadManagement
          .getThreadShell(input.sourceThreadId)
          .pipe(Effect.mapError(() => error("Could not read the source thread.")));
        if (sourceShell === null) {
          return yield* error(
            "The source thread was not found. Pick a thread from this bot's history.",
          );
        }
        if (!(sourceShell.tags ?? []).includes(bot.threadTag)) {
          return yield* error("The source thread does not belong to this bot.");
        }
        if (input.sourceRunId !== undefined) {
          const { runs } = yield* threadManagement
            .getThreadRecords(input.sourceThreadId, ["runs"])
            .pipe(Effect.mapError(() => error("Could not read the source run.")));
          const sourceRun = runs.find((run) => run.id === input.sourceRunId);
          if (sourceRun === undefined) {
            return yield* error("The cited run was not found in the source thread.");
          }
          if (sourceRun.status !== "completed") {
            return yield* error(
              "Only a completed run can be saved as a procedure. The point is to repeat what worked.",
            );
          }
        }

        // A routine never exceeds what the source thread itself ran with, even
        // when the bot has since been given a wider approval mode.
        const botMode = botRuntimeMode(bot.approvalMode);
        const runtimeMode = isRuntimeModeAbove(botMode, sourceShell.runtimeMode)
          ? sourceShell.runtimeMode
          : botMode;

        const now = DateTime.formatIso(yield* DateTime.now);
        const id = yield* store.allocateId(input.name);

        let skillName: BotSkillName | undefined;
        let scheduledTaskId: ScheduledTaskId | undefined;

        if (input.kind === "skill") {
          const normalized = normalizeBotSkillName(input.name);
          if (normalized === undefined) {
            return yield* error("The procedure name cannot be turned into a skill slug.");
          }
          if (bot.skills.some((skill) => skill.name === normalized)) {
            return yield* error(
              `The bot already has a skill named "${normalized}". Pick another name.`,
            );
          }
          const markdown = renderProcedureSkillMarkdown({
            name: normalized,
            description: input.description,
            sourceThreadId: input.sourceThreadId,
            inputs: input.inputs,
            criteria: input.criteria,
            stepsMarkdown: input.stepsMarkdown,
            ...(input.fixtureSummary !== undefined ? { fixtureSummary: input.fixtureSummary } : {}),
          });
          yield* botStore
            .installSkillFiles(bot.id, normalized, [
              { path: "SKILL.md", data: new TextEncoder().encode(markdown) },
            ])
            .pipe(
              Effect.mapError((cause) => error(`Could not install the skill: ${cause.message}`)),
            );
          skillName = normalized;
        } else {
          const mutation = yield* scheduledTasks
            .upsert({
              title: input.name,
              prompt: buildProcedureRoutinePrompt({
                name: input.name,
                description: input.description,
                sourceThreadId: input.sourceThreadId,
                inputs: input.inputs,
                criteria: input.criteria,
                stepsMarkdown: input.stepsMarkdown,
              }),
              schedule: input.routineSchedule ?? {
                type: "fixed_time",
                timeOfDay: "09:00",
                weekdays: [1, 2, 3, 4, 5],
              },
              enabled: false,
              botId: bot.id,
              projectId: bot.projectId,
              runtimeMode,
              interactionMode: bot.interactionMode,
              workspaceStrategy: bot.workspaceStrategy,
              modelSelection: bot.modelSelection,
            })
            .pipe(
              Effect.mapError((cause) =>
                error(`Could not create the routine draft: ${cause.message}`),
              ),
            );
          scheduledTaskId = mutation.task.id;
        }

        const procedure: SavedProcedureRecord = {
          id,
          botId: bot.id,
          projectId: bot.projectId,
          kind: input.kind,
          name: input.name,
          description: input.description,
          sourceThreadId: input.sourceThreadId,
          ...(input.sourceRunId !== undefined ? { sourceRunId: input.sourceRunId } : {}),
          inputs: input.inputs.filter((entry) => entry.trim().length > 0) as never,
          criteria: input.criteria.filter((entry) => entry.trim().length > 0) as never,
          stepsMarkdown: input.stepsMarkdown,
          ...(input.fixtureSummary !== undefined ? { fixtureSummary: input.fixtureSummary } : {}),
          ...(skillName !== undefined ? { skillName } : {}),
          ...(scheduledTaskId !== undefined ? { scheduledTaskId } : {}),
          status: "saved",
          createdAt: now,
          undoneAt: null,
        };
        yield* write(procedure);
        return { procedure };
      },
    );

    const undo: ProcedureService["Service"]["undo"] = Effect.fn("ProcedureService.undo")(
      function* (input) {
        const record = yield* store.find(input.procedureId as SavedProcedureRecord["id"]);
        if (record === undefined) return yield* error("The saved procedure was not found.");
        if (record.status === "undone") {
          return yield* error("The saved procedure was already undone.");
        }

        // Undo is honest about partial failure: a removal that fails for any
        // reason other than "already gone" fails the undo and leaves the
        // record saved, so the user is never told something was removed when
        // it was not.
        if (record.kind === "skill" && record.skillName !== undefined) {
          const removal = yield* botStore.removeSkill(record.botId, record.skillName).pipe(
            Effect.result,
            Effect.mapError(() => error("Could not undo the procedure.")),
          );
          if (Result.isFailure(removal)) {
            const bot = yield* botStore.find(record.botId);
            if (bot !== undefined && bot.skills.some((skill) => skill.name === record.skillName)) {
              return yield* error(
                `Could not remove the skill "${record.skillName}". Nothing was undone, try again.`,
              );
            }
          }
        }
        if (record.kind === "routine" && record.scheduledTaskId !== undefined) {
          const removal = yield* scheduledTasks.delete({ id: record.scheduledTaskId }).pipe(
            Effect.result,
            Effect.mapError(() => error("Could not undo the procedure.")),
          );
          if (Result.isFailure(removal)) {
            const surviving = yield* scheduledTasks.list().pipe(
              Effect.result,
              Effect.mapError(() => error("Could not undo the procedure.")),
            );
            const stillThere =
              Result.isSuccess(surviving) &&
              surviving.success.tasks.some((task) => task.id === record.scheduledTaskId);
            if (stillThere) {
              return yield* error(
                "Could not delete the routine draft. Nothing was undone, try again.",
              );
            }
          }
        }

        const updated: SavedProcedureRecord = {
          ...record,
          status: "undone",
          undoneAt: DateTime.formatIso(yield* DateTime.now),
        };
        yield* write(updated);
        return { procedure: updated };
      },
    );

    return ProcedureService.of({ list, subscribeList, save, undo });
  }),
);
