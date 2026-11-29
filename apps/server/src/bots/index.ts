import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BotConnectedAppsService from "./BotConnectedAppsService.ts";
import * as BotEventRouter from "./BotEventRouter.ts";
import * as BotHandoffService from "./BotHandoffService.ts";
import * as BotMemoryService from "./BotMemoryService.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

export * as BotConnectedAppsService from "./BotConnectedAppsService.ts";
export * as BotEventRouter from "./BotEventRouter.ts";
export * as BotHandoffService from "./BotHandoffService.ts";
export * as BotMemoryService from "./BotMemoryService.ts";
export * as BotService from "./BotService.ts";
export * as BotStore from "./BotStore.ts";

const baseLayer = Layer.mergeAll(BotStore.layer, BotMemoryService.layer);

const serviceAndAppsLayer = Layer.mergeAll(BotConnectedAppsService.layer, BotService.layer).pipe(
  Layer.provideMerge(baseLayer),
);

const handoffAndAppsLayer = BotHandoffService.layer.pipe(Layer.provideMerge(serviceAndAppsLayer));

const routerLayer = BotEventRouter.layer.pipe(Layer.provideMerge(handoffAndAppsLayer));

const startRouterLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* BotEventRouter.BotEventRouter;
    yield* router.start();
  }),
).pipe(Layer.provideMerge(routerLayer));

export const BotsLayer = startRouterLayer;
