import {
  type EnvironmentWakeRpcs,
  type EnvironmentWakeTarget,
  type SandboxDeleteRequest,
  type SandboxEnsureRequest,
  type SandboxEnsureResult,
  type SandboxEnsureRpcError,
  type SandboxKeepAwakeRequest,
  type SandboxRestartRequest,
} from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

export type { EnvironmentWakeTarget };

/** A connect to an account's sandbox found no server to connect to. */
export class EnvironmentWakeError extends Schema.TaggedError<EnvironmentWakeError>()(
  "EnvironmentWakeError",
  {
    environmentId: Schema.String,
    reason: Schema.Literals(["wake_failed", "wake_timed_out"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' wake failed: ${this.reason}`;
  }
}

export class SandboxEnsureError extends Schema.TaggedError<SandboxEnsureError>()(
  "SandboxEnsureError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Sandbox could not be ensured: ${this.reason}`;
  }
}

export type EnvironmentWakeRpcClient = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof EnvironmentWakeRpcs>,
  RpcClientError.RpcClientError
>;

export interface EnvironmentWakeRpcInvoker {
  readonly retainIdleTunnel: (
    target: EnvironmentWakeTarget,
  ) => Effect.Effect<boolean, RpcClientError.RpcClientError>;
  readonly ensureSandbox: (
    request: SandboxEnsureRequest,
  ) => Effect.Effect<SandboxEnsureResult, SandboxEnsureRpcError | RpcClientError.RpcClientError>;
  readonly restartSandbox: (
    request: SandboxRestartRequest,
  ) => Effect.Effect<void, SandboxEnsureRpcError | RpcClientError.RpcClientError>;
  readonly deleteSandbox: (
    request: SandboxDeleteRequest,
  ) => Effect.Effect<void, SandboxEnsureRpcError | RpcClientError.RpcClientError>;
  readonly keepSandboxAwake: (
    request: SandboxKeepAwakeRequest,
  ) => Effect.Effect<void, SandboxEnsureRpcError | RpcClientError.RpcClientError>;
}

/**
 * The bound sandbox wake Worker, when `RELAY_SANDBOX_WAKE_STACK` names one. The relay and its
 * per-account `SandboxWakeObject` share the one binding.
 */
export class SandboxWakeBinding extends Context.Service<
  SandboxWakeBinding,
  Option.Option<EnvironmentWakeRpcInvoker>
>()("t3code-relay/environments/EnvironmentWakeClient/SandboxWakeBinding") {}

/**
 * Idle-tunnel retention for environments backed by pauseable sandboxes. Stock relays use
 * `layerNoop`; sandbox-enabled relays bind an `EnvironmentWakeRpcs` worker via `layerRpc`.
 */
export class EnvironmentWakeClient extends Context.Service<
  EnvironmentWakeClient,
  {
    /**
     * When true, `ManagedEndpointReaper` skips idle tunnel reclamation so a
     * paused environment keeps its Cloudflare Tunnel across pause/resume.
     */
    readonly retainIdleTunnel: (target: EnvironmentWakeTarget) => Effect.Effect<boolean>;
    /**
     * Holds off the idle pause of the account's sandbox, when the environment is that sandbox.
     * Best effort: a missed call only lets the sandbox pause sooner.
     */
    readonly keepSandboxAwake: (target: EnvironmentWakeTarget) => Effect.Effect<void>;
  }
>()("t3code-relay/environments/EnvironmentWakeClient") {}

/**
 * Creates, wakes, re-links or deletes an account's own sandbox through the same worker. Stock
 * relays answer `unavailable` and have nothing to delete.
 */
export class SandboxEnsureClient extends Context.Service<
  SandboxEnsureClient,
  {
    readonly ensureSandbox: (
      request: SandboxEnsureRequest,
    ) => Effect.Effect<SandboxEnsureResult, SandboxEnsureError>;
    readonly deleteSandbox: (
      request: SandboxDeleteRequest,
    ) => Effect.Effect<void, SandboxEnsureError>;
  }
>()("t3code-relay/environments/EnvironmentWakeClient/SandboxEnsureClient") {}

const layerWakeNoop = Layer.succeed(
  EnvironmentWakeClient,
  EnvironmentWakeClient.of({
    retainIdleTunnel: Effect.fn("EnvironmentWakeClient.retainIdleTunnel")(() =>
      Effect.succeed(false),
    ),
    keepSandboxAwake: Effect.fn("EnvironmentWakeClient.keepSandboxAwake")(() => Effect.void),
  }),
);

export const layerNoop = Layer.merge(
  layerWakeNoop,
  Layer.succeed(
    SandboxEnsureClient,
    SandboxEnsureClient.of({
      ensureSandbox: Effect.fn("SandboxEnsureClient.ensureSandbox")(() =>
        Effect.succeed({ status: "unavailable" as const }),
      ),
      deleteSandbox: Effect.fn("SandboxEnsureClient.deleteSandbox")(() => Effect.void),
    }),
  ),
);

/** A first call creates the sandbox and waits for its device code. */
const ENSURE_SANDBOX_RPC_TIMEOUT = Duration.seconds(60);

/**
 * Adapts a bound `EnvironmentWakeRpcs` RPC client (e.g. from
 * `Cloudflare.RpcWorker.bind(SandboxWakeWorker)`) into `EnvironmentWakeClient`.
 */
export const layerRpc = (client: EnvironmentWakeRpcInvoker) =>
  Layer.merge(layerWakeRpc(client), layerSandboxEnsureRpc(client));

const layerWakeRpc = (client: EnvironmentWakeRpcInvoker) =>
  Layer.succeed(
    EnvironmentWakeClient,
    EnvironmentWakeClient.of({
      // Fail safe: skip tunnel reclamation on transient RPC errors or a stalled lookup rather than
      // deleting a live sandbox tunnel. The timeout keeps one stall from eating the reaper's budget.
      retainIdleTunnel: Effect.fn("EnvironmentWakeClient.retainIdleTunnel")(function* (target) {
        if (target.environmentId !== sandboxEnvironmentIdForUser(target.userId)) return false;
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
      keepSandboxAwake: Effect.fn("EnvironmentWakeClient.keepSandboxAwake")(function* (target) {
        if (target.environmentId !== sandboxEnvironmentIdForUser(target.userId)) return;
        yield* callWorker(
          client.keepSandboxAwake({ userId: target.userId }),
          KEEP_SANDBOX_AWAKE_RPC_TIMEOUT,
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not keep the sandbox awake", {
              environmentId: target.environmentId,
              reason: error.reason,
            }),
          ),
        );
      }),
    }),
  );

