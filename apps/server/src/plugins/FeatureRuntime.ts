import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
  PluginOperationError,
  PluginOperationInput,
  PluginOperationJson,
  type AuthEnvironmentScope,
  type PluginOperationResult,
  type ServerFeaturePlugin,
} from "@t3tools/contracts";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import {
  FEATURE_PLUGIN_API_VERSION,
  decodeFeaturePluginSelection,
  validateFeatureReleaseCompatibility,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import {
  FeatureInvocation,
  validateFeatureOperationHandlers,
  validateServerFeaturePluginIdentity,
  type FeatureOperationHandler,
} from "@t3tools/plugin-api/feature-server";
import { FeatureState, type FeatureStateSnapshot } from "@t3tools/plugin-api/feature-state";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import effectPackageJson from "effect/package.json" with { type: "json" };

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderDriverCatalog from "../provider/ProviderDriverCatalog.ts";
import { loadNodePluginArtifact, validateNodePluginArtifact } from "./nodeArtifact.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";

export const FEATURE_PLUGIN_STARTUP_TIMEOUT_MS = 10_000;

export interface FeaturePrincipal {
  readonly sessionId: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

export class FeaturePluginSelectionError extends Schema.TaggedError<FeaturePluginSelectionError>()(
  "FeaturePluginSelectionError",
  { cause: Schema.Defect() },
) {}

class FeatureActivationError extends Schema.TaggedError<FeatureActivationError>()(
  "FeatureActivationError",
  { cause: Schema.Defect() },
) {}

class FeatureHandlerError extends Schema.TaggedError<FeatureHandlerError>()("FeatureHandlerError", {
  cause: Schema.Defect(),
}) {}

export class FeatureRuntime extends Context.Service<
  FeatureRuntime,
  {
    readonly catalog: ReadonlyArray<ServerFeaturePlugin>;
    readonly invoke: (
      input: PluginOperationInput,
      principal: FeaturePrincipal,
    ) => Effect.Effect<PluginOperationResult, PluginOperationError>;
  }
>()("t3/plugins/FeatureRuntime") {}

export type FeatureRemoteLoader = (release: FeaturePluginRelease) => Promise<unknown>;

const loadRemote: FeatureRemoteLoader = async (release) => {
  const { featureNodeShares } = await import("./featureShares.ts");
  return loadNodePluginArtifact(
    { pluginId: release.pluginId, releaseId: release.releaseId, artifact: release.artifacts.node },
    featureNodeShares,
  );
};

const decodeJson = Schema.decodeUnknownEffect(PluginOperationJson);
const decodeRequest = Schema.decodeUnknownEffect(PluginOperationInput);
const isRequestId = Schema.is(PluginOperationInput.fields.requestId);
const decodeSelectionJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isPluginOperationError = Schema.is(PluginOperationError);

function compileOperation(handler: FeatureOperationHandler) {
  return {
    version: handler.definition.version,
    requiresCheckout: handler.definition.requiresCheckout,
    handle: handler.handle,
    decode: Schema.decodeUnknownEffect(handler.definition.input),
    encode: Schema.encodeEffect(handler.definition.output),
    encodeError: Schema.encodeEffect(handler.definition.error),
  };
}

interface Activation {
  readonly releaseId: string;
  readonly generation: string;
  readonly scope: Scope.Closeable;
  readonly operations: ReadonlyMap<string, ReturnType<typeof compileOperation>>;
}

const make = Effect.fn("FeatureRuntime.make")(function* (
  input: unknown,
  remoteLoader: FeatureRemoteLoader,
  providerPlugins: ReadonlyArray<FeaturePluginIdentity>,
) {
  const selected = yield* Effect.try({
    try: () => decodeFeaturePluginSelection(input),
    catch: (cause) => new FeaturePluginSelectionError({ cause }),
  });
  const stateStore = yield* FeatureStateStore.FeatureStateStore;
  yield* stateStore.reserve(selected);
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const parentScope = yield* Effect.scope;
  const environmentId = yield* identity.getEnvironmentId;
  const activations = new Map<string, Activation>();
  const catalog: ServerFeaturePlugin[] = [];
  const providerIdentities = providerPlugins.map(({ pluginId, releaseId, hostApiVersion }) =>
    Object.freeze({ pluginId, releaseId, hostApiVersion }),
  );
  let closed = false;
  const activationScope = yield* Scope.fork(parentScope, "sequential");
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
    }),
  );

  for (const { enabled, release } of selected.plugins) {
    const advertised = {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      operations: Object.freeze(
        release.operations.map((operation) => Object.freeze({ ...operation })),
      ),
    };
    const providerConflict = providerIdentities.some(
      (provider) =>
        provider.pluginId === release.pluginId &&
        (provider.releaseId !== release.releaseId ||
          provider.hostApiVersion !== release.hostApiVersion),
    );
    if (!enabled || providerConflict) {
      catalog.push(Object.freeze({ ...advertised, available: false }));
      if (enabled && providerConflict) {
        yield* Effect.logWarning("Feature release conflicts with its provider selection", {
          pluginId: release.pluginId,
        });
      }
      continue;
    }
    const scope = yield* Scope.fork(activationScope, "sequential");
    const candidate = Effect.gen(function* () {
      yield* Effect.try({
        try: () => {
          validateFeatureReleaseCompatibility(release, {
            hostApiVersion: FEATURE_PLUGIN_API_VERSION,
            effectVersion: effectPackageJson.version,
          });
          validateNodePluginArtifact(release.artifacts.node);
        },
        catch: (cause) => new FeatureActivationError({ cause }),
      });
      if (release.state !== undefined) {
        const retained = yield* stateStore.inspect(release.state.namespace);
        if (retained !== null && release.state.schemaVersion < retained.minimumReaderVersion) {
          return yield* new FeatureActivationError({
            cause: "The selected release cannot read the stored feature state.",
          });
        }
      }
      const module = yield* Effect.tryPromise({
        try: () => remoteLoader(release),
        catch: (cause) => new FeatureActivationError({ cause }),
      });
      const plugin = yield* Effect.try({
        try: () => validateServerFeaturePluginIdentity(module, release),
        catch: (cause) => new FeatureActivationError({ cause }),
      });
      if (closed) return yield* new FeatureActivationError({ cause: "Feature host closed." });
      const state =
        plugin.state === undefined
          ? {
              get snapshot(): FeatureStateSnapshot {
                throw new Error("A stateless feature has no state capability.");
              },
            }
          : { snapshot: yield* stateStore.prepare(release, plugin.state) };
      if (closed) return yield* new FeatureActivationError({ cause: "Feature host closed." });
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- A remote failure is unknown until the host wraps it at this boundary.
      const handlers = yield* plugin.activate.pipe(
        Effect.provideService(FeatureState, state),
        Scope.provide(scope),
        Effect.mapError((cause) => new FeatureActivationError({ cause })),
      );
      const operations = yield* Effect.try({
        try: () =>
          new Map(
            validateFeatureOperationHandlers(handlers, release).map((handler) => [
              handler.definition.localId,
              compileOperation(handler),
            ]),
          ),
        catch: (cause) => new FeatureActivationError({ cause }),
      });
      const generation = yield* random.uuidV4();
      return { releaseId: release.releaseId, generation, scope, operations };
    }).pipe(Effect.timeout(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS));
    const result = yield* Effect.exit(candidate);
    if (closed) {
      yield* Scope.close(scope, result);
      catalog.push(Object.freeze({ ...advertised, available: false }));
      continue;
    }
    if (Exit.isSuccess(result)) {
      activations.set(release.pluginId, result.value);
      catalog.push(
        Object.freeze({ ...advertised, available: true, generation: result.value.generation }),
      );
    } else {
      // Finalizers run uninterruptibly, so a wedged plugin cleanup is detached rather than awaited.
      const cleanup = yield* Scope.close(scope, result).pipe(
        Effect.exit,
        Effect.forkDetach({ startImmediately: true }),
      );
      const cleanupExit = yield* Fiber.join(cleanup).pipe(
        Effect.timeoutOption(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS),
      );
      if (Option.isNone(cleanupExit)) {
        yield* Effect.logWarning("Feature activation cleanup timed out", {
          pluginId: release.pluginId,
        });
      } else if (Exit.isFailure(cleanupExit.value)) {
        yield* Effect.logWarning("Feature activation cleanup failed", {
          pluginId: release.pluginId,
        });
      }
      if (Cause.hasInterrupts(result.cause)) return yield* Effect.failCause(result.cause);
      catalog.push(Object.freeze({ ...advertised, available: false }));
      yield* Effect.logWarning("Feature plugin is unavailable", { pluginId: release.pluginId });
    }
  }

  const invoke = Effect.fn("FeatureRuntime.invoke")(function* (
    input: PluginOperationInput,
    principal: FeaturePrincipal,
  ) {
    const requestId = isRequestId(input.requestId) ? input.requestId : "invalid-request";
    const failure = (code: PluginOperationError["code"], retryable = false) =>
      new PluginOperationError({ requestId, code, retryable });
    if (!principal.scopes.includes(AuthOrchestrationReadScope)) return yield* failure("forbidden");
    const request = yield* decodeRequest(input).pipe(
      Effect.mapError(() => failure("invalid-input")),
    );
    if (closed) return yield* failure("unavailable");
    const activation = activations.get(request.pluginId);
    if (!activation) return yield* failure("unavailable");
    if (
      activation.releaseId !== request.releaseId ||
      activation.generation !== request.generation
    ) {
      return yield* failure("incompatible");
    }
    const operation = activation.operations.get(request.operationId);
    if (!operation || operation.version !== request.operationVersion)
      return yield* failure("incompatible");

    const resolveScope = Effect.gen(function* () {
      if (request.scope.environmentId !== environmentId) return yield* failure("invalid-scope");
      const project = yield* projects
        .get(request.scope.projectId)
        .pipe(Effect.mapError(() => failure("internal")));
      if (Option.isNone(project)) return yield* failure("invalid-scope");
      const thread = yield* threads
        .findThread(request.scope.threadId)
        .pipe(Effect.mapError(() => failure("internal")));
      if (
        thread === null ||
        thread.deletedAt !== null ||
        thread.projectId !== project.value.projectId ||
        (operation.requiresCheckout &&
          (thread.archivedAt !== null || project.value.archivedAt !== null))
      ) {
        return yield* failure("invalid-scope");
      }
      return { project: project.value, thread };
    });
    const execute = Effect.gen(function* () {
      if (operation.requiresCheckout && !principal.scopes.includes(AuthFilesystemReadScope))
        return yield* failure("forbidden");
      const { project, thread } = yield* resolveScope;
      const verifyCheckout = Effect.gen(function* () {
        if (!operation.requiresCheckout) return;
        const latest = yield* resolveScope;
        if (
          latest.project.createdAt !== project.createdAt ||
          latest.project.workspaceRoot !== project.workspaceRoot ||
          latest.thread.createdAt.epochMilliseconds !== thread.createdAt.epochMilliseconds ||
          latest.thread.worktreePath !== thread.worktreePath
        )
          return yield* failure("invalid-scope");
      });
      const decoded = yield* operation
        .decode(request.input)
        .pipe(Effect.mapError(() => failure("invalid-input")));
      const scope = Object.freeze({
        environmentId,
        projectId: project.projectId,
        threadId: thread.id,
      });
      const readThreadContext = Effect.succeed(
        Object.freeze({
          ...scope,
          projectTitle: project.title.slice(0, 2048),
          threadTitle: thread.title.slice(0, 2048),
        }),
      );
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The admitted remote's error is validated with its declared codec below.
      const value = yield* Effect.suspend(() => operation.handle(decoded)).pipe(
        Effect.mapError((cause) => new FeatureHandlerError({ cause })),
        Effect.provideService(FeatureInvocation, {
          scope,
          principal: Object.freeze({ sessionId: principal.sessionId }),
          readThreadContext,
          ...(operation.requiresCheckout
            ? {
                checkout: Object.freeze({
                  workspaceRoot: project.workspaceRoot,
                  worktreePath: thread.worktreePath,
                }),
              }
            : {}),
        }),
        Effect.catchTags({
          FeatureHandlerError: (error) =>
            operation.encodeError(error.cause).pipe(
              Effect.flatMap(decodeJson),
              Effect.mapError(() => failure("internal")),
              Effect.tap(() => verifyCheckout),
              Effect.flatMap((pluginError) =>
                Effect.fail(
                  new PluginOperationError({
                    requestId: request.requestId,
                    code: "plugin-error",
                    retryable: false,
                    pluginError,
                  }),
                ),
              ),
            ),
        }),
      );
      const encoded = yield* operation.encode(value).pipe(
        Effect.flatMap(decodeJson),
        Effect.mapError(() => failure("internal")),
      );
      yield* verifyCheckout;
      return { requestId: request.requestId, value: encoded };
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: request.deadlineMs ?? PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
        orElse: () => Effect.fail(failure("deadline", true)),
      }),
      Effect.catchCause((cause) => {
        if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
        const error = Cause.findErrorOption(cause);
        return Option.isSome(error) && isPluginOperationError(error.value)
          ? Effect.fail(error.value)
          : Effect.fail(failure("internal"));
      }),
    );
    return yield* Effect.acquireUseRelease(
      Effect.forkIn(execute, activation.scope),
      Fiber.join,
      Fiber.interrupt,
    );
  });
  return FeatureRuntime.of({ catalog: Object.freeze(catalog), invoke });
});

export const layerFromSelection = (
  selection: unknown,
  remoteLoader: FeatureRemoteLoader = loadRemote,
  providerPlugins: ReadonlyArray<FeaturePluginIdentity> = [],
) => Layer.effect(FeatureRuntime, make(selection, remoteLoader, providerPlugins));

export const layerEmpty = Layer.succeed(FeatureRuntime, {
  catalog: [],
  invoke: Effect.fn("FeatureRuntime.invoke")(({ requestId }: PluginOperationInput) =>
    Effect.fail(new PluginOperationError({ requestId, code: "unavailable", retryable: false })),
  ),
});

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* HostProcess.Environment;
    const configured = environment.T3CODE_FEATURE_PLUGINS?.trim();
    if (!configured) return layerEmpty;
    const providerCatalog = yield* ProviderDriverCatalog.ProviderDriverCatalog;
    const selection = yield* decodeSelectionJson(configured).pipe(
      Effect.mapError((cause) => new FeaturePluginSelectionError({ cause })),
    );
    return layerFromSelection(selection, loadRemote, providerCatalog.providerPlugins ?? []).pipe(
      Layer.provide(FeatureStateStore.layer),
    );
  }),
);
