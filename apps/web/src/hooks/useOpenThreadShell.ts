import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { presentThreadShellFromProjection } from "../components/ChatView.logic";
import { useComposerDraftStore } from "../composerDraftStore";
import {
  useQuietThreadProjection,
  useQuietThreadShell,
  useQuietThreadShellSelector,
  useThreadIssueLinks,
  useThreadLastVisitedAt,
  useThreadUpdatedAt,
  useThreadWorkspace,
} from "../state/entities";

const isUnlisted = (shell: EnvironmentThreadShell | null) => shell === null;

function useUnlistedThreadShell(ref: ScopedThreadRef | null): EnvironmentThreadShell | null {
  // A draft's thread may not exist yet, so its detail must not be asked for.
  const hasDraft = useComposerDraftStore(
    (store) => ref !== null && store.getDraftThreadByRef(ref) !== null,
  );
  const detailRef = hasDraft ? null : ref;
  const projection = useQuietThreadProjection(detailRef)?.projection ?? null;
  const updatedAt = useThreadUpdatedAt(detailRef);
  const lastVisitedAt = useThreadLastVisitedAt(detailRef);
  return detailRef === null || projection === null || updatedAt === null
    ? null
    : presentThreadShellFromProjection(detailRef.environmentId, detailRef.threadId, projection, {
        updatedAt,
        lastVisitedAt,
      });
}

/**
 * The shell of a thread that is open on screen. The shell rows leave some threads out, archived
 * ones among them; those come from the loaded detail. Lists must not use this: it subscribes to
 * the detail, which the server counts as a viewer.
 */
export function useOpenThreadShell(ref: ScopedThreadRef | null): EnvironmentThreadShell | null {
  const listed = useQuietThreadShell(ref);
  const unlisted = useUnlistedThreadShell(listed === null ? ref : null);
  return listed ?? unlisted;
}

/** `useThreadWorkspace` for a thread that is open on screen; see `useOpenThreadShell`. */
export function useOpenThreadWorkspace(ref: ScopedThreadRef | null) {
  const listed = useThreadWorkspace(ref);
  const unlisted = useUnlistedThreadShell(listed === null ? ref : null);
  return listed ?? unlisted;
}

/** `useThreadIssueLinks` for a thread that is open on screen; see `useOpenThreadShell`. */
export function useOpenThreadIssueLinks(ref: ScopedThreadRef) {
  const listed = useThreadIssueLinks(ref);
  const unlisted = useUnlistedThreadShell(
    useQuietThreadShellSelector(ref, isUnlisted) ? ref : null,
  );
  return unlisted?.issues ?? listed;
}
