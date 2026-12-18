import { PluginOperationDeclaration, type PluginOperationScope } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { FeatureOperation, FeaturePluginIdentity } from "./feature.ts";
import { FeaturePluginRelease } from "./featureRelease.ts";
import {
  validateFeatureStateImplementation,
  type FeatureState,
  type FeatureStateImplementation,
} from "./featureState.ts";

export interface FeatureThreadContext extends PluginOperationScope {
  readonly projectTitle: string;
  readonly threadTitle: string;
}

export interface FeatureCheckout {
  readonly workspaceRoot: string;
  readonly worktreePath: string | null;
}

export class FeatureInvocation extends Context.Service<
  FeatureInvocation,
  {
    readonly scope: PluginOperationScope;
    readonly principal: { readonly sessionId: string };
    readonly readThreadContext: Effect.Effect<FeatureThreadContext>;
    readonly checkout?: FeatureCheckout;
  }
>()("@t3tools/plugin-api/featureServer/FeatureInvocation") {}

export interface FeatureOperationHandler {
  readonly definition: FeatureOperation<unknown, unknown, unknown>;
  readonly handle: (
    input: unknown,
  ) => Effect.Effect<unknown, unknown, FeatureInvocation | Scope.Scope>;
}

export function implementFeatureOperation<Input, Output, Error>(
  definition: FeatureOperation<Input, Output, Error>,
  handle: (input: Input) => Effect.Effect<Output, Error, FeatureInvocation | Scope.Scope>,
): FeatureOperationHandler {
  return Object.freeze({
    definition,
    // The host decodes with this definition before entering the erased handler registry.
    handle: (input: unknown) => handle(input as Input),
  });
}

export interface ServerFeaturePlugin extends FeaturePluginIdentity {
  readonly target: "node";
  readonly state?: FeatureStateImplementation;
  readonly activate: Effect.Effect<
    ReadonlyArray<FeatureOperationHandler>,
    unknown,
    Scope.Scope | FeatureState
  >;
}

const ServerFeatureModule = Schema.Struct({
  featurePlugin: Schema.Struct({
    pluginId: FeaturePluginRelease.fields.pluginId,
    releaseId: FeaturePluginRelease.fields.releaseId,
    hostApiVersion: FeaturePluginRelease.fields.hostApiVersion,
    target: Schema.Literal("node"),
    state: Schema.optionalKey(Schema.Unknown),
    activate: Schema.declare((value): value is ServerFeaturePlugin["activate"] =>
      Effect.isEffect(value),
    ),
  }),
});
const decodeServerModule = Schema.decodeUnknownSync(ServerFeatureModule);

export function validateServerFeaturePluginIdentity(
  module: unknown,
  release: FeaturePluginRelease,
): ServerFeaturePlugin {
  const { featurePlugin } = decodeServerModule(module);
  if (
    featurePlugin.pluginId !== release.pluginId ||
    featurePlugin.releaseId !== release.releaseId ||
    featurePlugin.hostApiVersion !== release.hostApiVersion
  ) {
    throw new Error(`Feature plugin '${release.pluginId}' exported a different release.`);
  }
  if (release.state === undefined) {
    if (featurePlugin.state !== undefined) {
      throw new Error("A stateless release exported an undeclared state implementation.");
    }
    const { state: _, ...stateless } = featurePlugin;
    return stateless;
  }
  return {
    ...featurePlugin,
    state: validateFeatureStateImplementation(featurePlugin.state, release.state),
  };
}

const Codec = Schema.declare((value): value is Schema.Codec<unknown, unknown> =>
  Schema.isSchema(value),
);
const Handler = Schema.Struct({
  definition: Schema.Struct({
    ...PluginOperationDeclaration.fields,
    requiresCheckout: Schema.optionalKey(Schema.Literal(true)),
    input: Codec,
    output: Codec,
    error: Codec,
  }),
  handle: Schema.declare((value): value is FeatureOperationHandler["handle"] =>
    Predicate.isFunction(value),
  ),
});
const decodeHandlers = Schema.decodeUnknownSync(Schema.Array(Handler));

export function validateFeatureOperationHandlers(
  input: unknown,
  release: FeaturePluginRelease,
): ReadonlyArray<FeatureOperationHandler> {
  const handlers = decodeHandlers(input);
  if (handlers.length !== release.operations.length) {
    throw new Error("A feature activation returned a different operation catalog.");
  }
  const seen = new Set<string>();
  for (const { definition } of handlers) {
    const declaration = release.operations.find((entry) => entry.localId === definition.localId);
    if (
      seen.has(definition.localId) ||
      !declaration ||
      declaration.version !== definition.version ||
      declaration.scope !== definition.scope ||
      declaration.access !== definition.access
    ) {
      throw new Error("A feature activation returned an undeclared or duplicate operation.");
    }
    seen.add(definition.localId);
  }
  return handlers;
}
