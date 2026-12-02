import * as Effect from "effect/Effect";

import { WorkflowDefinitions } from "../workflows/WorkflowRuntime.ts";
import * as KinEnabled from "./KinEnabled.ts";

const refuse = Effect.fn("KinWorkflowDefinitions.refuse")(() =>
  Effect.succeed({
    changed: false,
    problems: [{ message: "Workflow definitions are disabled on Avalon Flow hosts." }],
  }),
);

export const guardWorkflowDefinitions = Effect.fn("KinWorkflowDefinitions.guard")(function* () {
  const definitions = yield* WorkflowDefinitions;
  const { enabled } = yield* KinEnabled.KinEnabled;
  return enabled ? { ...definitions, save: refuse, remove: refuse } : definitions;
}, Effect.provide(KinEnabled.layer));
