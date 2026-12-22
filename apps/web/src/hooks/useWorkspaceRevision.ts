import { useEffect, useEffectEvent, useId, useState } from "react";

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

export function advanceWorkspaceVisit(
  visit: WorkspaceVisit | null,
  input: WorkspaceVisitInput,
  instanceId: string,
): WorkspaceVisit {
  if (visit === null || visit.threadKey !== input.threadKey) {
    const next = (visit?.visit ?? 0) + 1;
    return {
      threadKey: input.threadKey,
      visit: next,
      revision: `visit:${instanceId}:${next}:${input.threadKey ?? ""}`,
      awaitsBaseline: input.unloaded,
      baseline: undefined,
    };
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

/**
 * The revision a thread's workspace queries are read under. The mutation id a thread's history
 * loads with was made before the visit began, so the reads the visit already started cover it:
 * the visit keeps one revision of its own until an id replaces that one.
 */
export function useWorkspaceRevision(input: WorkspaceVisitInput): WorkspaceRevision {
  const instanceId = useId();
  const [visit, setVisit] = useState(() => advanceWorkspaceVisit(null, input, instanceId));
  const current = advanceWorkspaceVisit(visit, input, instanceId);
  if (current !== visit) setVisit(current);
  return workspaceRevisionOf(current, input.mutationId);
}

/** Every tool can write files. While only the Changes total is visible, let one Git
 * preview cover a burst of tools, without delaying the Diff panel or the final count. */
export function useChangesPreviewRevision(
  threadKey: string | null,
  revision: string | null,
  coalesce: boolean,
) {
  const [published, setPublished] = useState({ threadKey, revision });
  const sameThread = published.threadKey === threadKey;
  const changed = published.revision !== revision;
  const pending = coalesce && sameThread && changed;
  if (!sameThread || (!coalesce && changed)) setPublished({ threadKey, revision });

  const flush = useEffectEvent(() => setPublished({ threadKey, revision }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the first mutation starts a timer that publishes the latest revision
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => flush(), 1_000);
    return () => window.clearTimeout(timer);
  }, [pending]);

  return pending ? published.revision : revision;
}
