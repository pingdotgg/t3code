// @effect-diagnostics anyUnknownInErrorContext:off - Cloudflare.RpcWorker exposes framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  EnvironmentWakeRpcs,
  type EnvironmentWakeTarget,
  type SandboxAccountRequest,
  type SandboxBootPhase,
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
    return `Could not look up the sandbox for environment '${this.environmentId}'`;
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

/** An account's sandbox, running. */
export interface RunningSandbox {
  /**
   * Links the sandbox's server to the account with `linkGrant` (`t3 connect --grant`), once its
   * server answers. Fails, and the caller retries, while the server is still starting.
   */
  readonly link: (linkGrant: string) => Effect.Effect<void, Error>;
}

interface SandboxTarget {
  readonly userId: string;
  readonly environmentId: EnvironmentId;
  readonly orgId?: string | undefined;
}

/**
 * Creates, wakes and restarts an account's own sandbox. Every call converges on the one sandbox
 * named after the account's environment id. A worker without this service answers `unavailable`
 * to `ensureSandbox`.
 */
export class SandboxProvisioner extends Context.Service<
  SandboxProvisioner,
  {
    /** Finds the sandbox and wakes it, or creates it, and waits until it runs. */
    readonly ensure: (input: SandboxTarget) => Effect.Effect<RunningSandbox, Error>;
    /** Reboots the sandbox, which reruns its server, and waits until it runs again. */
    readonly restart: (input: SandboxTarget) => Effect.Effect<void, Error>;
    /** Restarts the idle clock of the account's sandbox while it runs. One that doesn't run is left alone. */
    readonly keepAwake: (input: SandboxTarget) => Effect.Effect<void, Error>;
    /** Reads the sandbox's typed boot phase without waking it, or `null` if unavailable. */
    readonly probeBootPhase?: (
      input: SandboxTarget,
    ) => Effect.Effect<SandboxBootPhase | null, Error>;
  }
>()("@t3tools/sandbox-core/wake/SandboxWakeWorker/SandboxProvisioner") {}

export class SandboxDeletionPending extends Schema.TaggedError<SandboxDeletionPending>()(
  "SandboxDeletionPending",
  {},
) {
  override get message(): string {
    return "Sandbox deletion is still pending";
  }
}

const isDeletionPending = Schema.is(SandboxDeletionPending);

/**
 * Deletes an account's sandbox and its backups. Always provided, even when provisioning is off,
 * so existing sandboxes and backups are still cleaned up on account deletion.
 */
export class SandboxDeleter extends Context.Service<
  SandboxDeleter,
  {
    /** Deletes the account's sandbox and backups. Deleting one that is already gone succeeds. */
    readonly delete: (input: SandboxTarget) => Effect.Effect<void, SandboxDeletionPending | Error>;
  }
>()("@t3tools/sandbox-core/wake/SandboxWakeWorker/SandboxDeleter") {}

/**
 * Alchemy `Cloudflare.RpcWorker` declaration for `EnvironmentWakeRpcs`; `infra/plana` deploys it
 * with `SandboxWakeWorker.make(...)`. The relay does not import it but reaches the Worker by
 * the name `SandboxWake`, so clients must call it by that name with NDJSON serialization.
 */
export class SandboxWakeWorker extends Cloudflare.RpcWorker<SandboxWakeWorker>()("SandboxWake", {
  schema: EnvironmentWakeRpcs,
}) {}

