import {
  ProviderInstanceId,
  ProviderSetupError,
  type OrchestrationProviderCapabilities,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ModelManifest from "../provider/ModelManifest.ts";
import { brokenRuntimeError } from "../provider/providerCompatibility.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { ProviderAdapterDriverCreateError } from "@t3tools/provider-core/server/adapterDriver";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const isProviderSetupError = Schema.is(ProviderSetupError);

export class ProviderAdapterRegistryLookupError extends Schema.TaggedError<ProviderAdapterRegistryLookupError>()(
  "ProviderAdapterRegistryLookupError",
  {
    instanceId: ProviderInstanceId,
  },
) {
  override get message(): string {
    if (this.instanceId === "grok") {
      return "The legacy Grok Build ACP integration was retired. Choose another provider to continue.";
    }
    return `No orchestration provider adapter is registered for ${this.instanceId}.`;
  }
}

export class ProviderAdapterRegistryMetadataError extends Schema.TaggedError<ProviderAdapterRegistryMetadataError>()(
  "ProviderAdapterRegistryMetadataError",
  { instanceId: ProviderInstanceId, cause: Schema.Defect() },
) {}

export const ProviderAdapterRegistryError = Schema.Union([
  ProviderAdapterRegistryLookupError,
  ProviderAdapterRegistryMetadataError,
  ProviderAdapterDriverCreateError,
]);
export type ProviderAdapterRegistryError = typeof ProviderAdapterRegistryError.Type;

export interface ProviderAdapterRegistryShape {
  readonly get: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderAdapter.ProviderAdapter["Service"], ProviderAdapterRegistryError>;
  readonly list: () => Effect.Effect<ReadonlyArray<ProviderInstanceId>>;
  readonly getMetadata?: (instanceId: ProviderInstanceId) => Effect.Effect<
    {
      readonly driver: ProviderAdapter.ProviderAdapter["Service"]["driver"];
      readonly continuationKey: string;
      readonly enabled: boolean;
      readonly capabilities: OrchestrationProviderCapabilities;
    },
    ProviderAdapterRegistryError
  >;
}

export class ProviderAdapterRegistry extends Context.Service<
  ProviderAdapterRegistry,
  ProviderAdapterRegistryShape
>()("t3/orchestration/ProviderAdapterRegistry") {}

export const layerFromProviderInstanceRegistry: Layer.Layer<
  ProviderAdapterRegistry,
  never,
  ProviderInstanceRegistry.ProviderInstanceRegistry | ModelManifest.ModelManifest
> = Layer.effect(
  ProviderAdapterRegistry,
  Effect.gen(function* () {
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const manifest = yield* ModelManifest.ModelManifest;
    return ProviderAdapterRegistry.of({
      get: Effect.fn("ProviderAdapterRegistry.get")(function (instanceId) {
        return instances.getInstance(instanceId).pipe(
          Effect.flatMap((instance) => {
            if (instance === undefined)
              return new ProviderAdapterRegistryLookupError({ instanceId });
            const adapter = instance.orchestrationAdapter;
            const auth = instance.auth;
            const refuseBroken = Effect.fnUntraced(function* (snapshot: ServerProvider) {
              return snapshot.version
                ? brokenRuntimeError({
                    instanceId,
                    name: snapshot.displayName ?? instance.displayName ?? adapter.driver,
                    version: snapshot.version,
                    advisory: ModelManifest.providerCompatibility(
                      yield* manifest.current,
                      adapter.driver,
                      snapshot.version,
                    ),
                  })
                : undefined;
            });
            return Effect.succeed({
              ...adapter,
              openSession: (input) => {
                const open = Effect.gen(function* () {
                  if (!adapter.checksVersionAtHandshake) {
                    let refused = yield* refuseBroken(yield* instance.snapshot.getSnapshot);
                    // The last probe may predate an update, so look again before refusing.
                    if (refused) refused = yield* refuseBroken(yield* instance.snapshot.refresh);
                    if (refused) return yield* refused;
                  }
                  if (!auth) return yield* adapter.openSession(input);
                  const binding = auth.credentialBinding;
                  const related = binding
                    ? (yield* instances.listInstances).filter(
                        (instance) =>
                          instance.auth?.credentialBinding?.key === binding.key &&
                          instance.auth.credentialBinding.owner === binding.owner,
                      )
                    : [instance];
                  for (const instance of related) {
                    if (
                      instance.auth?.isChangingCredentials &&
                      (yield* instance.auth.isChangingCredentials)
                    )
                      return yield* new ProviderSetupError({
                        instanceId,
                        operation: "session",
                        detail: "This provider's sign-in is changing. Try again after it finishes.",
                      });
                  }
                  let admitted: Effect.Effect<
                    ProviderAdapter.ProviderAdapterSessionRuntime,
                    ProviderAdapter.ProviderAdapterError | ProviderSetupError,
                    Scope.Scope
                  > = adapter.openSession(input);
                  // Shared credential changes must interrupt a peer's startup too.
                  for (const peer of related) {
                    if (peer.auth?.withAccess) admitted = peer.auth.withAccess(admitted);
                  }
                  return yield* admitted;
                });
                return open.pipe(
                  Effect.mapError((cause) =>
                    isProviderSetupError(cause)
                      ? new ProviderAdapter.ProviderAdapterOpenSessionError({
                          driver: adapter.driver,
                          providerSessionId: input.providerSessionId,
                          cause,
                        })
                      : cause,
                  ),
                );
              },
            } satisfies ProviderAdapter.ProviderAdapter["Service"]);
          }),
        );
      }),
      list: Effect.fn("ProviderAdapterRegistry.list")(function () {
        return instances.listInstances.pipe(
          Effect.map((available) => available.map((instance) => instance.instanceId)),
        );
      }),
      getMetadata: Effect.fn("ProviderAdapterRegistry.getMetadata")(function* (instanceId) {
        const instance = yield* instances.getInstance(instanceId);
        if (instance === undefined) {
          return yield* new ProviderAdapterRegistryLookupError({ instanceId });
        }
        const capabilities = yield* instance.orchestrationAdapter
          .getCapabilities()
          .pipe(
            Effect.mapError(
              (cause) => new ProviderAdapterRegistryMetadataError({ instanceId, cause }),
            ),
          );
        return {
          driver: instance.driverKind,
          continuationKey: instance.continuationIdentity.continuationKey,
          enabled: instance.enabled,
          capabilities,
        };
      }),
    });
  }),
);

function makeRegistry(
  adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>,
  continuationKeys?: Readonly<Record<string, string>>,
): ProviderAdapterRegistryShape {
  const get = Effect.fn("ProviderAdapterRegistry.get")(function* (instanceId: ProviderInstanceId) {
    const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
    if (!adapter) {
      return yield* new ProviderAdapterRegistryLookupError({ instanceId });
    }
    return adapter;
  });
  return {
    get,
    list: () => Effect.succeed(adapters.map((adapter) => adapter.instanceId)),
    ...(continuationKeys === undefined
      ? {}
      : {
          getMetadata: Effect.fn("ProviderAdapterRegistry.getMetadata")(function* (instanceId) {
            const adapter = yield* get(instanceId);
            const capabilities = yield* adapter
              .getCapabilities()
              .pipe(
                Effect.mapError(
                  (cause) => new ProviderAdapterRegistryMetadataError({ instanceId, cause }),
                ),
              );
            return {
              driver: adapter.driver,
              continuationKey: continuationKeys[instanceId] ?? `${adapter.driver}:${instanceId}`,
              enabled: true,
              capabilities,
            };
          }),
        }),
  };
}

export function layerFromAdapters(
  adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>,
  options?: { readonly continuationKeys?: Readonly<Record<string, string>> },
): Layer.Layer<ProviderAdapterRegistry> {
  return Layer.succeed(
    ProviderAdapterRegistry,
    ProviderAdapterRegistry.of(makeRegistry(adapters, options?.continuationKeys)),
  );
}

export function layerFromAdaptersEffect<R, E>(
  adapters: Effect.Effect<ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>, E, R>,
): Layer.Layer<ProviderAdapterRegistry, E, Exclude<R, Scope.Scope>> {
  return Layer.effect(
    ProviderAdapterRegistry,
    adapters.pipe(Effect.map((entries) => ProviderAdapterRegistry.of(makeRegistry(entries)))),
  );
}

export function layerSingle(
  adapter: ProviderAdapter.ProviderAdapter["Service"],
): Layer.Layer<ProviderAdapterRegistry> {
  return layerFromAdapters([adapter]);
}
