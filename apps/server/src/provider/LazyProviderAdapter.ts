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
export const makeLazyProviderAdapter = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly checksVersionAtHandshake?: boolean;
  readonly requiresInstallationWhileRunning?: boolean;
  readonly viewedIdlePolicy?: () => ProviderAdapter.ViewedIdlePolicy;
  readonly hasNeedsOwnTurn?: boolean;
  /** Callers pass the memoized load effect because cache construction is itself effectful. */
  readonly load: Effect.Effect<ProviderAdapter.ProviderAdapter["Service"], unknown>;
}): ProviderAdapter.ProviderAdapter["Service"] => {
  const loadAs = (
    mapError: (cause: unknown) => ProviderAdapter.ProviderAdapterError,
  ): Effect.Effect<
    ProviderAdapter.ProviderAdapter["Service"],
    ProviderAdapter.ProviderAdapterError
  > =>
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- dynamic module construction can fail before a typed provider error exists.
    input.load.pipe(Effect.mapError(mapError));

  const service = {
    instanceId: input.instanceId,
    driver: input.driver,
    ...(input.checksVersionAtHandshake === undefined
      ? {}
      : { checksVersionAtHandshake: input.checksVersionAtHandshake }),
    ...(input.requiresInstallationWhileRunning === undefined
      ? {}
      : { requiresInstallationWhileRunning: input.requiresInstallationWhileRunning }),
    ...(input.viewedIdlePolicy === undefined ? {} : { viewedIdlePolicy: input.viewedIdlePolicy }),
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
        ProviderAdapter.ProviderAdapter["Service"]["planSelectionTransition"]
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
              NonNullable<ProviderAdapter.ProviderAdapter["Service"]["needsOwnTurn"]>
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
      openInput: Parameters<ProviderAdapter.ProviderAdapter["Service"]["openSession"]>[0],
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
  return service as ProviderAdapter.ProviderAdapter["Service"];
};
