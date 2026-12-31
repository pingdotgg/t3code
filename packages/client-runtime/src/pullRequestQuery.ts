import type { PullRequestListFilters } from "@t3tools/contracts/pullRequest";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

const REVIEW_VALUES: Record<string, PullRequestListFilters["review"]> = {
  approved: "approved",
  changes_requested: "changes-requested",
  "changes-requested": "changes-requested",
  required: "review-required",
  "review-required": "review-required",
  none: "none",
};
const CHECKS_VALUES: Record<string, PullRequestListFilters["checks"]> = {
  success: "passing",
  passing: "passing",
  failure: "failing",
  failing: "failing",
};
// GitHub's own PR search qualifiers the list cannot apply: dropped, not read as namespaced
// labels, so a pasted GitHub query keeps its results. `label:team:x` still reaches such labels.
const IGNORED_QUALIFIERS = new Set(
  `archived assignee base closed commenter comments created head in interactions involves
  language linked mentions merged milestone no org project reactions repo review-involves
  review-requested reviewed-by sort state team team-review-requested
  team-review-requested-user updated user user-review-requested`
    .trim()
    .split(/\s+/),
);

// `\"` escapes a quote unless a space, comma or the end follows: then it closes after a literal `\`.
const QUOTED = String.raw`"((?:[^"\\]|\\"(?![\s,]|$)|\\)*)"`;
const QUERY_TOKEN = new RegExp(String.raw`(?:[^\s"]|${QUOTED})+`, "g");
const QUOTED_PHRASE = new RegExp(String.raw`^${QUOTED}$`);
const QUOTED_OR_STRAY_QUOTE = new RegExp(String.raw`${QUOTED}|"`, "g");
const LIST_ITEM = new RegExp(String.raw`(?:[^,"]|${QUOTED})+`, "g");
const MAX_QUALIFIER_VALUES = 10;
const MAX_QUALIFIER_LENGTH = 200;
const MAX_TEXT_LENGTH = 200;

function boundedText(value: string, limit: number): string {
  return value.slice(0, splitsSurrogatePair(value, limit) ? limit - 1 : limit).trim();
}

function qualifierValue(raw: string): string {
  return raw
    .replace(QUOTED_OR_STRAY_QUOTE, (_, quoted?: string) => (quoted ?? "").replaceAll('\\"', '"'))
    .trim();
}

function splitQualifierList(raw: string): string[] {
  return (raw.match(LIST_ITEM) ?? [])
    .map((part) => qualifierValue(part))
    .filter((part) => part.length > 0);
}

/** `me` and `@me` both name the viewer; logins are case-insensitive. */
function authorKey(login: string): string {
  return login.toLowerCase().replace(/^@me$/, "me");
}

function boundedNames(names: ReadonlyArray<string>): string[] {
  return uniqueBy(
    names.map((name) => boundedText(name, MAX_QUALIFIER_LENGTH)).filter((name) => name.length > 0),
    labelKey,
  ).slice(0, MAX_QUALIFIER_VALUES);
}

