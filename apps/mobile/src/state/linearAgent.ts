import { useAtomValue } from "@effect/atom-react";
import {
  createLinearAgentEnvironmentAtoms,
  type LinearAgentSessionIndex,
} from "@t3tools/client-runtime/linear-agent";
import {
  linearAgentMirrorTargets,
  type LinearMirrorTarget,
} from "@t3tools/client-runtime/linear-agent/mirror";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { createPublicAccessAtoms } from "@t3tools/client-runtime/state/public-access";
import type {
  EnvironmentId,
  LinearAgentSessionLink,
  PipelineRunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";
import { useEnvironmentQuery } from "./query";

export const linearAgentEnvironment = createLinearAgentEnvironmentAtoms(connectionAtomRuntime);

const { publicAccessAtom } = createPublicAccessAtoms({
  presentationAtom: environmentPresentations.presentationAtom,
});

/** The host's public URL and tunnel state, which the Linear agent's public URL notice words. */
export function useLinearAgentPublicAccess(environmentId: EnvironmentId) {
  return useAtomValue(publicAccessAtom(environmentId));
}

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

/** A thread's own session, else its pipeline run's (a run's parent thread is its coordinator chat). */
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

const NO_TARGETS: ReadonlyArray<LinearMirrorTarget> = [];

/** The linked Linear issues this thread can be mirrored to now. Empty keeps the action hidden. */
export function useLinearMirrorTargets(
  environmentId: EnvironmentId,
  thread: EnvironmentThreadShell | undefined,
): ReadonlyArray<LinearMirrorTarget> {
  const hasLinearLink = thread?.issues?.some((issue) => issue.tracker === "linear") === true;
  const status = useEnvironmentQuery(
    hasLinearLink ? linearAgentEnvironment.status({ environmentId, input: {} }) : null,
  );
  const sessions = useEnvironmentQuery(
    hasLinearLink ? linearAgentEnvironment.sessions({ environmentId, input: {} }) : null,
  );
  if (thread === undefined || !hasLinearLink) return NO_TARGETS;
  return linearAgentMirrorTargets({
    threadId: thread.id,
    issues: thread.issues ?? [],
    sessions: sessions.data,
    status: status.data,
  });
}
