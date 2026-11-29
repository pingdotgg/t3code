import {
  BOT_WS_METHODS,
  BotOperationError,
  type BotConnectedAppConfigureInput,
  type BotConnectedAppSetupRecipeInput,
  type BotConnectedAppsCatalogInput,
  type BotCreateInput,
  type BotDeleteInput,
  type BotEnsureMainThreadInput,
  type BotGetInput,
  type BotHandoffCancelInput,
  type BotHandoffCreateInput,
  type BotHandoffListInput,
  type BotInboxDismissInput,
  type BotInboxListInput,
  type BotInboxRespondInput,
  type BotListInput,
  type BotMemoryDeleteInput,
  type BotMemoryListInput,
  type BotMemoryReadInput,
  type BotMemoryWriteInput,
  type BotPlaybookDeleteInput,
  type BotPlaybookListInput,
  type BotPlaybookSaveInput,
  type BotRecord,
  type BotRoutineDeleteInput,
  type BotRoutineListInput,
  type BotRoutineRunTestInput,
  type BotRoutineSummary,
  type BotRoutineUpsertInput,
  type BotSettingsGetInput,
  type BotSettingsUpdateInput,
  type BotThreadsLaunchInput,
  type BotThreadsListInput,
  type BotUpdateInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as BotConnectedAppsService from "../bots/BotConnectedAppsService.ts";
import type * as BotEventRouter from "../bots/BotEventRouter.ts";
import type * as BotHandoffService from "../bots/BotHandoffService.ts";
import type * as BotMemoryService from "../bots/BotMemoryService.ts";
import type * as BotService from "../bots/BotService.ts";
import type * as BotStore from "../bots/BotStore.ts";

export interface BotsWsHandlerDeps {
  readonly botService: BotService.BotService["Service"];
  readonly botStore: BotStore.BotStore["Service"];
  readonly botMemory: BotMemoryService.BotMemoryService["Service"];
  readonly botHandoffs: BotHandoffService.BotHandoffService["Service"];
  readonly botConnectedApps: BotConnectedAppsService.BotConnectedAppsService["Service"];
  readonly botEventRouter: BotEventRouter.BotEventRouter["Service"];
  readonly canViewRoutineWebhooks: boolean;
}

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

const mapStoreError = (cause: BotStore.BotStoreError) =>
  new BotOperationError({ code: "io_error", message: cause.message });

export function makeBotsWsHandlers(deps: BotsWsHandlerDeps) {
  const requireBot = (botId: BotGetInput["botId"]) =>
    deps.botStore.getBot(botId).pipe(
      Effect.mapError(mapStoreError),
      Effect.filterOrFail(
        (bot): bot is BotRecord => bot !== null,
        () => new BotOperationError({ code: "not_found", message: "Bot not found." }),
      ),
    );

  return {
    [BOT_WS_METHODS.botsSubscribe]: (input: BotListInput) => deps.botService.subscribe(input),
    [BOT_WS_METHODS.botsList]: (input: BotListInput) => deps.botService.list(input),
    [BOT_WS_METHODS.botsGet]: (input: BotGetInput) =>
      deps.botService.get(input.botId).pipe(Effect.map((bot) => ({ bot }))),
    [BOT_WS_METHODS.botsCreate]: (input: BotCreateInput) =>
      deps.botService.create(input).pipe(Effect.map((bot) => ({ bot }))),
    [BOT_WS_METHODS.botsUpdate]: (input: BotUpdateInput) =>
      deps.botService.update(input).pipe(Effect.map((bot) => ({ bot }))),
    [BOT_WS_METHODS.botsDelete]: (input: BotDeleteInput) =>
      deps.botService.delete(input.botId).pipe(Effect.map((deleted) => ({ deleted }))),
    [BOT_WS_METHODS.botsEnsureMainThread]: (input: BotEnsureMainThreadInput) =>
      deps.botService.ensureMainThread(input),
    [BOT_WS_METHODS.botsInboxList]: (input: BotInboxListInput) =>
      deps.botStore
        .listInboxItems({ botId: input.botId, status: input.status, limit: input.limit })
        .pipe(
          Effect.mapError(mapStoreError),
          Effect.map((items) => ({ items })),
        ),
    [BOT_WS_METHODS.botsInboxRespond]: (input: BotInboxRespondInput) =>
      deps.botEventRouter.respondToInboxItem(input).pipe(Effect.map((item) => ({ item }))),
    [BOT_WS_METHODS.botsInboxDismiss]: (input: BotInboxDismissInput) =>
      deps.botEventRouter.dismissInboxItem(input).pipe(Effect.map((item) => ({ item }))),
    [BOT_WS_METHODS.botsThreadsList]: (input: BotThreadsListInput) =>
      deps.botService
        .listThreads(input.botId, input.limit)
        .pipe(Effect.map((threads) => ({ threads }))),
    [BOT_WS_METHODS.botsThreadsLaunch]: (input: BotThreadsLaunchInput) =>
      deps.botService.launchThread(input),
    [BOT_WS_METHODS.botsMemoryList]: (input: BotMemoryListInput) =>
      requireBot(input.botId).pipe(
        Effect.flatMap((bot) =>
          deps.botMemory.listFiles(bot).pipe(Effect.mapError(mapMemoryError)),
        ),
        Effect.map((files) => ({ files })),
      ),
    [BOT_WS_METHODS.botsMemoryRead]: (input: BotMemoryReadInput) =>
      requireBot(input.botId).pipe(
        Effect.flatMap((bot) =>
          deps.botMemory.readFile(bot, input.relativePath).pipe(Effect.mapError(mapMemoryError)),
        ),
        Effect.map((file) => ({ file })),
      ),
    [BOT_WS_METHODS.botsMemoryWrite]: (input: BotMemoryWriteInput) =>
      requireBot(input.botId).pipe(
        Effect.flatMap((bot) =>
          deps.botMemory
            .writeFile(bot, {
              relativePath: input.relativePath,
              content: input.content,
              expectedSha256: input.expectedSha256,
            })
            .pipe(Effect.mapError(mapMemoryError)),
        ),
        Effect.map((file) => ({ file })),
      ),
    [BOT_WS_METHODS.botsMemoryDelete]: (input: BotMemoryDeleteInput) =>
      requireBot(input.botId).pipe(
        Effect.flatMap((bot) =>
          deps.botMemory.deleteFile(bot, input.relativePath).pipe(Effect.mapError(mapMemoryError)),
        ),
        Effect.map((deleted) => ({ deleted })),
      ),
    [BOT_WS_METHODS.botsPlaybooksList]: (input: BotPlaybookListInput) =>
      requireBot(input.botId).pipe(
        Effect.flatMap((bot) =>
          deps.botMemory.listPlaybooks(bot).pipe(Effect.mapError(mapMemoryError)),
        ),
        Effect.map((playbooks) => ({ playbooks })),
      ),
    [BOT_WS_METHODS.botsPlaybooksSave]: (input: BotPlaybookSaveInput) =>
      requireBot(input.botId).pipe(
        Effect.flatMap((bot) =>
          deps.botMemory
            .savePlaybook(bot, {
              slug: input.slug,
              title: input.title,
              description: input.description,
              content: input.content,
              expectedSha256: input.expectedSha256,
            })
            .pipe(Effect.mapError(mapMemoryError)),
        ),
        Effect.map((playbook) => ({ playbook })),
      ),
    [BOT_WS_METHODS.botsPlaybooksDelete]: (input: BotPlaybookDeleteInput) =>
      requireBot(input.botId).pipe(
        Effect.flatMap((bot) =>
          deps.botMemory.deletePlaybook(bot, input.slug).pipe(Effect.mapError(mapMemoryError)),
        ),
        Effect.map((deleted) => ({ deleted })),
      ),
    [BOT_WS_METHODS.botsRoutinesList]: (input: BotRoutineListInput) =>
      deps.botService.listRoutines(input.botId).pipe(
        Effect.map((routines): { readonly routines: ReadonlyArray<BotRoutineSummary> } => ({
          routines: deps.canViewRoutineWebhooks
            ? routines
            : routines.map(({ task: { webhook: _webhook, ...task }, ...routine }) => ({
                ...routine,
                task,
              })),
        })),
      ),
    [BOT_WS_METHODS.botsRoutinesUpsert]: (input: BotRoutineUpsertInput) =>
      deps.botService.upsertRoutine(input, "human_ui").pipe(Effect.map((routine) => ({ routine }))),
    [BOT_WS_METHODS.botsRoutinesDelete]: (input: BotRoutineDeleteInput) =>
      deps.botService.deleteRoutine(input, "human_ui").pipe(Effect.map((deleted) => ({ deleted }))),
    [BOT_WS_METHODS.botsRoutinesRunTest]: (input: BotRoutineRunTestInput) =>
      deps.botService.runRoutineTest(input),
    [BOT_WS_METHODS.botsHandoffsList]: (input: BotHandoffListInput) =>
      deps.botHandoffs
        .list({ botId: input.botId, limit: input.limit })
        .pipe(Effect.map((handoffs) => ({ handoffs }))),
    [BOT_WS_METHODS.botsHandoffsCreate]: (input: BotHandoffCreateInput) =>
      deps.botHandoffs.create(input).pipe(Effect.map((handoff) => ({ handoff }))),
    [BOT_WS_METHODS.botsHandoffsCancel]: (input: BotHandoffCancelInput) =>
      deps.botHandoffs.cancel(input).pipe(Effect.map(({ handoff }) => ({ handoff }))),
    [BOT_WS_METHODS.botsConnectedAppsCatalog]: (_input: BotConnectedAppsCatalogInput) =>
      deps.botConnectedApps.listCatalog().pipe(Effect.map((apps) => ({ apps }))),
    [BOT_WS_METHODS.botsConnectedAppsSetupRecipe]: (input: BotConnectedAppSetupRecipeInput) =>
      deps.botConnectedApps.getSetupRecipe(input.appId).pipe(Effect.map((recipe) => ({ recipe }))),
    [BOT_WS_METHODS.botsConnectedAppsConfigure]: (input: BotConnectedAppConfigureInput) =>
      deps.botConnectedApps.configure(input).pipe(Effect.map((app) => ({ app }))),
    [BOT_WS_METHODS.botsSettingsGet]: (_input: BotSettingsGetInput) =>
      deps.botService.getSettings().pipe(Effect.map((settings) => ({ settings }))),
    [BOT_WS_METHODS.botsSettingsUpdate]: (input: BotSettingsUpdateInput) =>
      deps.botService.updateSettings(input).pipe(Effect.map((settings) => ({ settings }))),
  } as const;
}
