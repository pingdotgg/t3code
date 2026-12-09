import {
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  type ContextAgentConversation,
  ContextAgentDriver,
  ContextAgentSettings,
  listContextAgentConversations,
} from "@t3tools/provider-context-agent/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettingsService from "../serverSettings.ts";

/** A conversation of the app one enabled context-agent instance is set to. */
export interface ContextAgentInstanceConversation {
  readonly instanceId: ProviderInstanceId;
  readonly conversation: ContextAgentConversation;
}

/**
 * The conversations the context-agent apps of the enabled instances hold, for the project import
 * to bring in as threads bound to them. An app that cannot be read lists none: the import still
 * runs for the other agents.
 */
export class ContextAgentConversations extends Context.Service<
  ContextAgentConversations,
  {
    readonly list: Effect.Effect<ReadonlyArray<ContextAgentInstanceConversation>>;
  }
>()("ca-desktop/contextAgent/ContextAgentConversations") {}

const decodeSettings = Schema.decodeUnknownOption(ContextAgentSettings);
const DEFAULT_SETTINGS = Schema.decodeSync(ContextAgentSettings)({});

/** The app URL of each enabled context-agent instance; one app is read once. */
export function enabledContextAgentApps(
  settings: ServerSettings,
): ReadonlyArray<{ readonly instanceId: ProviderInstanceId; readonly appUrl: string }> {
  const seen = new Set<string>();
  return Object.entries(deriveProviderInstanceConfigMap(settings)).flatMap(
    ([instanceId, instance]) => {
      if (instance.driver !== ContextAgentDriver.driverKind) return [];
      if (!resolveProviderInstanceEnabled(instance)) return [];
      const { appUrl } = Option.getOrElse(
        decodeSettings(instance.config ?? {}),
        () => DEFAULT_SETTINGS,
      );
      if (seen.has(appUrl)) return [];
      seen.add(appUrl);
      return [{ instanceId: ProviderInstanceId.make(instanceId), appUrl }];
    },
  );
}

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;

  const list = Effect.gen(function* () {
    const settings = yield* serverSettings.getSettings;
    const listed = yield* Effect.forEach(
      enabledContextAgentApps(settings),
      ({ instanceId, appUrl }) =>
        listContextAgentConversations(httpClient, appUrl).pipe(
          Effect.map((conversations) =>
            conversations.map((conversation) => ({ instanceId, conversation })),
          ),
          Effect.tapError((error) =>
            Effect.logWarning("Context-agent conversations not listed", {
              instanceId,
              reason: error.reason,
            }),
          ),
          Effect.orElseSucceed(() => []),
        ),
      { concurrency: "unbounded" },
    );
    return listed.flat();
  }).pipe(
    Effect.tapCause((cause) =>
      Effect.logWarning("Context-agent conversations not listed", { cause }),
    ),
    Effect.orElseSucceed(() => []),
  );

  return ContextAgentConversations.of({ list });
});

export const layer = Layer.effect(ContextAgentConversations, make);
