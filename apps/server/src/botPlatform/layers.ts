// @effect-diagnostics anyUnknownInErrorContext:off anyUnknownInRequirementsContext:off -- layer composition is a service boundary whose concrete requirements are supplied by server composition.
import {
  layerConfig,
  layerEventBus,
  layerHooks,
  layerWorkspaceContextRegistry,
} from "@t3tools/bot-core/server/BotPlatformShared";
import * as BotRegistryService from "@t3tools/bot-core/registry/BotRegistryService";
import * as BotSessionService from "@t3tools/bot-core/sessions/BotSessionService";
import * as BotCockpitService from "@t3tools/bot-core/cockpit/BotCockpitService";
import * as BotDecisionService from "@t3tools/bot-core/decisions/BotDecisionService";
import * as BotLoopService from "@t3tools/bot-core/loops/BotLoopService";
import * as BotMemoryService from "@t3tools/bot-core/memory/BotMemoryService";
import * as BotMemoryReviewer from "@t3tools/bot-core/memory/BotMemoryReviewer";
import * as BotMcpConnectionsService from "@t3tools/bot-core/mcp/connections";
import * as BotUsageLogService from "@t3tools/bot-core/telemetry/BotUsageLogService";
import * as BotMcpCredentialStore from "@t3tools/bot-core/mcp/credential-store";
import * as BotMcpHttp from "@t3tools/bot-core/mcp/http";
import { BOT_MCP_OAUTH_CALLBACK_PATH } from "@t3tools/bot-core/constants";
import * as Config from "effect/Config";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import { resolveBotOAuthRedirectUri } from "./BotMcpRoute.ts";
import { layerReviewExecutor } from "./BotMemoryReviewExecutor.ts";
import * as BotPlatformServer from "./BotPlatformServer.ts";

export const layerBotPlatformCore = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const stateDir = config.stateDir;
    const publicOrigin = yield* Config.option(Config.String("T3_BOT_OAUTH_PUBLIC_ORIGIN")).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    const loopbackRedirectUri = `http://127.0.0.1:${config.port}${BOT_MCP_OAUTH_CALLBACK_PATH}`;
    const redirectUri = resolveBotOAuthRedirectUri({
      port: config.port,
      publicOrigin: Option.getOrUndefined(publicOrigin),
    });
    const layerPlatformConfig = layerConfig({ stateDir, loopbackPort: config.port });
    const layerRegistry = BotRegistryService.layer.pipe(
      Layer.provide(BotRegistryService.layerWorkspacesConfig(`${stateDir}/bot-workspaces`)),
    );
    const layerReviewer = BotMemoryReviewer.layer.pipe(
      Layer.provide(BotMemoryService.layer),
      Layer.provide(layerReviewExecutor),
    );
    const layerConnections = BotMcpConnectionsService.layer({
      redirectUri,
      ...(redirectUri === loopbackRedirectUri
        ? {}
        : { additionalRedirectUris: [loopbackRedirectUri] }),
    }).pipe(
      Layer.provide(BotMcpCredentialStore.layer({ stateDir })),
      Layer.provide(BotMcpHttp.layerFetch),
      Layer.provide(BotMcpHttp.layerNodeDns),
    );
    const layerUsageLog = BotUsageLogService.layer.pipe(
      Layer.provide(
        BotUsageLogService.layerConfig({ jsonlPath: `${stateDir}/bot-usage-events.jsonl` }),
      ),
      Layer.provide(SecureRandom.layerWebCrypto),
    );
    const layerDomain = Layer.mergeAll(
      layerRegistry,
      BotSessionService.layer,
      BotCockpitService.layer,
      BotDecisionService.layer,
      BotLoopService.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
      BotMemoryService.layer,
      layerReviewer,
      layerConnections,
      layerUsageLog,
    );
    const layerPlatformHooks = layerHooks.pipe(
      Layer.provide(layerDomain),
      Layer.provide(layerPlatformConfig),
      Layer.provide(layerEventBus),
      Layer.provide(layerWorkspaceContextRegistry),
    );
    return Layer.mergeAll(
      layerPlatformConfig,
      layerEventBus,
      layerWorkspaceContextRegistry,
      layerDomain,
      layerPlatformHooks,
    );
  }),
);

export const layerBotPlatformServer = BotPlatformServer.layer.pipe(
  Layer.provideMerge(layerBotPlatformCore),
);
