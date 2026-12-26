import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WorkflowRunsAbout, WorkflowRunsAboutInput } from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import { WorkflowsApi, WorkflowsRequestError } from "../services/WorkflowsApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * The workflow runs about an issue or pull request, or that touched it, read when its view opens,
 * as apps/web's `workflowRunsAbout`: the live list holds only the newest runs of every subject.
 */
export class GetWorkflowRunsAbout extends Query.Service<GetWorkflowRunsAbout>()(
  "workflows/GetWorkflowRunsAbout",
  {
    args: { environmentId: EnvironmentId, item: WorkflowRunsAboutInput },
    success: WorkflowRunsAbout,
    error: WorkflowsRequestError,
    // Read again each time an item's view opens, as apps/web's query is.
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<WorkflowsApi>();
      return ({ environmentId, item }) =>
        route.effect(
          environmentId,
          Effect.flatMap(WorkflowsApi, (api) => api.about(item)),
        );
    }),
  );
}
