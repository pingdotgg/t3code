import {
  EnvironmentWakeErrorReason,
  EnvironmentWakeOutcome,
  EnvironmentWakeRpcError,
  type EnvironmentWakeResult,
  type EnvironmentWakeRpcs,
  type EnvironmentWakeTarget,
} from "@t3tools/contracts/sandbox";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

export { EnvironmentWakeErrorReason, EnvironmentWakeOutcome };
export type { EnvironmentWakeResult, EnvironmentWakeTarget };

export class EnvironmentWakeError extends Schema.TaggedError<EnvironmentWakeError>()(
  "EnvironmentWakeError",
  {
    environmentId: Schema.String,
    reason: EnvironmentWakeErrorReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' wake failed: ${this.reason}`;
  }
}

export type EnvironmentWakeRpcClient = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof EnvironmentWakeRpcs>,
  RpcClientError.RpcClientError
>;

export interface EnvironmentWakeRpcInvoker {
  readonly wake: (
    target: EnvironmentWakeTarget,
  ) => Effect.Effect<
    EnvironmentWakeResult,
    EnvironmentWakeRpcError | RpcClientError.RpcClientError
  >;
  readonly retainIdleTunnel: (
    target: EnvironmentWakeTarget,
  ) => Effect.Effect<boolean, RpcClientError.RpcClientError>;
}

/**
 * Provider-agnostic wake and idle-tunnel retention seam for environments backed
 * by pauseable runtimes. Stock user-machine relays use `layerNoop`; sandbox-enabled
 * relays bind an `EnvironmentWakeRpcs` worker via `layerRpc`.
 */
export class EnvironmentWakeClient extends Context.Service<
  EnvironmentWakeClient,
  {
    readonly wake: (
      target: EnvironmentWakeTarget,
    ) => Effect.Effect<EnvironmentWakeResult, EnvironmentWakeError>;
    /**
     * When true, `ManagedEndpointReaper` skips idle tunnel reclamation so a
     * paused environment keeps its Cloudflare Tunnel across pause/resume.
     */
    readonly retainIdleTunnel: (target: EnvironmentWakeTarget) => Effect.Effect<boolean>;
  }
>()("t3code-relay/environments/EnvironmentWakeClient") {}

export const layerNoop = Layer.succeed(
  EnvironmentWakeClient,
  EnvironmentWakeClient.of({
    wake: Effect.fn("EnvironmentWakeClient.wake")(() =>
      Effect.succeed({ outcome: "noop" as const }),
    ),
    retainIdleTunnel: Effect.fn("EnvironmentWakeClient.retainIdleTunnel")(() =>
      Effect.succeed(false),
    ),
  }),
);

const isEnvironmentWakeRpcError = Schema.is(EnvironmentWakeRpcError);

/**
 * Adapts a bound `EnvironmentWakeRpcs` RPC client (e.g. from
 * `Cloudflare.RpcWorker.bind(SandboxWakeWorker)`) into `EnvironmentWakeClient`.
 */
export const layerRpc = (client: EnvironmentWakeRpcInvoker) =>
  Layer.succeed(
    EnvironmentWakeClient,
    EnvironmentWakeClient.of({
      wake: Effect.fn("EnvironmentWakeClient.wake")(function* (target) {
        return yield* client.wake(target).pipe(
          Effect.mapError((error) =>
            isEnvironmentWakeRpcError(error)
              ? new EnvironmentWakeError({
                  environmentId: target.environmentId,
                  reason: error.reason,
                  cause: error,
                })
              : new EnvironmentWakeError({
                  environmentId: target.environmentId,
                  reason: "wake_failed",
                  cause: error,
                }),
          ),
        );
      }),
      // Fail safe: skip tunnel reclamation on transient RPC errors or a stalled lookup rather than
      // deleting a live sandbox tunnel. The timeout keeps one stall from eating the reaper's budget.
      retainIdleTunnel: Effect.fn("EnvironmentWakeClient.retainIdleTunnel")(function* (target) {
        return yield* client.retainIdleTunnel(target).pipe(
          Effect.timeout(Duration.seconds(2)),
          Effect.catch((error) =>
            Effect.logWarning("Environment wake RPC failed during idle-tunnel retention check", {
              environmentId: target.environmentId,
              error: String(error),
            }).pipe(Effect.as(true)),
          ),
        );
      }),
    }),
  );
