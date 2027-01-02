import { foldSearchText } from "@t3tools/shared/path";
import { scoreQueryMatch, scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";

const normalizeModelSearchText = (value: string) => foldSearchText(value.trim());

export type ModelPickerSearchableModel = {
  driverKind: string;
  providerDisplayName: string;
  name: string;
  slug?: string;
  shortName?: string;
  subProvider?: string;
  isFavorite?: boolean;
};

const MODEL_PICKER_FAVORITE_SCORE_BOOST = 24;
const MODEL_PICKER_EXACT_NAME_SCORE = -1000;
const IGNORE_POSITION = { ignorePosition: true } as const;
const EFFORT_SLUG_TOKEN_RE = /(?<=\w)-(?:minimal|low|medium|high|xhigh|max)(?=[-\s]|$)/gu;

const normalizeOptionalField = (value?: string) => (value ? normalizeModelSearchText(value) : "");

// Each field keeps its slot's weight even when an earlier optional field is missing.
function getModelPickerSearchFields(
  model: ModelPickerSearchableModel,
  name: string,
  shortName: string,
  slug: string,
) {
  return [
    name,
    shortName,
    normalizeOptionalField(model.subProvider),
    normalizeOptionalField(model.driverKind),
    normalizeOptionalField(model.providerDisplayName),
    buildModelPickerSearchText(model),
    slug,
  ];
}

function scoreNonFuzzyQueryMatch(field: string, token: string, fieldBase: number): number | null {
  return scoreQueryMatch({
    value: field,
    query: token,
    exactBase: fieldBase,
    prefixBase: fieldBase + 2,
    boundaryBase: fieldBase + 4,
    includesBase: fieldBase + 6,
    ignorePosition: true,
  });
}

const collapseSearchWhitespace = (value: string) => value.replace(/\s+/gu, " ");

function buildModelPickerSearchText(model: ModelPickerSearchableModel): string {
  return normalizeModelSearchText(
    [model.name, model.shortName, model.subProvider, model.driverKind, model.providerDisplayName]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .join(" "),
  );
}

export function scoreModelPickerSearch(
  model: ModelPickerSearchableModel,
  query: string,
): number | null {
  const parsed = parseModelPickerQuery(query);
  return parsed === null ? 0 : scoreParsedModelPickerSearch(model, parsed);
}

const stripEffortSlugTokens = (value: string) => value.replace(EFFORT_SLUG_TOKEN_RE, "");

type ParsedModelPickerQuery = { tokens: string[]; normalizedQuery: string };

function parseModelPickerQuery(query: string): ParsedModelPickerQuery | null {
  const tokens = normalizeModelSearchText(query)
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  return tokens.length === 0 ? null : { tokens, normalizedQuery: tokens.join(" ") };
}

function scoreParsedModelPickerSearch(
  model: ModelPickerSearchableModel,
  parsed: ParsedModelPickerQuery,
): number | null {
  const name = normalizeOptionalField(model.name);
  const shortName = normalizeOptionalField(model.shortName);
  const slug = normalizeOptionalField(model.slug);
  if (
    parsed.normalizedQuery === collapseSearchWhitespace(name) ||
    parsed.normalizedQuery === collapseSearchWhitespace(shortName) ||
    parsed.normalizedQuery === collapseSearchWhitespace(slug)
  ) {
    return MODEL_PICKER_EXACT_NAME_SCORE;
  }

  const fields = getModelPickerSearchFields(model, name, shortName, slug);
  let score = 0;

  for (const token of parsed.tokens) {
    let best = Number.POSITIVE_INFINITY;
    // Direct hits score at most slot * 10 + 6 and fuzzy hits at least 100, so the first direct hit wins.
    for (let slot = 0; slot < fields.length; slot += 1) {
      const field = fields[slot];
      if (!field) continue;
      const hit = scoreNonFuzzyQueryMatch(field, token, slot * 10);
      if (hit !== null) {
        best = hit;
        break;
      }
    }
    if (best === Number.POSITIVE_INFINITY && token.length >= 3) {
      for (let slot = 0; slot < fields.length && slot * 10 + 100 < best; slot += 1) {
        const field = fields[slot];
        if (!field) continue;
        const fuzzy = scoreSubsequenceMatch(field, token, IGNORE_POSITION);
        if (fuzzy !== null) best = Math.min(best, slot * 10 + 100 + fuzzy);
      }
    }
    if (best === Number.POSITIVE_INFINITY) return null;
    score += best;
  }

  return model.isFavorite ? score - MODEL_PICKER_FAVORITE_SCORE_BOOST : score;
}

export function rankModelPickerSearch<T>(
  items: ReadonlyArray<T>,
  query: string,
  toSearchable: (item: T) => ModelPickerSearchableModel,
): T[] {
  const parsed = parseModelPickerQuery(query);
  const ranked = rankParsedModelPickerSearch(items, parsed, toSearchable);
  if (ranked.length > 0 || parsed === null) return ranked;

  // Agents can put the selected effort in the model ID they report, so a pasted ID may name another effort than the catalog's.
  const effortlessQuery = stripEffortSlugTokens(parsed.normalizedQuery);
  if (effortlessQuery === parsed.normalizedQuery) return ranked;
  return rankParsedModelPickerSearch(items, parseModelPickerQuery(effortlessQuery), (item) => {
    const model = toSearchable(item);
    return model.slug
      ? { ...model, slug: stripEffortSlugTokens(normalizeModelSearchText(model.slug)) }
      : model;
  });
}

function rankParsedModelPickerSearch<T>(
  items: ReadonlyArray<T>,
  parsed: ParsedModelPickerQuery | null,
  toSearchable: (item: T) => ModelPickerSearchableModel,
): T[] {
  const ranked: Array<{
    item: T;
    score: number;
    isFavorite: boolean;
    order: number;
  }> = [];
  items.forEach((item, order) => {
    const searchable = toSearchable(item);
    const score = parsed === null ? 0 : scoreParsedModelPickerSearch(searchable, parsed);
    if (score !== null) {
      ranked.push({
        item,
        score,
        isFavorite: searchable.isFavorite === true,
        order,
      });
    }
  });
  return ranked
    .sort(
      (a, b) =>
        a.score - b.score || Number(b.isFavorite) - Number(a.isFavorite) || a.order - b.order,
    )
    .map((entry) => entry.item);
}
