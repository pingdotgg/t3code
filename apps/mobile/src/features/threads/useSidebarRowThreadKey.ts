import { useAtomValue } from "@effect/atom-react";
import { parseScopedProjectKey, parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";

import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import { environmentThreadShells } from "../../state/threads";

const NULL_KEY_ATOM = Atom.make<string | null>(null);

// Deriving the resolved key inside an atom family avoids subscribing to the full shell list when
// no row is selected (phone portrait) and avoids re-rendering on shell frames that do not change
// the open thread's listed ancestor row.
const sidebarRowThreadKeyAtom = Atom.family((openThreadKey: string) =>
  Atom.make((get): string | null => {
    const openThreadRef = parseScopedThreadKey(openThreadKey);
    if (openThreadRef === null) return openThreadKey;
    const threads = get(environmentThreadShells.quietThreadShellsAtom);
    const rowRef = resolveListedAncestorThreadRef(openThreadRef, threads);
    return scopedThreadKey(rowRef.environmentId, rowRef.threadId);
  }),
);

const threadProjectKeyAtom = Atom.family((threadKey: string) =>
  Atom.make((get): string | null => {
    const threadRef = parseScopedThreadKey(threadKey);
    if (threadRef === null) return null;
    const shell = get(environmentThreadShells.quietThreadShellAtom(threadRef));
    return shell ? scopedProjectKey(shell.environmentId, shell.projectId) : null;
  }),
);

/** An open subagent, side chat or delegated task has no row; its listed ancestor's row is selected. */
export function useSidebarRowThreadKey(openThreadKey: string | null): string | null {
  return useAtomValue(
    openThreadKey === null ? NULL_KEY_ATOM : sidebarRowThreadKeyAtom(openThreadKey),
  );
}

/** The open thread's own project, even when it is an unlisted subagent, side chat or delegated task. */
export function useThreadProjectRef(openThreadKey: string | null): ScopedProjectRef | null {
  const projectKey = useAtomValue(
    openThreadKey === null ? NULL_KEY_ATOM : threadProjectKeyAtom(openThreadKey),
  );
  return useMemo(
    () => (projectKey === null ? null : parseScopedProjectKey(projectKey)),
    [projectKey],
  );
}