export function parsePullRequestQuery(raw: string): {
  readonly text: string;
  readonly filters: PullRequestListFilters;
} {
  const text: string[] = [];
  const labels: string[][] = [];
  const excludedLabels: string[] = [];
  // `null` once two different logins are named: GitHub ORs them, the contract carries one, so
  // the parse names no author but keeps the key to still outrank the menu's.
  let author: string | null | undefined;
  let draft: PullRequestListFilters["draft"];
  let review: PullRequestListFilters["review"];
  let checks: PullRequestListFilters["checks"];
  for (const [token] of raw.matchAll(QUERY_TOKEN)) {
    const qualifier = /^(-?)([A-Za-z][A-Za-z0-9_-]*):(.*)$/.exec(token);
    const value = qualifier === null ? "" : qualifierValue(qualifier[3] ?? "");
    const negated = qualifier?.[1] === "-";
    const qualifierKey = value.length === 0 ? "" : (qualifier?.[2]?.toLowerCase() ?? "");
    switch (qualifierKey) {
      case "label": {
        const names = boundedNames(splitQualifierList(qualifier?.[3] ?? ""));
        if (names.length === 0) break;
        if (negated) excludedLabels.push(...names);
        else labels.push(names);
        continue;
      }
      case "author": {
        if (negated) continue;
        // `@me` stays as typed: without a known viewer it reaches GitHub, which reads it as you.
        const login = boundedText(value.replace(/^@(?!me$)(?=[^\s@])/iu, ""), MAX_QUALIFIER_LENGTH);
        if (author === undefined) author = login;
        else if (author === null || authorKey(author) !== authorKey(login)) author = null;
        continue;
      }
      case "draft":
        if (value.toLowerCase() !== "true" && value.toLowerCase() !== "false") break;
        draft = (value.toLowerCase() === "true") !== negated ? "only" : "hide";
        continue;
      case "review": {
        const key = value.toLowerCase();
        if (!Object.hasOwn(REVIEW_VALUES, key)) break;
        // The list has no "not" for a scalar filter, so a negated one is dropped, not searched.
        if (!negated) review = REVIEW_VALUES[key];
        continue;
      }
      case "status":
      case "checks": {
        const key = value.toLowerCase();
        // GitHub's `status:pending` has no list filter; dropped like other GitHub-only qualifiers.
        if (qualifierKey === "status" && key === "pending") continue;
        if (!Object.hasOwn(CHECKS_VALUES, key)) break;
        if (!negated) checks = CHECKS_VALUES[key];
        continue;
      }
      // GitHub's own scope qualifier; only is:draft maps to a filter.
      case "is":
        if (value.toLowerCase() === "draft") draft = negated ? "hide" : "only";
        continue;
      case "":
        break;
      default:
        if (IGNORED_QUALIFIERS.has(qualifierKey)) continue;
        // GitHub also scopes PR searches with `type:pr`; keep other `type:*` tokens as labels.
        if (!negated && qualifierKey === "type" && value.toLowerCase() === "pr") continue;
        if (!value.startsWith("/") && !/^[A-Za-z]:\\/.test(token)) {
          const namespace = `${qualifier?.[2] ?? ""}:`;
          const names = boundedNames(
            splitQualifierList(`${namespace}${qualifier?.[3] ?? ""}`)
              .map((name, index) =>
                index === 0 || name.includes(":") ? name : `${namespace}${name}`,
              )
              .filter((name, index) => index > 0 || name !== namespace),
          );
          if (names.length === 0) break;
          if (negated) excludedLabels.push(...names);
          else labels.push(names);
          continue;
        }
    }
    // Hosts search the text as words or quote it whole, so a phrase's own quotes would be searched.
    const words = QUOTED_PHRASE.test(token) ? qualifierValue(token) : token;
    if (words.length > 0) text.push(words);
  }
  return {
    text: boundedText(text.join(" "), MAX_TEXT_LENGTH),
    filters: {
      ...(labels.length === 0
        ? {}
        : { labels: uniqueBy(labels, labelGroupKey).slice(0, MAX_QUALIFIER_VALUES) }),
      ...(excludedLabels.length === 0
        ? {}
        : { excludedLabels: uniqueBy(excludedLabels, labelKey).slice(0, MAX_QUALIFIER_VALUES) }),
      ...(author === undefined ? {} : { author: author ?? undefined }),
      ...(draft === undefined ? {} : { draft }),
      ...(review === undefined ? {} : { review }),
      ...(checks === undefined ? {} : { checks }),
    },
  };
}

function uniqueBy<T>(values: ReadonlyArray<T>, key: (value: T) => string): T[] {
  const byKey = new Map<string, T>();
  for (const value of values) if (!byKey.has(key(value))) byKey.set(key(value), value);
  return [...byKey.values()];
}

const labelKey = (name: string) => name.trim().toLowerCase();
const labelGroupKey = (group: ReadonlyArray<string>) =>
  JSON.stringify([...new Set(group.map(labelKey))].sort());

/**
 * Typed qualifiers outrank the menu's values, but label groups from both apply together. Not
 * capped, so local filtering keeps every group; `boundPullRequestFilters` fits it to a request.
 */
export function combinePullRequestFilters(
  menuFilters: PullRequestListFilters,
  typed: PullRequestListFilters,
): PullRequestListFilters {
  const labels = uniqueBy([...(menuFilters.labels ?? []), ...(typed.labels ?? [])], labelGroupKey);
  const excludedLabels = uniqueBy(
    [...(menuFilters.excludedLabels ?? []), ...(typed.excludedLabels ?? [])],
    labelKey,
  );
  const { author, ...rest } = { ...menuFilters, ...typed };
  return {
    ...rest,
    ...(author === undefined ? {} : { author }),
    ...(labels.length === 0 ? {} : { labels }),
    ...(excludedLabels.length === 0 ? {} : { excludedLabels }),
  };
}

