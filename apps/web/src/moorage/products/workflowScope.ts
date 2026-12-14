import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  workflowReferenceIssue,
  workflowReferencePullRequest,
  workflowReferenceThreadId,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId, WorkflowRun, WorkflowRunsSnapshot } from "@t3tools/contracts";

import { useThreadShells } from "~/state/entities";
import { isInRepository } from "./repository";
import { inScope, issueInScope, useProjectScope } from "./scope";

/**
 * The runs and questions that belong to the Project. A run names no project: it belongs where the
 * pull request, issue or thread it is about does, or the run that started it. One about nothing
 * shows under All only, unless a thread of the Project waits on its question.
 */
export function useRunsInScope(
  environmentId: EnvironmentId,
  snapshot: WorkflowRunsSnapshot | null,
): WorkflowRunsSnapshot | null {
  const scope = useProjectScope();
  const shells = useThreadShells();
  if (scope === null || snapshot === null) return snapshot;

  const ofThread = (threadId: string, owner: string) =>
    shells.some(
      (shell) =>
        shell.id === threadId &&
        shell.environmentId === owner &&
        inScope(scope, { environmentId: owner, projectId: shell.projectId }),
    );
  const isAbout = (run: WorkflowRun) => {
    const subject = run.subject;
    if (subject === undefined)
      return snapshot.questions.some(
        ({ runId, thread }) =>
          runId === run.runId &&
          thread !== null &&
          ofThread(thread.threadId, thread.environmentId ?? environmentId),
      );
    const threadId = workflowReferenceThreadId(subject);
    if (threadId !== null) return ofThread(threadId, environmentId);
    const pullRequest = workflowReferencePullRequest(subject);
    if (pullRequest !== null) return isInRepository(scope.key, pullRequest);
    const issue = workflowReferenceIssue(subject);
    if (issue !== null) return issueInScope(scope, { ...issue, environmentId });
    if (subject.url === null) return false;
    const pull = sourceControlClients.parseChangeRequestUrl(subject.url)?.link;
    if (pull) return isInRepository(scope.key, pull);
    const linked = sourceControlClients.parseIssueUrl(subject.url)?.link;
    return (
      linked !== undefined && isInRepository(scope.key, { ...linked, repository: linked.scope })
    );
  };
  const byId = new Map(snapshot.runs.map((run) => [run.runId, run]));
  const belongs = (run: WorkflowRun | undefined): boolean =>
    run !== undefined &&
    (isAbout(run) || (run.parentRunId !== null && belongs(byId.get(run.parentRunId))));
  const runs = snapshot.runs.filter(belongs);
  const kept = new Set(runs.map((run) => run.runId));
  return {
    ...snapshot,
    runs,
    questions: snapshot.questions.filter((question) => kept.has(question.runId)),
  };
}
