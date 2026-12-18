import type { FeatureStateImplementation } from "@t3tools/plugin-api/feature-state";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  addThreadLabel,
  initializeThreadContextState,
  threadContextStateDeclaration,
  threadContextStateV1Declaration,
} from "./stateMetadata.ts";

const StateV1 = Schema.Struct({ projectLabel: Schema.String });
const StateV2 = Schema.Struct({ projectLabel: Schema.String, threadLabel: Schema.String });
const decodeStateV1 = Schema.decodeUnknownEffect(StateV1);
const decodeFields = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown));

const initialize = {
  ...initializeThreadContextState,
  migrate: () => Effect.succeed({ projectLabel: "Project" }),
};

export const threadContextStateV1 = {
  declaration: threadContextStateV1Declaration,
  schema: StateV1,
  migrations: [initialize],
} satisfies FeatureStateImplementation;

export const threadContextState = {
  declaration: threadContextStateDeclaration,
  schema: StateV2,
  migrations: [
    initialize,
    {
      ...addThreadLabel,
      migrate: Effect.fn("ThreadContextState.addThreadLabel")(function* (value) {
        const fields = yield* decodeFields(value);
        yield* decodeStateV1(fields);
        return { ...fields, threadLabel: "Thread" };
      }),
    },
  ],
} satisfies FeatureStateImplementation;
