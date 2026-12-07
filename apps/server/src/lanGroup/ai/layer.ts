import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  LanGroupAiChat,
  LanGroupJobRequests,
  LanGroupJobs,
  LanGroupPersonalAi,
} from "../ports/LanGroupAi.ts";
import * as Background from "./background.ts";
import { makeChat } from "./chat.ts";
import { makeExecutor } from "./executor.ts";
import { makeOffers } from "./offers.ts";
import { makeJobRequests } from "./requests.ts";
import * as ThreadDefaults from "./threadDefaults.ts";

const layerJobs = Layer.effectContext(
  Effect.gen(function* () {
    const executor = yield* makeExecutor;
    const offers = yield* makeOffers(executor);
    return Context.make(
      LanGroupJobs,
      LanGroupJobs.of({
        offerReady: offers.offerReady,
        resendPending: offers.resendPending,
        handleCommand: offers.handleCommand,
        receive: executor.receive,
      }),
    ).pipe(
      Context.add(LanGroupPersonalAi, LanGroupPersonalAi.of(executor.personalAi)),
      Context.add(LanGroupJobRequests, yield* makeJobRequests),
    );
  }),
);

const layerServices = Layer.effect(LanGroupAiChat, makeChat).pipe(Layer.provideMerge(layerJobs));

/**
 * AI line ④: LanGroupJobs, LanGroupAiChat, LanGroupPersonalAi and LanGroupJobRequests, using LanGroupBus,
 * LanGroupBoard, LanGroupUplink and the orchestration services runtimeLayer.ts provides.
 */
export const layerAi = layerServices.pipe(
  Layer.provide(Layer.merge(Background.layer, ThreadDefaults.layer)),
);
