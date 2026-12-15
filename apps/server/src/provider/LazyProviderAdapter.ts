import * as Effect from "effect/Effect";

import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";

const constructionFailure = (driver: ProviderDriverKind, cause: unknown) =>
  new ProviderAdapter.ProviderAdapterProtocolError({
    driver,
    detail: "The provider runtime could not be initialized.",
    cause,
  });

/** Defers construction of a provider runtime until an orchestration path first uses it. */
export const makeLazyProviderAdapterV2 = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly checksVersionAtHandshake?: boolean;
  readonly hasNeedsOwnTurn?: boolean;
  readonly load: Effect.Effect<ProviderAdapter.ProviderAdapterV2["Service"], unknown>;
}): ProviderAdapter.ProviderAdapterV2["Service"] => {
  const loadAs = (
    mapError: (cause: unknown) => ProviderAdapter.ProviderAdapterV2Error,
  ): Effect.Effect<ProviderAdapter.ProviderAdapterV2["Service"], ProviderAdapter.ProviderAdapterV2Error> =>
    input.load.pipe(Effect.mapError(mapError));

  const service = {
    instanceId: input.instanceId,
    driver: input.driver,
    ...(input.checksVersionAtHandshake === undefined
      ? {}
      : { checksVersionAtHandshake: input.checksVersionAtHandshake }),
    getCapabilities: () =>
      Effect.flatMap(
        loadAs(
          (cause) =>
            new ProviderAdapter.ProviderAdapterCapabilitiesError({
              driver: input.driver,
              cause,
            }),
        ),
        (adapter) => adapter.getCapabilities(),
      ),
    planSelectionTransition: (
      transition: Parameters<
        ProviderAdapter.ProviderAdapterV2["Service"]["planSelectionTransition"]
      >[0],
    ) =>
      Effect.flatMap(
        loadAs((cause) => constructionFailure(input.driver, cause)),
        (adapter) => adapter.planSelectionTransition(transition),
      ),
    ...(input.hasNeedsOwnTurn === true
      ? {
          needsOwnTurn: (turnInput: {
            readonly text: string;
            readonly providerThreadId: Parameters<
              NonNullable<ProviderAdapter.ProviderAdapterV2["Service"]["needsOwnTurn"]>
            >[0]["providerThreadId"];
          }) =>
            Effect.flatMap(
              loadAs((cause) => constructionFailure(input.driver, cause)),
              (adapter) =>
                adapter.needsOwnTurn === undefined
                  ? Effect.succeed(false)
                  : adapter.needsOwnTurn(turnInput),
            ),
        }
      : {}),
    openSession: (
      openInput: Parameters<ProviderAdapter.ProviderAdapterV2["Service"]["openSession"]>[0],
    ) =>
      Effect.flatMap(
        loadAs(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: input.driver,
              providerSessionId: openInput.providerSessionId,
              cause,
            }),
        ),
        (adapter) => adapter.openSession(openInput),
      ),
  };
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: optional service fields are conditionally spread above.
  return service as ProviderAdapter.ProviderAdapterV2["Service"];
};
