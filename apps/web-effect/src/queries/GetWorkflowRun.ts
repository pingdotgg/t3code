import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WorkflowRunDetail } from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { WorkflowsApi, WorkflowsRequestError } from "../services/WorkflowsApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * One workflow run in full: its steps, output and open questions. `revision` names the version
 * of the run to read, such as the `updatedAt` that `LiveWorkflowRuns` pushes, so an updated run
 * is a new entry and an unchanged one is read once.
 */
export class GetWorkflowRun extends Query.Service<GetWorkflowRun>()("workflows/GetWorkflowRun", {
  args: { environmentId: EnvironmentId, runId: Schema.String, revision: Schema.String },
  success: WorkflowRunDetail,
  error: WorkflowsRequestError,
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<WorkflowsApi>();
      return ({ environmentId, runId }) =>
        route.effect(
          environmentId,
          Effect.flatMap(WorkflowsApi, (api) => api.getRun(runId)),
        );
    }),
  );
}
