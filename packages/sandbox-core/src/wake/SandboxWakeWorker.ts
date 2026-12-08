// @effect-diagnostics anyUnknownInErrorContext:off - Cloudflare.RpcWorker exposes framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentId } from "@t3tools/contracts";
import {
  EnvironmentWakeRpcError,
  EnvironmentWakeRpcs,
  type EnvironmentWakeTarget,
  SandboxEnsureRpcError,
  type SandboxEnsureErrorReason,
  type SandboxEnsureRequest,
  type SandboxRestartRequest,
} from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as SandboxProvider from "../SandboxProvider.ts";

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
 * Resolves whether a T3 Connect environment is backed by a cloud sandbox.
 * Non-sandbox environments (laptops / self-hosted servers) return `Option.none()`.
 */
export class EnvironmentSandboxRegistry extends Context.Service<
  EnvironmentSandboxRegistry,
  {
    readonly findByEnvironment: (
      target: EnvironmentWakeTarget,
    ) => Effect.Effect<
      Option.Option<SandboxProvider.SandboxProviderRef>,
      EnvironmentSandboxRegistryError
    >;
  }
>()("@t3tools/sandbox-core/wake/SandboxWakeWorker/EnvironmentSandboxRegistry") {}

/**
 * Creates and links an account's own sandbox. A worker without this service answers
 * `unavailable` to `ensureSandbox`.
 */
export class SandboxProvisioner extends Context.Service<
  SandboxProvisioner,
  {
    readonly createRequest: (input: {
      readonly userId: string;
      readonly environmentId: EnvironmentId;
    }) => SandboxProvider.SandboxCreateRequest;
    /**
     * Asks the sandbox to join the account with `email`, a verified address of it
     * (`t3 connect --for`), unless it is linked or about to be. Answers the request that waits
     * for approval, if any; repeated calls answer the same one.
     */
    readonly requestLink: (input: {
      readonly environmentId: EnvironmentId;
      readonly ref: SandboxProvider.SandboxProviderRef;
      readonly email: string;
    }) => Effect.Effect<{ readonly requestId: string; readonly code: string } | null, Error>;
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

const SANDBOX_LOOKUP_TIMEOUT = Duration.seconds(2);

/**
 * Implements `EnvironmentWakeRpcs` handlers on top of `SandboxProvider` and
 * `EnvironmentSandboxRegistry`.
 */
export const layerEnvironmentWakeRpcHandlers = EnvironmentWakeRpcs.toLayer(
  Effect.gen(function* () {
    const registry = yield* EnvironmentSandboxRegistry;
    const provider = yield* SandboxProvider.SandboxProvider;
    const provisioner = yield* Effect.serviceOption(SandboxProvisioner);

    return {
      ensureSandbox: Effect.fn("SandboxWakeWorker.ensureSandbox")(function* (
        request: SandboxEnsureRequest,
      ) {
        if (Option.isNone(provisioner)) {
          return { status: "unavailable" as const };
        }
        // The id and the sandbox both come from the caller's account id, and the lookup matches
        // the owner label, so no call reaches another account's sandbox.
        const environmentId = sandboxEnvironmentIdForUser(request.userId);
        const failed = (reason: SandboxEnsureErrorReason) => (error: Error) =>
          new SandboxEnsureRpcError({ environmentId, reason, detail: error.message });
        const find = registry
          .findByEnvironment({ userId: request.userId, environmentId })
          .pipe(Effect.mapError(failed("lookup_failed")));

        const existing = yield* find;
        const ref = Option.isSome(existing)
          ? existing.value
          : yield* provider
              .create(provisioner.value.createRequest({ userId: request.userId, environmentId }))
              .pipe(
                Effect.map((created) => created.ref),
                // The sandbox is named after the environment id, so a second create for the
                // account fails. The first one's sandbox is then used; a label search can lag a
                // create by a few seconds.
                Effect.catch((createError) =>
                  find.pipe(
                    Effect.filterOrFail(Option.isSome, () => createError),
                    Effect.retry({ times: 5, schedule: Schedule.spaced(Duration.seconds(1)) }),
                    Effect.map((found) => found.value),
                    Effect.mapError(() => failed("create_failed")(createError)),
                  ),
                ),
              );

        if (Option.isSome(existing)) {
          yield* provider.wake({ environmentId, ref }).pipe(Effect.mapError(failed("wake_failed")));
        }
        // The sandbox's image starts its server on every boot, so a woken sandbox needs nothing
        // more to serve.
        if (request.linked) {
          return { status: "ready" as const, environmentId };
        }
        const approval = yield* provisioner.value
          .requestLink({ environmentId, ref, email: request.email })
          .pipe(Effect.mapError(failed("link_failed")));
        if (approval === null) {
          // Without the relay's link the server is still registering; the caller asks again.
          return { status: "starting" as const, environmentId };
        }
        return { status: "needs_approval" as const, environmentId, ...approval };
      }),
      wake: Effect.fn("SandboxWakeWorker.wake")(function* (target: EnvironmentWakeTarget) {
        // Every connect asks, and most environments are not sandboxes. A lookup that fails or
        // stalls answers `noop`, so the connect goes on as it would without a wake worker.
        const lookup = yield* registry.findByEnvironment(target).pipe(
          Effect.timeoutOption(SANDBOX_LOOKUP_TIMEOUT),
          Effect.map(
            Option.match({
              onNone: () => Result.fail("lookup timed out"),
              onSome: (found) => Result.succeed(found),
            }),
          ),
          Effect.catch((error) => Effect.succeed(Result.fail(error.message))),
        );
        if (Result.isFailure(lookup)) {
          yield* Effect.logWarning("Sandbox lookup failed; continuing without a wake", {
            environmentId: target.environmentId,
            error: lookup.failure,
          });
          return { outcome: "noop" as const };
        }
        const refOption = lookup.success;
        if (Option.isNone(refOption)) {
          return { outcome: "noop" as const };
        }
        const woken = yield* provider
          .wake({
            environmentId: EnvironmentId.make(target.environmentId),
            ref: refOption.value,
          })
          .pipe(
            Effect.mapError((error) => {
              const reason =
                SandboxProvider.isSandboxWakeError(error) && error.reason === "timeout"
                  ? ("wake_timed_out" as const)
                  : ("wake_failed" as const);
              return new EnvironmentWakeRpcError({
                environmentId: target.environmentId,
                reason,
                detail: error.message,
              });
            }),
          );
        return { outcome: woken.outcome };
      }),
      restartSandbox: Effect.fn("SandboxWakeWorker.restartSandbox")(function* (
        request: SandboxRestartRequest,
      ) {
        const environmentId = sandboxEnvironmentIdForUser(request.userId);
        const failed =
          (reason: SandboxEnsureErrorReason) => (error: { readonly message: string }) =>
            new SandboxEnsureRpcError({ environmentId, reason, detail: error.message });
        const existing = yield* registry
          .findByEnvironment({ userId: request.userId, environmentId })
          .pipe(Effect.mapError(failed("lookup_failed")));
        if (Option.isNone(existing)) {
          return yield* failed("restart_failed")({ message: "the account has no sandbox" });
        }
        yield* provider
          .restart({ environmentId, ref: existing.value })
          .pipe(Effect.mapError(failed("restart_failed")));
      }),
      retainIdleTunnel: Effect.fn("SandboxWakeWorker.retainIdleTunnel")(function* (
        target: EnvironmentWakeTarget,
      ) {
        return yield* registry.findByEnvironment(target).pipe(
          Effect.map(Option.isSome),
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
