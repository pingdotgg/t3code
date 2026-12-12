import { msg, type Msg } from "gt-react";

export type GitHubQueryToken =
  | {
      readonly kind: "whitespace";
      readonly raw: string;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: "qualifier";
      readonly raw: string;
      readonly start: number;
      readonly end: number;
      readonly negated: boolean;
      readonly key: string;
      readonly value: string;
    }
  | {
      readonly kind: "text" | "operator" | "paren";
      readonly raw: string;
      readonly start: number;
      readonly end: number;
    };

export interface GitHubQuerySuggestion {
  readonly id: string;
  /** Text displayed on the left of the autocomplete row. */
  readonly label: string;
  /** Short hint displayed on the right of the autocomplete row. */
  readonly description: string | Msg;
  /** Replacement text for the active token slice (`replaceStart`..`replaceEnd`). */
  readonly insertText: string;
  /** When true, selecting inserts `key:` with no trailing space so value suggestions open right away. */
  readonly continuesValue: boolean;
  readonly kind: "qualifier" | "value";
  /** Optional swatch hex color (without `#`) for label suggestions. */
  readonly color?: string | null;
}

export interface GitHubQueryAutocompleteContext {
  readonly repos: ReadonlyArray<string>;
  readonly owners: ReadonlyArray<string>;
  readonly users: ReadonlyArray<string>;
  readonly labels: ReadonlyArray<{ readonly name: string; readonly color: string | null }>;
}

export interface GitHubQueryAutocompleteResult {
  readonly replaceStart: number;
  readonly replaceEnd: number;
  /** True when the caret sits inside an incomplete qualifier or keyword rather than whitespace. */
  readonly activeToken: boolean;
  readonly suggestions: ReadonlyArray<GitHubQuerySuggestion>;
}

interface QualifierSpec {
  readonly key: string;
  readonly description: string | Msg;
  readonly negatable?: boolean;
  readonly values?: ReadonlyArray<{ readonly value: string; readonly description: string | Msg }>;
  readonly dynamic?: "user" | "org" | "repo" | "actor" | "label";
}

