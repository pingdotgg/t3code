import { DEFAULT_MODEL_BY_PROVIDER, type ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { supportsBotToolPolicy } from "../bots/toolPolicy.ts";
import type * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import type * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import type { FailoverInstance } from "./ProviderFailover.ts";

export interface FailoverInstances {
  readonly instances: ReadonlyArray<FailoverInstance>;
  readonly nameOf: (instanceId: string) => string;
  /** The option descriptors a model offers, to carry reasoning effort onto it. */
  readonly descriptorsOf: (
    instanceId: ProviderInstanceId,
    model: string,
  ) => ReadonlyArray<ProviderOptionDescriptor> | undefined;
}

/** Every configured instance, plus any named ones, with what failover needs to know of each. */
export const listFailoverInstances = Effect.fnUntraced(function* (input: {
  readonly registry: Option.Option<ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]>;
  readonly adapters: ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"];
  readonly named: ReadonlyArray<ProviderInstanceId>;
}) {
  const listed = Option.isSome(input.registry) ? yield* input.registry.value.listInstances : [];
  const instanceIds = [
    ...new Set([...listed.map((instance) => instance.instanceId), ...input.named]),
  ];
  const names = new Map<string, string>();
  const models = new Map<
    string,
    ReadonlyArray<{
      readonly slug: string;
      readonly capabilities?:
        | { readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor> | undefined }
        | null
        | undefined;
    }>
  >();
  const instances: Array<FailoverInstance> = [];
  for (const instanceId of instanceIds) {
    const instance = listed.find((candidate) => candidate.instanceId === instanceId);
    const snapshot = instance === undefined ? undefined : yield* instance.snapshot.getSnapshot;
    const capabilities = yield* input.adapters.get(instanceId).pipe(
      Effect.flatMap((adapter) => adapter.getCapabilities()),
      Effect.option,
    );
    names.set(instanceId, instance?.displayName ?? snapshot?.displayName ?? instanceId);
    models.set(instanceId, snapshot?.models ?? []);
    instances.push({
      instanceId,
      enabled: instance?.enabled ?? Option.isSome(capabilities),
      ready:
        snapshot === undefined
          ? Option.isSome(capabilities)
          : snapshot.installed &&
            snapshot.status !== "error" &&
            snapshot.status !== "disabled" &&
            snapshot.auth.status !== "unauthenticated",
      supportsBotToolPolicy:
        Option.isSome(capabilities) && supportsBotToolPolicy(capabilities.value),
      defaultModel:
        snapshot?.models[0]?.slug ??
        (instance === undefined ? undefined : DEFAULT_MODEL_BY_PROVIDER[instance.driverKind]),
    });
  }
  return {
    instances,
    nameOf: (instanceId) => names.get(instanceId) ?? instanceId,
    descriptorsOf: (instanceId, model) =>
      models.get(instanceId)?.find((candidate) => candidate.slug === model)?.capabilities
        ?.optionDescriptors ?? undefined,
  } satisfies FailoverInstances;
});
