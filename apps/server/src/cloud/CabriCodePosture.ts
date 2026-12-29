import * as NodeOS from "node:os";

import { CabriCodeEnvironmentPostureInput } from "@t3tools/contracts/cabricodeCloud";
import { resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import { readRelayConnection } from "./config.ts";

const REPORT_INTERVAL = "5 minutes";
const REPORT_TIMEOUT = "10 seconds";
const MAX_PROVIDERS = 32;

/** As the cloud takes it, or null when nothing is left. */
const clip = (text: string, maxLength: number) =>
  text
    .replace(/\p{Cc}/gu, "")
    .trim()
    .slice(0, maxLength)
    .trim() || null;

/**
 * Tells the cloud this machine is linked to what it runs, for the administrators of its org. Runs
 * until it is interrupted, and does nothing where no layer is provided.
 */
export class CabriCodePosture extends Context.Reference<{
  readonly keepReporting: Effect.Effect<void>;
}>("t3/cloud/CabriCodePosture", { defaultValue: () => ({ keepReporting: Effect.void }) }) {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const settings = yield* ServerSettings.ServerSettingsService;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const httpClient = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;

  const report = Effect.fn("CabriCodePosture.report")(
    function* () {
      // Read again each time: a relink replaces the credential.
      const connection = yield* readRelayConnection.pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      );
      if (connection === null) return;
      const environmentId = yield* environment.getEnvironmentId;
      const policy = yield* ManagedPolicy.loadedPolicy(managedPolicy).pipe(
        Effect.provideService(Digest.Digest, digest),
      );
      const providers = Object.values(deriveProviderInstanceConfigMap(yield* settings.getSettings))
        .filter(
          (instance) =>
            resolveProviderInstanceEnabled(instance) &&
            managedPolicy.providers.isDriverAllowed(instance.driver),
        )
        .flatMap(({ driver }) => clip(driver, 64) ?? []);
      const url = new URL(
        `/v1/environments/${encodeURIComponent(environmentId)}/posture`,
        connection.url,
      );
      const request = yield* HttpClientRequest.post(url).pipe(
        HttpClientRequest.bearerToken(connection.environmentCredential),
        HttpClientRequest.schemaBodyJson(CabriCodeEnvironmentPostureInput)({
          serverVersion: packageJson.version,
          osPlatform: yield* HostProcess.Platform,
          hostname: clip(NodeOS.hostname(), 253),
          policyFingerprint: policy?.fingerprint ?? null,
          policyOrganization: policy && clip(policy.organization, 200),
          activeProviders: [...new Set(providers)].sort().slice(0, MAX_PROVIDERS),
        }),
      );
      const response = yield* httpClient.execute(request);
      // A cloud from before this route.
      if (response.status !== 404) yield* HttpClientResponse.filterStatusOk(response);
    },
    Effect.timeout(REPORT_TIMEOUT),
    Effect.catch((cause) =>
      Effect.logWarning("Could not report this machine's state to the cloud", { cause }),
    ),
  );

  return {
    keepReporting: report().pipe(
      Effect.andThen(Effect.sleep(REPORT_INTERVAL)),
      Effect.forever,
      Effect.asVoid,
    ),
  };
});

export const layer = Layer.effect(CabriCodePosture, make);
