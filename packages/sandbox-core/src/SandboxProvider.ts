import {
  type SandboxCapabilities,
  type SandboxCreateRequest,
  type SandboxCreateResponse,
  type SandboxDestroyRequest,
  type SandboxDestroyResponse,
  type SandboxPauseRequest,
  type SandboxPauseResponse,
  SandboxProviderKind,
  type SandboxStatusRequest,
  type SandboxStatusResponse,
  type SandboxWakeRequest,
  type SandboxWakeResponse,
} from "@t3tools/contracts/sandbox";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export const SandboxWakeErrorReason = Schema.Literals([
  "unsupported",
  "timeout",
  "provider_failure",
  "invalid_state",
]);
export type SandboxWakeErrorReason = typeof SandboxWakeErrorReason.Type;

export const SandboxProvisionOperation = Schema.Literals(["create", "pause", "status", "destroy"]);
export type SandboxProvisionOperation = typeof SandboxProvisionOperation.Type;

export const SandboxProvisionErrorReason = Schema.Literals([
  "unsupported",
  "provider_failure",
  "invalid_configuration",
  "invalid_response",
]);
export type SandboxProvisionErrorReason = typeof SandboxProvisionErrorReason.Type;

export class SandboxNotFoundError extends Schema.TaggedError<SandboxNotFoundError>()(
  "SandboxNotFoundError",
  {
    environmentId: Schema.String,
    providerKind: SandboxProviderKind,
    externalId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Sandbox '${this.externalId}' (${this.providerKind}) for environment '${this.environmentId}' was not found`;
  }
}

export class SandboxWakeError extends Schema.TaggedError<SandboxWakeError>()("SandboxWakeError", {
  environmentId: Schema.String,
  providerKind: SandboxProviderKind,
  externalId: Schema.String,
  reason: SandboxWakeErrorReason,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Sandbox '${this.externalId}' (${this.providerKind}) for environment '${this.environmentId}' failed to wake: ${this.reason}`;
  }
}

export class SandboxProvisionError extends Schema.TaggedError<SandboxProvisionError>()(
  "SandboxProvisionError",
  {
    environmentId: Schema.String,
    providerKind: SandboxProviderKind,
    operation: SandboxProvisionOperation,
    reason: SandboxProvisionErrorReason,
    externalId: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const target = this.externalId ? ` '${this.externalId}'` : "";
    return `Sandbox${target} (${this.providerKind}) ${this.operation} failed for environment '${this.environmentId}': ${this.reason}`;
  }
}

export const isSandboxNotFoundError = Schema.is(SandboxNotFoundError);
export const isSandboxWakeError = Schema.is(SandboxWakeError);
export const isSandboxProvisionError = Schema.is(SandboxProvisionError);

export type SandboxProviderError = SandboxNotFoundError | SandboxWakeError | SandboxProvisionError;

export const UNSUPPORTED_SANDBOX_CAPABILITIES: SandboxCapabilities = {
  supportsPause: false,
  supportsResume: false,
  supportsPersistentStorage: false,
  supportsPrivateNetworking: false,
};

/**
 * Single-provider sandbox implementation registered into the multi-provider
 * dispatcher. Callers consume `SandboxProvider`, never concrete adapters.
 */
export interface SandboxProviderAdapter {
  readonly providerKind: SandboxProviderKind;
  readonly capabilities: SandboxCapabilities;
  readonly create: (
    request: SandboxCreateRequest,
  ) => Effect.Effect<SandboxCreateResponse, SandboxProvisionError>;
  readonly wake: (
    request: SandboxWakeRequest,
  ) => Effect.Effect<SandboxWakeResponse, SandboxNotFoundError | SandboxWakeError>;
  readonly pause: (
    request: SandboxPauseRequest,
  ) => Effect.Effect<SandboxPauseResponse, SandboxNotFoundError | SandboxProvisionError>;
  readonly status: (
    request: SandboxStatusRequest,
  ) => Effect.Effect<SandboxStatusResponse, SandboxNotFoundError | SandboxProvisionError>;
  readonly destroy: (
    request: SandboxDestroyRequest,
  ) => Effect.Effect<SandboxDestroyResponse, SandboxNotFoundError | SandboxProvisionError>;
}

export class SandboxProvider extends Context.Service<
  SandboxProvider,
  {
    readonly capabilities: (providerKind: SandboxProviderKind) => SandboxCapabilities;
    readonly create: (
      request: SandboxCreateRequest,
    ) => Effect.Effect<SandboxCreateResponse, SandboxProvisionError>;
    readonly wake: (
      request: SandboxWakeRequest,
    ) => Effect.Effect<SandboxWakeResponse, SandboxNotFoundError | SandboxWakeError>;
    readonly pause: (
      request: SandboxPauseRequest,
    ) => Effect.Effect<SandboxPauseResponse, SandboxNotFoundError | SandboxProvisionError>;
    readonly status: (
      request: SandboxStatusRequest,
    ) => Effect.Effect<SandboxStatusResponse, SandboxNotFoundError | SandboxProvisionError>;
    readonly destroy: (
      request: SandboxDestroyRequest,
    ) => Effect.Effect<SandboxDestroyResponse, SandboxNotFoundError | SandboxProvisionError>;
  }
