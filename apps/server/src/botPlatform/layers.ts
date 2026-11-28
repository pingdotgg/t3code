// @effect-diagnostics anyUnknownInErrorContext:off anyUnknownInRequirementsContext:off -- layer composition is a service boundary whose concrete requirements are supplied by server composition.
import { layerConfig, layerEventBus, layerHooks } from "@t3tools/bot-core/server/BotPlatformShared";
import * as BotRegistryService from "@t3tools/bot-core/registry/BotRegistryService";
import * as BotSessionService from "@t3tools/bot-core/sessions/BotSessionService";
import * as BotMemoryService from "@t3tools/bot-core/memory/BotMemoryService";
import * as BotMemoryReviewer from "@t3tools/bot-core/memory/BotMemoryReviewer";
import * as BotMcpConnectionsService from "@t3tools/bot-core/mcp/connections";
import * as BotMcpCredentialStore from "@t3tools/bot-core/mcp/credential-store";
import * as BotMcpHttp from "@t3tools/bot-core/mcp/http";
import { BOT_MCP_OAUTH_CALLBACK_PATH } from "@t3tools/bot-core/constants";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as BotPlatformServer from "./BotPlatformServer.ts";

const layerReviewExecutor = Layer.effect(
  BotMemoryReviewer.BotMemoryReviewExecutor,
  Effect.gen(function* () {
    const textGenerationOption = yield* Effect.serviceOption(TextGeneration.TextGeneration);
    const config = yield* ServerConfig.ServerConfig;
    return BotMemoryReviewer.BotMemoryReviewExecutor.of({
      execute: Effect.fn("BotMemoryReviewExecutor.execute")(function* (input) {
        const modelSelection = input.modelSelection ?? {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-haiku-5-5",
        };
        if (!textGenerationOption._tag || textGenerationOption._tag !== "Some") {
          return yield* new BotMemoryReviewer.BotMemoryReviewExecutorError({
            botId: input.botId,
            transient: true,
          });
        }
        return yield* textGenerationOption.value
          .generateTranscriptionPostProcessing({
            cwd: config.stateDir,
            prompt: input.prompt,
            modelSelection,
          })
          .pipe(
            Effect.map((result) => result.transcription),
            Effect.mapError(
              (cause) =>
                new BotMemoryReviewer.BotMemoryReviewExecutorError({
                  botId: input.botId,
                  transient: true,
                  cause,
                }),
            ),
          );
      }),
    });
  }),
);

export const layerBotPlatformCore = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const stateDir = config.stateDir;
    const layerPlatformConfig = layerConfig({ stateDir, loopbackPort: config.port });
    const layerRegistry = BotRegistryService.layer.pipe(
      Layer.provide(BotRegistryService.layerWorkspacesConfig(`${stateDir}/bot-workspaces`)),
    );
    const layerReviewer = BotMemoryReviewer.layer.pipe(
      Layer.provide(BotMemoryService.layer),
      Layer.provide(layerReviewExecutor),
    );
    const layerConnections = BotMcpConnectionsService.layer({
      redirectUri: `http://127.0.0.1:${config.port}${BOT_MCP_OAUTH_CALLBACK_PATH}`,
    }).pipe(
      Layer.provide(BotMcpCredentialStore.layer({ stateDir })),
      Layer.provide(BotMcpHttp.layerFetch),
      Layer.provide(BotMcpHttp.layerNodeDns),
    );
    const layerDomain = Layer.mergeAll(
      layerRegistry,
      BotSessionService.layer,
      BotMemoryService.layer,
      layerReviewer,
      layerConnections,
    );
    const layerPlatformHooks = layerHooks.pipe(
      Layer.provide(layerDomain),
      Layer.provide(layerPlatformConfig),
    );
    return Layer.mergeAll(layerPlatformConfig, layerEventBus, layerDomain, layerPlatformHooks);
  }),
);

export const layerBotPlatformServer = BotPlatformServer.layer.pipe(
  Layer.provideMerge(layerBotPlatformCore),
);
