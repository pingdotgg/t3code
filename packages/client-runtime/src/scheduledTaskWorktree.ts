import { trimAsciiWhitespace, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { VcsRef } from "@t3tools/contracts/git";
import type { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { refSearchMatcher, sanitizeNewRefName } from "@t3tools/shared/git";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

export function scheduledTaskWorktreeDefaults(
  draft: { readonly baseRef: string; readonly startFromOrigin: boolean | null },
  settings: ServerSettings | undefined,
  projectId: ProjectId | null,
) {
  const project = settings && resolveProjectSettings(settings, projectId).settings;
  const configured = project?.defaultWorktreeBaseBranch;
  return {
    baseRef: trimAsciiWhitespace(draft.baseRef) || configured || "",
    startFromOrigin:
      draft.startFromOrigin ?? (configured ? project.newWorktreesStartFromOrigin : true),
  };
}

/** An empty base is automatic: the project's default branch, else `main`, `master` or the only branch. */
export function scheduledTaskWorktreeBaseRef(
  baseRef: string,
  refs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault">>,
): string {
  const picked = trimAsciiWhitespace(baseRef);
  if (picked) return picked;
  const defaultRef = refs.find((ref) => ref.isDefault);
  if (defaultRef) return defaultRef.name;
  for (const name of ["main", "master"]) {
    const match = refs.find((ref) => ref.name === name || ref.name === `origin/${name}`);
    if (match) return match.name;
  }
  // Saving a missing "main" would make each run follow whichever branch is checked out then.
  return refs.length === 1 ? refs[0]!.name : "main";
}

/** Use the latest picker edits with the settings and branch list from the same render. */
export function scheduledTaskWorkspaceStrategy(
  draft: {
    readonly workspace: "worktree" | "root" | "existing_worktree";
    readonly checkoutPath: string;
    readonly projectId: ProjectId | null;
    readonly baseRef: string;
    readonly startFromOrigin: boolean | null;
  },
  settings: ServerSettings | undefined,
  automaticRefs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault">> | null,
): ScheduledTaskUpsertInput["workspaceStrategy"] | null {
  if (draft.workspace === "root") return { type: "root" };
  if (draft.workspace === "existing_worktree") {
    return { type: "existing_worktree", worktreePath: draft.checkoutPath.trim() };
  }
  const { baseRef, startFromOrigin } = scheduledTaskWorktreeDefaults(
    draft,
    settings,
    draft.projectId,
  );
  if (!baseRef && automaticRefs === null) return null;
  return {
    type: "worktree",
    baseRef: scheduledTaskWorktreeBaseRef(baseRef, automaticRefs ?? []),
    startFromOrigin,
  };
}

// Git refs cannot hold ASCII whitespace, so `feature login` searches as `feature-login`.
export function scheduledTaskBaseBranches<T extends Pick<VcsRef, "name" | "isRemote">>(
  refs: ReadonlyArray<T>,
  query: string,
): T[] {
  const matches = refSearchMatcher(sanitizeNewRefName(query));
  return refs.filter((ref) => !ref.isRemote && matches(ref.name));
}
