import {
  ProviderInstanceId,
  ProviderSetupError,
  type OrchestrationV2ProviderCapabilities,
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

export const ProviderAdapterRegistryV2Error = Schema.Union([
  ProviderAdapterRegistryLookupError,
  ProviderAdapterRegistryMetadataError,
  ProviderAdapterDriverCreateError,
]);
export type ProviderAdapterRegistryV2Error = typeof ProviderAdapterRegistryV2Error.Type;

export interface ProviderAdapterRegistryV2Shape {
  readonly get: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderAdapter.ProviderAdapter["Service"], ProviderAdapterRegistryV2Error>;
  readonly list: () => Effect.Effect<ReadonlyArray<ProviderInstanceId>>;
  readonly getMetadata?: (instanceId: ProviderInstanceId) => Effect.Effect<
    {
      readonly driver: ProviderAdapter.ProviderAdapter["Service"]["driver"];
      readonly continuationKey: string;
      readonly enabled: boolean;
      readonly capabilities: OrchestrationV2ProviderCapabilities;
    },
    ProviderAdapterRegistryV2Error
  >;
}

export class ProviderAdapterRegistryV2 extends Context.Service<
  ProviderAdapterRegistryV2,
  ProviderAdapterRegistryV2Shape
>()("t3/orchestration-v2/ProviderAdapterRegistry/ProviderAdapterRegistryV2") {}

export const layerFromProviderInstanceRegistry: Layer.Layer<
  ProviderAdapterRegistryV2,
  never,
  ProviderInstanceRegistry.ProviderInstanceRegistry | ModelManifest.ModelManifest
> = Layer.effect(
  ProviderAdapterRegistryV2,
  Effect.gen(function* () {
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const manifest = yield* ModelManifest.ModelManifest;
    return ProviderAdapterRegistryV2.of({
      get: Effect.fn("ProviderAdapterRegistryV2.get")(function (instanceId) {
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
                  const readGenerations = Effect.forEach(
                    related,
                    (peer) => peer.auth?.credentialGeneration ?? Effect.succeed(0),
                  );
                  const startedOn = yield* readGenerations;
                  const runtime = yield* admitted;
                  // A change after startup returned but before the session was visible to the
                  // change's stop would otherwise leave it on the old credentials.
                  const credentialsChanged = readGenerations.pipe(
                    Effect.map((current) =>
                      current.some((generation, index) => generation !== startedOn[index]),
                    ),
                  );
                  return {
                    ...runtime,
                    // Adapters replace their session snapshot as metadata changes.
                    get providerSession() {
                      return runtime.providerSession;
                    },
                    credentialsChanged,
                  };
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
      list: Effect.fn("ProviderAdapterRegistryV2.list")(function () {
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
): ProviderAdapterRegistryV2Shape {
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
): Layer.Layer<ProviderAdapterRegistryV2> {
  return Layer.succeed(
    ProviderAdapterRegistryV2,
    ProviderAdapterRegistryV2.of(makeRegistry(adapters, options?.continuationKeys)),
  );
}

export function layerFromAdaptersEffect<R, E>(
  adapters: Effect.Effect<ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>, E, R>,
): Layer.Layer<ProviderAdapterRegistryV2, E, Exclude<R, Scope.Scope>> {
  return Layer.effect(
    ProviderAdapterRegistryV2,
    adapters.pipe(Effect.map((entries) => ProviderAdapterRegistryV2.of(makeRegistry(entries)))),
  );
}

export function layerSingle(
  adapter: ProviderAdapter.ProviderAdapter["Service"],
): Layer.Layer<ProviderAdapterRegistryV2> {
  return layerFromAdapters([adapter]);
}
