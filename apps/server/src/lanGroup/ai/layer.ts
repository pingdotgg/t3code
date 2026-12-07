import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  LanGroupAiChat,
  LanGroupJobRequests,
  LanGroupJobs,
  LanGroupPersonalAi,
  LanGroupTaskChanges,
} from "../ports/LanGroupAi.ts";
import * as Attachments from "./attachments.ts";
import * as Background from "./background.ts";
import { makeChat } from "./chat.ts";
import { makeExecutor } from "./executor.ts";
import { LanGroupJobThreads } from "./jobThreads.ts";
import { makeOffers } from "./offers.ts";
import { makeJobRequests } from "./requests.ts";
import { makeTaskChanges } from "./taskChanges.ts";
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
      Context.add(LanGroupTaskChanges, yield* makeTaskChanges(offers)),
      Context.add(LanGroupJobThreads, LanGroupJobThreads.of({ runningJob: executor.runningJob })),
    );
  }),
);

const layerServices = Layer.effect(LanGroupAiChat, makeChat).pipe(Layer.provideMerge(layerJobs));

/**
 * AI line ④: LanGroupJobs, LanGroupAiChat, LanGroupPersonalAi, LanGroupJobRequests and
 * LanGroupTaskChanges, using LanGroupBus,
 * LanGroupBoard, LanGroupUplink and the orchestration services runtimeLayer.ts provides; also
 * LanGroupJobThreads for the `lan_group_delegate` tool.
 */
export const layerAi = layerServices.pipe(
  Layer.provide(Layer.mergeAll(Background.layer, ThreadDefaults.layer, Attachments.layer)),
);
