import {
  readProviderInstallation,
  type ProviderInstallation,
} from "@t3tools/plugin-api/installation";
import { ProviderPluginSelection, contributedDriverKinds } from "@t3tools/plugin-api/release";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import { ProviderPluginError } from "./ProviderPluginError.ts";

export class ProviderPluginSource extends Context.Service<
  ProviderPluginSource,
  {
    readonly selection: ProviderPluginSelection | undefined;
    readonly installation: ProviderInstallation | undefined;
  }
>()("t3/plugins/ProviderPluginSource") {}

const decodePilot = Schema.decodeEffect(Schema.fromJsonString(ProviderPluginSelection));
const pilotSource = Effect.fn("ProviderPluginSource.pilot")(function* (value?: string) {
  const configured = value?.trim();
  const selection = configured
    ? yield* decodePilot(configured).pipe(
        Effect.mapError((cause) => new ProviderPluginError({ stage: "selection", cause })),
      )
    : undefined;
  return { selection, installation: undefined };
});

export const current = Effect.gen(function* () {
  const source = yield* Effect.serviceOption(ProviderPluginSource);
  if (Option.isSome(source)) return source.value;
  const environment = yield* HostProcess.Environment;
  return yield* pilotSource(environment.T3CODE_PROVIDER_PLUGINS);
});

export const driverKinds = current.pipe(
  Effect.map(({ selection }) => (selection ? contributedDriverKinds(selection) : [])),
);

export const layer = Layer.effect(
  ProviderPluginSource,
  Effect.gen(function* () {
    const environment = yield* HostProcess.Environment;
    const pilot = environment.T3CODE_PROVIDER_PLUGINS;
    if (pilot !== undefined) return yield* pilotSource(pilot);
    const { stateDir, providerActivation } = yield* ServerConfig.ServerConfig;
    const installation = yield* readProviderInstallation(stateDir, providerActivation).pipe(
      Effect.mapError((cause) => new ProviderPluginError({ stage: "selection", cause })),
    );
    for (const unavailable of installation?.unavailable ?? []) {
      yield* Effect.logWarning("Selected provider plugin is unavailable.", unavailable);
    }
    return { selection: installation?.selection, installation };
  }),
);
