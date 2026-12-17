import { useAtomValue } from "@effect/atom-react";
import {
  createLinearAgentEnvironmentAtoms,
  type LinearAgentSessionIndex,
} from "@t3tools/client-runtime/linear-agent";
import type {
  EnvironmentId,
  ScopedThreadRef,
  LinearAgentSessionLink,
  PipelineRunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  linearAgentMirrorTargets,
  type LinearMirrorTarget,
} from "@t3tools/client-runtime/linear-agent/mirror";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { useQuietThreadShell } from "./entities";
import { useEnvironmentQuery } from "./query";

export const linearAgentEnvironment = createLinearAgentEnvironmentAtoms(connectionAtomRuntime);

export function useLinearAgentStatus(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId === null ? null : linearAgentEnvironment.status({ environmentId, input: {} }),
  );
}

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

/** The Linear session behind a thread, from the one sessions stream per environment. */
export function useLinearAgentThreadLink(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): LinearAgentSessionLink | null {
  return useAtomValue(
    sessionLinkAtom(JSON.stringify({ environmentId, kind: "thread", id: threadId })),
  );
}

/** The Linear session behind a pipeline run. */
export function useLinearAgentRunLink(
  environmentId: EnvironmentId,
  runId: PipelineRunId,
): LinearAgentSessionLink | null {
  return useAtomValue(sessionLinkAtom(JSON.stringify({ environmentId, kind: "run", id: runId })));
}

/** The linked Linear issues this thread can be mirrored to now. Empty keeps the action hidden. */
export function useLinearMirrorTargets(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<LinearMirrorTarget> {
  const environmentId = threadRef?.environmentId ?? null;
  const thread = useQuietThreadShell(threadRef);
  const hasLinearLink = thread?.issues?.some((issue) => issue.tracker === "linear") === true;
  const status = useEnvironmentQuery(
    environmentId !== null && hasLinearLink
      ? linearAgentEnvironment.status({ environmentId, input: {} })
      : null,
  );
  const sessions = useEnvironmentQuery(
    environmentId !== null && hasLinearLink
      ? linearAgentEnvironment.sessions({ environmentId, input: {} })
      : null,
  );
  if (threadRef === null || thread === null || !hasLinearLink) return NO_TARGETS;
  return linearAgentMirrorTargets({
    threadId: threadRef.threadId,
    issues: thread.issues ?? [],
    sessions: sessions.data,
    status: status.data,
  });
}

const NO_TARGETS: ReadonlyArray<LinearMirrorTarget> = [];