/** Implements `EnvironmentWakeRpcs` on `SandboxDeleter`, `EnvironmentSandboxRegistry`, and optional `SandboxProvisioner`. */
export const layerEnvironmentWakeRpcHandlers = EnvironmentWakeRpcs.toLayer(
  Effect.gen(function* () {
    const registry = yield* EnvironmentSandboxRegistry;
    const deleter = yield* SandboxDeleter;
    const provisioner = yield* Effect.serviceOption(SandboxProvisioner);
    // The environment id and the sandbox both come from the caller's account id, so no call
    // reaches another account's sandbox.
    const targetFor = (userId: string, orgId?: string): SandboxTarget => ({
      userId,
      environmentId: sandboxEnvironmentIdForUser(userId),
      ...(orgId === undefined ? {} : { orgId }),
    });
    // The relay gets the reason only; the provider's own error text stays in this Worker's log.
    const failedFor =
      (environmentId: EnvironmentId, reason: SandboxEnsureErrorReason) => (cause: unknown) =>
        Effect.logWarning("Sandbox request failed", { environmentId, reason, cause }).pipe(
          Effect.andThen(Effect.fail(new SandboxEnsureRpcError({ environmentId, reason }))),
        );

    return {
      ensureSandbox: Effect.fn("SandboxWakeWorker.ensureSandbox")(function* (
        request: SandboxEnsureRequest,
      ) {
        if (Option.isNone(provisioner)) {
          return { status: "unavailable" as const };
        }
        const target = targetFor(request.userId, request.orgId);
        const { environmentId } = target;
        const sandbox = yield* provisioner.value
          .ensure(target)
          .pipe(Effect.catch(failedFor(environmentId, "ensure_failed")));
        // Running is all this answers; whether its server has registered is the relay's call.
        if (request.linked) {
          return { status: "ready" as const, environmentId };
        }
        // A server that never answers fails as link_failed, so the sign-up queue retries.
        yield* sandbox
          .link(request.linkGrant)
          .pipe(Effect.catch(failedFor(environmentId, "link_failed")));
        // Linked; the relay answers ready once its tunnel registers. The caller asks again.
        return { status: "starting" as const, environmentId };
      }),
      restartSandbox: Effect.fn("SandboxWakeWorker.restartSandbox")(function* (
        request: SandboxRestartRequest,
      ) {
        const target = targetFor(request.userId);
        if (Option.isNone(provisioner)) {
          return yield* new SandboxEnsureRpcError({
            environmentId: target.environmentId,
            reason: "restart_failed",
          });
        }
        yield* provisioner.value
          .restart(target)
          .pipe(Effect.catch(failedFor(target.environmentId, "restart_failed")));
      }),
      deleteSandbox: Effect.fn("SandboxWakeWorker.deleteSandbox")(function* (
        request: SandboxDeleteRequest,
      ) {
        const target = targetFor(request.userId);
        yield* deleter.delete(target).pipe(
          Effect.catch((cause) =>
            isDeletionPending(cause)
              ? Effect.fail(
                  new SandboxEnsureRpcError({
                    environmentId: target.environmentId,
                    reason: "delete_pending",
                  }),
                )
              : failedFor(target.environmentId, "delete_failed")(cause),
          ),
        );
      }),
      keepSandboxAwake: Effect.fn("SandboxWakeWorker.keepSandboxAwake")(function* (
        request: SandboxKeepAwakeRequest,
      ) {
        if (Option.isNone(provisioner)) return;
        const target = targetFor(request.userId);
        yield* provisioner.value
          .keepAwake(target)
          .pipe(Effect.catch(failedFor(target.environmentId, "keep_awake_failed")));
      }),
      probeBootPhase: Effect.fn("SandboxWakeWorker.probeBootPhase")(function* (
        request: SandboxAccountRequest,
      ) {
        if (Option.isNone(provisioner) || provisioner.value.probeBootPhase === undefined) {
          return null;
        }
        const target = targetFor(request.userId);
        return yield* provisioner.value
          .probeBootPhase(target)
          .pipe(Effect.orElseSucceed(() => null));
      }),
      retainIdleTunnel: Effect.fn("SandboxWakeWorker.retainIdleTunnel")(function* (
        target: EnvironmentWakeTarget,
      ) {
        // Only the id derived from the account names its sandbox; any other is not one.
        if (target.environmentId !== sandboxEnvironmentIdForUser(target.userId)) return false;
        return yield* registry.hasSandbox(target).pipe(
          // Fail safe: retain the tunnel if the registry lookup fails transiently.
          Effect.catch((cause) =>
            Effect.logWarning("Sandbox lookup failed; retaining the idle tunnel", {
              environmentId: target.environmentId,
              cause,
            }).pipe(Effect.as(true)),
          ),
        );
      }),
    };
  }),
);

/**
 * Builds the `RpcServer.toHttpEffect` handler expected by `SandboxWakeWorker.make(...)`.
 * Every client of the Worker must use NDJSON too.
 */
export const makeSandboxWakeHttpEffect = RpcServer.toHttpEffect(EnvironmentWakeRpcs).pipe(
  Effect.provide(RpcSerialization.layerNdjson),
);
