import {
  type EnvironmentWakeTarget,
  type SandboxAccountRequest,
  type SandboxBootPhase,
  type SandboxDeleteRequest,
  SandboxEnsureErrorReason as ContractSandboxEnsureErrorReason,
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
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as Schema from "effect/Schema";

export type { EnvironmentWakeTarget };

export const SandboxEnsureErrorReason = Schema.Literals([
  ...ContractSandboxEnsureErrorReason.literals,
  "timed_out",
  "rpc_failed",
  "wake_failed",
  "deletion_lookup_failed",
  "org_required",
]);
export type SandboxEnsureErrorReason = typeof SandboxEnsureErrorReason.Type;

export class SandboxEnsureError extends Schema.TaggedError<SandboxEnsureError>()(
  "SandboxEnsureError",
  {
    reason: SandboxEnsureErrorReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Sandbox could not be ensured: ${this.reason}`;
  }
}

export interface EnvironmentWakeRpcClient {
  readonly retainIdleTunnel: (
    target: EnvironmentWakeTarget,
  ) => Effect.Effect<boolean, RpcClientError.RpcClientError>;
  readonly keepSandboxAwake: (
    request: SandboxKeepAwakeRequest,
  ) => Effect.Effect<void, SandboxEnsureRpcError | RpcClientError.RpcClientError>;
  readonly ensureSandbox: (
    request: SandboxEnsureRequest,
  ) => Effect.Effect<SandboxEnsureResult, SandboxEnsureRpcError | RpcClientError.RpcClientError>;
  readonly restartSandbox: (
    request: SandboxRestartRequest,
  ) => Effect.Effect<void, SandboxEnsureRpcError | RpcClientError.RpcClientError>;
  readonly deleteSandbox: (
    request: SandboxDeleteRequest,
  ) => Effect.Effect<void, SandboxEnsureRpcError | RpcClientError.RpcClientError>;
  readonly probeBootPhase?: (
    request: SandboxAccountRequest,
  ) => Effect.Effect<
    SandboxBootPhase | null,
    SandboxEnsureRpcError | RpcClientError.RpcClientError
  >;
}

/**
 * The bound sandbox wake Worker, when `RELAY_SANDBOX_WAKE_STACK` names one. The relay and its
 * per-account `SandboxWakeObject` share the one binding.
 */
export class SandboxWakeBinding extends Context.Service<
  SandboxWakeBinding,
  Option.Option<EnvironmentWakeClient["Service"]>
>()("t3code-relay/environments/EnvironmentWakeClient/SandboxWakeBinding") {}

/**
 * The relay's calls about an account's own sandbox. Stock relays use `layerNoop`: they retain no
 * idle tunnel, keep nothing awake, answer an ensure with `unavailable` and have nothing to
 * delete. Relays that bind an `EnvironmentWakeRpcs` Worker use `layerRpc`.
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
    /** Creates, wakes or re-links the account's own sandbox. */
    readonly ensureSandbox: (
      request: SandboxEnsureRequest,
    ) => Effect.Effect<SandboxEnsureResult, SandboxEnsureError>;
    readonly restartSandbox: (
      request: SandboxRestartRequest,
    ) => Effect.Effect<void, SandboxEnsureError>;
    readonly deleteSandbox: (
      request: SandboxDeleteRequest,
    ) => Effect.Effect<void, SandboxEnsureError>;
    readonly probeBootPhase: (userId: string) => Effect.Effect<SandboxBootPhase | null>;
  }
>()("t3code-relay/environments/EnvironmentWakeClient") {}

export const layerNoop = Layer.succeed(
  EnvironmentWakeClient,
  EnvironmentWakeClient.of({
    retainIdleTunnel: Effect.fn("EnvironmentWakeClient.retainIdleTunnel")(() =>
      Effect.succeed(false),
    ),
    keepSandboxAwake: Effect.fn("EnvironmentWakeClient.keepSandboxAwake")(() => Effect.void),
    ensureSandbox: Effect.fn("EnvironmentWakeClient.ensureSandbox")(() =>
      Effect.succeed({ status: "unavailable" as const }),
    ),
    restartSandbox: Effect.fn("EnvironmentWakeClient.restartSandbox")(() => Effect.void),
    deleteSandbox: Effect.fn("EnvironmentWakeClient.deleteSandbox")(() => Effect.void),
    probeBootPhase: Effect.fn("EnvironmentWakeClient.probeBootPhase")(() => Effect.succeed(null)),
  }),
);

/** A first call creates the sandbox and links it with its grant. */
const ENSURE_SANDBOX_RPC_TIMEOUT = Duration.seconds(60);
/** Covers the Worker's 30 s Daytona deadline and its lookup. */
const RESTART_SANDBOX_RPC_TIMEOUT = Duration.seconds(45);
const DELETE_SANDBOX_RPC_TIMEOUT = Duration.seconds(45);
const KEEP_SANDBOX_AWAKE_RPC_TIMEOUT = Duration.seconds(6);
const RETAIN_IDLE_TUNNEL_RPC_TIMEOUT = Duration.seconds(2);

const callWorker = <A>(
  call: Effect.Effect<A, SandboxEnsureRpcError | RpcClientError.RpcClientError>,
  timeout: Duration.Duration,
) =>
  call.pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.fail(new SandboxEnsureError({ reason: "timed_out" })),
    }),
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

export const makeRpc = (client: EnvironmentWakeRpcClient): EnvironmentWakeClient["Service"] =>
  EnvironmentWakeClient.of({
    // Fail safe: skip tunnel reclamation on transient RPC errors or a stalled lookup rather than
    // deleting a live sandbox tunnel. The timeout keeps one stall from eating the reaper's budget.
    retainIdleTunnel: Effect.fn("EnvironmentWakeClient.retainIdleTunnel")(function* (target) {
      if (target.environmentId !== sandboxEnvironmentIdForUser(target.userId)) return false;
      return yield* callWorker(
        client.retainIdleTunnel(target),
        RETAIN_IDLE_TUNNEL_RPC_TIMEOUT,
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Environment wake RPC failed during idle-tunnel retention check", {
            environmentId: target.environmentId,
            reason: error.reason,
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
    ensureSandbox: Effect.fn("EnvironmentWakeClient.ensureSandbox")((request) =>
      callWorker(client.ensureSandbox(request), ENSURE_SANDBOX_RPC_TIMEOUT),
    ),
    restartSandbox: Effect.fn("EnvironmentWakeClient.restartSandbox")((request) =>
      callWorker(client.restartSandbox(request), RESTART_SANDBOX_RPC_TIMEOUT),
    ),
    deleteSandbox: Effect.fn("EnvironmentWakeClient.deleteSandbox")((request) =>
      callWorker(client.deleteSandbox(request), DELETE_SANDBOX_RPC_TIMEOUT),
    ),
    probeBootPhase: Effect.fn("EnvironmentWakeClient.probeBootPhase")((userId) =>
      client.probeBootPhase === undefined
        ? Effect.succeed(null)
        : callWorker(client.probeBootPhase({ userId }), KEEP_SANDBOX_AWAKE_RPC_TIMEOUT).pipe(
            Effect.orElseSucceed(() => null),
          ),
    ),
  });

export const layerRpc = (client: EnvironmentWakeRpcClient) =>
  Layer.succeed(EnvironmentWakeClient, makeRpc(client));
