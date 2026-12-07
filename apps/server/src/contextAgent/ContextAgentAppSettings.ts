import {
  ContextAgentAppSettingsError,
  type ContextAgentAppSettingsCommandInput,
  ContextAgentAppSettingsUpdate,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import {
  makeContextAgentAppSettingsFeeds,
  runContextAgentAppSettingsCommand,
} from "@t3tools/provider-context-agent/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSettingsService from "../serverSettings.ts";
import { currentContextAgentAppUrl, followContextAgentAppUrl } from "./ContextAgentAccounts.ts";

/**
 * The context-agent app's own settings, as T3's page for the app shows them: how it runs Goals and
 * which models its helpers use. The app keeps every setting; nothing here is persisted.
 */
export class ContextAgentAppSettings extends Context.Service<
  ContextAgentAppSettings,
  {
    /** The app's settings now and after every change, following the instance's app URL. */
    readonly subscribe: (
      instanceId: ProviderInstanceId,
    ) => Stream.Stream<ContextAgentAppSettingsUpdate>;
    /** Carries out a client's settings command in the instance's app. */
    readonly command: (
      input: ContextAgentAppSettingsCommandInput,
    ) => Effect.Effect<void, ContextAgentAppSettingsError>;
  }
>()("t3/contextAgent/ContextAgentAppSettings") {}

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const feeds = yield* makeContextAgentAppSettingsFeeds(httpClient);

  const subscribe = (instanceId: ProviderInstanceId) =>
    followContextAgentAppUrl(serverSettings, instanceId).pipe(
      Stream.switchMap(
        Option.match({
          onNone: () =>
            Stream.succeed(ContextAgentAppSettingsUpdate.cases.UnknownInstance.make({})),
          onSome: feeds.subscribe,
        }),
      ),
    );

  const command = Effect.fn("ContextAgentAppSettings.command")(function* ({
    instanceId,
    command,
  }: ContextAgentAppSettingsCommandInput) {
    const found = yield* currentContextAgentAppUrl(serverSettings, instanceId);
    if (Option.isNone(found)) {
      return yield* new ContextAgentAppSettingsError({
        reason: "unknown_instance",
        message: "No context-agent provider has this id.",
      });
    }
    const part = yield* runContextAgentAppSettingsCommand(httpClient, found.value, command);
    // The app also announces the change; reading at once shows it without that wait.
    yield* feeds.refresh(found.value, part);
  });

  return ContextAgentAppSettings.of({ subscribe, command });
});

export const layer = Layer.effect(ContextAgentAppSettings, make);
