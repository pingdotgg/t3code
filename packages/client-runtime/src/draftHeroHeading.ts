export const DRAFT_HERO_PROJECT_SLOT = "\uE000";

/**
 * Splits the translated "What should we build in {project}?" heading around the project picker.
 * The project's row keeps only the last word before it and trailing punctuation (or a particle
 * glued to the name); longer trailing text goes below, or it squeezes the name to an ellipsis.
 */
export function splitDraftHeroHeading(heading: string) {
  const [before = "", after = ""] = heading.split(DRAFT_HERO_PROJECT_SLOT);
  const breakIndex = before.trimEnd().lastIndexOf(" ");
  const firstLine = breakIndex < 0 ? before : before.slice(0, breakIndex);
  const lead = breakIndex < 0 ? "" : before.slice(breakIndex + 1);
  if (/^[\p{P}\s]*$/u.test(after)) {
    return { firstLine, lead, trail: after, lastLine: "" };
  }
  const [, trail = "", lastLine = ""] = /^(\S*)\s*(.*)$/su.exec(after) ?? [];
  return { firstLine, lead, trail, lastLine };
}
