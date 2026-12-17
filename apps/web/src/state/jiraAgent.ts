import { useAtomValue } from "@effect/atom-react";
import {
  createJiraAgentEnvironmentAtoms,
  type JiraAgentSessionIndex,
} from "@t3tools/client-runtime/jira-agent";
import type {
  EnvironmentId,
  JiraAgentSessionLink,
  PipelineRunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";

export const jiraAgentEnvironment = createJiraAgentEnvironmentAtoms(connectionAtomRuntime);

export function useJiraAgentStatus(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId === null ? null : jiraAgentEnvironment.status({ environmentId, input: {} }),
  );
}

const sessionLinkAtom = Atom.family((key: string) => {
  const { environmentId, kind, id } = JSON.parse(key) as {
    environmentId: EnvironmentId;
    kind: "thread" | "run";
    id: string;
  };
  const sessions = jiraAgentEnvironment.sessions({ environmentId, input: {} });
  return Atom.make((get): JiraAgentSessionLink | null => {
    const index: JiraAgentSessionIndex | null = AsyncResult.getOrElse(get(sessions), () => null);
    if (index === null) return null;
    return (
      (kind === "thread"
        ? index.byThreadId.get(id as ThreadId)
        : index.byPipelineRunId.get(id as PipelineRunId)) ?? null
    );
  }).pipe(Atom.withEquality<JiraAgentSessionLink | null>(Equal.equals));
});

/** The Jira session behind a thread, from the one sessions stream per environment. */
export function useJiraAgentThreadLink(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): JiraAgentSessionLink | null {
  return useAtomValue(
    sessionLinkAtom(JSON.stringify({ environmentId, kind: "thread", id: threadId })),
  );
}

/** The Jira session behind a pipeline run. */
export function useJiraAgentRunLink(
  environmentId: EnvironmentId,
  runId: PipelineRunId,
): JiraAgentSessionLink | null {
  return useAtomValue(sessionLinkAtom(JSON.stringify({ environmentId, kind: "run", id: runId })));
}
