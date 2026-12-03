import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import type * as Alchemy from "alchemy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class DaytonaV2SandboxPoolError extends Schema.TaggedError<DaytonaV2SandboxPoolError>()(
  "DaytonaV2SandboxPoolError",
  {
    providerInstanceId: Schema.String,
    reason: Schema.Literals(["not_found", "unavailable"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Daytona v2 sandbox pool '${this.providerInstanceId}' is ${this.reason}`;
  }
}

export interface BoundDaytonaV2CreateSandbox {
  readonly client: DaytonaV2.CreateSandboxClient;
  readonly runtimeContext: Alchemy.BaseRuntimeContext;
}

/**
 * Resolves the Alchemy `DaytonaV2.CreateSandboxClient` binding for a `providerInstanceId`.
 * Use `layerCreateSandbox` when a Worker binds `DaytonaV2.CreateSandbox(PlanaImage, { prefix })`
 * directly, or `layerCreateSandboxByInstance` when routing across multiple per-org pools.
 */
export class DaytonaV2SandboxPool extends Context.Service<
  DaytonaV2SandboxPool,
  {
    readonly resolve: (
      providerInstanceId: string,
    ) => Effect.Effect<BoundDaytonaV2CreateSandbox, DaytonaV2SandboxPoolError>;
  }
>()("@t3tools/sandbox-core/daytona/DaytonaV2SandboxPool") {}

export const layerCreateSandbox = (
  client: DaytonaV2.CreateSandboxClient,
  runtimeContext: Alchemy.BaseRuntimeContext,
) =>
  Layer.succeed(
    DaytonaV2SandboxPool,
    DaytonaV2SandboxPool.of({
      resolve: Effect.fn("DaytonaV2SandboxPool.resolve")(() =>
        Effect.succeed({ client, runtimeContext }),
      ),
    }),
  );

export const layerCreateSandboxByInstance = (
  pools: Readonly<Record<string, BoundDaytonaV2CreateSandbox>>,
) =>
  Layer.succeed(
    DaytonaV2SandboxPool,
    DaytonaV2SandboxPool.of({
      resolve: Effect.fn("DaytonaV2SandboxPool.resolve")(function* (providerInstanceId) {
        const entry = Object.hasOwn(pools, providerInstanceId)
          ? pools[providerInstanceId]
          : undefined;
        if (entry === undefined) {
          return yield* new DaytonaV2SandboxPoolError({
            providerInstanceId,
            reason: "not_found",
          });
        }
        return entry;
      }),
    }),
  );
