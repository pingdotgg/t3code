import {
  ContextAgentAccountError,
  type ContextAgentAccountCommandInput,
  type ContextAgentAccountCommandResult,
  ContextAgentAccountsUpdate,
  type ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  ContextAgentDriver,
  ContextAgentSettings,
  makeContextAgentAccountsFeeds,
  runContextAgentAccountCommand,
} from "@t3tools/provider-context-agent/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettingsService from "../serverSettings.ts";

/**
 * The accounts of the context-agent app a provider instance is set to, as its settings show them.
 * The app keeps every account and key; nothing here is persisted.
 */
export class ContextAgentAccounts extends Context.Service<
  ContextAgentAccounts,
  {
    /** The app's accounts now and after every change, following the instance's app URL. */
    readonly subscribe: (
      instanceId: ProviderInstanceId,
    ) => Stream.Stream<ContextAgentAccountsUpdate>;
    /** Carries out a client's account command in the instance's app. */
    readonly command: (
      input: ContextAgentAccountCommandInput,
    ) => Effect.Effect<ContextAgentAccountCommandResult, ContextAgentAccountError>;
  }
>()("ca-desktop/contextAgent/ContextAgentAccounts") {}

const decodeSettings = Schema.decodeUnknownOption(ContextAgentSettings);
const DEFAULT_SETTINGS = Schema.decodeSync(ContextAgentSettings)({});

/** The app URL a context-agent instance is set to; none when no such instance has the id. */
export function contextAgentAppUrl(
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
): Option.Option<string> {
  const instances = deriveProviderInstanceConfigMap(settings);
  const instance = Object.hasOwn(instances, instanceId) ? instances[instanceId] : undefined;
  if (instance?.driver !== ContextAgentDriver.driverKind) return Option.none();
  return Option.some(
    Option.getOrElse(decodeSettings(instance.config ?? {}), () => DEFAULT_SETTINGS).appUrl,
  );
}

type ServerSettingsReader = Pick<
  ServerSettingsService.ServerSettingsService["Service"],
  "getSettings" | "subscribeChanges"
>;

/** The app URL a context-agent instance is set to now; none when the settings cannot be read. */
export const currentContextAgentAppUrl = (
  serverSettings: ServerSettingsReader,
  instanceId: ProviderInstanceId,
) =>
  serverSettings.getSettings.pipe(
    Effect.map((current) => contextAgentAppUrl(current, instanceId)),
    Effect.tapCause((cause) =>
      Effect.logDebug("Context-agent settings read failed", { instanceId, cause }),
    ),
    Effect.orElseSucceed(Option.none<string>),
  );

/** The app URL a context-agent instance is set to, now and whenever the settings move it. */
export const followContextAgentAppUrl = (
  serverSettings: ServerSettingsReader,
  instanceId: ProviderInstanceId,
): Stream.Stream<Option.Option<string>> =>
  Stream.unwrap(
    Effect.gen(function* () {
      // Subscribed before the snapshot, so a change made in between is not missed.
      const changes = yield* serverSettings.subscribeChanges;
      const current = yield* currentContextAgentAppUrl(serverSettings, instanceId);
      return Stream.concat(
        Stream.succeed(current),
        Stream.map(changes, (settings) => contextAgentAppUrl(settings, instanceId)),
      );
    }),
  ).pipe(Stream.changes);

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const feeds = yield* makeContextAgentAccountsFeeds(httpClient);

  const subscribe = (instanceId: ProviderInstanceId) =>
    followContextAgentAppUrl(serverSettings, instanceId).pipe(
      Stream.switchMap(
        Option.match({
          onNone: () => Stream.succeed(ContextAgentAccountsUpdate.cases.UnknownInstance.make({})),
          onSome: feeds.subscribe,
        }),
      ),
    );

  const command = Effect.fn("ContextAgentAccounts.command")(function* ({
    instanceId,
    command,
  }: ContextAgentAccountCommandInput) {
    const found = yield* currentContextAgentAppUrl(serverSettings, instanceId);
    if (Option.isNone(found)) {
      return yield* new ContextAgentAccountError({
        reason: "unknown_instance",
        message: "No context-agent provider has this id.",
      });
    }
    const result = yield* runContextAgentAccountCommand(httpClient, found.value, command);
    // The app also announces the change; reading at once shows it without that wait.
    if (result._tag === "Changed") yield* feeds.refresh(found.value);
    return result;
  });

  return ContextAgentAccounts.of({ subscribe, command });
});

export const layer = Layer.effect(ContextAgentAccounts, make);
