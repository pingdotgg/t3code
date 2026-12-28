/** Projects with this repository. Archived ones count only when no active project has it. */
export function projectsWithRepository<
  TProject extends {
    readonly repositoryIdentity?: { readonly canonicalKey: string } | null | undefined;
    readonly archivedAt?: string | null | undefined;
  },
>(projects: ReadonlyArray<TProject>, canonicalKey: string): ReadonlyArray<TProject> {
  const matches = projects.filter(
    (project) => project.repositoryIdentity?.canonicalKey === canonicalKey,
  );
  const active = matches.filter((project) => project.archivedAt == null);
  return active.length > 0 ? active : matches;
}
