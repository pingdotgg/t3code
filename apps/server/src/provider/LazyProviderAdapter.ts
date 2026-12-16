import * as Effect from "effect/Effect";

import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";

type ProviderAdapterService = ProviderAdapter.ProviderAdapter["Service"];

/** Defers construction of a provider runtime until an orchestration path first uses it. */
export const makeLazyProviderAdapter = <E>(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly checksVersionAtHandshake?: boolean;
  readonly requiresInstallationWhileRunning?: boolean;
  readonly viewedIdlePolicy?: () => ProviderAdapter.ViewedIdlePolicy;
  readonly hasNeedsOwnTurn?: boolean;
  /** `Effect.cached` is itself effectful, so callers pass the memoized effect it returns. */
  readonly load: Effect.Effect<ProviderAdapterService, E>;
}): ProviderAdapterService => {
  const { driver, load } = input;
  const loadOr = (mapError: (cause: E) => ProviderAdapter.ProviderAdapterError) =>
    load.pipe(Effect.mapError(mapError));
  const protocolError = (cause: E) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver,
      detail: "The provider runtime could not be initialized.",
      cause,
    });

  return {
    instanceId: input.instanceId,
    driver,
    ...(input.checksVersionAtHandshake === undefined
      ? {}
      : { checksVersionAtHandshake: input.checksVersionAtHandshake }),
    ...(input.requiresInstallationWhileRunning === undefined
      ? {}
      : { requiresInstallationWhileRunning: input.requiresInstallationWhileRunning }),
    ...(input.viewedIdlePolicy === undefined ? {} : { viewedIdlePolicy: input.viewedIdlePolicy }),
    getCapabilities: () =>
      loadOr(
        (cause) => new ProviderAdapter.ProviderAdapterCapabilitiesError({ driver, cause }),
      ).pipe(Effect.flatMap((adapter) => adapter.getCapabilities())),
    planSelectionTransition: (transition) =>
      loadOr(protocolError).pipe(
        Effect.flatMap((adapter) => adapter.planSelectionTransition(transition)),
      ),
    ...(input.hasNeedsOwnTurn === true
      ? {
          // Callers treat an unknown answer as "can steer", the same as a missing hook.
          needsOwnTurn: (turnInput) =>
            load.pipe(
              Effect.flatMap(
                (adapter) => adapter.needsOwnTurn?.(turnInput) ?? Effect.succeed(false),
              ),
              Effect.orElseSucceed(() => false),
            ),
        }
      : {}),
    openSession: (openInput) =>
      loadOr(
        (cause) =>
          new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver,
            providerSessionId: openInput.providerSessionId,
            cause,
          }),
      ).pipe(Effect.flatMap((adapter) => adapter.openSession(openInput))),
  } satisfies ProviderAdapterService;
};
