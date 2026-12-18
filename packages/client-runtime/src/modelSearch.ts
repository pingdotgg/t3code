import { normalizeSearchQuery, scoreQueryMatch } from "@t3tools/shared/searchRanking";

// Model names and typed queries can mix precomposed and decomposed accents.
const normalizeModelSearchText = (value: string) => normalizeSearchQuery(value).normalize("NFC");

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

// Each field keeps its slot's weight even when an earlier optional field is missing.
function getModelPickerSearchFields(model: ModelPickerSearchableModel) {
  return [
    model.name,
    model.shortName,
    model.subProvider,
    model.driverKind,
    model.providerDisplayName,
    buildModelPickerSearchText(model),
    model.slug,
  ].flatMap((value, index) =>
    value ? [[normalizeModelSearchText(value), index * 10] as const] : [],
  );
}

/**
 * Fuzzy fallback is only for tightly packed subsequences. A skipped character costs
 * roughly four points, so allow one skip per two typed characters, with a minimum of two.
 * Wider matches are almost always letters collected from unrelated fields.
 */
function modelPickerFuzzyMaxScore(token: string): number {
  return 4 * Math.max(2, Math.ceil(token.length / 2));
}

function scoreModelPickerSearchToken(
  field: string,
  token: string,
  fieldBase: number,
): number | null {
  return scoreQueryMatch({
    value: field,
    query: token,
    exactBase: fieldBase,
    prefixBase: fieldBase + 2,
    boundaryBase: fieldBase + 4,
    includesBase: fieldBase + 6,
    ...(token.length >= 3
      ? { fuzzyBase: fieldBase + 100, fuzzyMaxScore: modelPickerFuzzyMaxScore(token) }
      : {}),
    ignorePosition: true,
  });
}

function normalizeModelName(name: string): string {
  return normalizeModelSearchText(name).replace(/\s+/gu, " ");
}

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
  const tokens = normalizeModelSearchText(query)
    .split(/\s+/u)
    .filter((token) => token.length > 0);

  if (tokens.length === 0) {
    return 0;
  }

  const normalizedQuery = tokens.join(" ");
  if (
    normalizedQuery === normalizeModelName(model.name) ||
    normalizedQuery === normalizeModelName(model.shortName ?? "")
  ) {
    return MODEL_PICKER_EXACT_NAME_SCORE;
  }

  const fields = getModelPickerSearchFields(model);
  let score = 0;

  for (const token of tokens) {
    let best = Number.POSITIVE_INFINITY;
    for (const [field, fieldBase] of fields) {
      // A field never scores below its base and bases ascend, so no later field can win.
      if (fieldBase >= best) break;
      const fieldScore = scoreModelPickerSearchToken(field, token, fieldBase);
      if (fieldScore !== null) best = Math.min(best, fieldScore);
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
  const ranked: Array<{
    item: T;
    score: number;
    isFavorite: boolean;
    order: number;
  }> = [];
  items.forEach((item, order) => {
    const searchable = toSearchable(item);
    const score = scoreModelPickerSearch(searchable, query);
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
