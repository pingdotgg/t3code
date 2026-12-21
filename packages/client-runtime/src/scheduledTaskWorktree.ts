import { trimAsciiWhitespace, type VcsRef } from "@t3tools/contracts";
import { refSearchMatcher, sanitizeNewRefName } from "@t3tools/shared/git";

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

export function scheduledTaskBaseBranches<T extends Pick<VcsRef, "name" | "isRemote">>(
  refs: ReadonlyArray<T>,
  query: string,
): T[] {
  const normalizedQuery = trimAsciiWhitespace(query).toLowerCase();
  if (normalizedQuery.length === 0) {
    return refs.filter((ref) => !ref.isRemote);
  }
  const sanitizedQuery = sanitizeNewRefName(normalizedQuery);
  const matchesNormalized = refSearchMatcher(normalizedQuery);
  const matchesSanitized =
    sanitizedQuery.length > 0 && sanitizedQuery !== normalizedQuery
      ? refSearchMatcher(sanitizedQuery)
      : null;
  return refs.filter(
    (ref) =>
      !ref.isRemote && (matchesNormalized(ref.name) || (matchesSanitized?.(ref.name) ?? false)),
  );
}
