import {
  trimAsciiWhitespace,
  type ProjectId,
  type ServerSettings,
  type VcsRef,
} from "@t3tools/contracts";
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

/** An empty base is automatic: the project's default branch, else `main` or `master`. */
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
  return "main";
}

// Git refs cannot hold ASCII whitespace, so `feature login` searches as `feature-login`.
export function scheduledTaskBaseBranches<T extends Pick<VcsRef, "name" | "isRemote">>(
  refs: ReadonlyArray<T>,
  query: string,
): T[] {
  const matches = refSearchMatcher(sanitizeNewRefName(query));
  return refs.filter((ref) => !ref.isRemote && matches(ref.name));
}