>()("@t3tools/sandbox-core/SandboxProvider") {}

export function makeDispatcher(
  adapters: ReadonlyArray<SandboxProviderAdapter>,
): SandboxProvider["Service"] {
  const byKind = new Map<SandboxProviderKind, SandboxProviderAdapter>(
    adapters.map((adapter) => [adapter.providerKind, adapter]),
  );

  const capabilities: SandboxProvider["Service"]["capabilities"] = (providerKind) =>
    byKind.get(providerKind)?.capabilities ?? UNSUPPORTED_SANDBOX_CAPABILITIES;

  const create: SandboxProvider["Service"]["create"] = Effect.fn("SandboxProvider.create")(
    function* (request) {
      yield* Effect.annotateCurrentSpan({
        "sandbox.environment_id": request.environmentId,
        "sandbox.provider_kind": request.providerKind,
        "sandbox.provider_instance_id": request.providerInstanceId,
      });
      const adapter = byKind.get(request.providerKind);
      if (adapter === undefined) {
        return yield* new SandboxProvisionError({
          environmentId: request.environmentId,
          providerKind: request.providerKind,
          operation: "create",
          reason: "unsupported",
        });
      }
      return yield* adapter.create(request);
    },
  );

  const wake: SandboxProvider["Service"]["wake"] = Effect.fn("SandboxProvider.wake")(
    function* (request) {
      yield* Effect.annotateCurrentSpan({
        "sandbox.environment_id": request.environmentId,
        "sandbox.provider_kind": request.ref.providerKind,
        "sandbox.provider_instance_id": request.ref.providerInstanceId,
        "sandbox.external_id": request.ref.externalId,
      });
      const adapter = byKind.get(request.ref.providerKind);
      if (adapter === undefined) {
        return yield* new SandboxWakeError({
          environmentId: request.environmentId,
          providerKind: request.ref.providerKind,
          externalId: request.ref.externalId,
          reason: "unsupported",
        });
      }
      return yield* adapter.wake(request);
    },
  );

  const pause: SandboxProvider["Service"]["pause"] = Effect.fn("SandboxProvider.pause")(
    function* (request) {
      yield* Effect.annotateCurrentSpan({
        "sandbox.environment_id": request.environmentId,
        "sandbox.provider_kind": request.ref.providerKind,
        "sandbox.provider_instance_id": request.ref.providerInstanceId,
        "sandbox.external_id": request.ref.externalId,
      });
      const adapter = byKind.get(request.ref.providerKind);
      if (adapter === undefined || !adapter.capabilities.supportsPause) {
        return yield* new SandboxProvisionError({
          environmentId: request.environmentId,
          providerKind: request.ref.providerKind,
          externalId: request.ref.externalId,
          operation: "pause",
          reason: "unsupported",
        });
      }
      return yield* adapter.pause(request);
    },
  );

  const status: SandboxProvider["Service"]["status"] = Effect.fn("SandboxProvider.status")(
    function* (request) {
      yield* Effect.annotateCurrentSpan({
        "sandbox.environment_id": request.environmentId,
        "sandbox.provider_kind": request.ref.providerKind,
        "sandbox.provider_instance_id": request.ref.providerInstanceId,
        "sandbox.external_id": request.ref.externalId,
      });
      const adapter = byKind.get(request.ref.providerKind);
      if (adapter === undefined) {
        return yield* new SandboxProvisionError({
          environmentId: request.environmentId,
          providerKind: request.ref.providerKind,
          externalId: request.ref.externalId,
          operation: "status",
          reason: "unsupported",
        });
      }
      return yield* adapter.status(request);
    },
  );

  const destroy: SandboxProvider["Service"]["destroy"] = Effect.fn("SandboxProvider.destroy")(
    function* (request) {
      yield* Effect.annotateCurrentSpan({
        "sandbox.environment_id": request.environmentId,
        "sandbox.provider_kind": request.ref.providerKind,
        "sandbox.provider_instance_id": request.ref.providerInstanceId,
        "sandbox.external_id": request.ref.externalId,
      });
      const adapter = byKind.get(request.ref.providerKind);
      if (adapter === undefined) {
        return yield* new SandboxProvisionError({
          environmentId: request.environmentId,
          providerKind: request.ref.providerKind,
          externalId: request.ref.externalId,
          operation: "destroy",
          reason: "unsupported",
        });
      }
      return yield* adapter.destroy(request);
    },
  );

  return SandboxProvider.of({ capabilities, create, wake, pause, status, destroy });
}

export const layerDispatcher = (adapters: ReadonlyArray<SandboxProviderAdapter>) =>
  Layer.succeed(SandboxProvider, makeDispatcher(adapters));

export const layerDispatcherEffect = <E, R>(
  adapters: ReadonlyArray<Effect.Effect<SandboxProviderAdapter, E, R>>,
) =>
  Layer.effect(
    SandboxProvider,
    Effect.forEach(adapters, (adapter) => adapter, { concurrency: "unbounded" }).pipe(
      Effect.map(makeDispatcher),
    ),
  );
