import { useAtomValue } from "@effect/atom-react";
import {
  createLinearAgentEnvironmentAtoms,
  type LinearAgentSessionIndex,
} from "@t3tools/client-runtime/linear-agent";
import type {
  EnvironmentId,
  LinearAgentSessionLink,
  PipelineRunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const linearAgentEnvironment = createLinearAgentEnvironmentAtoms(connectionAtomRuntime);

const sessionLinkAtom = Atom.family((key: string) => {
  const { environmentId, kind, id } = JSON.parse(key) as {
    environmentId: EnvironmentId;
    kind: "thread" | "run";
    id: string;
  };
  const sessions = linearAgentEnvironment.sessions({ environmentId, input: {} });
  return Atom.make((get): LinearAgentSessionLink | null => {
    const index: LinearAgentSessionIndex | null = AsyncResult.getOrElse(get(sessions), () => null);
    if (index === null) return null;
    return (
      (kind === "thread"
        ? index.byThreadId.get(id as ThreadId)
        : index.byPipelineRunId.get(id as PipelineRunId)) ?? null
    );
  }).pipe(Atom.withEquality<LinearAgentSessionLink | null>(Equal.equals));
});

/** A thread's own Linear session, else its pipeline run's (a run's parent thread is its coordinator chat). */
export function useLinearAgentLink(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  runId: PipelineRunId | null,
): LinearAgentSessionLink | null {
  const thread = useAtomValue(
    sessionLinkAtom(JSON.stringify({ environmentId, kind: "thread", id: threadId })),
  );
  const run = useAtomValue(
    sessionLinkAtom(JSON.stringify({ environmentId, kind: "run", id: runId })),
  );
  return thread ?? run;
}
