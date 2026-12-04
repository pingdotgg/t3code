// @effect-diagnostics anyUnknownInErrorContext:off - Cloudflare.RpcWorker exposes framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentId } from "@t3tools/contracts";
import {
  EnvironmentWakeRpcError,
  EnvironmentWakeRpcs,
  type EnvironmentWakeTarget,
  type SandboxProviderRef,
} from "@t3tools/contracts/sandbox";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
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
    ) => Effect.Effect<Option.Option<SandboxProviderRef>, EnvironmentSandboxRegistryError>;
  }
>()("@t3tools/sandbox-core/wake/SandboxWakeWorker/EnvironmentSandboxRegistry") {}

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

    return {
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
