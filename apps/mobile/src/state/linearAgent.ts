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

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";
import { useEnvironmentQuery } from "./query";
import { environmentThreadShells } from "./threads";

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
const NO_TARGETS_ATOM = Atom.make(NO_TARGETS);

// Status is pushed again on every Linear webhook; comparing by value keeps the thread's
// header from re-rendering unless the targets themselves change.
const mirrorTargetsAtom = Atom.family((key: string) => {
  const ref = JSON.parse(key) as ScopedThreadRef;
  const status = linearAgentEnvironment.status({ environmentId: ref.environmentId, input: {} });
  const sessions = linearAgentEnvironment.sessions({ environmentId: ref.environmentId, input: {} });
  return Atom.make((get): ReadonlyArray<LinearMirrorTarget> => {
    const thread = get(environmentThreadShells.quietThreadShellAtom(ref));
    if (!thread?.issues?.some((issue) => issue.tracker === "linear")) return NO_TARGETS;
    const targets = linearAgentMirrorTargets({
      threadId: ref.threadId,
      issues: thread.issues,
      sessions: AsyncResult.getOrElse(get(sessions), () => null),
      status: AsyncResult.getOrElse(get(status), () => null),
    });
    return targets.length === 0 ? NO_TARGETS : targets;
  }).pipe(Atom.withEquality<ReadonlyArray<LinearMirrorTarget>>(Equal.equals));
});

/** The linked Linear issues this thread can be mirrored to now. Empty keeps the action hidden. */
export function useLinearMirrorTargets(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): ReadonlyArray<LinearMirrorTarget> {
  return useAtomValue(
    threadId === null
      ? NO_TARGETS_ATOM
      : mirrorTargetsAtom(JSON.stringify({ environmentId, threadId })),
  );
}

const NO_SESSIONS: ReadonlyArray<LinearAgentSessionLink> = [];

/** The sessions whose chat runs on a linked environment, newest first; empty until loaded. */
export function useLinearAgentRemoteSessions(
  environmentId: EnvironmentId,
): ReadonlyArray<LinearAgentSessionLink> {
  const sessions = useAtomValue(linearAgentEnvironment.sessions({ environmentId, input: {} }));
  return AsyncResult.getOrElse(sessions, () => null)?.remote ?? NO_SESSIONS;
}
