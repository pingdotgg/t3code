/** The section kind picked last; a thread without its own pick opens on it. */
export type ReviewDefaultSection = "branch-range" | "working-tree" | "latest-turn";

interface ReviewSection {
  readonly id: string;
  readonly kind: "turn" | "branch-range" | "working-tree";
}

const CHANGES_SECTION_ID = "git:branch-range";

/** Stored when Latest turn is picked, so the selection moves to each new turn. */
export const LATEST_TURN_SECTION_ID = "latest-turn";

function getDefaultReviewSectionId(
  sections: ReadonlyArray<ReviewSection>,
  preferred: ReviewDefaultSection = "branch-range",
): string | null {
  const kind = preferred === "latest-turn" ? "turn" : preferred;
  return (
    (
      sections.find((section) => section.kind === kind) ??
      sections.find((section) => section.id === CHANGES_SECTION_ID) ??
      sections[0]
    )?.id ?? null
  );
}

/** Sections are newest turn first, so the first turn is the latest one. */
export function reviewDefaultSectionFor(
  sections: ReadonlyArray<ReviewSection>,
  sectionId: string,
): ReviewDefaultSection | null {
  if (sectionId === LATEST_TURN_SECTION_ID) return "latest-turn";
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
  sections: ReadonlyArray<ReviewSection>,
  storedSectionId: string | null,
  preferred?: ReviewDefaultSection,
): string | null {
  if (storedSectionId === LATEST_TURN_SECTION_ID) {
    return getDefaultReviewSectionId(sections, "latest-turn");
  }
  return storedSectionId !== null && sections.some((section) => section.id === storedSectionId)
    ? storedSectionId
    : getDefaultReviewSectionId(sections, preferred);
}

/** `resolvedSectionId` is what `resolveReviewSelectedSectionId` returned for the stored one. */
export function reviewFollowsLatestTurn(
  resolvedSectionId: string | null,
  storedSectionId: string | null,
  preferred?: ReviewDefaultSection,
): boolean {
  return (
    storedSectionId === LATEST_TURN_SECTION_ID ||
    (preferred === "latest-turn" && resolvedSectionId !== storedSectionId)
  );
}
