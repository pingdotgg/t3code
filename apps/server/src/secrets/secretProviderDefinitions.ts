import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { builtInSecretProviderDefinitions } from "@t3tools/secret-provider-definitions/registry";
import * as BwsDriver from "@t3tools/secret-provider-bws/server/driver";
import * as OnePasswordDriver from "@t3tools/secret-provider-onepassword/server/driver";

export const BUILT_IN_SECRET_PROVIDER_DRIVER_LIST = [
  BwsDriver.driver,
  OnePasswordDriver.driver,
] as const;

export const secretProviderDefinitions = builtInSecretProviderDefinitions;

const defaultBwsId = SecretProviderId.make("bws");
const defaultProviders: ServerSettings["secretProviders"] = {
  [defaultBwsId]: {
    kind: BwsDriver.driver.kind,
    label: BwsDriver.driver.definition.label,
    config: {},
  },
};

export function effectiveSecretProviders(
  providers: ServerSettings["secretProviders"],
  enabled: boolean,
  policy: ManagedPolicySummary | undefined,
): ServerSettings["secretProviders"] {
  return enabled &&
    Object.keys(providers).length === 0 &&
    !isManagedSettingPath(policy, "secretProviders")
    ? defaultProviders
    : providers;
}
