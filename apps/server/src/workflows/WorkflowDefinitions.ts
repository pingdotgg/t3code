import type {
  WorkflowDefinitionChangeResult,
  WorkflowDefinitionFiles,
  WorkflowDefinitionProblem,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Workflows from "./Workflows.ts";

export class WorkflowDefinitionsLoadError extends Schema.TaggedError<WorkflowDefinitionsLoadError>()(
  "WorkflowDefinitionsLoadError",
  { module: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not load workflow definitions from ${this.module}.`;
  }
}

export class WorkflowDefinitions extends Context.Service<
  WorkflowDefinitions,
  {
    readonly read: Effect.Effect<WorkflowDefinitionFiles>;
    readonly save: (name: string, source: string) => Effect.Effect<WorkflowDefinitionChangeResult>;
    readonly remove: (name: string) => Effect.Effect<WorkflowDefinitionChangeResult>;
  }
>()(
  // @effect-diagnostics-next-line deterministicKeys:off -- keep the public tag stable across the lazy split.
  "t3/workflows/WorkflowRuntime/WorkflowDefinitions",
) {}

export const off = (directory: string, single: boolean) =>
  WorkflowDefinitions.of({
    read: Effect.succeed({
      directory,
      single,
      files: [],
      problems: [{ message: Workflows.OFF } satisfies WorkflowDefinitionProblem],
      revision: 0,
      problem: null,
    }),
    save: Effect.fn("WorkflowDefinitions.save")(function* () {
      return yield* Effect.succeed({ changed: false, problems: [{ message: Workflows.OFF }] });
    }),
    remove: Effect.fn("WorkflowDefinitions.remove")(function* () {
      return yield* Effect.succeed({ changed: false, problems: [{ message: Workflows.OFF }] });
    }),
  });
