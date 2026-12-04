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
import * as Option from "effect/Option";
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

/** With the 10 s credential mint that follows, stays inside the client's 25 s connect deadline. */
const WAKE_RPC_TIMEOUT = Duration.seconds(14);

/**
 * Adapts a bound `EnvironmentWakeRpcs` RPC client (e.g. from
 * `Cloudflare.RpcWorker.bind(SandboxWakeWorker)`) into `EnvironmentWakeClient`.
 */
export const layerRpc = (client: EnvironmentWakeRpcInvoker) =>
  Layer.succeed(
    EnvironmentWakeClient,
    EnvironmentWakeClient.of({
      // Every connect asks the worker, and most environments are not sandboxes. A worker that
      // cannot be reached or stalls must not fail them, so the connect goes on without a wake.
      // Only the worker's own answer that a wake failed stops the connect.
      wake: Effect.fn("EnvironmentWakeClient.wake")(function* (target) {
        const skipWake = (error: string) =>
          Effect.logWarning("Environment wake RPC unavailable; connecting without a wake", {
            environmentId: target.environmentId,
            error,
          }).pipe(Effect.as({ outcome: "noop" as const }));
        return yield* client.wake(target).pipe(
          Effect.timeoutOption(WAKE_RPC_TIMEOUT),
          Effect.flatMap(
            Option.match({
              onNone: () => skipWake("timed out"),
              onSome: (result) => Effect.succeed(result),
            }),
          ),
          Effect.catch((error) =>
            isEnvironmentWakeRpcError(error)
              ? Effect.fail(
                  new EnvironmentWakeError({
                    environmentId: target.environmentId,
                    reason: error.reason,
                    cause: error,
                  }),
                )
              : skipWake(String(error)),
          ),
          // A rejected service-binding fetch surfaces as a defect, not as an RPC error.
          Effect.catchDefect((defect) => skipWake(String(defect))),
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
