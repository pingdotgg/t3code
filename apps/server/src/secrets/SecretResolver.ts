import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  BUILT_IN_SECRET_PROVIDER_DRIVER_LIST,
  effectiveSecretProviders,
} from "./secretProviderDefinitions.ts";
import * as Settings from "../serverSettings.ts";

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const serverSettings = yield* Settings.ServerSettingsService;
    const flags = yield* Effect.serviceOption(FeatureFlags.FeatureFlags);
    return SecretResolverCore.layer({
      drivers: BUILT_IN_SECRET_PROVIDER_DRIVER_LIST,
      secretProviders: serverSettings.getSettings.pipe(
        Effect.map((settings) =>
          effectiveSecretProviders(
            settings.secretProviders,
            flags._tag === "None" || flags.value.secretProviders,
            serverSettings.managedPolicy,
          ),
        ),
        Effect.orElseSucceed((): ServerSettings["secretProviders"] => ({})),
      ),
    });
  }),
);