const QUALIFIER_SPECS: ReadonlyArray<QualifierSpec> = [
  {
    key: "is",
    description: msg("Type or state (issue, open, closed)"),
    negatable: true,
    values: [
      { value: "issue", description: msg("Only issues (exclude pull requests)") },
      { value: "open", description: msg({ context: "GitHub issue query filter" })`Open issues` },
      {
        value: "closed",
        description: msg({ context: "GitHub issue query filter" })`Closed issues`,
      },
      { value: "locked", description: msg("Locked conversations") },
      { value: "unlocked", description: msg("Unlocked conversations") },
      { value: "public", description: msg("Public repositories") },
      { value: "private", description: msg("Private repositories") },
    ],
  },
  {
    key: "state",
    description: msg("Issue state (open, closed)"),
    values: [
      { value: "open", description: msg({ context: "GitHub issue query filter" })`Open issues` },
      {
        value: "closed",
        description: msg({ context: "GitHub issue query filter" })`Closed issues`,
      },
    ],
  },
  {
    key: "archived",
    description: msg("Repository archive status"),
    values: [
      { value: "false", description: msg("Exclude archived repositories") },
      { value: "true", description: msg("Only archived repositories") },
    ],
  },
  {
    key: "user",
    description: msg("All repositories owned by a user"),
    negatable: true,
    dynamic: "user",
  },
  {
    key: "org",
    description: msg("All repositories in an organization"),
    negatable: true,
    dynamic: "org",
  },
  {
    key: "repo",
    description: msg("Specific repository (owner/name)"),
    negatable: true,
    dynamic: "repo",
  },
  {
    key: "assignee",
    description: msg("Assigned to a user"),
    negatable: true,
    dynamic: "actor",
  },
  {
    key: "author",
    description: msg("Opened by a user"),
    negatable: true,
    dynamic: "actor",
  },
  {
    key: "mentions",
    description: msg("Mentioning a user"),
    negatable: true,
    dynamic: "actor",
  },
  {
    key: "involves",
    description: msg("Authored, assigned, mentioned, or commented"),
    negatable: true,
    dynamic: "actor",
  },
  {
    key: "label",
    description: msg("Filter by label"),
    negatable: true,
    dynamic: "label",
  },
  {
    key: "no",
    description: msg("Missing metadata (assignee, label, milestone)"),
    values: [
      { value: "assignee", description: msg("No assignee") },
      { value: "label", description: msg("No labels") },
      { value: "milestone", description: msg("No milestone") },
      { value: "project", description: msg("Not in a project") },
    ],
  },
  {
    key: "sort",
    description: msg("Sort order"),
    values: [
      { value: "updated-desc", description: msg("Recently updated") },
      { value: "updated-asc", description: msg("Least recently updated") },
      { value: "created-desc", description: msg({ context: "sort order" })`Newest` },
      { value: "created-asc", description: msg("Oldest") },
      { value: "comments-desc", description: msg("Most commented") },
      { value: "comments-asc", description: msg("Least commented") },
      { value: "reactions-+1-desc", description: msg("Most thumbs-up reactions") },
      { value: "interactions-desc", description: msg("Most interactions") },
    ],
  },
  {
    key: "comments",
    description: msg("Number of comments (>0, 0, >=5)"),
    values: [
      { value: ">0", description: msg("Has at least one comment") },
      { value: "0", description: msg("No comments") },
      { value: ">=5", description: msg("5 or more comments") },
      { value: ">=10", description: msg("10 or more comments") },
    ],
  },
  {
    key: "reason",
    description: msg("Close reason (completed, not-planned)"),
    values: [
      { value: "completed", description: msg("Closed as completed") },
      { value: "not-planned", description: msg("Closed as not planned") },
    ],
  },
  {
    key: "in",
    description: msg("Restrict text match to fields"),
    values: [
      { value: "title", description: msg("Search titles only") },
      { value: "body", description: msg("Search bodies only") },
      { value: "comments", description: msg("Search comments only") },
    ],
  },
  {
    key: "created",
    description: msg("Created date (e.g. >2026-01-01)"),
  },
  {
    key: "updated",
    description: msg("Updated date (e.g. >2026-01-01)"),
  },
];