/** Covers the Worker's 30 s Daytona deadline and its lookup. */
const RESTART_SANDBOX_RPC_TIMEOUT = Duration.seconds(45);
const DELETE_SANDBOX_RPC_TIMEOUT = Duration.seconds(45);
const KEEP_SANDBOX_AWAKE_RPC_TIMEOUT = Duration.seconds(10);

const callWorker = <A>(
  call: Effect.Effect<A, SandboxEnsureRpcError | RpcClientError.RpcClientError>,
  timeout: Duration.Duration,
) =>
  call.pipe(
    Effect.timeoutOption(timeout),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new SandboxEnsureError({ reason: "timed_out" })),
        onSome: (result) => Effect.succeed(result),
      }),
    ),
    Effect.catchTags({
      SandboxEnsureRpcError: (cause) =>
        Effect.fail(new SandboxEnsureError({ reason: cause.reason, cause })),
      RpcClientError: (cause) =>
        Effect.fail(new SandboxEnsureError({ reason: "rpc_failed", cause })),
    }),
    // A rejected service-binding fetch surfaces as a defect, not as an RPC error.
    Effect.catchDefect((cause) =>
      Effect.fail(new SandboxEnsureError({ reason: "rpc_failed", cause })),
    ),
  );

export const ensureSandboxVia =
  (client: EnvironmentWakeRpcInvoker) => (request: SandboxEnsureRequest) =>
    callWorker(client.ensureSandbox(request), ENSURE_SANDBOX_RPC_TIMEOUT);

export const restartSandboxVia =
  (client: EnvironmentWakeRpcInvoker) => (request: SandboxRestartRequest) =>
    callWorker(client.restartSandbox(request), RESTART_SANDBOX_RPC_TIMEOUT);

const layerSandboxEnsureRpc = (client: EnvironmentWakeRpcInvoker) =>
  Layer.succeed(
    SandboxEnsureClient,
    SandboxEnsureClient.of({
      ensureSandbox: Effect.fn("SandboxEnsureClient.ensureSandbox")(ensureSandboxVia(client)),
      deleteSandbox: Effect.fn("SandboxEnsureClient.deleteSandbox")((request) =>
        callWorker(client.deleteSandbox(request), DELETE_SANDBOX_RPC_TIMEOUT),
      ),
    }),
  );
