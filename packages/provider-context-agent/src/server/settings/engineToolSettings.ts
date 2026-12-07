/**
 * The context-agent app's settings of the tools its models and commands call, over its HTTP API,
 * read into T3's contract: Kagi's web search and page reading, and image generation.
 *
 * @module provider-context-agent/server/settings/engineToolSettings
 */
import {
  ContextAgentClaudeImageConsent,
  type ContextAgentImageSettings,
  ContextAgentKagiSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";

import { engineMcpUrl } from "../engineMcpServer.ts";
import { getAppSetting, getAppSettingUnless, settingsError } from "./appSettingsHttp.ts";

export const IMAGE_SETTINGS_PATH = "/api/settings/image";

/** The provider pair the app keeps the consent of a Claude conversation's images under. */
const CLAUDE_IMAGE_PAIR = "anthropic->openai:media.image.generate";

const ImageView = Schema.Struct({
  imageGenerationEnabled: Schema.Boolean,
  crossProviderMediaConsent: Schema.Struct({
    pairs: Schema.Record(Schema.String, ContextAgentClaudeImageConsent),
  }),
});

/** A pair the user never chose is not allowed, as the app decides. */
export const readImageSettings = (httpClient: HttpClient.HttpClient, appUrl: string) =>
  Effect.map(
    getAppSetting(httpClient, appUrl, ImageView, IMAGE_SETTINGS_PATH),
    ({ imageGenerationEnabled, crossProviderMediaConsent }): ContextAgentImageSettings => ({
      enabled: imageGenerationEnabled,
      claudeConsent: crossProviderMediaConsent.pairs[CLAUDE_IMAGE_PAIR] ?? "disabled",
    }),
  );

export const KAGI_SETTINGS_PATH = "/api/settings/kagi";

/** The app's answer; it never says Kagi is on without a key. */
const KagiView = Schema.Struct({ keyRegistered: Schema.Boolean, enabled: Schema.Boolean });

const kagiStates = ContextAgentKagiSettings.cases;

export const readKagiSettings = (httpClient: HttpClient.HttpClient, appUrl: string) =>
  Effect.map(
    // A locked or refusing keychain is the part's own state, not a silent app.
    getAppSettingUnless(httpClient, appUrl, KagiView, KAGI_SETTINGS_PATH, "keychain_failed"),
    Option.match({
      onNone: (): ContextAgentKagiSettings => kagiStates.KeychainUnavailable.make({}),
      onSome: ({ keyRegistered, enabled }): ContextAgentKagiSettings =>
        keyRegistered ? kagiStates.KeyRegistered.make({ enabled }) : kagiStates.NoKey.make({}),
    }),
  );

/** A key travels to the app over plain HTTP, so only to an app on this machine. */
export const keyGoesToThisMachine = (appUrl: string) =>
  Option.isNone(engineMcpUrl(appUrl))
    ? Effect.fail(
        settingsError(
          "not_loopback",
          "A key is passed only to a context-agent app on this machine. Change it where the app runs.",
        ),
      )
    : Effect.void;
