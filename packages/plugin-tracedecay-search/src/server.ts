import {
  FeatureInvocation,
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";

import { identity, search } from "./operation.ts";
import { createSearchWorker, stageWorker } from "./worker.ts";

export const featurePlugin = {
  ...identity,
  target: "node",
  activate: Effect.gen(function* () {
    const query = createSearchWorker(yield* stageWorker());
    return [
      implementFeatureOperation(
        search,
        Effect.fn("TraceDecay.readSymbols")(function* (text) {
          const { scope, checkout } = yield* FeatureInvocation;
          if (!checkout) return yield* Effect.fail("unavailable" as const);
          return yield* query(scope.projectId, checkout, text);
        }),
      ),
    ];
  }),
} satisfies ServerFeaturePlugin;
