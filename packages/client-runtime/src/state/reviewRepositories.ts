import type { ReviewRepositoriesResult } from "@t3tools/contracts/review";

type ReviewGitSectionKind = "working-tree" | "branch-range";
type ReviewSectionItem = { readonly id: string; readonly kind: ReviewGitSectionKind | "turn" };
type ReviewRepository = ReviewRepositoriesResult["repositories"][number];

export function reviewRepositoryLabel(repository: ReviewRepository) {
  return repository.name + ": " + (repository.branch ?? "HEAD");
}

export function resolveReviewRepository(input: {
  readonly threadCwd: string | null;
  readonly projectName: string | undefined;
  readonly requestedCwd: string | undefined;
  readonly discovery: ReviewRepositoriesResult | null;
  readonly settledSuccess: boolean;
}) {
  const { threadCwd, requestedCwd, discovery } = input;
  const repositories = (discovery?.repositories ?? []).map((repo) =>
    repo.path ? repo : { ...repo, name: input.projectName || repo.name },
  );
  const requested = repositories.find((repo) => repo.cwd === requestedCwd);
  const unavailable = requestedCwd !== undefined && requestedCwd !== threadCwd && !requested;
  const repositoryPartial = discovery?.truncated === true;
  // Only a complete, successful scan can prove the selected child disappeared.
  const repositoryMissing =
    unavailable && input.settledSuccess && discovery !== null && !repositoryPartial;
  const repositoryUnresolved = unavailable && !repositoryMissing;
  const selectedRepository = repositoryUnresolved
    ? undefined
    : (requested ?? repositories.find((repo) => !repo.path));
  const repositoryPath = selectedRepository?.path ?? "";
  const reviewCwd = repositoryUnresolved
    ? null
    : selectedRepository?.path
      ? selectedRepository.cwd
      : threadCwd;
  return {
    repositories,
    selectedRepository,
    repositoryPartial,
    repositoryMissing,
    repositoryUnresolved,
    reviewCwd,
    repositoryPath,
  };
}

export function reviewGitPreviewInput(
  cwd: string,
  sourceKind: ReviewGitSectionKind,
  repositoryPath: string,
) {
  return { cwd, sourceKind, ...(repositoryPath ? { requireRepositoryRoot: true } : {}) };
}

export function repositoryInlineComment<T extends { readonly filePath: string }>(
  comment: T,
  repositoryPath: string,
) {
  const prefix = repositoryPath + "/";
  return repositoryPath && comment.filePath.startsWith(prefix)
    ? { ...comment, filePath: comment.filePath.slice(prefix.length) }
    : comment;
}

export function reviewGitSectionId(kind: ReviewGitSectionKind, repositoryPath?: string) {
  return repositoryPath ? `git:${kind}:${repositoryPath}` : `git:${kind}`;
}

export function reviewRepositoryDiscoveryVisibility(
  selected: ReviewSectionItem | null,
  savedSectionId: string | null,
  repositoryUnresolved: boolean,
) {
  // An unresolved repository can leave a turn selected as a fallback.
  const showRecovery =
    repositoryUnresolved && !(selected?.kind === "turn" && selected.id === savedSectionId);
  return {
    showRecovery,
    showError:
      selected === null ||
      showRecovery ||
      selected.kind === "working-tree" ||
      selected.kind === "branch-range",
  };
}

/** The section kind picked last; a thread without its own pick opens on it. */
export type ReviewDefaultSection = "branch-range" | "working-tree" | "latest-turn";

function getDefaultReviewSectionId(
  sections: ReadonlyArray<ReviewSectionItem>,
  preferred: ReviewDefaultSection = "branch-range",
): string | null {
  const kind = preferred === "latest-turn" ? "turn" : preferred;
  return (
    (
      sections.find((section) => section.kind === kind) ??
      sections.find((section) => section.kind === "branch-range") ??
      sections[0]
    )?.id ?? null
  );
}

/** Sections are newest turn first, so the first turn is the latest one. */
export function reviewDefaultSectionFor(
  sections: ReadonlyArray<ReviewSectionItem>,
  sectionId: string,
): ReviewDefaultSection | null {
  const section = sections.find((item) => item.id === sectionId);
  if (section?.kind === "branch-range" || section?.kind === "working-tree") return section.kind;
  return section !== undefined && section === sections.find((item) => item.kind === "turn")
    ? "latest-turn"
    : null;
}

/**
 * The store holds only the user's pick. While that section is missing (still loading, or the
 * working tree went clean) the default shows, and the pick returns once the section does: the
 * thread-feed entry relies on this, as it selects a section before the sections have loaded.
 */
export function resolveReviewSelectedSectionId(
  sections: ReadonlyArray<ReviewSectionItem>,
  storedSectionId: string | null,
  preferred?: ReviewDefaultSection,
): string | null {
  return storedSectionId !== null && sections.some((section) => section.id === storedSectionId)
    ? storedSectionId
    : getDefaultReviewSectionId(sections, preferred);
}
