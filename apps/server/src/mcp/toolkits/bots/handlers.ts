import {
  isRuntimeModeAbove,
  OrchestratorMcpFailure,
  ThreadId,
  type BotId,
  type BotOperationError,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as BotConnectedAppsService from "../../../bots/BotConnectedAppsService.ts";
import { BOT_DESIGN_GUIDE } from "../../../bots/BotDesignGuide.ts";
import * as BotEventRouter from "../../../bots/BotEventRouter.ts";
import type { BotFactoryCaller, BotMutationOrigin } from "../../../bots/BotFactoryPolicy.ts";
import * as BotHandoffService from "../../../bots/BotHandoffService.ts";
import * as BotMemoryService from "../../../bots/BotMemoryService.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as BotStore from "../../../bots/BotStore.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { BotsToolkit } from "./tools.ts";

const mapBotError = (error: BotOperationError): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({
    code:
      error.code === "not_found" ||
      error.code === "invalid_request" ||
      error.code === "policy_denied" ||
      error.code === "conflict" ||
      error.code === "rate_limited"
        ? "invalid_request"
        : "orchestration_error",
    message: error.message,
  });

const mapMemoryError = (error: BotMemoryService.BotMemoryError): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({
    code:
      error._tag === "BotMemoryPathError" ||
      error._tag === "BotMemoryConflictError" ||
      error._tag === "BotMemoryLimitError"
        ? "invalid_request"
        : "orchestration_error",
    message: error.message,
  });

const mapStoreError = (error: BotStore.BotStoreError): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

const MAX_LINEAGE_DEPTH = 16;

const resolveThreadOriginFromLineage = Effect.fn("botsMcp.resolveThreadOriginFromLineage")(
  function* (
    store: BotStore.BotStore["Service"],
    orchestratorOpt: Option.Option<Orchestrator.OrchestratorV2["Service"]>,
    threadId: ThreadId | undefined,
  ) {
    if (threadId === undefined) {
      return { origin: "human_thread" as BotMutationOrigin, threadLink: null };
    }
    let inheritedLink = yield* store.getThreadLink(threadId);
    let currentThreadId: ThreadId | null = threadId;
    let currentLink = inheritedLink;
    let origin: BotMutationOrigin = "human_thread";
    const visited = new Set<ThreadId>([threadId]);
    let reachedRoot = false;

    for (let step = 0; step < MAX_LINEAGE_DEPTH && currentThreadId !== null; step += 1) {
      if (currentLink !== null) {
        if (inheritedLink === null) {
          inheritedLink = currentLink;
        }
        if (currentLink.kind === "routine") {
          origin = "routine_run";
          reachedRoot = true;
          break;
        }
        if (currentLink.kind === "handoff") {
          origin = "bot_handoff";
        }
      }

      let nextParentId: ThreadId | null = currentLink?.parentThreadId ?? null;
      if (nextParentId === null && Option.isSome(orchestratorOpt)) {
        const lookupId: ThreadId = currentThreadId;
        const shell = yield* orchestratorOpt.value
          .getThreadShell(lookupId)
          .pipe(Effect.orElseSucceed(() => null));
        nextParentId = shell?.lineage.parentThreadId ?? null;
      }

      if (nextParentId === null) {
        reachedRoot = true;
        break;
      }
      if (visited.has(nextParentId)) {
        break;
      }
      visited.add(nextParentId);
      currentThreadId = nextParentId;
      currentLink = yield* store.getThreadLink(nextParentId);
    }

    if (!reachedRoot && origin === "human_thread") {
      origin = "bot_handoff";
    }
    return { origin, threadLink: inheritedLink };
  },
  Effect.mapError(mapStoreError),
);

const clampRuntimeMode = (mode: RuntimeMode, ceiling: RuntimeMode | undefined): RuntimeMode =>
  ceiling !== undefined && isRuntimeModeAbove(mode, ceiling) ? ceiling : mode;

const resolveBotCallerContext = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const loaded = yield* loadCaller();
  const store = yield* BotStore.BotStore;
  const orchestratorOpt = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const { origin, threadLink } = yield* resolveThreadOriginFromLineage(
    store,
    orchestratorOpt,
    scope.thread?.threadId,
  );
  const runtimeMode = clampRuntimeMode(loaded.limits.runtimeMode, scope.runtimeModeCeiling);
  return {
    scope,
    origin,
    threadLink,
    callerBotId: threadLink?.botId as BotId | undefined,
    runtimeMode,
  };
});

const resolveFactoryCaller = Effect.gen(function* () {
  const ctx = yield* resolveBotCallerContext;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const threadScope = yield* McpInvocationContext.requireThreadScope(
    ctx.scope,
    "Bot factory tools",
  );
  const projects = yield* projectStore.listShells().pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Failed to load projects for factory validation.",
        }),
    ),
  );
  const caller: BotFactoryCaller = {
    origin: ctx.origin,
    threadId: threadScope.thread.threadId,
    threadTitle: ctx.threadLink ? `bot:${ctx.threadLink.botId}` : "mcp-thread",
    botId: ctx.callerBotId,
    runtimeMode: ctx.runtimeMode,
    existingProjectIds: new Set(projects.map((p) => p.id)),
  };
  return { caller, creatorBotId: ctx.callerBotId, ctx };
});

