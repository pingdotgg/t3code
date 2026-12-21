import {
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  WS_METHODS,
  type ProviderDriverKind,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export interface ResolveDefaultWarmUpModelInput {
  readonly driver: ProviderDriverKind;
  readonly models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "isDefault">>;
  readonly defaultModel?: string | undefined;
}

/**
 * Picks the default model for warming up a provider: prefers its configured small
 * text-generation model when present in `models`, then the catalog's default or first model,
 * then any explicit fallback or driver default.
 */
export function resolveDefaultWarmUpModel(
  provider: ResolveDefaultWarmUpModelInput,
): string | undefined {
  const smallModel = DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[provider.driver];
  if (smallModel !== undefined && provider.models.some((model) => model.slug === smallModel)) {
    return smallModel;
  }
  return (
    provider.models.find((model) => model.isDefault)?.slug ??
    provider.models[0]?.slug ??
    provider.defaultModel ??
    DEFAULT_MODEL_BY_PROVIDER[provider.driver]
  );
}

/**
 * Provider warm-up state and mutations per environment: a unary snapshot query, a live
 * subscription stream, and serialized mutations that refresh the query when settled.
 */
export function createWarmUpEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const getState = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:warm-up:state",
    tag: WS_METHODS.warmUpGetState,
  });
  const refresh = (environmentId: Parameters<typeof getState>[0]["environmentId"]) =>
    getState({ environmentId, input: {} });
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };

  return {
    getState,
    live: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:warm-up:live",
      tag: WS_METHODS.warmUpSubscribe,
    }),
    setPrompt: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:warm-up:set-prompt",
      tag: WS_METHODS.warmUpSetPrompt,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
    upsertEntry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:warm-up:upsert-entry",
      tag: WS_METHODS.warmUpUpsertEntry,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
    deleteEntry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:warm-up:delete-entry",
      tag: WS_METHODS.warmUpDeleteEntry,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
    setAllSelected: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:warm-up:set-all-selected",
      tag: WS_METHODS.warmUpSetAllSelected,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
    runNow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:warm-up:run-now",
      tag: WS_METHODS.warmUpRunNow,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
  };
}
