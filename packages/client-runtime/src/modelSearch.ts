import { foldSearchText } from "@t3tools/shared/path";
import { scoreQueryMatch, scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";

const NON_ASCII = /[^\x00-\x7f]/;
const normalizeModelSearchText = (value: string) => {
  const trimmed = value.trim();
  return NON_ASCII.test(trimmed) ? foldSearchText(trimmed) : trimmed.toLowerCase();
};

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

const normalizeOptionalField = (value?: string) => (value ? normalizeModelSearchText(value) : "");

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
  return parsed === null
    ? 0
    : scoreParsedModelPickerSearch(prepareSearchModel(model), parsed, model.isFavorite === true);
}

function parseModelPickerQuery(query: string) {
  const tokens = normalizeModelSearchText(query)
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  return tokens.length === 0 ? null : { tokens, normalizedQuery: tokens.join(" ") };
}

type SearchModel = {
  model: ModelPickerSearchableModel;
  names: readonly [name: string, shortName: string, slug: string];
  exactNames: readonly string[];
  fields?: Array<string | undefined>;
};

function prepareSearchModel(model: ModelPickerSearchableModel): SearchModel {
  const name = normalizeOptionalField(model.name);
  const shortName = normalizeOptionalField(model.shortName);
  const slug = normalizeOptionalField(model.slug);
  return {
    model,
    names: [name, shortName, slug],
    exactNames: [name, shortName, slug].map(collapseSearchWhitespace),
  };
}

function scoreParsedModelPickerSearch(
  prepared: SearchModel,
  parsed: { tokens: string[]; normalizedQuery: string },
  isFavorite: boolean,
): number | null {
  if (prepared.exactNames.includes(parsed.normalizedQuery)) return MODEL_PICKER_EXACT_NAME_SCORE;
  const {
    model,
    names: [name, shortName, slug],
  } = prepared;
  // Reserve each field's slot even when an earlier field is missing. The combined text
  // starts empty so a direct match in an earlier field skips building it.
  const fields = (prepared.fields ??= [
    name,
    shortName,
    normalizeOptionalField(model.subProvider),
    normalizeOptionalField(model.driverKind),
    normalizeOptionalField(model.providerDisplayName),
    undefined,
    slug,
  ]);
  let score = 0;

  for (const token of parsed.tokens) {
    let best = Number.POSITIVE_INFINITY;
    // Direct hits score at most slot * 10 + 6 and fuzzy hits at least 100, so the first direct hit wins.
    for (let slot = 0; slot < fields.length; slot += 1) {
      const field = fields[slot] ?? (fields[slot] = buildModelPickerSearchText(model));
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

  return isFavorite ? score - MODEL_PICKER_FAVORITE_SCORE_BOOST : score;
}

export function rankModelPickerSearch<T>(
  items: ReadonlyArray<T>,
  query: string,
  toSearchable: (item: T) => ModelPickerSearchableModel,
): T[] {
  return rankSearch(
    items,
    query,
    (item) => prepareSearchModel(toSearchable(item)),
    (_, { model }) => model.isFavorite === true,
  );
}

/**
 * Prepares each item's text once, for as long as the item object lives, and returns the previous
 * array when a query ranks the same items.
 */
export function createModelPickerSearch<T extends object>(
  toSearchable: (item: T) => Omit<ModelPickerSearchableModel, "isFavorite">,
): (items: readonly T[], query: string, isFavorite: (item: T) => boolean) => readonly T[] {
  const preparedByItem = new WeakMap<T, SearchModel>();
  const prepare = (item: T) => {
    let prepared = preparedByItem.get(item);
    if (!prepared) {
      prepared = prepareSearchModel(toSearchable(item));
      preparedByItem.set(item, prepared);
    }
    return prepared;
  };
  let previous: readonly T[] = [];
  return (items, query, isFavorite) => {
    const next = rankSearch(items, query, prepare, isFavorite);
    if (previous.length !== next.length || next.some((item, index) => item !== previous[index])) {
      previous = next;
    }
    return previous;
  };
}

function rankSearch<T>(
  items: ReadonlyArray<T>,
  query: string,
  prepare: (item: T) => SearchModel,
  isFavoriteItem: (item: T, prepared: SearchModel) => boolean,
): T[] {
  const parsed = parseModelPickerQuery(query);
  const ranked: Array<{
    item: T;
    score: number;
    isFavorite: boolean;
    order: number;
  }> = [];
  items.forEach((item, order) => {
    const prepared = prepare(item);
    const isFavorite = isFavoriteItem(item, prepared);
    const score = parsed === null ? 0 : scoreParsedModelPickerSearch(prepared, parsed, isFavorite);
    if (score !== null) ranked.push({ item, score, isFavorite, order });
  });
  return ranked
    .sort(
      (a, b) =>
        a.score - b.score || Number(b.isFavorite) - Number(a.isFavorite) || a.order - b.order,
    )
    .map((entry) => entry.item);
}
