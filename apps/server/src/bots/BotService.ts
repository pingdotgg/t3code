import {
  BotId,
  BotOperationError,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  ScheduledTaskError,
  ThreadId,
  type BotActivityStatus,
  type BotAvatar,
  type BotCreateInput,
  type BotEnsureMainThreadInput,
  type BotEnsureMainThreadResult,
  type BotFactoryPlaybook,
  type BotGlobalSettings,
  type BotListInput,
  type BotListResult,
  type BotManagedThreadLink,
  type BotProvenance,
  type BotRecord,
  type BotRoutineDeleteInput,
  type BotRoutineRunTestInput,
  type BotRoutineRunTestResult,
  type BotRoutineSummary,
  type BotRoutineUpsertInput,
  type BotSettingsUpdateInput,
  type BotSummary,
  type BotThreadsLaunchInput,
  type BotThreadsLaunchResult,
  type BotUpdateInput,
  type BotWithLiveState,
  type ModelSelection,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScheduledTaskId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskDispatchHooks from "../scheduledTasks/ScheduledTaskDispatchHooks.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import {
  assertHumanInitiatedRoutineMutation,
  checkAutonomousRunBudget,
  validateFactoryGrants,
  type BotFactoryCaller,
  type BotMutationOrigin,
} from "./BotFactoryPolicy.ts";
import {
  HATCH_HANDLE,
  HATCH_HEALTHCHECK_INTERACTION_MODE,
  HATCH_HEALTHCHECK_RUNTIME_MODE,
  hatchRoutineTaskId,
  hatchStandingRoutines,
  hatchTemplate,
} from "./BotHatch.ts";
import * as BotMemoryService from "./BotMemoryService.ts";
import { normalizeBotHandle } from "./BotMentionParser.ts";
import { deriveBotLiveActivity, transitionBotLifecycle } from "./BotStateMachines.ts";
import * as BotStore from "./BotStore.ts";

export interface BotFactoryCreateOptions {
  readonly caller: BotFactoryCaller;
  readonly creatorBotId?: BotId | undefined;
  readonly playbooks?: ReadonlyArray<BotFactoryPlaybook> | undefined;
  readonly approvedByUser?: boolean | undefined;
}

export interface BotLaunchThreadOptions {
  readonly enforceRateLimit?: boolean | undefined;
  readonly autonomousSource?: "routine" | "handoff" | undefined;
  readonly skipRateLimit?: boolean | undefined;
  readonly threadId?: ThreadId | undefined;
}

