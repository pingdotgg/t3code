import {
  PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
  PLUGIN_OPERATION_MAX_DEADLINE_MS,
  PluginOperationError,
  PluginOperationInput,
  PluginOperationJson,
  PluginOperationScope,
  WS_METHODS,
  type PluginOperationDeclaration,
  type ServerConfig,
} from "@t3tools/contracts";
import type { FeatureOperation, FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import type {
  FeatureAvailability,
  FeatureResult,
  FeatureScope,
} from "@t3tools/plugin-api/feature-client";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { currentSession, requestInSession } from "./client.ts";
import type { RpcSession } from "./session.ts";

class FeatureClientFailure extends Schema.TaggedError<FeatureClientFailure>()(
  "FeatureClientFailure",
  {
    code: PluginOperationError.fields.code,
    retryable: Schema.Boolean,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

const isOperationScope = Schema.is(PluginOperationScope);
const decodeScope = Schema.decodeEffect(PluginOperationScope);
const decodeWireInput = Schema.decodeUnknownEffect(PluginOperationInput);
const decodeJson = Schema.decodeUnknownEffect(PluginOperationJson);

type FeatureConfig = Pick<ServerConfig, "environment" | "featurePlugins">;
type FeatureResolution =
  | { readonly available: true; readonly generation: string }
  | Extract<FeatureAvailability, { readonly available: false }>;

export function resolveFeatureOperation(
  config: FeatureConfig | null,
  identity: FeaturePluginIdentity,
  operation: PluginOperationDeclaration,
  scope: FeatureScope,
): FeatureResolution {
  if (!isOperationScope(scope)) return { available: false, code: "invalid-scope" };
  if (config === null) return { available: false, code: "unavailable" };
  if (config.environment.environmentId !== scope.environmentId) {
    return { available: false, code: "invalid-scope" };
  }
  const candidates =
    config.featurePlugins?.filter((plugin) => plugin.pluginId === identity.pluginId) ?? [];
  if (candidates.length === 0) return { available: false, code: "unavailable" };
  if (candidates.length !== 1) return { available: false, code: "incompatible" };
  const plugin = candidates[0]!;
  if (!plugin.available || !plugin.generation) return { available: false, code: "unavailable" };
  if (
    plugin.releaseId !== identity.releaseId ||
    plugin.hostApiVersion !== identity.hostApiVersion
  ) {
    return { available: false, code: "incompatible" };
  }
  const operations = plugin.operations.filter((entry) => entry.localId === operation.localId);
  if (
    operations.length !== 1 ||
    operations[0]!.version !== operation.version ||
    operations[0]!.scope !== operation.scope ||
    operations[0]!.access !== operation.access
  )
    return { available: false, code: "incompatible" };
  return { available: true, generation: plugin.generation };
}

interface FeatureOperationRequestOptions {
  readonly scope: FeatureScope;
  readonly requestId: string;
  readonly deadlineMs?: number;
  readonly expectedSession?: RpcSession;
  readonly expectedGeneration?: string;
}

export const invokeFeatureOperation = Effect.fn("FeatureClient.invoke")(function* <
  Input,
  Output,
  Error,
>(
  identity: FeaturePluginIdentity,
  operation: FeatureOperation<Input, Output, Error>,
  input: Input,
  options: FeatureOperationRequestOptions,
): Effect.fn.Return<
  FeatureResult<Output, Error>,
  never,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  const deadlineMs = options.deadlineMs ?? PLUGIN_OPERATION_DEFAULT_DEADLINE_MS;
  if (
    !Number.isInteger(deadlineMs) ||
    deadlineMs <= 0 ||
    deadlineMs > PLUGIN_OPERATION_MAX_DEADLINE_MS
  ) {
    return { ok: false, code: "invalid-input", retryable: false };
  }
  const encodeInput = Schema.encodeEffect(operation.input);
  const decodeOutput = Schema.decodeEffect(operation.output);
  const decodeError = Schema.decodeEffect(operation.error);
  const execute = Effect.gen(function* () {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const scope = yield* decodeScope(options.scope).pipe(
      Effect.mapError(
        (cause) => new FeatureClientFailure({ code: "invalid-scope", retryable: false, cause }),
      ),
    );
    if (supervisor.target.environmentId !== scope.environmentId) {
      return yield* new FeatureClientFailure({ code: "invalid-scope", retryable: false });
    }
    const session = yield* currentSession();
    if (options.expectedSession !== undefined && options.expectedSession !== session) {
      return yield* new FeatureClientFailure({ code: "unavailable", retryable: true });
    }
    const currentGeneration = Effect.gen(function* () {
      // The shared session replays its current projection, including any replacement catalog.
      const snapshot = yield* Stream.runHead(session.subscribeServerConfig());
      if (Option.isNone(snapshot) || snapshot.value.type !== "snapshot") {
        return yield* new FeatureClientFailure({ code: "unavailable", retryable: true });
      }
      const selected = resolveFeatureOperation(snapshot.value.config, identity, operation, scope);
      if (!selected.available) {
        return yield* new FeatureClientFailure({
          code: selected.code,
          retryable: selected.code === "unavailable",
        });
      }
      if (
        options.expectedGeneration !== undefined &&
        options.expectedGeneration !== selected.generation
      ) {
        return yield* new FeatureClientFailure({ code: "incompatible", retryable: false });
      }
      return selected.generation;
    });
    const request = Effect.gen(function* () {
      const generation = yield* currentGeneration;
      const verifySelection = Effect.gen(function* () {
        if ((yield* currentGeneration) !== generation) {
          return yield* new FeatureClientFailure({ code: "incompatible", retryable: false });
        }
        const current = yield* SubscriptionRef.get(supervisor.session);
        if (Option.isNone(current) || current.value !== session) {
          return yield* new FeatureClientFailure({ code: "unavailable", retryable: true });
        }
      });
      const encoded = yield* encodeInput(input).pipe(
        Effect.mapError(
          (cause) => new FeatureClientFailure({ code: "invalid-input", retryable: false, cause }),
        ),
      );
      const payload = yield* decodeWireInput({
        ...identity,
        generation,
        operationId: operation.localId,
        operationVersion: operation.version,
        requestId: options.requestId,
        scope,
        input: encoded,
        deadlineMs,
      }).pipe(
        Effect.mapError(
          (cause) => new FeatureClientFailure({ code: "invalid-input", retryable: false, cause }),
        ),
      );
      yield* verifySelection;
      const result = yield* Effect.gen(function* () {
        const response = yield* requestInSession(session, WS_METHODS.pluginsInvoke, payload);
        if (response.requestId !== options.requestId) {
          return yield* new FeatureClientFailure({ code: "internal", retryable: false });
        }
        const bounded = yield* decodeJson(response.value).pipe(
          Effect.mapError(
            (cause) => new FeatureClientFailure({ code: "internal", retryable: false, cause }),
          ),
        );
        const value = yield* decodeOutput(bounded).pipe(
          Effect.mapError(
            (cause) => new FeatureClientFailure({ code: "internal", retryable: false, cause }),
          ),
        );
        return { ok: true as const, value };
      }).pipe(
        Effect.catchTags({
          PluginOperationError: (error): Effect.Effect<FeatureResult<never, Error>> => {
            if (error.requestId !== options.requestId) {
              return Effect.succeed({
                ok: false as const,
                code: "internal" as const,
                retryable: false,
              });
            }
            if (error.code !== "plugin-error") {
              return Effect.succeed({
                ok: false as const,
                code: error.code,
                retryable: error.retryable,
              });
            }
            return decodeJson(error.pluginError).pipe(
              Effect.flatMap(decodeError),
              Effect.map((pluginError) => ({
                ok: false as const,
                code: "plugin-error" as const,
                retryable: error.retryable,
                pluginError,
              })),
              Effect.orElseSucceed(() => ({
                ok: false as const,
                code: "internal" as const,
                retryable: false,
              })),
            );
          },
        }),
      );
      yield* verifySelection;
      return result;
    });
    // Replacement cancels the old request; it never replays against another connection.
    const replaced = SubscriptionRef.changes(supervisor.session).pipe(
      Stream.filter((current) => Option.isNone(current) || current.value !== session),
      Stream.runHead,
      Effect.andThen(
        Effect.fail(new FeatureClientFailure({ code: "unavailable", retryable: true })),
      ),
    );
    // The socket can close before the supervisor publishes its replacement.
    return yield* Effect.raceAllFirst([session.closed, request, replaced]);
  });
  return yield* execute.pipe(
    Effect.timeoutOrElse({
      duration: deadlineMs,
      orElse: () => Effect.fail(new FeatureClientFailure({ code: "deadline", retryable: true })),
    }),
    Effect.catchTags({
      FeatureClientFailure: (error) =>
        Effect.succeed({ ok: false as const, code: error.code, retryable: error.retryable }),
      EnvironmentRpcUnavailableError: () =>
        Effect.succeed({ ok: false as const, code: "unavailable" as const, retryable: true }),
      EnvironmentAuthorizationError: () =>
        Effect.succeed({ ok: false as const, code: "forbidden" as const, retryable: false }),
    }),
    Effect.catchCause((cause) =>
      Effect.succeed({
        ok: false as const,
        code: Cause.hasInterrupts(cause)
          ? ("cancelled" as const)
          : Cause.hasDies(cause)
            ? ("internal" as const)
            : ("unavailable" as const),
        retryable: !Cause.hasInterrupts(cause) && !Cause.hasDies(cause),
      }),
    ),
  );
});
