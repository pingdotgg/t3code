import { useAtomValue } from "@effect/atom-react";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import { useId, useState } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails } from "../state/threads";
import { chatGitStatusAtom, NO_CHAT_GIT_STATUS_ATOM, vcsEnvironment } from "../state/vcs";

export interface WorkspaceVisit {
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

const NO_WORKSPACE_MUTATION_ID_ATOM = Atom.make<string | null>(null);

const workspaceMutationIdAtom = (detailRef: ScopedThreadRef | null) =>
  detailRef === null
    ? NO_WORKSPACE_MUTATION_ID_ATOM
    : environmentThreadDetails.workspaceMutationIdAtom(detailRef);

/** A thread's workspace mutation id and the visit its queries are read under. */
export interface ThreadWorkspace {
  readonly detailRef: ScopedThreadRef | null;
  readonly visit: WorkspaceVisit;
}

/**
 * The visit a thread's workspace queries are read under. The mutation id a thread's history
 * loads with was made before the visit began, so the reads the visit already started cover it:
 * the visit keeps one revision of its own until an id replaces that one. The id changes with
 * each finished tool, so its readers subscribe themselves and the caller holds only the visit.
 */
export function useWorkspaceVisit(input: {
  readonly threadKey: string | null;
  readonly unloaded: boolean;
  readonly detailRef: ScopedThreadRef | null;
}): WorkspaceVisit {
  const instanceId = useId();
  const advance = (visit: WorkspaceVisit | null) =>
    advanceWorkspaceVisit(
      visit,
      {
        threadKey: input.threadKey,
        unloaded: input.unloaded,
        // Only the baseline reads the id, once, as the history loads.
        mutationId:
          visit?.awaitsBaseline === true && visit.baseline === undefined && !input.unloaded
            ? appAtomRegistry.get(workspaceMutationIdAtom(input.detailRef))
            : null,
      },
      instanceId,
    );
  const [visit, setVisit] = useState(() => advance(null));
  const current = advance(visit);
  if (current !== visit) setVisit(current);
  return current;
}

export function useWorkspaceMutationId(detailRef: ScopedThreadRef | null): string | null {
  return useAtomValue(workspaceMutationIdAtom(detailRef));
}

export function useThreadWorkspaceRevision(workspace: ThreadWorkspace): string | null {
  return workspaceRevisionOf(workspace.visit, useWorkspaceMutationId(workspace.detailRef)).revision;
}

/** The mutation id Files reads under: a checkout, reset or pull moves Git's head without one. */
export function useThreadFilesMutationId(
  detailRef: ScopedThreadRef | null,
  filesHead: string | null,
): string | null {
  const mutationId = useWorkspaceMutationId(detailRef);
  return filesHead === null ? mutationId : `${mutationId ?? ""}:${filesHead}`;
}

const chatGitStatusFamilies = new WeakMap<WorkspaceVisit, (key: string) => Atom.Atom<unknown>>();

// Follows the workspace revision inside the atom, so its reader hears only a changed status.
function threadChatGitStatusAtom(
  environmentId: EnvironmentId,
  cwd: string,
  workspace: ThreadWorkspace,
): ReturnType<typeof chatGitStatusAtom> {
  const { detailRef, visit } = workspace;
  let family = chatGitStatusFamilies.get(visit);
  if (family === undefined) {
    family = Atom.family((key: string) => {
      const target = JSON.parse(key) as {
        readonly environmentId: EnvironmentId;
        readonly cwd: string;
        readonly detailRef: ScopedThreadRef | null;
      };
      const status = vcsEnvironment.status({
        environmentId: target.environmentId,
        input: { cwd: target.cwd },
      });
      return Atom.make((get) => {
        const mutationId = get(workspaceMutationIdAtom(target.detailRef));
        const { revision, pending } = workspaceRevisionOf(visit, mutationId);
        // Keyed by environment and checkout so threads sharing a checkout do not resubscribe status.
        const statusRevision =
          revision === null
            ? undefined
            : `${target.environmentId}\u0000${target.cwd}\u0000${revision}`;
        return get(
          chatGitStatusAtom(
            pending
              ? revisionedQuery(status, undefined, { startedUnder: statusRevision })
              : revisionedQuery(status, mutationId === null ? undefined : statusRevision, {
                  subscription: true,
                }),
          ),
        );
      }).pipe(Atom.withEquality(Equal.equals));
    });
    chatGitStatusFamilies.set(visit, family);
  }
  return family(JSON.stringify({ environmentId, cwd, detailRef })) as ReturnType<
    typeof chatGitStatusAtom
  >;
}

/** What a chat view reads of its checkout's Git status, refetched as the workspace changes. */
export function useThreadChatGitStatus(
  environmentId: EnvironmentId,
  cwd: string | null,
  workspace: ThreadWorkspace,
) {
  return useAtomValue(
    cwd === null ? NO_CHAT_GIT_STATUS_ATOM : threadChatGitStatusAtom(environmentId, cwd, workspace),
  );
}
