import {
  ProviderInstanceId,
  readProviderPreparationSelection,
  type ProviderInstanceConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import type { PreparedProviderInputs } from "../plugins/providerPreparation.ts";

export function providerHistoryProfiles(
  instances: ServerSettings["providerInstances"],
  inputs: PreparedProviderInputs | undefined,
) {
  const profiles: Array<{
    instanceId: ProviderInstanceId;
    config: ProviderInstanceConfig;
    fingerprint?: string;
  }> = [];
  for (const [id, instance] of Object.entries(instances)) {
    const instanceId = ProviderInstanceId.make(id);
    if (readProviderPreparationSelection(instance.environment) === undefined) {
      profiles.push({ instanceId, config: instance });
      continue;
    }
    const active = inputs?.get(instance.driver, instanceId, instance);
    if (!active) continue;
    const { config, environment } = active.input;
    profiles.push({
      instanceId,
      config: { ...instance, config, environment },
      fingerprint: active.fingerprint,
    });
  }
  return profiles;
}
