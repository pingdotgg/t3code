import { useAtomValue } from "@effect/atom-react";
import {
  createLinearAgentEnvironmentAtoms,
  type LinearAgentSessionIndex,
} from "@t3tools/client-runtime/linear-agent";
import {
  linearAgentMirrorTargets,
  type LinearMirrorTarget,
} from "@t3tools/client-runtime/linear-agent/mirror";
import { createPublicAccessAtoms } from "@t3tools/client-runtime/state/public-access";
import type {
  EnvironmentId,
  LinearAgentSessionLink,
  PipelineRunId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentPresentations } from "./environments.ts";
import { useOptionalAtomValue } from "./optionalAtom.ts";
import { environmentThreadShells } from "./threads.ts";

export const linearAgentEnvironment = createLinearAgentEnvironmentAtoms(connectionAtomRuntime);

const { publicAccessAtom } = createPublicAccessAtoms({
  presentationAtom: environmentPresentations.presentationAtom,
});

/** The host's public URL and tunnel state, which the Linear agent's public URL notice words. */
export function useLinearAgentPublicAccess(environmentId: EnvironmentId) {
  return useAtomValue(publicAccessAtom(environmentId));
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

export function useLinearAgentStatus(environmentId: EnvironmentId | null) {
  const result = useOptionalAtomValue(
    environmentId === null ? null : linearAgentEnvironment.status({ environmentId, input: {} }),
  );
  return result === null ? null : AsyncResult.getOrElse(result, () => null);
}

const NO_TARGETS: ReadonlyArray<LinearMirrorTarget> = [];

/** The linked Linear issues this thread can be mirrored to now. Empty keeps the action hidden. */
export function useLinearMirrorTargets(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<LinearMirrorTarget> {
  const environmentId = threadRef?.environmentId ?? null;
  const thread = useOptionalAtomValue(
    threadRef === null ? null : environmentThreadShells.threadShellAtom(threadRef),
  );
  const hasLinearLink = thread?.issues?.some((issue) => issue.tracker === "linear") === true;
  const lookup = environmentId !== null && hasLinearLink ? environmentId : null;
  const status = useLinearAgentStatus(lookup);
  const sessions = useOptionalAtomValue(
    lookup === null ? null : linearAgentEnvironment.sessions({ environmentId: lookup, input: {} }),
  );
  if (threadRef === null || thread === null || !hasLinearLink) {
    return NO_TARGETS;
  }
  return linearAgentMirrorTargets({
    threadId: threadRef.threadId,
    issues: thread.issues ?? [],
    sessions: sessions === null ? null : AsyncResult.getOrElse(sessions, () => null),
    status,
  });
}
