import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { WorkflowsApi, WorkflowsRequestError } from "../services/WorkflowsApi.ts";
import { environmentRouter } from "./environment.ts";

/** One environment's workflow runs, as its server pushes them. `GetWorkflowRun` reads one in full. */
export class LiveWorkflowRuns extends Query.StreamService<LiveWorkflowRuns>()(
  "workflows/LiveWorkflowRuns",
  {
    args: { environmentId: EnvironmentId },
    success: WorkflowRunsSnapshot,
    error: WorkflowsRequestError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<WorkflowsApi>();
      return ({ environmentId }) =>
        route.stream(environmentId, Stream.unwrap(Effect.map(WorkflowsApi, (api) => api.runs)));
    }),
  );
}
