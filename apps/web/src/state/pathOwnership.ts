import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  projectPathOwnershipRoots,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  resolvePathOwnership,
  type PathOwnerOs,
  type PathOwnership,
} from "@t3tools/shared/pathOwnership";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { useClientSettings } from "../hooks/useSettings";
import { clientHostEnvironmentAtom } from "./clientHostEnvironment";
import { useProjects } from "./entities";
import { localEnvironmentIdAtom } from "./primaryEnvironment";
import { serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";

interface ThreadPathContext {
  readonly threadEnvironmentId: EnvironmentId;
  readonly projectId: string;
  readonly worktreePath: string | null;
  readonly threadOs: PathOwnerOs;
  /** This computer's environment, when the client runs on one. */
  readonly viewingEnvironmentId: EnvironmentId | null;
  readonly viewingOs: PathOwnerOs;
}

function sameContext(a: ThreadPathContext, b: ThreadPathContext): boolean {
  return (
    a.threadEnvironmentId === b.threadEnvironmentId &&
    a.projectId === b.projectId &&
    a.worktreePath === b.worktreePath &&
    a.threadOs === b.threadOs &&
    a.viewingEnvironmentId === b.viewingEnvironmentId &&
    a.viewingOs === b.viewingOs
  );
}

// Keyed by thread so streaming shell updates reach chat markdown only when these fields change.
const threadPathContextAtom = Atom.family((threadKey: string) =>
  Atom.make((get): ThreadPathContext | null => {
    const ref = parseScopedThreadKey(threadKey);
    const shell = ref === null ? null : get(environmentThreadShells.threadShellAtom(ref));
    if (ref === null || shell === null) return null;
    const localEnvironmentId = get(localEnvironmentIdAtom);
    const viewingEnvironmentId =
      localEnvironmentId !== null && get(clientHostEnvironmentAtom(localEnvironmentId))
        ? localEnvironmentId
        : null;
    const osOf = (environmentId: EnvironmentId | null): PathOwnerOs =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.platform.os ?? "unknown";
    const next: ThreadPathContext = {
      threadEnvironmentId: ref.environmentId,
      projectId: shell.projectId,
      worktreePath: shell.worktreePath,
      threadOs: osOf(ref.environmentId),
      viewingEnvironmentId,
      viewingOs: osOf(viewingEnvironmentId),
    };
    const previous = Option.getOrNull(get.self<ThreadPathContext | null>());
    return previous !== null && sameContext(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("thread-path-context")),
);

const NO_CONTEXT_ATOM = Atom.make<ThreadPathContext | null>(null);

export type PathOwnershipResolver = (path: string) => PathOwnership<EnvironmentId>;

export interface ThreadPathOwnership {
  readonly viewingEnvironmentId: EnvironmentId | null;
  /**
   * Which machine each absolute path belongs to. Null when the project lives on one machine viewed
   * from that machine (or from no machine), where every path stays on the thread as before.
   */
  readonly resolve: PathOwnershipResolver | null;
}

const NO_OWNERSHIP: ThreadPathOwnership = { viewingEnvironmentId: null, resolve: null };

export function useThreadPathOwnership(
  threadRef: ScopedThreadRef | undefined,
): ThreadPathOwnership {
  const context = useAtomValue(
    threadRef === undefined ? NO_CONTEXT_ATOM : threadPathContextAtom(scopedThreadKey(threadRef)),
  );
  const projects = useProjects();
  const settings = useClientSettings(selectProjectGroupingSettings);
  if (context === null) return NO_OWNERSHIP;
  const unresolved = { viewingEnvironmentId: context.viewingEnvironmentId, resolve: null };
  const project = projects.find(
    (candidate) =>
      candidate.environmentId === context.threadEnvironmentId && candidate.id === context.projectId,
  );
  if (project === undefined) return unresolved;
  const roots = projectPathOwnershipRoots({
    project,
    projects,
    settings,
    worktreePath: context.worktreePath,
  });
  const viewedElsewhere =
    context.viewingEnvironmentId !== null &&
    context.viewingEnvironmentId !== context.threadEnvironmentId;
  if (!viewedElsewhere && roots.every((root) => root.environmentId === context.threadEnvironmentId))
    return unresolved;
  return {
    viewingEnvironmentId: context.viewingEnvironmentId,
    resolve: (path) =>
      resolvePathOwnership({
        path,
        threadEnvironmentId: context.threadEnvironmentId,
        threadOs: context.threadOs,
        viewingEnvironmentId: context.viewingEnvironmentId,
        viewingOs: context.viewingOs,
        roots,
      }),
  };
}
