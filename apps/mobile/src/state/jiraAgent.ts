import { useAtomValue } from "@effect/atom-react";
import {
  createJiraAgentEnvironmentAtoms,
  type JiraAgentSessionIndex,
} from "@t3tools/client-runtime/jira-agent";
import { createPublicAccessAtoms } from "@t3tools/client-runtime/state/public-access";
import type {
  EnvironmentId,
  JiraAgentSessionLink,
  PipelineRunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";
import { useEnvironmentQuery } from "./query";

export const jiraAgentEnvironment = createJiraAgentEnvironmentAtoms(connectionAtomRuntime);

const { publicAccessAtom } = createPublicAccessAtoms({
  presentationAtom: environmentPresentations.presentationAtom,
});

/** The host's public URL and tunnel state, which the Jira agent's public URL notice words. */
export function useJiraAgentPublicAccess(environmentId: EnvironmentId) {
  return useAtomValue(publicAccessAtom(environmentId));
}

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

/** A thread's own session, else its pipeline run's (a run's parent thread is its coordinator chat). */
export function useJiraAgentLink(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  runId: PipelineRunId | null,
): JiraAgentSessionLink | null {
  const thread = useAtomValue(
    sessionLinkAtom(JSON.stringify({ environmentId, kind: "thread", id: threadId })),
  );
  const run = useAtomValue(
    sessionLinkAtom(JSON.stringify({ environmentId, kind: "run", id: runId })),
  );
  return thread ?? run;
}
