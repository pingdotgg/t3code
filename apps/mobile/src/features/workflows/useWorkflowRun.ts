import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  workflowRunNeedsHistory,
  workflowRunsWithDetail,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

export function useWorkflowRun(environmentId: EnvironmentId, runId: string) {
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const detail = useEnvironmentQuery(
    serverEnvironment.workflowRun({ environmentId, input: { runId } }),
  );
  const snapshot = live.data;
  const history = useEnvironmentQuery(
    snapshot !== null && workflowRunNeedsHistory(snapshot.runs, runId)
      ? serverEnvironment.workflowRun({ environmentId, input: { runId, includeRelatedRuns: true } })
      : null,
  );
  const node =
    snapshot === null
      ? undefined
      : allWorkflowRunNodes(
          groupWorkflowRuns(
            snapshot.workflows,
            workflowRunsWithDetail(snapshot.runs, history.data ?? detail.data),
            snapshot.questions,
          ),
        ).find((candidate) => candidate.run.runId === runId);
  return { live, detail, node };
}
