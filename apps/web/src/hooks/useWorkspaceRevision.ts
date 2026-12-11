import { useId, useState } from "react";

interface WorkspaceVisit {
  readonly threadKey: string | null;
  readonly visit: number;
  /** The revision this visit's reads start under. */
  readonly revision: string;
  /** Whether this visit's reads cover the mutation id the history will load with. */
  readonly awaitsBaseline: boolean;
  /** The mutation id the history loaded with; `undefined` until it loads. */
  readonly baseline: string | null | undefined;
}

interface WorkspaceVisitInput {
  readonly threadKey: string | null;
  /** A settled server thread whose history is not synchronized yet. */
  readonly unloaded: boolean;
  readonly mutationId: string | null;
}

export interface WorkspaceRevision {
  /** What workspace queries are read under; changes only when the workspace may have. */
  readonly revision: string | null;
  /** The history is not synchronized: the mutation id is unknown, not absent. */
  readonly pending: boolean;
}

function createWorkspaceVisit(
  visitNumber: number,
  input: WorkspaceVisitInput,
  instanceId: string,
): WorkspaceVisit {
  return {
    threadKey: input.threadKey,
    visit: visitNumber,
    revision: `visit:${instanceId}:${visitNumber}:${input.threadKey ?? ""}`,
    awaitsBaseline: input.unloaded,
    baseline: undefined,
  };
}

export function advanceWorkspaceVisit(
  visit: WorkspaceVisit | null,
  input: WorkspaceVisitInput,
  instanceId: string,
): WorkspaceVisit {
  if (visit === null || visit.threadKey !== input.threadKey) {
    return createWorkspaceVisit((visit?.visit ?? 0) + 1, input, instanceId);
  }
  return visit.awaitsBaseline && visit.baseline === undefined && !input.unloaded
    ? { ...visit, baseline: input.mutationId }
    : visit;
}

export function workspaceRevisionOf(
  visit: WorkspaceVisit,
  mutationId: string | null,
): WorkspaceRevision {
  if (!visit.awaitsBaseline) return { revision: mutationId, pending: false };
  if (visit.baseline === undefined) return { revision: visit.revision, pending: true };
  return { revision: mutationId === visit.baseline ? visit.revision : mutationId, pending: false };
}

interface WorkspaceRevisionState {
  readonly active: WorkspaceVisit | null;
  readonly visitCount: number;
}

/**
 * The revision a thread's workspace queries are read under. The mutation id a thread's history
 * loads with was made before the visit began, so the reads the visit already started cover it:
 * the visit keeps one revision of its own until an id replaces that one.
 */
export function useWorkspaceRevision(input: WorkspaceVisitInput): WorkspaceRevision {
  const instanceId = useId();
  const [state, setState] = useState<WorkspaceRevisionState>(() => {
    if (!input.unloaded) return { active: null, visitCount: 0 };
    return { active: createWorkspaceVisit(1, input, instanceId), visitCount: 1 };
  });
  if (!input.unloaded && (state.active === null || state.active.threadKey !== input.threadKey)) {
    if (state.active !== null) {
      setState({ active: null, visitCount: state.visitCount });
    }
    return { revision: input.mutationId, pending: false };
  }
  const current =
    state.active === null || state.active.threadKey !== input.threadKey
      ? createWorkspaceVisit(state.visitCount + 1, input, instanceId)
      : advanceWorkspaceVisit(state.active, input, instanceId);
  if (current !== state.active) {
    setState({ active: current, visitCount: current.visit });
  }
  return workspaceRevisionOf(current, input.mutationId);
}