const assertHumanOriginForMutation = (origin: BotMutationOrigin, action: string) =>
  origin === "routine_run" || origin === "bot_handoff"
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Autonomous routine runs and bot handoffs cannot ${action}.`,
        }),
      )
    : Effect.void;

export const layer = McpToolAccess.toLayer(BotsToolkit, {
  bot_list: McpToolAccess.reads((input) =>
    Effect.flatMap(BotService.BotService, (bots) =>
      bots.list(input).pipe(Effect.mapError(mapBotError)),
    ),
  ),
  bot_design_guide: McpToolAccess.reads(() => Effect.succeed({ guide: BOT_DESIGN_GUIDE })),
  bot_create: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      if (input.approvedByUser !== true) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Present the proposed bot design to the user and obtain explicit approval (`approvedByUser: true`) before calling `bot_create`.",
        });
      }
      const { caller, creatorBotId } = yield* resolveFactoryCaller;
      const bots = yield* BotService.BotService;
      const created = yield* bots
        .create(
          {
            name: input.name,
            handle: input.handle,
            title: input.title,
            description: input.description,
            rolePrompt: input.rolePrompt,
            avatar: input.avatar,
            defaultRuntimeMode: input.defaultRuntimeMode,
            assignedProjectIds: input.assignedProjectIds,
            skillNames: input.skillNames,
            connectedAppIds: input.connectedAppIds,
            browserProfileId: input.browserProfileId,
          },
          {
            caller,
            creatorBotId,
            playbooks: input.playbooks,
            approvedByUser: input.approvedByUser,
          },
        )
        .pipe(Effect.mapError(mapBotError));
      return { id: created.id, handle: created.handle };
    }),
  ),
  bot_update: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      if (input.approvedByUser !== true) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Present the proposed bot update to the user and obtain explicit approval (`approvedByUser: true`) before calling `bot_update`.",
        });
      }
      const { caller, creatorBotId } = yield* resolveFactoryCaller;
      if (creatorBotId !== undefined && input.botId !== creatorBotId) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A bot may only update its own record.",
        });
      }
      const bots = yield* BotService.BotService;
      const updated = yield* bots
        .update(input, { caller, creatorBotId, approvedByUser: input.approvedByUser })
        .pipe(Effect.mapError(mapBotError));
      return { id: updated.id, handle: updated.handle };
    }),
  ),
  bot_hatch_setup: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveBotCallerContext;
      yield* McpInvocationContext.requireThreadScope(ctx.scope, "bot_hatch_setup");
      yield* assertHumanOriginForMutation(ctx.origin, "set up Hatch healthchecks");
      const store = yield* BotStore.BotStore;
      if (ctx.callerBotId !== undefined) {
        const callerBot = yield* store.getBot(ctx.callerBotId).pipe(Effect.mapError(mapStoreError));
        if (callerBot?.template !== "hatch") {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Only the built-in @hatch bot may run `bot_hatch_setup`.",
          });
        }
      }
      const bots = yield* BotService.BotService;
      return yield* bots.setupHatchHealthchecks(input).pipe(Effect.mapError(mapBotError));
    }),
  ),
  bot_routine_no_update: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadScope = yield* McpInvocationContext.requireThreadScope(
        scope,
        "bot_routine_no_update",
      );
      const store = yield* BotStore.BotStore;
      const threadId = threadScope.thread.threadId;
      const link = yield* store.getThreadLink(threadId).pipe(Effect.mapError(mapStoreError));
      if (link?.kind !== "routine") {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "`bot_routine_no_update` may only be called from a bot routine thread.",
        });
      }
      const router = yield* BotEventRouter.BotEventRouter;
      yield* router.markRunSilent({ threadId, runId: input.runId });
      return { markedSilent: true };
    }),
  ),
  bot_spawn_thread: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveBotCallerContext;
      yield* assertHumanOriginForMutation(ctx.origin, "spawn new bot threads");
      if (ctx.callerBotId !== undefined && input.botId !== ctx.callerBotId) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A bot may only spawn threads for itself.",
        });
      }
      const bots = yield* BotService.BotService;
      return yield* bots
        .launchThread(
          {
            ...input,
            parentThreadId: ctx.scope.thread?.threadId ?? input.parentThreadId,
          },
          { enforceRateLimit: true, autonomousSource: "routine" },
        )
        .pipe(Effect.mapError(mapBotError));
    }),
  ),
  bot_list_threads: McpToolAccess.reads((input) =>
    Effect.flatMap(BotService.BotService, (bots) =>
      bots.listThreads(input.botId, input.limit).pipe(
        Effect.mapError(mapBotError),
        Effect.map((threads) => ({ threads })),
      ),
    ),
  ),
  bot_memory_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveBotCallerContext;
      if (ctx.callerBotId !== undefined && input.botId !== ctx.callerBotId) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A bot may only read its own memory files.",
        });
      }
      const store = yield* BotStore.BotStore;
      const memory = yield* BotMemoryService.BotMemoryService;
      const bot = yield* store.getBot(input.botId).pipe(Effect.mapError(mapStoreError));
      if (bot === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Bot not found.",
        });
      }
      const file = yield* memory
        .readFile(bot, input.relativePath)
        .pipe(Effect.mapError(mapMemoryError));
      return { file };
    }),
  ),
  bot_memory_write: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveBotCallerContext;
      yield* assertHumanOriginForMutation(ctx.origin, "write bot memory files");
      if (input.relativePath === "IDENTITY.md") {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Bots cannot overwrite `IDENTITY.md` via MCP.",
        });
      }
      if (ctx.callerBotId !== undefined && input.botId !== ctx.callerBotId) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A bot may only write its own memory files.",
        });
      }
      const store = yield* BotStore.BotStore;
      const memory = yield* BotMemoryService.BotMemoryService;
      const bot = yield* store.getBot(input.botId).pipe(Effect.mapError(mapStoreError));
      if (bot === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Bot not found.",
        });
      }
      const file = yield* memory
        .writeFile(bot, {
          relativePath: input.relativePath,
          content: input.content,
          expectedSha256: input.expectedSha256,
        })
        .pipe(Effect.mapError(mapMemoryError));
      return { file };
    }),
  ),
  bot_playbook_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveBotCallerContext;
      if (ctx.callerBotId !== undefined && input.botId !== ctx.callerBotId) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A bot may only list its own playbooks.",
        });
      }
      const store = yield* BotStore.BotStore;
      const memory = yield* BotMemoryService.BotMemoryService;
      const bot = yield* store.getBot(input.botId).pipe(Effect.mapError(mapStoreError));
      if (bot === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Bot not found.",
        });
      }
      const playbooks = yield* memory.listPlaybooks(bot).pipe(Effect.mapError(mapMemoryError));
      return { playbooks };
    }),
  ),
  bot_playbook_save: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveBotCallerContext;
      yield* assertHumanOriginForMutation(ctx.origin, "save bot playbooks");
      if (ctx.callerBotId !== undefined && input.botId !== ctx.callerBotId) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A bot may only save playbooks for itself.",
        });
      }
      const store = yield* BotStore.BotStore;
      const memory = yield* BotMemoryService.BotMemoryService;
      const bot = yield* store.getBot(input.botId).pipe(Effect.mapError(mapStoreError));
      if (bot === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Bot not found.",
        });
      }
      const playbook = yield* memory
        .savePlaybook(bot, {
          slug: input.slug,
          title: input.title,
          description: input.description,
          content: input.content,
          expectedSha256: input.expectedSha256,
        })
        .pipe(Effect.mapError(mapMemoryError));
      return { playbook };
    }),
  ),
  bot_handoff_create: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadScope = yield* McpInvocationContext.requireThreadScope(
        scope,
        "bot_handoff_create",
      );
      const store = yield* BotStore.BotStore;
      const sourceThreadId = threadScope.thread.threadId;
      const threadLink = yield* store
        .getThreadLink(sourceThreadId)
        .pipe(Effect.mapError(mapStoreError));
      if (threadLink === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Only a bot-linked thread can create a bot handoff.",
        });
      }
      if (input.fromBotId !== threadLink.botId) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "`fromBotId` must match the calling thread's bot.",
        });
      }
      if (input.sourceThreadId !== sourceThreadId) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "`sourceThreadId` must match the calling thread.",
        });
      }
      const activeParent = yield* store
        .findActiveHandoffByTargetThread(sourceThreadId)
        .pipe(Effect.mapError(mapStoreError));
      const parentHandoffId = activeParent?.id ?? input.parentHandoffId;
      const handoffs = yield* BotHandoffService.BotHandoffService;
      const handoff = yield* handoffs
        .create({
          fromBotId: threadLink.botId,
          toBotIdOrHandle: input.toBotIdOrHandle,
          sourceThreadId,
          prompt: input.prompt,
          ...(parentHandoffId === undefined ? {} : { parentHandoffId }),
        })
        .pipe(Effect.mapError(mapBotError));
      return { handoff };
    }),
  ),
  bot_connected_apps_list: McpToolAccess.reads(() =>
    Effect.flatMap(BotConnectedAppsService.BotConnectedAppsService, (apps) =>
      apps.listCatalog().pipe(
        Effect.mapError(mapBotError),
        Effect.map((list) => ({ apps: list })),
      ),
    ),
  ),
});
