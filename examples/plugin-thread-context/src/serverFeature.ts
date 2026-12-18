import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import {
  FeatureInvocation,
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import { FeatureState, type FeatureStateImplementation } from "@t3tools/plugin-api/feature-state";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { threadContextOperation } from "./operation.ts";

const Labels = Schema.Struct({
  projectLabel: Schema.String,
  threadLabel: Schema.optionalKey(Schema.String),
});
const decodeLabels = Schema.decodeUnknownEffect(Labels);

export function createThreadContextFeature(
  identity: FeaturePluginIdentity,
  state: FeatureStateImplementation,
) {
  const decodeState = Schema.decodeEffect(state.schema);
  let activations = 0;
  let finalizations = 0;
  const featurePlugin = {
    ...identity,
    target: "node",
    state,
    activate: Effect.gen(function* () {
      const { snapshot } = yield* FeatureState;
      const decoded = yield* decodeState(snapshot.value);
      const labels = yield* decodeLabels(decoded);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          activations += 1;
        }),
        () =>
          Effect.sync(() => {
            finalizations += 1;
          }),
      );
      return [
        implementFeatureOperation(
          threadContextOperation,
          Effect.fn("ThreadContextFeature.read")(function* () {
            const invocation = yield* FeatureInvocation;
            const context = yield* invocation.readThreadContext;
            return { ...context, ...labels };
          }),
        ),
      ];
    }),
  } satisfies ServerFeaturePlugin;

  return {
    featurePlugin,
    runtimeIdentity: {
      FeatureInvocation,
      FeatureState,
      effectGen: Effect.gen,
      contextService: Context.Service,
      activationCounts: () => ({ activations, finalizations }),
    },
  };
}
