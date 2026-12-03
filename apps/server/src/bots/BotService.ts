// Bots as a user-facing concept: a profile on disk plus threads it launches.
// Bot automations are ordinary scheduled tasks carrying a `botId`; this service
// owns profile CRUD, run-now launches, and the ScheduledTaskBotHook that wraps
// prompts, tags threads, and blocks tasks whose bot is gone or disabled.
import {
  BotError,
  BotId,
  type Bot,
  type BotDeleteInput,
  type BotDeleteResult,
  type BotGetInput,
  type BotGetResult,
  type BotInstallSkillInput,
  type BotListInput,
  type BotListResult,
  type BotMutationResult,
  type BotProfile,
  type BotRemoveSkillInput,
  type BotRunNowInput,
  type BotRunNowResult,
  type BotSetEnabledInput,
  type BotUpsertInput,
  type ScheduledTask,
  type ThreadId,
  botRuntimeMode,
  botThreadTag,
  CommandId,
  MessageId,
  unattendedProfileInstructions,
  validateUnattendedBotApprovalMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import { BotStore } from "./BotStore.ts";
import { PipelineStore } from "./PipelineStore.ts";
import { TeamStore } from "./TeamStore.ts";
import { botInstructions } from "./botInstructions.ts";
import { teamsLedBy } from "./botTeams.ts";
import { botPrompt } from "@t3tools/shared/botPrompt";
import * as ServerSettings from "../serverSettings.ts";
import { UnattendedBudgetService } from "./UnattendedBudgetService.ts";

function botError(message: string, input?: { botId?: BotId; cause?: unknown }) {
  return new BotError({
    message,
    ...(input?.botId === undefined ? {} : { botId: input.botId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

/**
 * The scheduled-task side of bots, provided to ScheduledTaskService at layer
 * build. Built over BotStore and the orchestrator only, never over
 * ScheduledTaskService itself, so the layers cannot cycle.
 */
export const botHookLayer = Layer.unwrap(
  Effect.gen(function* () {
    const store = yield* BotStore;
    const teamStore = yield* TeamStore;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    // Optional so the hook keeps working in tests and graphs without them: the
    // unattended guardrails simply stay off where they cannot be evaluated.
    const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const budgetOption = yield* Effect.serviceOption(UnattendedBudgetService);

    const unattendedEnabled = Effect.fnUntraced(function* () {
      if (Option.isNone(settingsOption)) return false;
      return yield* settingsOption.value.getSettings.pipe(
        Effect.map((settings) => settings.botUnattendedProfileEnabled),
        Effect.orElseSucceed(() => false),
      );
    });

    const activeUnattendedProfile = Effect.fnUntraced(function* (bot: Bot) {
      if (!(yield* unattendedEnabled())) return undefined;
      return bot.unattendedProfile?.enabled === true ? bot.unattendedProfile : undefined;
    });

    const prompt: ScheduledTasks.ScheduledTaskBotHookShape["prompt"] = Effect.fn(
      "ScheduledTaskBotHook.prompt",
    )(function* (task, text, context) {
      if (task.botId === undefined) return text;
      if (!context.launching && !context.freshContext) return text;
      const entry = yield* store.get(task.botId).pipe(Effect.result);
      if (entry._tag === "Failure") return text;
      const base = botInstructions({
        soul: entry.success.soul,
        memory: entry.success.memory,
        skills: entry.success.skills,
        skillsDir: entry.success.skillsDir,
        teams: yield* teamsLedBy(store, teamStore, task.botId),
      });
      const unattended = yield* activeUnattendedProfile(entry.success.bot);
      return botPrompt(
        entry.success.bot,
        unattended === undefined ? base : `${base}\n\n${unattendedProfileInstructions(unattended)}`,
        text,
      );
    });

    const afterLaunch: ScheduledTasks.ScheduledTaskBotHookShape["afterLaunch"] = Effect.fn(
      "ScheduledTaskBotHook.afterLaunch",
    )(function* (task, threadId) {
      if (task.botId === undefined) return;
      if (Option.isSome(budgetOption)) {
        const bot = yield* store.find(task.botId).pipe(Effect.orElseSucceed(() => undefined));
        if (bot !== undefined && (yield* activeUnattendedProfile(bot)) !== undefined) {
          yield* budgetOption.value
            .recordRunStarted({
              botId: task.botId,
              runKey: threadId,
              nowMs: DateTime.toEpochMillis(yield* DateTime.now),
            })
            .pipe(Effect.ignore);
        }
      }
      yield* orchestrator
        .dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make(`bot-tag:${task.id}:${threadId}`),
          threadId,
          tag: botThreadTag(task.botId),
          tagged: true,
        })
        .pipe(
          Effect.catchCause(() =>
            Effect.logWarning("Could not tag a bot thread", { taskId: task.id }),
          ),
        );
    });

    const workspaceConfined: ScheduledTasks.ScheduledTaskBotHookShape["workspaceConfined"] =
      Effect.fn("ScheduledTaskBotHook.workspaceConfined")(function* (task) {
        if (task.botId === undefined) return false;
        const bot = yield* store.find(task.botId);
        if (bot === undefined) return false;
        // Unattended runs are always confined; nothing silent reaches Full access breadth.
        if ((yield* activeUnattendedProfile(bot)) !== undefined) return true;
        return bot.stayInProject;
      });

    const blocked: ScheduledTasks.ScheduledTaskBotHookShape["blocked"] = Effect.fn(
      "ScheduledTaskBotHook.blocked",
    )(function* (task) {
      if (task.botId === undefined) return undefined;
      const bot = yield* store.find(task.botId);
      if (bot === undefined) return "Its bot was deleted.";
      if (!bot.enabled) return "Its bot is disabled.";
      const unattended = yield* activeUnattendedProfile(bot);
      if (unattended !== undefined) {
        const invalid = validateUnattendedBotApprovalMode(bot.approvalMode, unattended);
        if (invalid !== null) return invalid;
        if (Option.isSome(budgetOption)) {
          const verdict = yield* budgetOption.value
            .checkBudget({
              botId: task.botId,
              profile: unattended,
              nowMs: DateTime.toEpochMillis(yield* DateTime.now),
              // The hook cannot verify cost reporting, so it never claims a dollar cap.
              providerReportsCost: false,
            })
            .pipe(Effect.orElseSucceed(() => undefined));
          if (verdict !== undefined && !verdict.allowed) {
            return verdict.message ?? "The unattended budget is exhausted.";
          }
        }
      }
      return undefined;
    });

    const botExists: ScheduledTasks.ScheduledTaskBotHookShape["botExists"] = (id) =>
      store.find(id).pipe(Effect.map((bot) => bot !== undefined));

    const onRunFinished = Effect.fn("ScheduledTaskBotHook.onRunFinished")(function* (
      task: ScheduledTask,
      threadId: ThreadId,
    ) {
      if (task.botId === undefined || Option.isNone(budgetOption)) return;
      yield* budgetOption.value
        .recordRunFinished({ botId: task.botId, runKey: threadId })
        .pipe(Effect.ignore);
    });

    return Layer.succeed(ScheduledTasks.ScheduledTaskBotHook, {
      prompt,
      afterLaunch,
      workspaceConfined,
      blocked,
      botExists,
      onRunFinished,
    });
  }),
);

export class BotService extends Context.Service<
  BotService,
  {
    readonly list: (input: BotListInput) => Effect.Effect<BotListResult>;
    readonly subscribeList: (input: BotListInput) => Stream.Stream<BotListResult, BotError>;
    readonly get: (input: BotGetInput) => Effect.Effect<BotGetResult, BotError>;
    readonly upsert: (input: BotUpsertInput) => Effect.Effect<BotMutationResult, BotError>;
    readonly setEnabled: (input: BotSetEnabledInput) => Effect.Effect<BotMutationResult, BotError>;
    readonly delete: (input: BotDeleteInput) => Effect.Effect<BotDeleteResult, BotError>;
    readonly runNow: (input: BotRunNowInput) => Effect.Effect<BotRunNowResult, BotError>;
    readonly installSkill: (
      input: BotInstallSkillInput,
    ) => Effect.Effect<BotMutationResult, BotError>;
    readonly removeSkill: (
      input: BotRemoveSkillInput,
    ) => Effect.Effect<BotMutationResult, BotError>;
  }
>()("simplycode/bots/BotService") {}

export const layer = Layer.effect(
  BotService,
  Effect.gen(function* () {
    const store = yield* BotStore;
    const teamStore = yield* TeamStore;
    const pipelineStore = yield* PipelineStore;
    const scheduledTasks = yield* ScheduledTasks.ScheduledTaskService;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projectStore = yield* ProjectStore.ProjectStoreV2;

    const requireProject = Effect.fnUntraced(function* (
      projectId: Bot["projectId"],
      botId?: BotId,
    ) {
      const project = yield* projectStore
        .get(projectId)
        .pipe(
          Effect.mapError((cause) =>
            botError("Could not load the project.", botId === undefined ? {} : { botId, cause }),
          ),
        );
      if (Option.isNone(project)) {
        return yield* botError("Project not found.", botId === undefined ? {} : { botId });
      }
    });

    const toProfile = (bot: Bot): BotProfile => {
      const {
        soulBytes: _soulBytes,
        memoryBytes: _memoryBytes,
        skills: _skills,
        threadTag: _threadTag,
        ...profile
      } = bot;
      return profile;
    };

    const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);

    const upsert: BotService["Service"]["upsert"] = Effect.fn("BotService.upsert")(
      function* (input) {
        yield* requireProject(input.projectId, input.id);
        const existing = input.id === undefined ? undefined : yield* store.find(input.id);
        if (input.id !== undefined && existing === undefined) {
          return yield* botError("Bot not found.", { botId: input.id });
        }
        const id =
          input.id ??
          (yield* store
            .allocateId(input.name)
            .pipe(Effect.mapError((cause) => botError("Could not allocate a bot id.", { cause }))));
        const now = DateTime.formatIso(yield* DateTime.now);
        const effectiveUnattendedProfile = input.unattendedProfile ?? existing?.unattendedProfile;
        if (effectiveUnattendedProfile !== undefined && Option.isSome(settingsOption)) {
          const featureEnabled = yield* settingsOption.value.getSettings.pipe(
            Effect.map((settings) => settings.botUnattendedProfileEnabled),
            Effect.orElseSucceed(() => false),
          );
          if (featureEnabled) {
            const invalid = validateUnattendedBotApprovalMode(
              input.approvalMode,
              effectiveUnattendedProfile,
            );
            if (invalid !== null) {
              return yield* botError(invalid, { botId: id });
            }
          }
        }
        const profile: BotProfile = {
          id,
          name: input.name,
          enabled: input.enabled,
          projectId: input.projectId,
          workspaceStrategy: input.workspaceStrategy,
          modelSelection: input.modelSelection,
          approvalMode: input.approvalMode,
          interactionMode: input.interactionMode ?? existing?.interactionMode ?? "default",
          limits: input.limits ?? existing?.limits ?? {},
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          pinned: input.pinned ?? existing?.pinned ?? false,
          canManageBots: input.canManageBots ?? existing?.canManageBots ?? false,
          stayInProject: input.stayInProject ?? existing?.stayInProject ?? true,
          ...(input.avatar === undefined ? {} : { avatar: input.avatar }),
          ...(input.role === undefined ? {} : { role: input.role }),
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(effectiveUnattendedProfile === undefined
            ? {}
            : { unattendedProfile: effectiveUnattendedProfile }),
        };
        const bot = yield* store.write(profile, input.soul, input.memory);
        return { bot };
      },
    );

    const setEnabled: BotService["Service"]["setEnabled"] = Effect.fn("BotService.setEnabled")(
      function* (input) {
        const { bot } = yield* store.get(input.id);
        const now = DateTime.formatIso(yield* DateTime.now);
        const written = yield* store.write({
          ...toProfile(bot),
          enabled: input.enabled,
          updatedAt: now,
        });
        return { bot: written };
      },
    );

    const deleteBot: BotService["Service"]["delete"] = Effect.fn("BotService.delete")(
      function* (input) {
        yield* store.get(input.id);
        // A bot a team or pipeline still names cannot go away under them.
        const { teams } = yield* teamStore.list();
        for (const team of teams) {
          if (team.leadBotId === input.id) {
            return yield* botError(
              `This bot leads the team "${team.name}". Remove it from the team first.`,
            );
          }
          if (team.memberBotIds.includes(input.id)) {
            return yield* botError(
              `This bot is on the team "${team.name}". Remove it from the team first.`,
            );
          }
        }
        const { pipelines } = yield* pipelineStore.list();
        for (const pipeline of pipelines) {
          if (pipeline.stages.some((stage) => stage.botId === input.id)) {
            return yield* botError(
              `This bot runs a stage of the pipeline "${pipeline.name}". Change the pipeline first.`,
            );
          }
        }
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(Effect.mapError((cause) => botError("Could not list schedule tasks.", { cause })));
        for (const task of tasks) {
          if (task.botId !== input.id) continue;
          yield* scheduledTasks
            .delete({ id: task.id })
            .pipe(Effect.mapError((cause) => botError(cause.message, { botId: input.id, cause })));
        }
        yield* store.remove(input.id);
        return { id: input.id };
      },
    );

    const runNow: BotService["Service"]["runNow"] = Effect.fn("BotService.runNow")(
      function* (input) {
        const { bot, soul, memory, skills, skillsDir } = yield* store.get(input.id);
        if (!bot.enabled) return yield* botError("Bot is disabled.", { botId: input.id });
        yield* requireProject(bot.projectId, input.id);
        const commandId =
          input.commandId === undefined
            ? CommandId.make(`bot-run:${input.id}:${DateTime.toEpochMillis(yield* DateTime.now)}`)
            : CommandId.make(`bot-run:${input.id}:${input.commandId}`);
        const launched = yield* threadLaunch
          .launch({
            commandId,
            projectId: bot.projectId,
            title: `${bot.name}: ${input.prompt.slice(0, 60)}`,
            modelSelection: bot.modelSelection,
            runtimeMode: botRuntimeMode(bot.approvalMode),
            interactionMode: bot.interactionMode,
            workspaceStrategy: bot.workspaceStrategy,
            workspaceConfined: bot.stayInProject,
            initialMessage: {
              messageId: MessageId.make(`bot-message:${commandId}`),
              text: botPrompt(
                bot,
                botInstructions({
                  soul,
                  memory,
                  skills,
                  skillsDir,
                  teams: yield* teamsLedBy(store, teamStore, input.id),
                }),
                input.prompt,
              ),
              attachments: [],
            },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(
            Effect.mapError((cause) =>
              botError("Could not launch the bot thread.", { botId: input.id, cause }),
            ),
          );
        yield* orchestrator
          .dispatch({
            type: "thread.tag.set",
            commandId: CommandId.make(`bot-tag:${commandId}`),
            threadId: launched.threadId,
            tag: botThreadTag(input.id),
            tagged: true,
          })
          .pipe(
            Effect.mapError((cause) =>
              botError("Could not tag the bot thread.", { botId: input.id, cause }),
            ),
          );
        return { threadId: launched.threadId };
      },
    );

    return BotService.of({
      list: Effect.fn("BotService.list")(() => store.list()),
      subscribeList: () => store.subscribeList(),
      get: Effect.fn("BotService.get")((input) =>
        store.get(input.id).pipe(Effect.map(({ skills: _skills, ...rest }) => rest)),
      ),
      upsert,
      setEnabled,
      delete: deleteBot,
      runNow,
      installSkill: Effect.fn("BotService.installSkill")((input) =>
        store.installSkill(input.id, input.sourcePath).pipe(Effect.map((bot) => ({ bot }))),
      ),
      removeSkill: Effect.fn("BotService.removeSkill")((input) =>
        store.removeSkill(input.id, input.name).pipe(Effect.map((bot) => ({ bot }))),
      ),
    });
  }),
);
