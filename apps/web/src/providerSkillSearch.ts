import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import type { ServerProviderSkill } from "@t3tools/contracts";
import {
  dedupeProviderSkillsByName,
  isProviderSkillUserInvocable,
  providerSkillSearchText,
} from "@t3tools/client-runtime/providerSkills";
import {
  compareRankedSearchResults,
  insertRankedSearchResult,
  normalizeSearchQuery,
  scoreQueryMatch,
} from "@t3tools/shared/searchRanking";

const SKILL_NAME_BOUNDARY_MARKERS = ["-", "_", "/"] as const;

export function scoreProviderSkill(skill: ServerProviderSkill, rawQuery: string): number | null {
  const query = providerSkillSearchText(rawQuery);
  const normalizedName = providerSkillSearchText(skill.name);
  const normalizedLabel = providerSkillSearchText(formatProviderSkillDisplayName(skill));
  const normalizedShortDescription = providerSkillSearchText(skill.shortDescription);
  const normalizedDescription = providerSkillSearchText(skill.description);
  const normalizedScope = providerSkillSearchText(skill.scope);

  let best: number | null = null;
  const updateBest = (score: number | null) => {
    if (score !== null && (best === null || score < best)) {
      best = score;
    }
  };

  updateBest(
    scoreQueryMatch({
      value: normalizedName,
      query,
      exactBase: 0,
      prefixBase: 2,
      boundaryBase: 4,
      includesBase: 6,
      fuzzyBase: 100,
      boundaryMarkers: SKILL_NAME_BOUNDARY_MARKERS,
    }),
  );
  updateBest(
    scoreQueryMatch({
      value: normalizedLabel,
      query,
      exactBase: 1,
      prefixBase: 3,
      boundaryBase: 5,
      includesBase: 7,
      fuzzyBase: 110,
    }),
  );
  updateBest(
    scoreQueryMatch({
      value: normalizedShortDescription,
      query,
      exactBase: 20,
      prefixBase: 22,
      boundaryBase: 24,
      includesBase: 26,
    }),
  );
  updateBest(
    scoreQueryMatch({
      value: normalizedDescription,
      query,
      exactBase: 30,
      prefixBase: 32,
      boundaryBase: 34,
      includesBase: 36,
    }),
  );
  updateBest(
    scoreQueryMatch({
      value: normalizedScope,
      query,
      exactBase: 40,
      prefixBase: 42,
      includesBase: 44,
    }),
  );

  return best;
}

export function searchProviderSkills(
  skills: ReadonlyArray<ServerProviderSkill>,
  query: string,
  limit = Number.POSITIVE_INFINITY,
): ServerProviderSkill[] {
  const enabledSkills = dedupeProviderSkillsByName(skills.filter(isProviderSkillUserInvocable));
  const normalizedQuery = normalizeSearchQuery(query, { trimLeadingPattern: /^\p{Sc}+/u });

  if (!normalizedQuery) {
    return enabledSkills;
  }

  if (limit <= 0) {
    return [];
  }

  const ranked: Array<{
    item: ServerProviderSkill;
    score: number;
    tieBreaker: string;
  }> = [];

  const useBoundedInsert = Number.isFinite(limit) && limit < enabledSkills.length;
  for (const skill of enabledSkills) {
    const score = scoreProviderSkill(skill, normalizedQuery);
    if (score === null) {
      continue;
    }

    const candidate = {
      item: skill,
      score,
      tieBreaker: `${formatProviderSkillDisplayName(skill).toLowerCase()}\u0000${skill.name}`,
    };
    if (useBoundedInsert) {
      insertRankedSearchResult(ranked, candidate, limit);
    } else {
      ranked.push(candidate);
    }
  }

  if (!useBoundedInsert) {
    ranked.sort(compareRankedSearchResults);
  }

  return ranked.map((entry) => entry.item);
}