const QUALIFIER_BY_KEY = new Map(QUALIFIER_SPECS.map((spec) => [spec.key, spec] as const));
const QUALIFIER_PATTERN = /^(-?)([a-zA-Z][a-zA-Z0-9_-]*):([\s\S]*)$/;
const BOOLEAN_OPERATORS = new Set(["AND", "OR", "NOT"]);
/** Parens closed within one word, as in `useStore()`, are text rather than a query group. */
const INLINE_PARENS_PATTERN = /\([^\s()"]*\)/y;

/** Splits `key:value` into its parts without breaking the value on spaces or parens. */
export function parseGitHubQualifier(
  raw: string,
): { readonly negated: boolean; readonly key: string; readonly value: string } | null {
  const match = QUALIFIER_PATTERN.exec(raw);
  if (match === null) return null;
  return { negated: match[1] === "-", key: match[2]!, value: match[3]! };
}

/**
 * Lossless tokenizer for GitHub issue search queries. Concatenating every token's `raw` reproduces
 * the exact input string, which keeps the syntax-highlighted backdrop aligned with the input caret.
 */
export function tokenizeGitHubQuery(input: string): ReadonlyArray<GitHubQueryToken> {
  const tokens: GitHubQueryToken[] = [];
  let index = 0;

  while (index < input.length) {
    if (/\s/.test(input[index]!)) {
      const start = index;
      while (index < input.length && /\s/.test(input[index]!)) index += 1;
      tokens.push({ kind: "whitespace", raw: input.slice(start, index), start, end: index });
      continue;
    }

    const start = index;
    if (input[index] === "(" || input[index] === ")") {
      index += 1;
      tokens.push({ kind: "paren", raw: input.slice(start, index), start, end: index });
      continue;
    }

    let inQuotes = false;
    while (index < input.length) {
      const ch = input[index]!;
      if (!inQuotes && /\s/.test(ch)) break;
      if (ch === "\\" && inQuotes && index + 1 < input.length) {
        index += 2;
        continue;
      }
      if (!inQuotes && ch === ")") break;
      if (!inQuotes && ch === "(") {
        INLINE_PARENS_PATTERN.lastIndex = index;
        const inline = INLINE_PARENS_PATTERN.exec(input);
        if (inline === null || input.slice(start, index) === "-") break;
        index += inline[0].length;
        continue;
      }
      if (ch === '"') inQuotes = !inQuotes;
      index += 1;
    }

    const raw = input.slice(start, index);
    const qualifier = parseGitHubQualifier(raw);
    if (qualifier !== null) {
      tokens.push({ kind: "qualifier", raw, start, end: index, ...qualifier });
      continue;
    }

    const isOperator = BOOLEAN_OPERATORS.has(raw) || (raw === "-" && input[index] === "(");
    tokens.push({ kind: isOperator ? "operator" : "text", raw, start, end: index });
  }

  return tokens;
}

function formatQualifierValue(value: string): string {
  if (!/[\s"()]/.test(value)) return value;
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function uniqueCaseInsensitive(values: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function valueSuggestionsFor(
  spec: QualifierSpec,
  prefix: string,
  typedValue: string,
  context: GitHubQueryAutocompleteContext,
): ReadonlyArray<GitHubQuerySuggestion> {
  const needle = typedValue.replace(/^"/, "").replace(/"$/, "").toLowerCase();
  const candidates: Array<{
    readonly value: string;
    readonly displayValue?: string;
    readonly description: string | Msg;
    readonly color?: string | null;
  }> = [];

  if (spec.values) {
    for (const option of spec.values) {
      candidates.push(option);
    }
  } else if (spec.dynamic === "user") {
    candidates.push({ value: "@me", description: msg("Your GitHub repositories") });
    for (const owner of uniqueCaseInsensitive([...context.owners, ...context.users])) {
      if (owner.toLowerCase() === "@me") continue;
      candidates.push({ value: owner, description: msg("GitHub user or owner") });
    }
  } else if (spec.dynamic === "org") {
    for (const owner of uniqueCaseInsensitive(context.owners)) {
      candidates.push({ value: owner, description: msg("Organization or owner") });
    }
  } else if (spec.dynamic === "repo") {
    for (const repo of uniqueCaseInsensitive(context.repos)) {
      candidates.push({ value: repo, description: msg("Repository") });
    }
  } else if (spec.dynamic === "actor") {
    candidates.push({ value: "@me", description: msg("Signed-in GitHub user") });
    for (const user of uniqueCaseInsensitive([...context.users, ...context.owners])) {
      if (user.toLowerCase() === "@me") continue;
      candidates.push({ value: user, description: msg("GitHub user") });
    }
  } else if (spec.dynamic === "label") {
    const seen = new Set<string>();
    for (const label of context.labels) {
      const name = label.name.trim();
      const key = name.toLowerCase();
      if (!name || seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        value: formatQualifierValue(name),
        displayValue: name,
        description: msg({ context: "GitHub issue query filter" })`Label`,
        color: label.color,
      });
    }
  }

  // Once the user has typed an exact matching value, dismiss so Enter submits verbatim.
  // An unclosed quote is still incomplete, so keep offering its completion.
  const isValueComplete =
    !typedValue.startsWith('"') || (typedValue.length >= 2 && typedValue.endsWith('"'));
  if (
    isValueComplete &&
    needle.length > 0 &&
    candidates.some((candidate) => {
      const display = (candidate.displayValue ?? candidate.value).toLowerCase();
      return display === needle || candidate.value.toLowerCase() === needle;
    })
  ) {
    return [];
  }

  const prefixMatches: typeof candidates = [];
  const substringMatches: typeof candidates = [];
  for (const candidate of candidates) {
    const display = (candidate.displayValue ?? candidate.value).toLowerCase();
    const raw = candidate.value.toLowerCase();
    if (needle.length === 0 || display.startsWith(needle) || raw.startsWith(needle)) {
      prefixMatches.push(candidate);
    } else if (display.includes(needle) || raw.includes(needle)) {
      substringMatches.push(candidate);
    }
  }

  return [...prefixMatches, ...substringMatches].slice(0, 8).map((candidate) => ({
    id: `value:${prefix}${candidate.value}`,
    label: `${prefix}${candidate.displayValue ?? candidate.value}`,
    description: candidate.description,
    insertText: `${prefix}${candidate.value} `,
    continuesValue: false,
    kind: "value" as const,
    ...(candidate.color === undefined ? {} : { color: candidate.color }),
  }));
}

/** Computes contextual GitHub query autocomplete suggestions for the current caret position. */
export function getGitHubQuerySuggestions(
  input: string,
  caret: number,
  context: GitHubQueryAutocompleteContext,
): GitHubQueryAutocompleteResult {
  const safeCaret = Math.max(0, Math.min(caret, input.length));
  const tokens = tokenizeGitHubQuery(input);
  const active = tokens.find(
    (token) =>
      token.kind !== "whitespace" &&
      token.kind !== "paren" &&
      safeCaret >= token.start &&
      safeCaret <= token.end,
  );

  if (active === undefined) {
    // A new term needs a space after a closed group.
    if (input[safeCaret - 1] === ")") {
      return {
        replaceStart: safeCaret,
        replaceEnd: safeCaret,
        activeToken: false,
        suggestions: [],
      };
    }
    const suggestions: GitHubQuerySuggestion[] = QUALIFIER_SPECS.slice(0, 8).map((spec) => ({
      id: `key:${spec.key}`,
      label: `${spec.key}:`,
      description: spec.description,
      insertText: `${spec.key}:`,
      continuesValue: true,
      kind: "qualifier",
    }));
    return { replaceStart: safeCaret, replaceEnd: safeCaret, activeToken: false, suggestions };
  }

  if (active.kind === "qualifier") {
    const colonPosition = active.start + (active.negated ? 1 : 0) + active.key.length;
    const spec = QUALIFIER_BY_KEY.get(active.key.toLowerCase());
    if (safeCaret > colonPosition && spec !== undefined) {
      const prefix = `${active.negated ? "-" : ""}${active.key}:`;
      return {
        replaceStart: active.start,
        replaceEnd: active.end,
        activeToken: true,
        suggestions: valueSuggestionsFor(spec, prefix, active.value, context),
      };
    }
    return {
      replaceStart: active.start,
      replaceEnd: active.end,
      activeToken: true,
      suggestions: [],
    };
  }

  if (active.kind === "operator") {
    return {
      replaceStart: active.start,
      replaceEnd: active.end,
      activeToken: true,
      suggestions: [],
    };
  }

  const negated = active.raw.startsWith("-");
  const keyNeedle = (negated ? active.raw.slice(1) : active.raw).toLowerCase();
  const prefix = negated ? "-" : "";
  const matchingSpecs = QUALIFIER_SPECS.filter(
    (spec) => (!negated || spec.negatable === true) && spec.key.startsWith(keyNeedle),
  );
  const fallbackSpecs =
    matchingSpecs.length > 0
      ? matchingSpecs
      : QUALIFIER_SPECS.filter(
          (spec) => (!negated || spec.negatable === true) && spec.key.includes(keyNeedle),
        );

  const suggestions: GitHubQuerySuggestion[] = fallbackSpecs.slice(0, 8).map((spec) => ({
    id: `key:${prefix}${spec.key}`,
    label: `${prefix}${spec.key}:`,
    description: spec.description,
    insertText: `${prefix}${spec.key}:`,
    continuesValue: true,
    kind: "qualifier",
  }));

  return { replaceStart: active.start, replaceEnd: active.end, activeToken: true, suggestions };
}

/** Applies a chosen autocomplete suggestion and returns the next query text and caret offset. */
export function applyGitHubQuerySuggestion(
  input: string,
  result: GitHubQueryAutocompleteResult,
  suggestion: GitHubQuerySuggestion,
): { readonly value: string; readonly caret: number } {
  const before = input.slice(0, result.replaceStart);
  const after = input.slice(result.replaceEnd);
  const insertText =
    suggestion.insertText.endsWith(" ") && /^[ )]/.test(after)
      ? suggestion.insertText.slice(0, -1)
      : suggestion.insertText;
  const value = `${before}${insertText}${after}`;
  const caret = before.length + insertText.length;
  return { value, caret };
}
