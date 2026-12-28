// How the server wires bots: one BotChannels registry, read by BotService and written by every
// channel adapter. server.ts uses these exact layers, so the composition test exercises them.
import { BOT_T3_CHANNEL } from "@t3tools/contracts/bots";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BotActivity from "./bots/BotActivity.ts";
import * as BotBehaviourRunner from "./bots/BotBehaviourRunner.ts";
import * as BotChannel from "./bots/BotChannel.ts";
import * as BotGateway from "./bots/BotGateway.ts";
import * as BotSecretUse from "./bots/BotSecretUse.ts";
import * as BotRoutines from "./bots/BotRoutines.ts";
import * as BotService from "./bots/BotService.ts";
import * as ForkDefaultBots from "./bots/ForkDefaultBots.ts";
import * as ProactiveGate from "./bots/ProactiveGate.ts";
import * as BotThreads from "./bots/BotThreads.ts";
import * as ProjectionStoreV2 from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as RoutineHooks from "./scheduledTasks/RoutineHooks.ts";
import * as BotMailbox from "./routineTriggers/BotMailbox.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as RoutineEventRouter from "./routineTriggers/RoutineEventRouter.ts";
import * as RoutineOutputs from "./routineTriggers/RoutineOutputs.ts";
import * as SlackBots from "./slack/SlackBots.ts";
import * as TeamRelayBots from "./teamRelay/TeamRelayBots.ts";

// BotChannels comes out with BotService so adapters register with the registry it reads.
const layerBotService = BotService.layer.pipe(
  Layer.provideMerge(BotChannel.layer),
  Layer.provide(
    Layer.mergeAll(
      // Intros, check-ins and proactive work, run once for every bot; Kev may gate the last.
      BotBehaviourRunner.layer.pipe(
        Layer.provide(ProactiveGate.layerLive.pipe(Layer.provide(ProjectionStoreV2.layer))),
      ),
      // What each bot is doing, as its thread title, from the text generation model.
      BotActivity.layer.pipe(
        Layer.provide(Layer.merge(BotThreads.layerWithProjections, ProjectionStoreV2.layer)),
      ),
      BotThreads.layerWithProjections,
      BotGateway.layerLive,
      // The same instance turn start fills, by layer memoization: turning a bot off ends its use.
      BotSecretUse.layer,
      ProjectionStoreV2.layer,
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
    ),
  ),
);

// The same BotChannels and routine-hooks slot as BotService and the scheduler: layers memoize.
const layerBotRoutines = BotRoutines.layer.pipe(
  Layer.provide(Layer.mergeAll(BotChannel.layer, ProjectionStoreV2.layer)),
);

/** BotService and its registry, and bots' routines, with their event subscriptions running. */
export const layerBots = Layer.mergeAll(
  layerBotService,
  layerBotRoutines,
  Layer.effectDiscard(BotService.BotService.pipe(Effect.flatMap((bots) => bots.start()))).pipe(
    Layer.provide(layerBotService),
  ),
  Layer.effectDiscard(
    BotRoutines.BotRoutines.pipe(Effect.flatMap((routines) => routines.start())),
  ).pipe(Layer.provide(Layer.merge(layerBotRoutines, RoutineHooks.layerSlot))),
);

/** The Chief of Staff bot, seeded beside boot; needs BotService and BotSkills from the server. */
export const layerDefaultBots = Layer.effectDiscard(
  Effect.forkScoped(ForkDefaultBots.seedChiefOfStaff),
);

/** Team Relay as a bot channel, registered with the BotChannels that BotService reads. */
export const layerTeamRelayBotChannel = Layer.effectDiscard(
  Effect.gen(function* () {
    const relayBots = yield* TeamRelayBots.TeamRelayBots;
    yield* (yield* BotChannel.BotChannels).register(relayBots.channel);
    yield* relayBots.start(yield* BotService.BotService);
  }),
);

/** Slack as a bot channel, and every Slack message to the bot's routines. */
const layerSlackBotChannel = Layer.effectDiscard(
  Effect.gen(function* () {
    const slack = yield* SlackBots.SlackBots;
    const channels = yield* BotChannel.BotChannels;
    yield* channels.register(slack.channel);
    yield* slack.start({
      bots: yield* BotService.BotService,
      router: yield* RoutineEventRouter.RoutineEventRouter,
      t3Link: (threadId) => channels.get(BOT_T3_CHANNEL)?.linkToThread(threadId) ?? `/${threadId}`,
    });
  }),
);

const outputFailed = (error: { readonly message: string }) =>
  new RoutineOutputs.RoutineOutputError({ detail: error.message });

/** Where routine PR comments and Team Relay posts go; Slack registers its own. */
export const layerRoutineOutputTargets = Layer.effectDiscard(
  Effect.gen(function* () {
    const targets = yield* RoutineOutputs.RoutineOutputTargets;
    const pullRequests = yield* PullRequestService.PullRequestService;
    const relayBots = yield* TeamRelayBots.TeamRelayBots;
    yield* targets.register({
      prComment: (input) =>
        pullRequests
          .comment({
            projectId: ProjectId.make(input.projectId),
            host: "github.com",
            repository: input.repo,
            number: input.pr,
            body: input.text,
          })
          .pipe(Effect.mapError(outputFailed)),
      teamRelayPost: (input) =>
        relayBots
          .postToGroup({
            botId: input.botId,
            groupId: input.groupId,
            text: input.text,
            hops: input.hops,
          })
          .pipe(Effect.mapError(outputFailed)),
    });
  }),
);

/** Slack, routine outputs and bots' mailboxes: what wakes routines and where they answer. */
export const layerRoutineChannels = Layer.mergeAll(
  layerSlackBotChannel,
  layerRoutineOutputTargets,
  BotMailbox.layerPollerRunning.pipe(Layer.provide(BotMailbox.layerGmail)),
);
