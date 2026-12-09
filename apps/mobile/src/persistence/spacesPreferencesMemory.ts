import * as Schema from "effect/Schema";
import {
  SpaceAgentReviewState,
  type SpaceAgentReviewMemory,
  SpaceAskTargetMemory,
  SpaceRowRunTargetMemory,
} from "@t2code/client-runtime/spaces";

export type SpacesPreferencesMemory = {
  /** The revision of each Spaces page this device last looked at, by `environmentId:pageId`. */
  readonly spacesSeenRevisions?: Readonly<Record<string, number>>;
  /** The session each environment's Spaces asks went to last. */
  readonly spacesAskTargets?: SpaceAskTargetMemory;
  /** What this device decided about each page's latest agent run, by page. */
  readonly spacesAgentReviews?: SpaceAgentReviewMemory;
  /** The session each environment's row runs went to last. */
  readonly spacesRowRunTargets?: SpaceRowRunTargetMemory;
};

const isSpaceAskTargetMemory = Schema.is(SpaceAskTargetMemory);
const isSpaceRowRunTargetMemory = Schema.is(SpaceRowRunTargetMemory);
const isSpaceAgentReviewState = Schema.is(SpaceAgentReviewState);
const SPACES_SEEN_REVISIONS_MAX = 200;
const SPACES_AGENT_REVIEWS_MAX = 200;

export function sanitizeSpacesMemory(parsed: SpacesPreferencesMemory): SpacesPreferencesMemory {
  const memory: {
    -readonly [K in keyof SpacesPreferencesMemory]?: SpacesPreferencesMemory[K];
  } = {};
  if (typeof parsed.spacesSeenRevisions === "object" && parsed.spacesSeenRevisions !== null) {
    memory.spacesSeenRevisions = Object.fromEntries(
      Object.entries(parsed.spacesSeenRevisions)
        .filter((entry): entry is [string, number] => Number.isFinite(entry[1]))
        .slice(-SPACES_SEEN_REVISIONS_MAX),
    );
  }
  if (isSpaceAskTargetMemory(parsed.spacesAskTargets)) {
    memory.spacesAskTargets = parsed.spacesAskTargets;
  }
  if (isSpaceRowRunTargetMemory(parsed.spacesRowRunTargets)) {
    memory.spacesRowRunTargets = parsed.spacesRowRunTargets;
  }
  if (typeof parsed.spacesAgentReviews === "object" && parsed.spacesAgentReviews !== null) {
    memory.spacesAgentReviews = Object.fromEntries(
      Object.entries(parsed.spacesAgentReviews)
        .filter((entry) => isSpaceAgentReviewState(entry[1]))
        .slice(-SPACES_AGENT_REVIEWS_MAX),
    );
  }
  return memory;
}
