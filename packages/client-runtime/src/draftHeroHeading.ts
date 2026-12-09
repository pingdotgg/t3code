export const DRAFT_HERO_PROJECT_SLOT = "\uE000";

export interface DraftHeroHeadingParts {
  readonly firstLine: string;
  readonly lead: string;
  readonly trail: string;
  readonly lastLine: string;
}

const SHORT_UNSPACED_PREFIX_MAX_LENGTH = 4;
const SHORT_ATTACHED_SUFFIX_MAX_LENGTH = 4;
const PUNCTUATION_ONLY_PATTERN = /^[\p{P}\p{S}]*$/u;

/**
 * Splits a translated "What should we build in {project}?" heading into lines around the
 * project picker so short prepositions stay with the project name while longer text wraps
 * cleanly without squeezing the project name out of a narrow mobile row.
 */
export function splitDraftHeroHeading(
  templateWithSlot: string,
  slot = DRAFT_HERO_PROJECT_SLOT,
): DraftHeroHeadingParts {
  const [before = "", after = ""] = templateWithSlot.split(slot);
  const beforeTrimmed = before.trimEnd();

  let firstLine = "";
  let lead = "";
  if (beforeTrimmed.length > 0) {
    const breakIndex = beforeTrimmed.lastIndexOf(" ");
    if (breakIndex >= 0) {
      firstLine = beforeTrimmed.slice(0, breakIndex).trimEnd();
      lead = before.slice(breakIndex + 1);
    } else if (beforeTrimmed.length <= SHORT_UNSPACED_PREFIX_MAX_LENGTH) {
      lead = before;
    } else {
      firstLine = beforeTrimmed;
    }
  }

  const afterTrimmed = after.trim();
  let trail = "";
  let lastLine = "";
  if (afterTrimmed.length > 0) {
    if (PUNCTUATION_ONLY_PATTERN.test(afterTrimmed)) {
      trail = after;
    } else if (/^\s/.test(after)) {
      lastLine = afterTrimmed;
    } else {
      const spaceIndex = after.indexOf(" ");
      if (spaceIndex > 0 && spaceIndex <= SHORT_ATTACHED_SUFFIX_MAX_LENGTH) {
        trail = after.slice(0, spaceIndex);
        lastLine = after.slice(spaceIndex + 1).trim();
      } else {
        lastLine = afterTrimmed;
      }
    }
  }

  return { firstLine, lead, trail, lastLine };
}
