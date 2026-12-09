import {
  ContextAgentAppSettingsError,
  type ContextAgentAppSettingsCommandInput,
  ContextAgentAppSettingsUpdate,
  type ContextAgentImprovementScanInput,
  type ContextAgentImprovements,
  type ContextAgentReadImprovementsInput,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import {
  makeContextAgentAppSettingsFeeds,
  readImprovements,
  runContextAgentAppSettingsCommand,
  runImprovementScan,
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
    /** Where the app's improvement scan stands and its last result, read when a client asks. */
    readonly readImprovements: (
      input: ContextAgentReadImprovementsInput,
    ) => Effect.Effect<ContextAgentImprovements, ContextAgentAppSettingsError>;
    /** Starts or stops the app's improvement scan; the client reads where it stands again. */
    readonly improvementScan: (
      input: ContextAgentImprovementScanInput,
    ) => Effect.Effect<void, ContextAgentAppSettingsError>;
  }
>()("ca-desktop/contextAgent/ContextAgentAppSettings") {}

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

  const appUrlOf = Effect.fn("ContextAgentAppSettings.appUrlOf")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const found = yield* currentContextAgentAppUrl(serverSettings, instanceId);
    if (Option.isNone(found)) {
      return yield* new ContextAgentAppSettingsError({
        reason: "unknown_instance",
        message: "No context-agent provider has this id.",
      });
    }
    return found.value;
  });

  const command = Effect.fn("ContextAgentAppSettings.command")(function* ({
    instanceId,
    command,
  }: ContextAgentAppSettingsCommandInput) {
    const appUrl = yield* appUrlOf(instanceId);
    const part = yield* runContextAgentAppSettingsCommand(httpClient, appUrl, command);
    // The app also announces the change; reading at once shows it without that wait.
    yield* feeds.refresh(appUrl, part);
  });

  const readAppImprovements = Effect.fn("ContextAgentAppSettings.readImprovements")(function* ({
    instanceId,
  }: ContextAgentReadImprovementsInput) {
    return yield* readImprovements(httpClient, yield* appUrlOf(instanceId));
  });

  const improvementScan = Effect.fn("ContextAgentAppSettings.improvementScan")(function* ({
    instanceId,
    command,
  }: ContextAgentImprovementScanInput) {
    yield* runImprovementScan(httpClient, yield* appUrlOf(instanceId), command);
  });

  return ContextAgentAppSettings.of({
    subscribe,
    command,
    readImprovements: readAppImprovements,
    improvementScan,
  });
});

export const layer = Layer.effect(ContextAgentAppSettings, make);