/** Cuts combined filters to what a list request carries; the client still applies the rest. */
export function boundPullRequestFilters(filters: PullRequestListFilters): PullRequestListFilters {
  return {
    ...filters,
    ...(filters.labels ? { labels: filters.labels.slice(0, MAX_QUALIFIER_VALUES) } : {}),
    ...(filters.excludedLabels
      ? { excludedLabels: filters.excludedLabels.slice(0, MAX_QUALIFIER_VALUES) }
      : {}),
  };
}

interface PullRequestSearch {
  readonly query: string;
  readonly author: string | undefined;
}

/**
 * Whether a saved view's query and menu author still hold: case and `@me` for `me` change no
 * results. Label spelling and every other edit count, even to qualifiers the list ignores: a match
 * hides "Update saved view", so the edit could not be saved.
 */
export function pullRequestSearchMatches(saved: PullRequestSearch, current: PullRequestSearch) {
  if (authorKey(saved.author ?? "") !== authorKey(current.author ?? "")) return false;
  const left = saved.query.trim();
  const right = current.query.trim();
  if (left === right) return true;
  // Runs per saved view while typing, so only queries this close are parsed.
  const loose = (query: string) => query.toLowerCase().replaceAll("@me", "me");
  return loose(left) === loose(right) && typedSearchKey(left) === typedSearchKey(right);
}

function typedSearchKey(query: string): string {
  return query.replace(QUERY_TOKEN, (token) => {
    if (/^author:@me$/i.test(token)) return "author:me";
    const { labels, excludedLabels } = parsePullRequestQuery(token).filters;
    return labels || excludedLabels
      ? token.replace(/^-?label:/i, (qualifier) => qualifier.toLowerCase())
      : token.toLowerCase();
  });
}

/** The Filters menu's radio qualifiers: it shows a typed one in place of its own value. */
const MENU_QUALIFIERS = ["author", "draft", "review", "checks"] as const;
type MenuQualifier = (typeof MENU_QUALIFIERS)[number];

function menuAuthor(author: string | undefined): string | undefined {
  return author !== undefined && authorKey(author) === "me" ? "me" : author;
}

/** Two different typed authors apply as either one, which the menu's single author cannot show. */
export function typedAuthorsConflict(typed: PullRequestListFilters): boolean {
  return "author" in typed && typed.author === undefined;
}

export function pullRequestMenuFilters(
  typed: PullRequestListFilters,
  menuFilters: PullRequestListFilters,
): PullRequestListFilters {
  return {
    ...menuFilters,
    author: menuAuthor("author" in typed ? typed.author : menuFilters.author),
    draft: typed.draft ?? menuFilters.draft,
    review: typed.review ?? menuFilters.review,
    checks: typed.checks ?? menuFilters.checks,
  };
}

/**
 * Picking another menu value takes the matching typed qualifier out of the query: left in, it
 * would keep outranking whatever the menu stores. A reset replaces every menu qualifier, including
 * a stored author hidden behind two conflicting typed ones.
 */
export function applyPullRequestFilterChange(
  query: string,
  menuFilters: PullRequestListFilters,
  next: PullRequestListFilters,
  reset = false,
) {
  const typed = parsePullRequestQuery(query).filters;
  const shown = pullRequestMenuFilters(typed, menuFilters);
  const changed = (key: MenuQualifier) =>
    reset || (key === "author" ? menuAuthor(next.author) : next[key]) !== shown[key];
  // Not just `typed`: two different typed authors parse to no author, yet still need replacing.
  const replaced = MENU_QUALIFIERS.filter(changed);
  const removes = (token: string) => {
    const filters = parsePullRequestQuery(token).filters;
    return replaced.some((key) => filters[key] !== undefined);
  };
  const cuts = [...query.matchAll(QUERY_TOKEN)].filter((match) => removes(match[0]));
  return {
    // Cut by source span so text the tokenizer skips, like an unclosed quote, stays as typed.
    query:
      cuts.length === 0
        ? query
        : cuts
            .reduceRight(
              (rest, match) =>
                rest.slice(0, match.index) + rest.slice(match.index + match[0].length).trimStart(),
              query,
            )
            .trim(),
    filters: {
      ...next,
      author: changed("author") ? next.author : menuFilters.author,
      draft: changed("draft") ? next.draft : menuFilters.draft,
      review: changed("review") ? next.review : menuFilters.review,
      checks: changed("checks") ? next.checks : menuFilters.checks,
    },
  };
}