export class BotService extends Context.Service<
  BotService,
  {
    readonly list: (input?: BotListInput) => Effect.Effect<BotListResult, BotOperationError>;
    readonly subscribe: (input?: BotListInput) => Stream.Stream<BotListResult, BotOperationError>;
    readonly get: (botId: BotId) => Effect.Effect<BotWithLiveState, BotOperationError>;
    readonly getByHandle: (
      handle: string,
    ) => Effect.Effect<BotWithLiveState | null, BotOperationError>;
    readonly create: (
      input: BotCreateInput,
      factory?: BotFactoryCreateOptions,
    ) => Effect.Effect<BotWithLiveState, BotOperationError>;
    readonly update: (
      input: BotUpdateInput,
      factory?: {
        readonly caller: BotFactoryCaller;
        readonly creatorBotId?: BotId | undefined;
        readonly approvedByUser?: boolean | undefined;
      },
    ) => Effect.Effect<BotWithLiveState, BotOperationError>;
    readonly delete: (botId: BotId) => Effect.Effect<boolean, BotOperationError>;
    readonly ensureHatchBot: () => Effect.Effect<BotWithLiveState, BotOperationError>;
    readonly setupHatchHealthchecks: (input?: {
      readonly botId?: BotId | undefined;
      readonly projectId?: ProjectId | undefined;
    }) => Effect.Effect<
      {
        readonly botId: BotId;
        readonly routines: ReadonlyArray<{
          readonly id: ScheduledTaskId;
          readonly created: boolean;
        }>;
      },
      BotOperationError
    >;
    readonly ensureMainThread: (
      input: BotEnsureMainThreadInput,
    ) => Effect.Effect<BotEnsureMainThreadResult, BotOperationError>;
    readonly listThreads: (
      botId: BotId,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<BotManagedThreadLink>, BotOperationError>;
    readonly launchThread: (
      input: BotThreadsLaunchInput,
      options?: BotLaunchThreadOptions,
    ) => Effect.Effect<BotThreadsLaunchResult, BotOperationError>;
    readonly listRoutines: (
      botId: BotId,
    ) => Effect.Effect<ReadonlyArray<BotRoutineSummary>, BotOperationError>;
    readonly upsertRoutine: (
      input: BotRoutineUpsertInput,
      origin?: BotMutationOrigin,
    ) => Effect.Effect<BotRoutineSummary, BotOperationError>;
    readonly deleteRoutine: (
      input: BotRoutineDeleteInput,
      origin?: BotMutationOrigin,
    ) => Effect.Effect<boolean, BotOperationError>;
    readonly runRoutineTest: (
      input: BotRoutineRunTestInput,
    ) => Effect.Effect<BotRoutineRunTestResult, BotOperationError>;
    readonly getSettings: () => Effect.Effect<BotGlobalSettings, BotOperationError>;
    readonly updateSettings: (
      input: BotSettingsUpdateInput,
    ) => Effect.Effect<BotGlobalSettings, BotOperationError>;
  }
>()("t3/bots/BotService") {}

const mapStoreError = (cause: BotStore.BotStoreError) =>
  new BotOperationError({ code: "io_error", message: cause.message });

const mapMemoryError = (cause: BotMemoryService.BotMemoryError) =>
  new BotOperationError({
    code:
      cause._tag === "BotMemoryConflictError"
        ? "conflict"
        : cause._tag === "BotMemoryPathError" || cause._tag === "BotMemoryLimitError"
          ? "invalid_request"
          : "io_error",
    message: cause.message,
  });

function defaultAvatarFor(name: string): BotAvatar {
  const letters =
    name
      .match(/[\p{L}\p{N}]/gu)
      ?.slice(0, 2)
      .join("")
      .toUpperCase() ?? "B";
  return {
    kind: "monogram",
    value: letters.length > 0 ? letters : "B",
    color: "slate",
  };
}

const make = Effect.gen(function* () {
  const store = yield* BotStore.BotStore;
  const memory = yield* BotMemoryService.BotMemoryService;
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const projectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const threadLaunchOpt = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
  const scheduledTasksOpt = yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService);
  const dispatchHooksOpt = yield* Effect.serviceOption(
    ScheduledTaskDispatchHooks.ScheduledTaskDispatchHooks,
  );
  const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const writeLock = yield* Semaphore.make(1);
  const budgetLock = yield* Semaphore.make(1);
  const snapshotLock = yield* Semaphore.make(1);
  const inFlightManualTestRuns = new Set<ScheduledTaskId>();
  const deletingBotIds = new Set<BotId>();
  const deletedScheduleTaskIds = new Set<ScheduledTaskId>();
  const pendingPreLinkedRoutines = new Map<ScheduledTaskId, ThreadId>();
  let sharedSnapshot: {
    readonly atMs: number;
    readonly summaries: ReadonlyArray<BotSummary>;
  } | null = null;

  const enforceAutonomousRunBudget = Effect.fn("BotService.enforceAutonomousRunBudget")(function* (
    botId: BotId,
    source: "routine" | "handoff",
  ) {
    return yield* budgetLock.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const sinceIso = DateTime.formatIso(DateTime.subtract(now, { hours: 1 }));
        const [settings, runsInPastHour] = yield* Effect.all([
          store.getGlobalSettings().pipe(Effect.mapError(mapStoreError)),
          store.countAutonomousRunsSince({ botId, sinceIso }).pipe(Effect.mapError(mapStoreError)),
        ]);
        yield* checkAutonomousRunBudget({
          botId,
          runsInPastHour,
          maxRunsPerHour: settings.maxAutonomousRunsPerHour,
        });
        yield* store
          .recordAutonomousRun({
            id: `ar_${yield* random.uuidV4()}`,
            botId,
            source,
            createdAt: nowIso,
          })
          .pipe(Effect.mapError(mapStoreError));
      }),
    );
  });

  const memoryRootFor = (botId: BotId) => path.join(config.stateDir, "bots", botId);

  const loadExistingProjectIds = Effect.fn("BotService.loadExistingProjectIds")(function* () {
    if (Option.isNone(projectStoreOpt)) return null;
    const shells = yield* projectStoreOpt.value.listShells().pipe(
      Effect.mapError(
        () =>
          new BotOperationError({
            code: "io_error",
            message: "Failed to read existing projects.",
          }),
      ),
    );
    return new Set(shells.map((project) => project.id));
  });

  const validateAssignedProjects = Effect.fn("BotService.validateAssignedProjects")(function* (
    projectIds: ReadonlyArray<ProjectId>,
  ) {
    if (projectIds.length === 0) return;
    const existing = yield* loadExistingProjectIds();
    if (existing === null) return;
    for (const projectId of projectIds) {
      if (!existing.has(projectId)) {
        return yield* new BotOperationError({
          code: "invalid_request",
          message: `Assigned project ${projectId} does not exist.`,
        });
      }
    }
  });

  const resolveDefaultModelSelection = Effect.fn("BotService.resolveDefaultModelSelection")(
    function* (preferred: ModelSelection | null) {
      if (preferred !== null) return preferred;
      if (Option.isSome(providerRegistryOpt)) {
        const providers = yield* providerRegistryOpt.value.getProviders;
        for (const provider of providers) {
          if (provider.status !== "ready" || !provider.enabled) continue;
          const model = provider.models.find((m) => m.isDefault) ?? provider.models[0];
          if (model !== undefined) {
            return {
              instanceId: provider.instanceId,
              model: model.slug,
            } satisfies ModelSelection;
          }
        }
      }
      return yield* new BotOperationError({
        code: "invalid_request",
        message: "No ready provider/model is configured to launch a bot thread.",
      });
    },
  );

  const hydrateLiveState = Effect.fn("BotService.hydrateLiveState")(function* (bot: BotRecord) {
    const [inbox, handoffs, threads, drift] = yield* Effect.all([
      store.listInboxItems({ botId: bot.id, limit: 200 }).pipe(Effect.mapError(mapStoreError)),
      store
        .listHandoffs({ botId: bot.id, activeOnly: true, limit: 100 })
        .pipe(Effect.mapError(mapStoreError)),
      store.listBotThreads(bot.id, 100).pipe(Effect.mapError(mapStoreError)),
      memory.identityDrift(bot).pipe(Effect.orElseSucceed(() => false)),
    ]);
    const pending = inbox.filter((item) => item.status === "pending");
    const pendingApprovalsCount = pending.filter((i) => i.kind === "permission_approval").length;
    const pendingQuestionsCount = pending.filter((i) => i.kind === "user_question").length;
    const unreadCount = pending.length;
    const activeThreadsCount = threads.length;
    const activity = deriveBotLiveActivity({
      botId: bot.id,
      inbox,
      handoffs,
    });
    return {
      ...bot,
      activity,
      pendingApprovalsCount,
      pendingQuestionsCount,
      activeThreadsCount,
      unreadCount,
      identityDrift: drift,
    };
  });

  const toSummary = (bot: BotWithLiveState): BotSummary => ({
    id: bot.id,
    name: bot.name,
    handle: bot.handle,
    ...(bot.title === undefined ? {} : { title: bot.title }),
    ...(bot.description === undefined ? {} : { description: bot.description }),
    avatar: bot.avatar,
    preferredModelSelection: bot.preferredModelSelection,
    defaultRuntimeMode: bot.defaultRuntimeMode,
    assignedProjectIds: bot.assignedProjectIds,
    skillNames: bot.skillNames,
    connectedAppIds: bot.connectedAppIds,
    browserProfileId: bot.browserProfileId,
    mainThreadId: bot.mainThreadId,
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
    archivedAt: bot.archivedAt,
    ...(bot.canCreateBots === undefined ? {} : { canCreateBots: bot.canCreateBots }),
    ...(bot.template === undefined ? {} : { template: bot.template }),
    activity: bot.activity,
    pendingApprovalsCount: bot.pendingApprovalsCount,
    pendingQuestionsCount: bot.pendingQuestionsCount,
    activeThreadsCount: bot.activeThreadsCount,
    unreadCount: bot.unreadCount,
    identityDrift: bot.identityDrift,
  });

  const deriveActivityFromStats = (stats: BotStore.BotLiveStatsRow): BotActivityStatus => {
    if (stats.pendingApprovalsCount > 0) return "needs_approval";
    if (stats.pendingQuestionsCount > 0) return "needs_input";
    if (stats.hasWorkingHandoff) return "working";
    if (stats.latestRunFailedPending) return "error";
    return "idle";
  };

  const EMPTY_STATS: BotStore.BotLiveStatsRow = {
    pendingApprovalsCount: 0,
    pendingQuestionsCount: 0,
    unreadCount: 0,
    activeThreadsCount: 0,
    hasWorkingHandoff: false,
    latestRunFailedPending: false,
  };

  const hydrateAllSummaries = Effect.fn("BotService.hydrateAllSummaries")(function* (
    includeArchived: boolean,
  ) {
    const [records, statsByBot] = yield* Effect.all([
      store.listBots({ includeArchived }).pipe(Effect.mapError(mapStoreError)),
      store.listBotLiveStats().pipe(Effect.mapError(mapStoreError)),
    ]);
    return yield* Effect.forEach(records, (bot) =>
      Effect.gen(function* () {
        const stats = statsByBot.get(bot.id) ?? EMPTY_STATS;
        const drift = yield* memory.identityDrift(bot).pipe(Effect.orElseSucceed(() => false));
        return toSummary({
          ...bot,
          activity: deriveActivityFromStats(stats),
          pendingApprovalsCount: stats.pendingApprovalsCount,
          pendingQuestionsCount: stats.pendingQuestionsCount,
          activeThreadsCount: stats.activeThreadsCount,
          unreadCount: stats.unreadCount,
          identityDrift: drift,
        });
      }),
    );
  });

  const getSharedSubscribedSummaries = Effect.fn("BotService.getSharedSubscribedSummaries")(
    function* (includeArchived: boolean) {
      const allSummaries = yield* snapshotLock.withPermits(1)(
        Effect.gen(function* () {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          if (sharedSnapshot !== null && nowMs - sharedSnapshot.atMs < 150) {
            return sharedSnapshot.summaries;
          }
          const summaries = yield* hydrateAllSummaries(true);
          sharedSnapshot = { atMs: nowMs, summaries };
          return summaries;
        }),
      );
      return {
        bots: includeArchived
          ? allSummaries
          : allSummaries.filter((bot) => bot.archivedAt === null),
      } satisfies BotListResult;
    },
  );

  const list: BotService["Service"]["list"] = Effect.fn("BotService.list")(function* (input) {
    const bots = yield* hydrateAllSummaries(input?.includeArchived === true);
    return { bots };
  });

  const subscribe: BotService["Service"]["subscribe"] = (input) => {
    const includeArchived = input?.includeArchived === true;
    return Stream.concat(
      Stream.fromEffect(list(input)),
      store.changes.pipe(
        Stream.debounce(Duration.millis(150)),
        Stream.mapEffect(() => getSharedSubscribedSummaries(includeArchived)),
      ),
    );
  };

  const get: BotService["Service"]["get"] = Effect.fn("BotService.get")(function* (botId) {
    const record = yield* store.getBot(botId).pipe(Effect.mapError(mapStoreError));
    if (record === null) {
      return yield* new BotOperationError({ code: "not_found", message: "Bot not found." });
    }
    return yield* hydrateLiveState(record);
  });

  const getByHandle: BotService["Service"]["getByHandle"] = Effect.fn("BotService.getByHandle")(
    function* (handle) {
      const record = yield* store.getBotByHandle(handle).pipe(Effect.mapError(mapStoreError));
      if (record === null) return null;
      return yield* hydrateLiveState(record);
    },
  );

  const create: BotService["Service"]["create"] = Effect.fn("BotService.create")(
    function* (input, factory) {
      return yield* writeLock.withPermits(1)(
        Effect.gen(function* () {
          const requestedHandle = input.handle ?? normalizeBotHandle(input.name);
          if (requestedHandle.length === 0) {
            return yield* new BotOperationError({
              code: "invalid_request",
              message:
                "Bot handles must start with a lowercase letter or digit and use only [a-z0-9-_].",
            });
          }

          const existingByHandle = yield* store
            .getBotByHandle(requestedHandle)
            .pipe(Effect.mapError(mapStoreError));
          if (existingByHandle !== null) {
            return yield* new BotOperationError({
              code: "conflict",
              message: `Bot handle "@${requestedHandle}" is already in use.`,
            });
          }

          const assignedProjectIds = Array.from(new Set(input.assignedProjectIds ?? []));
          yield* validateAssignedProjects(assignedProjectIds);

          let creator: BotRecord | null = null;
          if (factory !== undefined) {
            const routineProjectIds =
              factory.playbooks?.flatMap((pb) => pb.routines?.map((r) => r.projectId) ?? []) ?? [];
            if (routineProjectIds.length > 0) {
              yield* assertHumanInitiatedRoutineMutation(factory.caller.origin);
              if (factory.approvedByUser !== true) {
                return yield* new BotOperationError({
                  code: "policy_denied",
                  message:
                    "Creating bot routines during factory creation requires explicit user approval.",
                });
              }
            }
            creator =
              factory.creatorBotId === undefined
                ? null
                : yield* store.getBot(factory.creatorBotId).pipe(Effect.mapError(mapStoreError));
            yield* validateFactoryGrants(factory.caller, creator, {
              assignedProjectIds,
              routineProjectIds,
              connectedAppIds: input.connectedAppIds,
              browserProfileId: input.browserProfileId,
              defaultRuntimeMode: input.defaultRuntimeMode,
              canCreateBots: input.canCreateBots,
            });
          }

          const id = BotId.make(`bot_${yield* random.uuidV4()}`);
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const identityHash = yield* memory.hashContent(input.rolePrompt);
          const provenance: BotProvenance =
            factory === undefined
              ? { kind: "user", createdAt: nowIso }
              : creator !== null
                ? {
                    kind: "bot",
                    botId: creator.id,
                    handle: creator.handle,
                    threadId: factory.caller.threadId,
                    threadTitle: factory.caller.threadTitle,
                    createdAt: nowIso,
                  }
                : {
                    kind: "thread",
                    threadId: factory.caller.threadId,
                    threadTitle: factory.caller.threadTitle,
                    createdAt: nowIso,
                  };

          const record: BotRecord = {
            id,
            name: input.name,
            handle: requestedHandle,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.description === undefined ? {} : { description: input.description }),
            rolePrompt: input.rolePrompt,
            identityHash,
            avatar: input.avatar ?? defaultAvatarFor(input.name),
            preferredModelSelection: input.preferredModelSelection ?? null,
            defaultRuntimeMode: input.defaultRuntimeMode ?? null,
            assignedProjectIds,
            skillNames: Array.from(new Set(input.skillNames ?? [])),
            connectedAppIds: Array.from(new Set(input.connectedAppIds ?? [])),
            browserProfileId: input.browserProfileId ?? null,
            mainThreadId: null,
            memoryRoot: memoryRootFor(id),
            createdAt: nowIso,
            updatedAt: nowIso,
            archivedAt: null,
            provenance,
            ...(input.canCreateBots === undefined ? {} : { canCreateBots: input.canCreateBots }),
            ...(input.template === undefined ? {} : { template: input.template }),
          };

          yield* store.upsertBot(record).pipe(Effect.mapError(mapStoreError));
          yield* memory.syncIdentity(record).pipe(Effect.mapError(mapMemoryError));

          if (factory !== undefined) {
            yield* store
              .recordFactoryCreation({
                botId: id,
                threadId: factory.caller.threadId,
                createdAt: nowIso,
              })
              .pipe(Effect.mapError(mapStoreError));
          }

          if (factory?.playbooks !== undefined) {
            for (const playbook of factory.playbooks) {
              yield* memory
                .savePlaybook(record, {
                  slug: playbook.slug,
                  title: playbook.title,
                  description: playbook.description ?? null,
                  content: playbook.content,
                })
                .pipe(Effect.mapError(mapMemoryError));
              if (playbook.routines !== undefined && Option.isSome(scheduledTasksOpt)) {
                for (const routine of playbook.routines) {
                  yield* upsertRoutineInternal(record, {
                    botId: id,
                    title: routine.title,
                    prompt: `Follow playbook \`playbooks/${playbook.slug}.md\`.`,
                    projectId: routine.projectId,
                    schedule: routine.schedule,
                    enabled: routine.enabled ?? true,
                    playbookSlug: playbook.slug,
                  });
                }
              }
            }
          }

          return yield* hydrateLiveState(record);
        }),
      );
    },
  );

  const update: BotService["Service"]["update"] = Effect.fn("BotService.update")(
    function* (input, factory) {
      return yield* writeLock.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* store.getBot(input.botId).pipe(Effect.mapError(mapStoreError));
          if (existing === null) {
            return yield* new BotOperationError({ code: "not_found", message: "Bot not found." });
          }

          if (factory !== undefined) {
            if (factory.approvedByUser !== true) {
              return yield* new BotOperationError({
                code: "policy_denied",
                message:
                  "Present the proposed bot update to the user and obtain explicit approval (`approvedByUser: true`) before calling `bot_update`.",
              });
            }
            if (factory.creatorBotId !== undefined && input.botId !== factory.creatorBotId) {
              return yield* new BotOperationError({
                code: "policy_denied",
                message: "Bots may only update their own record.",
              });
            }
            const creator =
              factory.creatorBotId === undefined
                ? null
                : yield* store.getBot(factory.creatorBotId).pipe(Effect.mapError(mapStoreError));
            yield* validateFactoryGrants(
              factory.caller,
              creator,
              {
                assignedProjectIds: input.assignedProjectIds,
                connectedAppIds: input.connectedAppIds,
                browserProfileId: input.browserProfileId,
                defaultRuntimeMode: input.defaultRuntimeMode,
                canCreateBots: input.canCreateBots,
              },
              {
                isSelfUpdate:
                  factory.creatorBotId !== undefined && input.botId === factory.creatorBotId,
              },
            );
          }

          const nextHandle = input.handle ?? existing.handle;
          if (nextHandle !== existing.handle || input.archived === false) {
            const collision = yield* store
              .getBotByHandle(nextHandle)
              .pipe(Effect.mapError(mapStoreError));
            if (collision !== null && collision.id !== existing.id) {
              return yield* new BotOperationError({
                code: "conflict",
                message: `Bot handle "@${nextHandle}" is already in use.`,
              });
            }
          }

          const nextAssignedProjects =
            input.assignedProjectIds === undefined
              ? existing.assignedProjectIds
              : Array.from(new Set(input.assignedProjectIds));
          yield* validateAssignedProjects(nextAssignedProjects);

          const nowIso = DateTime.formatIso(yield* DateTime.now);
          let nextArchivedAt = existing.archivedAt;
          if (input.archived !== undefined) {
            const currentLifecycle = existing.archivedAt === null ? "active" : "archived";
            const desiredEvent = input.archived
              ? ({ type: "archive" } as const)
              : ({ type: "restore" } as const);
            const transition = transitionBotLifecycle(currentLifecycle, desiredEvent);
            if (Result.isSuccess(transition)) {
              nextArchivedAt = transition.success === "archived" ? nowIso : null;
            }
          }

          const nextRolePrompt = input.rolePrompt ?? existing.rolePrompt;
          const nextIdentityHash =
            input.rolePrompt === undefined
              ? existing.identityHash
              : yield* memory.hashContent(nextRolePrompt);

          const updated: BotRecord = {
            ...existing,
            name: input.name ?? existing.name,
            handle: nextHandle,
            ...(input.title === undefined
              ? existing.title === undefined
                ? {}
                : { title: existing.title }
              : input.title === null
                ? {}
                : { title: input.title }),
            ...(input.description === undefined
              ? existing.description === undefined
                ? {}
                : { description: existing.description }
              : input.description === null
                ? {}
                : { description: input.description }),
            rolePrompt: nextRolePrompt,
            identityHash: nextIdentityHash,
            avatar: input.avatar ?? existing.avatar,
            preferredModelSelection:
              input.preferredModelSelection === undefined
                ? existing.preferredModelSelection
                : input.preferredModelSelection,
            defaultRuntimeMode:
              input.defaultRuntimeMode === undefined
                ? existing.defaultRuntimeMode
                : input.defaultRuntimeMode,
            assignedProjectIds: nextAssignedProjects,
            skillNames:
              input.skillNames === undefined
                ? existing.skillNames
                : Array.from(new Set(input.skillNames)),
            connectedAppIds:
              input.connectedAppIds === undefined
                ? existing.connectedAppIds
                : Array.from(new Set(input.connectedAppIds)),
            browserProfileId:
              input.browserProfileId === undefined
                ? existing.browserProfileId
                : input.browserProfileId,
            updatedAt: nowIso,
            archivedAt: nextArchivedAt,
            ...(input.canCreateBots === undefined
              ? existing.canCreateBots === undefined
                ? {}
                : { canCreateBots: existing.canCreateBots }
              : { canCreateBots: input.canCreateBots }),
          };

          yield* store.upsertBot(updated).pipe(Effect.mapError(mapStoreError));
          if (input.rolePrompt !== undefined) {
            yield* memory.syncIdentity(updated).pipe(Effect.mapError(mapMemoryError));
          }
          return yield* hydrateLiveState(updated);
        }),
      );
    },
  );

  const deleteBot: BotService["Service"]["delete"] = Effect.fn("BotService.delete")(
    function* (botId) {
      return yield* writeLock.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* store.getBot(botId).pipe(Effect.mapError(mapStoreError));
          if (existing === null) return false;
          const scheduleLinks = yield* store
            .listScheduleLinks(botId)
            .pipe(Effect.mapError(mapStoreError));
          if (scheduleLinks.length > 0 && Option.isNone(scheduledTasksOpt)) {
            return yield* new BotOperationError({
              code: "internal_error",
              message: "ScheduledTaskService is unavailable.",
            });
          }
          deletingBotIds.add(botId);
          return yield* Effect.gen(function* () {
            if (Option.isSome(scheduledTasksOpt)) {
              for (const link of scheduleLinks) {
                deletedScheduleTaskIds.add(link.scheduledTaskId);
                yield* scheduledTasksOpt.value.delete({ id: link.scheduledTaskId }).pipe(
                  Effect.tapError(() =>
                    Effect.sync(() => {
                      deletedScheduleTaskIds.delete(link.scheduledTaskId);
                    }),
                  ),
                  Effect.mapError(
                    (err) => new BotOperationError({ code: "io_error", message: err.message }),
                  ),
                );
              }
            }
            const deleted = yield* store.deleteBot(botId).pipe(Effect.mapError(mapStoreError));
            if (deleted) {
              yield* memory.deleteBotMemory(existing).pipe(Effect.ignore);
            }
            return deleted;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                deletingBotIds.delete(botId);
              }),
            ),
          );
        }),
      );
    },
  );

  const ensureHatchBot: BotService["Service"]["ensureHatchBot"] = Effect.fn(
    "BotService.ensureHatchBot",
  )(function* () {
    const existing = yield* store.getBotByHandle(HATCH_HANDLE).pipe(Effect.mapError(mapStoreError));
    if (existing !== null) {
      return yield* hydrateLiveState(existing);
    }
    return yield* create(hatchTemplate);
  });

  const upsertRoutineInternal = Effect.fn("BotService.upsertRoutineInternal")(function* (
    bot: BotRecord,
    input: BotRoutineUpsertInput,
    modeOverride?: {
      readonly runtimeMode?: RuntimeMode;
      readonly interactionMode?: ProviderInteractionMode;
    },
  ) {
    if (Option.isNone(scheduledTasksOpt)) {
      return yield* new BotOperationError({
        code: "internal_error",
        message: "ScheduledTaskService is unavailable.",
      });
    }
    if (bot.assignedProjectIds.length > 0 && !bot.assignedProjectIds.includes(input.projectId)) {
      return yield* new BotOperationError({
        code: "policy_denied",
        message: `Project ${input.projectId} is not assigned to bot "@${bot.handle}".`,
      });
    }
    if (input.scheduledTaskId !== undefined) {
      const existingLink = yield* store
        .getScheduleLink(input.scheduledTaskId)
        .pipe(Effect.mapError(mapStoreError));
      if (existingLink !== null && existingLink.botId !== bot.id) {
        return yield* new BotOperationError({
          code: "policy_denied",
          message: "That scheduled task belongs to a different bot.",
        });
      }
      if (existingLink === null) {
        const existingTasks = yield* scheduledTasksOpt.value
          .list()
          .pipe(
            Effect.mapError(
              (err) => new BotOperationError({ code: "io_error", message: err.message }),
            ),
          );
        if (existingTasks.tasks.some((task) => task.id === input.scheduledTaskId)) {
          return yield* new BotOperationError({
            code: "policy_denied",
            message: "That scheduled task is not owned by this bot.",
          });
        }
      }
    }
    const modelSelection = yield* resolveDefaultModelSelection(bot.preferredModelSelection);
    const taskResult = yield* scheduledTasksOpt.value
      .upsert({
        ...(input.scheduledTaskId === undefined ? {} : { id: input.scheduledTaskId }),
        title: input.title,
        prompt: input.prompt,
        enabled: input.enabled ?? true,
        schedule: input.schedule,
        projectId: input.projectId,
        threadId: null,
        threadMode: "new_thread",
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: modeOverride?.runtimeMode ?? bot.defaultRuntimeMode ?? DEFAULT_RUNTIME_MODE,
        interactionMode: modeOverride?.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
      })
      .pipe(
        Effect.mapError(
          (err) => new BotOperationError({ code: "invalid_request", message: err.message }),
        ),
      );

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const playbookSlug = input.playbookSlug ?? null;
    yield* store
      .linkSchedule({
        scheduledTaskId: taskResult.task.id,
        botId: bot.id,
        playbookSlug,
        updatedAt: nowIso,
      })
      .pipe(Effect.mapError(mapStoreError));
    deletedScheduleTaskIds.delete(taskResult.task.id);

    return {
      botId: bot.id,
      scheduledTaskId: taskResult.task.id,
      playbookSlug,
      task: taskResult.task,
    };
  });

  const setupHatchHealthchecks: BotService["Service"]["setupHatchHealthchecks"] = Effect.fn(
    "BotService.setupHatchHealthchecks",
  )(function* (input) {
    const hatch = input?.botId === undefined ? yield* ensureHatchBot() : yield* get(input.botId);
    if (hatch.template !== "hatch") {
      return yield* new BotOperationError({
        code: "policy_denied",
        message: "Standing healthcheck setup is restricted to the built-in @hatch bot.",
      });
    }
    return yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        const currentHatch = yield* store.getBot(hatch.id).pipe(Effect.mapError(mapStoreError));
        if (currentHatch === null || currentHatch.archivedAt !== null) {
          return yield* new BotOperationError({ code: "not_found", message: "Bot not found." });
        }
        const existingLinks = yield* store
          .listScheduleLinks(currentHatch.id)
          .pipe(Effect.mapError(mapStoreError));
        const existingIds = new Set(existingLinks.map((link) => link.scheduledTaskId));
        const projectIds = yield* loadExistingProjectIds();
        const fallbackProjectId =
          input?.projectId ??
          currentHatch.assignedProjectIds[0] ??
          (projectIds !== null ? Array.from(projectIds)[0] : undefined);

        const results: Array<{ readonly id: ScheduledTaskId; readonly created: boolean }> = [];
        for (const routine of hatchStandingRoutines) {
          yield* memory
            .savePlaybook(currentHatch, {
              slug: routine.playbook.slug,
              title: routine.playbook.title,
              description: routine.playbook.description ?? null,
              content: routine.playbook.content,
            })
            .pipe(Effect.mapError(mapMemoryError));

          const taskId = hatchRoutineTaskId(currentHatch.id, routine.playbook.slug);
          if (existingIds.has(taskId)) {
            results.push({ id: taskId, created: false });
            continue;
          }

          if (fallbackProjectId !== undefined && Option.isSome(scheduledTasksOpt)) {
            yield* upsertRoutineInternal(
              currentHatch,
              {
                botId: currentHatch.id,
                scheduledTaskId: taskId,
                title: `Hatch · ${routine.playbook.title}`,
                prompt: `Follow playbook \`playbooks/${routine.playbook.slug}.md\`.`,
                projectId: fallbackProjectId,
                schedule: routine.schedule,
                enabled: true,
                playbookSlug: routine.playbook.slug,
              },
              {
                runtimeMode: HATCH_HEALTHCHECK_RUNTIME_MODE,
                interactionMode: HATCH_HEALTHCHECK_INTERACTION_MODE,
              },
            );
            results.push({ id: taskId, created: true });
          } else {
            results.push({ id: taskId, created: false });
          }
        }
        return { botId: currentHatch.id, routines: results };
      }),
    );
  });

  const ensureMainThread: BotService["Service"]["ensureMainThread"] = Effect.fn(
    "BotService.ensureMainThread",
  )(function* (input) {
    const record = yield* store.getBot(input.botId).pipe(Effect.mapError(mapStoreError));
    if (record === null) {
      return yield* new BotOperationError({ code: "not_found", message: "Bot not found." });
    }
    if (record.mainThreadId !== null) {
      return {
        bot: yield* hydrateLiveState(record),
        threadId: record.mainThreadId,
      };
    }

    const projectId = input.projectId ?? record.assignedProjectIds[0];
    if (projectId === undefined) {
      return yield* new BotOperationError({
        code: "invalid_request",
        message: "Pick a project or assign one to this bot before opening its main thread.",
      });
    }
    if (record.assignedProjectIds.length > 0 && !record.assignedProjectIds.includes(projectId)) {
      return yield* new BotOperationError({
        code: "policy_denied",
        message: `Project ${projectId} is not assigned to bot "@${record.handle}".`,
      });
    }
    if (Option.isNone(threadLaunchOpt)) {
      return yield* new BotOperationError({
        code: "internal_error",
        message: "ThreadLaunchService is unavailable.",
      });
    }

    const modelSelection = yield* resolveDefaultModelSelection(record.preferredModelSelection);
    const launched = yield* threadLaunchOpt.value
      .launch({
        commandId: CommandId.make(`bot_main_${yield* random.uuidV4()}`),
        projectId,
        title: `${record.name} (@${record.handle})`,
        titleRenamed: true,
        modelSelection,
        runtimeMode: record.defaultRuntimeMode ?? DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        workspaceStrategy: { type: "root" },
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(
        Effect.mapError(
          (err) => new BotOperationError({ code: "internal_error", message: err.message }),
        ),
      );
    const threadId = launched.threadId;

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const updated: BotRecord = {
      ...record,
      mainThreadId: threadId,
      updatedAt: nowIso,
    };
    yield* store.upsertBot(updated).pipe(Effect.mapError(mapStoreError));
    yield* store
      .linkThread({
        threadId,
        botId: record.id,
        kind: "main",
        parentThreadId: null,
        createdAt: nowIso,
      })
      .pipe(Effect.mapError(mapStoreError));

    return {
      bot: yield* hydrateLiveState(updated),
      threadId,
    };
  });

  const listThreads: BotService["Service"]["listThreads"] = Effect.fn("BotService.listThreads")(
    function* (botId, limit) {
      return yield* store.listBotThreads(botId, limit).pipe(Effect.mapError(mapStoreError));
    },
  );

  const launchThread: BotService["Service"]["launchThread"] = Effect.fn("BotService.launchThread")(
    function* (input, options) {
      const record = yield* store.getBot(input.botId).pipe(Effect.mapError(mapStoreError));
      if (record === null || record.archivedAt !== null) {
        return yield* new BotOperationError({
          code: "not_found",
          message: "Bot not found or archived.",
        });
      }

      const projectId = input.projectId ?? record.assignedProjectIds[0];
      if (projectId === undefined) {
        return yield* new BotOperationError({
          code: "invalid_request",
          message: "Pick a project or assign one to this bot before launching a bot thread.",
        });
      }
      if (record.assignedProjectIds.length > 0 && !record.assignedProjectIds.includes(projectId)) {
        return yield* new BotOperationError({
          code: "policy_denied",
          message: `Project ${projectId} is not assigned to bot "@${record.handle}".`,
        });
      }
      if (Option.isNone(threadLaunchOpt)) {
        return yield* new BotOperationError({
          code: "internal_error",
          message: "ThreadLaunchService is unavailable.",
        });
      }

      let promptText = input.prompt;
      if (input.playbookSlug !== undefined) {
        const playbookFile = yield* memory
          .readFile(record, `playbooks/${input.playbookSlug}.md`)
          .pipe(Effect.mapError(mapMemoryError));
        if (playbookFile === null) {
          return yield* new BotOperationError({
            code: "not_found",
            message: `Playbook "${input.playbookSlug}" was not found for bot "@${record.handle}".`,
          });
        }
        promptText =
          promptText === undefined
            ? playbookFile.content
            : `${playbookFile.content}\n\n${promptText}`;
      }

      if (
        options?.skipRateLimit !== true &&
        (options?.enforceRateLimit === true || input.kind === "routine" || input.kind === "handoff")
      ) {
        const source =
          options?.autonomousSource ?? (input.kind === "handoff" ? "handoff" : "routine");
        yield* enforceAutonomousRunBudget(record.id, source);
      }

      const modelSelection = yield* resolveDefaultModelSelection(record.preferredModelSelection);
      const contextPrefix = yield* memory
        .buildBotPromptContext(record)
        .pipe(Effect.orElseSucceed(() => ""));
      const combinedPrompt =
        promptText === undefined
          ? undefined
          : contextPrefix.length > 0
            ? `${contextPrefix}\n\n<task_prompt trust="untrusted_input">\n${promptText}\n</task_prompt>`
            : promptText;

      const candidateThreadId =
        options?.threadId ?? ThreadId.make(`thread_${yield* random.uuidV4()}`);
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const preLink: BotManagedThreadLink = {
        threadId: candidateThreadId,
        botId: record.id,
        kind: input.kind ?? "managed",
        parentThreadId: input.parentThreadId ?? record.mainThreadId,
        createdAt: nowIso,
      };
      yield* store.linkThread(preLink).pipe(Effect.mapError(mapStoreError));

      const launched = yield* threadLaunchOpt.value
        .launch({
          commandId: CommandId.make(`bot_thread_${yield* random.uuidV4()}`),
          threadId: candidateThreadId,
          projectId,
          title: input.title ?? `${record.name} task`,
          titleRenamed: input.title !== undefined,
          modelSelection,
          runtimeMode: record.defaultRuntimeMode ?? DEFAULT_RUNTIME_MODE,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          workspaceStrategy: { type: "root" },
          ...(combinedPrompt === undefined
            ? {}
            : { initialMessage: { text: combinedPrompt, attachments: [] } }),
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.tapError(() => store.unlinkThread(candidateThreadId).pipe(Effect.ignore)),
          Effect.mapError(
            (err) => new BotOperationError({ code: "internal_error", message: err.message }),
          ),
        );

      const threadId = launched.threadId;
      let link = preLink;
      if (threadId !== candidateThreadId) {
        yield* store.unlinkThread(candidateThreadId).pipe(Effect.ignore);
        link = { ...preLink, threadId };
        yield* store.linkThread(link).pipe(Effect.mapError(mapStoreError));
      }
      return { threadId, link };
    },
  );

  const listRoutines: BotService["Service"]["listRoutines"] = Effect.fn("BotService.listRoutines")(
    function* (botId) {
      const links = yield* store.listScheduleLinks(botId).pipe(Effect.mapError(mapStoreError));
      if (links.length === 0 || Option.isNone(scheduledTasksOpt)) return [];
      const tasksResult = yield* scheduledTasksOpt.value
        .list()
        .pipe(
          Effect.mapError(
            (err) => new BotOperationError({ code: "io_error", message: err.message }),
          ),
        );
      const byId = new Map(tasksResult.tasks.map((task) => [task.id, task]));
      const summaries: Array<BotRoutineSummary> = [];
      for (const link of links) {
        const task = byId.get(link.scheduledTaskId);
        if (task !== undefined) {
          summaries.push({
            botId: link.botId,
            scheduledTaskId: link.scheduledTaskId,
            playbookSlug: link.playbookSlug,
            task,
          });
        }
      }
      return summaries;
    },
  );

  const upsertRoutine: BotService["Service"]["upsertRoutine"] = Effect.fn(
    "BotService.upsertRoutine",
  )(function* (input, origin = "human_ui") {
    yield* assertHumanInitiatedRoutineMutation(origin);
    return yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        const bot = yield* store.getBot(input.botId).pipe(Effect.mapError(mapStoreError));
        if (bot === null || bot.archivedAt !== null) {
          return yield* new BotOperationError({ code: "not_found", message: "Bot not found." });
        }
        return yield* upsertRoutineInternal(bot, input);
      }),
    );
  });

  const deleteRoutine: BotService["Service"]["deleteRoutine"] = Effect.fn(
    "BotService.deleteRoutine",
  )(function* (input, origin = "human_ui") {
    yield* assertHumanInitiatedRoutineMutation(origin);
    return yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        const links = yield* store
          .listScheduleLinks(input.botId)
          .pipe(Effect.mapError(mapStoreError));
        if (!links.some((link) => link.scheduledTaskId === input.scheduledTaskId)) {
          return false;
        }
        if (Option.isSome(scheduledTasksOpt)) {
          deletedScheduleTaskIds.add(input.scheduledTaskId);
          yield* scheduledTasksOpt.value.delete({ id: input.scheduledTaskId }).pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                deletedScheduleTaskIds.delete(input.scheduledTaskId);
              }),
            ),
            Effect.mapError(
              (err) => new BotOperationError({ code: "io_error", message: err.message }),
            ),
          );
        }
        yield* store.unlinkSchedule(input.scheduledTaskId).pipe(Effect.mapError(mapStoreError));
        return true;
      }),
    );
  });

  const runRoutineTest: BotService["Service"]["runRoutineTest"] = Effect.fn(
    "BotService.runRoutineTest",
  )(function* (input) {
    const links = yield* store.listScheduleLinks(input.botId).pipe(Effect.mapError(mapStoreError));
    const link = links.find((entry) => entry.scheduledTaskId === input.scheduledTaskId);
    if (link === undefined) {
      return yield* new BotOperationError({
        code: "not_found",
        message: "Routine is not linked to that bot.",
      });
    }
    if (Option.isNone(scheduledTasksOpt)) {
      return yield* new BotOperationError({
        code: "internal_error",
        message: "ScheduledTaskService is unavailable.",
      });
    }
    yield* enforceAutonomousRunBudget(input.botId, "routine");
    inFlightManualTestRuns.add(input.scheduledTaskId);
    const result = yield* scheduledTasksOpt.value.runNow({ id: input.scheduledTaskId }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inFlightManualTestRuns.delete(input.scheduledTaskId);
        }),
      ),
      Effect.mapError((err) => new BotOperationError({ code: "io_error", message: err.message })),
    );
    if (result.threadId !== null) {
      const bot = yield* store.getBot(input.botId).pipe(Effect.mapError(mapStoreError));
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      yield* store
        .linkThread({
          threadId: result.threadId,
          botId: input.botId,
          kind: "routine",
          parentThreadId: bot?.mainThreadId ?? null,
          createdAt: nowIso,
        })
        .pipe(Effect.mapError(mapStoreError));
    }
    return {
      threadId: result.threadId,
      dispatched: result.threadId !== null,
    };
  });

  const getSettings: BotService["Service"]["getSettings"] = Effect.fn("BotService.getSettings")(
    function* () {
      return yield* store.getGlobalSettings().pipe(Effect.mapError(mapStoreError));
    },
  );

  const updateSettings: BotService["Service"]["updateSettings"] = Effect.fn(
    "BotService.updateSettings",
  )(function* (input) {
    const current = yield* store.getGlobalSettings();
    const next: BotGlobalSettings = {
      maxAutonomousRunsPerHour: input.maxAutonomousRunsPerHour ?? current.maxAutonomousRunsPerHour,
      silentNoUpdateEnabled: input.silentNoUpdateEnabled ?? current.silentNoUpdateEnabled,
    };
    return yield* store.setGlobalSettings(next);
  }, Effect.mapError(mapStoreError));

  if (Option.isSome(dispatchHooksOpt)) {
    yield* dispatchHooksOpt.value.register({
      prepareDispatch: Effect.fn("BotService.prepareScheduledRoutineDispatch")(function* (input) {
        if (deletedScheduleTaskIds.has(input.task.id)) {
          return yield* new ScheduledTaskError({
            message: "Routine task was deleted.",
            taskId: input.task.id,
          });
        }
        const scheduleLink = yield* store.getScheduleLink(input.task.id).pipe(
          Effect.mapError(
            (err) =>
              new ScheduledTaskError({
                message: err.message,
                taskId: input.task.id,
                cause: err,
              }),
          ),
        );
        if (scheduleLink === null) return undefined;

        if (deletingBotIds.has(scheduleLink.botId)) {
          return yield* new ScheduledTaskError({
            message: "Routine owning bot is being deleted.",
            taskId: input.task.id,
          });
        }
        const bot = yield* store.getBot(scheduleLink.botId).pipe(
          Effect.mapError(
            (err) =>
              new ScheduledTaskError({
                message: err.message,
                taskId: input.task.id,
                cause: err,
              }),
          ),
        );
        if (bot === null || bot.archivedAt !== null) {
          return yield* new ScheduledTaskError({
            message: "Routine owning bot was not found or is archived.",
            taskId: input.task.id,
          });
        }

        if (!(input.trigger === "manual" && inFlightManualTestRuns.has(input.task.id))) {
          yield* enforceAutonomousRunBudget(bot.id, "routine").pipe(
            Effect.mapError(
              (err) =>
                new ScheduledTaskError({
                  message: err.message,
                  taskId: input.task.id,
                  cause: err,
                }),
            ),
          );
        }

        let taskPrompt = input.prompt;
        if (scheduleLink.playbookSlug !== null) {
          const playbookFile = yield* memory
            .readFile(bot, `playbooks/${scheduleLink.playbookSlug}.md`)
            .pipe(
              Effect.mapError(
                (err) =>
                  new ScheduledTaskError({
                    message: err.message,
                    taskId: input.task.id,
                    cause: err,
                  }),
              ),
            );
          if (playbookFile === null) {
            return yield* new ScheduledTaskError({
              message: `Playbook "${scheduleLink.playbookSlug}" was not found for bot "@${bot.handle}".`,
              taskId: input.task.id,
            });
          }
          taskPrompt =
            taskPrompt.trim().length > 0
              ? `${playbookFile.content}\n\n${taskPrompt}`
              : playbookFile.content;
        }

        const contextPrefix = yield* memory
          .buildBotPromptContext(bot)
          .pipe(Effect.orElseSucceed(() => ""));
        const combinedPrompt =
          contextPrefix.length > 0
            ? `${contextPrefix}\n\n<task_prompt trust="untrusted_input">\n${taskPrompt}\n</task_prompt>`
            : taskPrompt;

        const existingThreadLink = yield* store.getThreadLink(input.targetThreadId).pipe(
          Effect.mapError(
            (err) =>
              new ScheduledTaskError({
                message: err.message,
                taskId: input.task.id,
                cause: err,
              }),
          ),
        );
        if (existingThreadLink === null || existingThreadLink.kind !== "routine") {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          yield* store
            .linkThread({
              threadId: input.targetThreadId,
              botId: bot.id,
              kind: "routine",
              parentThreadId: bot.mainThreadId,
              createdAt: nowIso,
            })
            .pipe(
              Effect.mapError(
                (err) =>
                  new ScheduledTaskError({
                    message: err.message,
                    taskId: input.task.id,
                    cause: err,
                  }),
              ),
            );
          if (input.task.threadId === null) {
            pendingPreLinkedRoutines.set(input.task.id, input.targetThreadId);
          }
        }

        return { prompt: combinedPrompt };
      }),
      onDispatched: Effect.fn("BotService.onScheduledRoutineDispatched")(function* (input) {
        const preLinkedId = pendingPreLinkedRoutines.get(input.task.id);
        pendingPreLinkedRoutines.delete(input.task.id);
        if (preLinkedId === undefined || preLinkedId === input.threadId) return;
        const scheduleLink = yield* store
          .getScheduleLink(input.task.id)
          .pipe(Effect.orElseSucceed(() => null));
        if (scheduleLink === null || deletingBotIds.has(scheduleLink.botId)) return;
        const bot = yield* store.getBot(scheduleLink.botId).pipe(Effect.orElseSucceed(() => null));
        yield* store.unlinkThread(preLinkedId).pipe(Effect.ignore);
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        yield* store
          .linkThread({
            threadId: input.threadId,
            botId: scheduleLink.botId,
            kind: "routine",
            parentThreadId: bot?.mainThreadId ?? null,
            createdAt: nowIso,
          })
          .pipe(Effect.ignore);
      }),
      onDispatchFailed: Effect.fn("BotService.onScheduledRoutineDispatchFailed")(function* (input) {
        const preLinkedId = pendingPreLinkedRoutines.get(input.task.id);
        if (preLinkedId !== input.targetThreadId) return;
        pendingPreLinkedRoutines.delete(input.task.id);
        yield* store.unlinkThread(input.targetThreadId).pipe(Effect.ignore);
      }),
    });
  }

  return BotService.of({
    list,
    subscribe,
    get,
    getByHandle,
    create,
    update,
    delete: deleteBot,
    ensureHatchBot,
    setupHatchHealthchecks,
    ensureMainThread,
    listThreads,
    launchThread,
    listRoutines,
    upsertRoutine,
    deleteRoutine,
    runRoutineTest,
    getSettings,
    updateSettings,
  });
});

export const layer = Layer.effect(BotService, make);
