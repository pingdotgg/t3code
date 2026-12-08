// @effect-diagnostics anyUnknownInErrorContext:off - Cloudflare.RpcWorker exposes framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  EnvironmentWakeRpcs,
  type EnvironmentWakeTarget,
  SandboxEnsureRpcError,
  type SandboxDeleteRequest,
  type SandboxEnsureErrorReason,
  type SandboxEnsureRequest,
  type SandboxKeepAwakeRequest,
  type SandboxRestartRequest,
} from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";

export class EnvironmentSandboxRegistryError extends Schema.TaggedError<EnvironmentSandboxRegistryError>()(
  "EnvironmentSandboxRegistryError",
  {
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to resolve sandbox mapping for environment '${this.environmentId}'`;
  }
}

/**
 * Whether a T3 Connect environment is an account's cloud sandbox, without waking or creating it.
 * Laptops and self-hosted servers are not.
 */
export class EnvironmentSandboxRegistry extends Context.Service<
  EnvironmentSandboxRegistry,
  {
    readonly hasSandbox: (
      target: EnvironmentWakeTarget,
    ) => Effect.Effect<boolean, EnvironmentSandboxRegistryError>;
  }
>()("@t3tools/sandbox-core/wake/SandboxWakeWorker/EnvironmentSandboxRegistry") {}

/** The sandbox runs, but its server did not answer within `timeout`. */
export class SandboxServerNotReady extends Schema.TaggedError<SandboxServerNotReady>()(
  "SandboxServerNotReady",
  {
    sandboxId: Schema.String,
    timeout: Schema.String,
  },
) {
  override get message(): string {
    return `Sandbox '${this.sandboxId}' runs, but its server did not answer within ${this.timeout}`;
  }
}

/** An account's sandbox, running. */
export interface RunningSandbox {
  /**
   * Links the sandbox's server to the account with `linkGrant` (`t3 connect --grant`), once its
   * server answers. Fails with `SandboxServerNotReady` while the server is still starting.
   */
  readonly link: (linkGrant: string) => Effect.Effect<void, SandboxServerNotReady | Error>;
}

/**
 * Creates, wakes, restarts and deletes an account's own sandbox. Every call converges on the one sandbox
 * named after the account's environment id. A worker without this service answers `unavailable`
 * to `ensureSandbox`.
 */
export class SandboxProvisioner extends Context.Service<
  SandboxProvisioner,
  {
    /** Finds the sandbox and wakes it, or creates it, and waits until it runs. */
    readonly ensure: (input: {
      readonly userId: string;
      readonly environmentId: EnvironmentId;
    }) => Effect.Effect<RunningSandbox, Error>;
    /** Reboots the sandbox, which reruns its server, and waits until it runs again. */
    readonly restart: (input: {
      readonly userId: string;
      readonly environmentId: EnvironmentId;
    }) => Effect.Effect<void, Error>;
    /** Restarts the idle clock of the account's sandbox while it runs. One that doesn't run is left alone. */
    readonly keepAwake: (input: {
      readonly userId: string;
      readonly environmentId: EnvironmentId;
    }) => Effect.Effect<void, Error>;
    /** Deletes the account's sandbox. Deleting one that is already gone succeeds. */
    readonly delete: (input: {
      readonly userId: string;
      readonly environmentId: EnvironmentId;
    }) => Effect.Effect<void, Error>;
  }
>()("@t3tools/sandbox-core/wake/SandboxWakeWorker/SandboxProvisioner") {}

/**
 * Modular Alchemy `Cloudflare.RpcWorker` declaration for `EnvironmentWakeRpcs`.
 * `infra/relay` imports this class to bind via `Cloudflare.RpcWorker.bind(SandboxWakeWorker)`
 * (Cloudflare Service Binding) without bundling Daytona runtime code; `infra/plana` provides
 * the runtime implementation via `SandboxWakeWorker.make(...)`.
 */
export class SandboxWakeWorker extends Cloudflare.RpcWorker<SandboxWakeWorker>()("SandboxWake", {
  schema: EnvironmentWakeRpcs,
}) {}

/** Implements `EnvironmentWakeRpcs` on `SandboxProvisioner` and `EnvironmentSandboxRegistry`. */
export const layerEnvironmentWakeRpcHandlers = EnvironmentWakeRpcs.toLayer(
  Effect.gen(function* () {
    const registry = yield* EnvironmentSandboxRegistry;
    const provisioner = yield* Effect.serviceOption(SandboxProvisioner);
    // The environment id and the sandbox both come from the caller's account id, so no call
    // reaches another account's sandbox.
    const failedFor =
      (userId: string, reason: SandboxEnsureErrorReason) => (error: { readonly message: string }) =>
        new SandboxEnsureRpcError({
          environmentId: sandboxEnvironmentIdForUser(userId),
          reason,
          detail: error.message,
        });

    return {
      ensureSandbox: Effect.fn("SandboxWakeWorker.ensureSandbox")(function* (
        request: SandboxEnsureRequest,
      ) {
        if (Option.isNone(provisioner)) {
          return { status: "unavailable" as const };
        }
        const environmentId = sandboxEnvironmentIdForUser(request.userId);
        const sandbox = yield* provisioner.value
          .ensure({ userId: request.userId, environmentId })
          .pipe(Effect.mapError(failedFor(request.userId, "ensure_failed")));
        // Running is all this answers; whether its server has registered is the relay's call.
        if (request.linked) {
          return { status: "ready" as const, environmentId };
        }
        // A server that never answers fails as link_failed, so the sign-up queue retries.
        yield* sandbox
          .link(request.linkGrant)
          .pipe(Effect.mapError(failedFor(request.userId, "link_failed")));
        // Linked; the relay answers ready once its tunnel registers. The caller asks again.
        return { status: "starting" as const, environmentId };
      }),
      restartSandbox: Effect.fn("SandboxWakeWorker.restartSandbox")(function* (
        request: SandboxRestartRequest,
      ) {
        const failed = failedFor(request.userId, "restart_failed");
        if (Option.isNone(provisioner)) {
          return yield* failed({ message: "this deployment runs no sandboxes" });
        }
        yield* provisioner.value
          .restart({
            userId: request.userId,
            environmentId: sandboxEnvironmentIdForUser(request.userId),
          })
          .pipe(Effect.mapError(failed));
      }),
      deleteSandbox: Effect.fn("SandboxWakeWorker.deleteSandbox")(function* (
        request: SandboxDeleteRequest,
      ) {
        // A deployment that runs no sandboxes has none to delete.
        if (Option.isNone(provisioner)) return;
        yield* provisioner.value
          .delete({
            userId: request.userId,
            environmentId: sandboxEnvironmentIdForUser(request.userId),
          })
          .pipe(Effect.mapError(failedFor(request.userId, "delete_failed")));
      }),
      keepSandboxAwake: Effect.fn("SandboxWakeWorker.keepSandboxAwake")(function* (
        request: SandboxKeepAwakeRequest,
      ) {
        if (Option.isNone(provisioner)) return;
        yield* provisioner.value
          .keepAwake({
            userId: request.userId,
            environmentId: sandboxEnvironmentIdForUser(request.userId),
          })
          .pipe(Effect.mapError(failedFor(request.userId, "keep_awake_failed")));
      }),
      retainIdleTunnel: Effect.fn("SandboxWakeWorker.retainIdleTunnel")(function* (
        target: EnvironmentWakeTarget,
      ) {
        // Only the id derived from the account names its sandbox; any other is not one.
        if (target.environmentId !== sandboxEnvironmentIdForUser(target.userId)) return false;
        return yield* registry.hasSandbox(target).pipe(
          // Fail safe: retain the tunnel if the registry lookup fails transiently.
          Effect.orElseSucceed(() => true),
        );
      }),
    };
  }),
);

/**
 * Builds the `RpcServer.toHttpEffect` handler expected by `SandboxWakeWorker.make(...)`.
 * NDJSON matches the client `Cloudflare.RpcWorker.bind` builds on the relay side.
 */
export const makeSandboxWakeHttpEffect = RpcServer.toHttpEffect(EnvironmentWakeRpcs).pipe(
  Effect.provide(RpcSerialization.layerNdjson),
);
