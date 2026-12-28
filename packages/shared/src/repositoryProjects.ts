import { type RepositoryIdentity, repositoryGroupingKeyOf } from "@t3tools/contracts/environment";

type Repository = Pick<RepositoryIdentity, "canonicalKey" | "origin">;

/** Prefer the same fork, then a shared upstream. Active projects win over archived clones. */
export function projectsWithRepository<
  TProject extends {
    readonly repositoryIdentity?: Repository | null | undefined;
    readonly archivedAt?: string | null | undefined;
  },
>(projects: ReadonlyArray<TProject>, source: Repository): ReadonlyArray<TProject> {
  const group = repositoryGroupingKeyOf(source);
  const sameGroup = ({ repositoryIdentity }: TProject) =>
    repositoryIdentity != null && repositoryGroupingKeyOf(repositoryIdentity) === group;
  const matches = projects.filter(
    (project) =>
      sameGroup(project) || project.repositoryIdentity?.canonicalKey === source.canonicalKey,
  );
  const active = matches.filter((project) => project.archivedAt == null);
  const candidates = active.length > 0 ? active : matches;
  const grouped = candidates.filter(sameGroup);
  return grouped.length > 0 ? grouped : candidates;
}
