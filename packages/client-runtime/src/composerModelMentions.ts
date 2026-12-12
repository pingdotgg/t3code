import { rankModelPickerSearch, type ModelPickerSearchableModel } from "./modelSearch.ts";

const COMPOSER_MODEL_MENTION_LIMIT = 8;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Mentions can't contain spaces, so `:`, `/` and `-` split words, as in `@gpt:traex`. */
function mentionSearchQueries(query: string): ReadonlyArray<string> {
  const spaced = query.toLowerCase().normalize("NFC").replace(/[:/]+/gu, " ").trim();
  const unhyphenated = spaced.replace(/-+/gu, " ").trim();
  // One letter would fill the menu with models and push files out of it.
  if (unhyphenated.replace(/\s+/gu, "").length < 2) return [];
  return unhyphenated === spaced ? [spaced] : [spaced, unhyphenated];
}

/** Returns the models matching an `@` mention, best first. A bare `@` matches none. */
export function rankComposerModelMentions<T>(
  candidates: ReadonlyArray<T>,
  query: string,
  toSearchable: (candidate: T) => ModelPickerSearchableModel,
): T[] {
  for (const words of mentionSearchQueries(query)) {
    // Every word must start a word of the model's names. Fuzzy hits would push files out of the `@` menu.
    const tokens = words
      .split(/\s+/u)
      .map((token) => new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}])${escapeRegExp(token)}`, "u"));
    const literal = candidates.filter((candidate) => {
      const model = toSearchable(candidate);
      const haystack = [
        model.name,
        model.shortName,
        model.slug,
        model.subProvider,
        model.driverKind,
        model.providerDisplayName,
      ]
        .join(" ")
        .toLowerCase()
        .normalize("NFC");
      return tokens.every((token) => token.test(haystack));
    });
    const ranked = rankModelPickerSearch(literal, words, toSearchable);
    if (ranked.length > 0) return ranked.slice(0, COMPOSER_MODEL_MENTION_LIMIT);
  }
  return [];
}

/** Prompt text naming a provider instance and model for the agent. No `@`, which the editor would turn into a file chip. */
export function formatComposerModelMention(instanceId: string, model: string): string {
  return `model:${instanceId}/${model}`;
}

export interface ComposerModelMentionOccurrence {
  readonly instanceId: string;
  readonly model: string;
  readonly source: string;
  readonly start: number;
  readonly end: number;
}

// Instance ids match ProviderInstanceId; model slugs may contain `/`, as in `opencode/anthropic/opus`.
// Keep `’` out of unconditional stops so interior apostrophes (`beta’preview`) stay intact unless paired with `‘`.
const SLUG_STOP_QUOTES = "“”‘«»„‟‹›＂＇〝〞〟";
const SCRIPT_CLAUSE_PUNCTUATION = "、。，；：！？｡､،؛؟۔";
const CLOSING_BRACKETS: Readonly<Record<string, string>> = {
  ")": "(",
  "]": "[",
  "）": "（",
  "］": "［",
  "｝": "｛",
  "」": "「",
  "』": "『",
  "】": "【",
  "》": "《",
  "〉": "〈",
  "〕": "〔",
  "〗": "〖",
  "〙": "〘",
  "〛": "〚",
  "｠": "｟",
  "｣": "｢",
};
const OPENING_BRACKETS = Object.values(CLOSING_BRACKETS).join("");
const NON_ASCII_OPENING_BRACKETS = Object.values(CLOSING_BRACKETS)
  .filter((char) => char > "\u007f")
  .join("");
const NON_ASCII_CLOSING_BRACKETS = Object.keys(CLOSING_BRACKETS)
  .filter((char) => char > "\u007f")
  .join("");
const START_BOUNDARY_CHARS = `\\s,(\\["'${SLUG_STOP_QUOTES}’${SCRIPT_CLAUSE_PUNCTUATION}${NON_ASCII_OPENING_BRACKETS}`;
const MODEL_MENTION_START_BOUNDARY = new RegExp(`^(?:$|[${START_BOUNDARY_CHARS}])`, "u");
const MODEL_MENTION_OPENER = new RegExp(
  `(?<=^|[${START_BOUNDARY_CHARS}])model:([a-zA-Z][a-zA-Z0-9_-]*)\\/`,
  "gu",
);
const ASCII_SLUG_STOP_CHAR = /^[\s,"']/u;
const SLUG_STOP_CHAR = new RegExp(`^[\\s,"'${SLUG_STOP_QUOTES}${SCRIPT_CLAUSE_PUNCTUATION}]`, "u");
const CHIP_CONFIRM_CHAR = new RegExp(
  `^[\\s…${SLUG_STOP_QUOTES}${SCRIPT_CLAUSE_PUNCTUATION}${NON_ASCII_CLOSING_BRACKETS}]`,
  "u",
);
const ASCII_SENTENCE_PUNCTUATION = ".;:!?";
const TRAILING_SENTENCE_PUNCTUATION = `${ASCII_SENTENCE_PUNCTUATION}…`;
const PROSE_TRAILING_PUNCTUATION = `${TRAILING_SENTENCE_PUNCTUATION}’`;
// LRM and RLM can open a paragraph whose first word runs against the text direction.
const LINK_START_BOUNDARY_CHARS = `${START_BOUNDARY_CHARS}\\u200E\\u200F`;
const LINK_STOP_CHARS = `\\s,"'${SLUG_STOP_QUOTES}${SCRIPT_CLAUSE_PUNCTUATION}${NON_ASCII_CLOSING_BRACKETS}`;
// Caps intermediate prefixes tried per mention; the full ASCII token is always tried, as on main.
const MAX_KNOWN_MODEL_CANDIDATES = 16;

export interface CollectComposerModelMentionsOptions {
  /**
   * When provided, prefers the longest configured model slug within the ASCII token span before
   * falling back to CJK/curly-quote prose boundaries, preserving custom IDs like `team：preview`
   * or `beta’`.
   */
  readonly isKnownModel?: ((instanceId: string, model: string) => boolean) | undefined;
}

/** Whether the character before `model:<instance>/<model>` opens a model reference. */
export function isComposerModelMentionStartBoundary(previousChar: string): boolean {
  return MODEL_MENTION_START_BOUNDARY.test(previousChar);
}

/** Whether the character after a parsed `model:<instance>/<model>` confirms it as a chip. */
export function isComposerModelMentionConfirmed(
  text: string,
  mention: Pick<ComposerModelMentionOccurrence, "start" | "end">,
): boolean {
  const next = text[mention.end] ?? "";
  if (next.length === 0) return false;
  if (CHIP_CONFIRM_CHAR.test(next)) return true;
  return next === "’" && text[mention.start - 1] === "‘";
}

function trimTrailingChars(text: string, slugStart: number, end: number, chars: string): number {
  let trimmed = end;
  while (trimmed > slugStart && chars.includes(text[trimmed - 1]!)) {
    trimmed -= 1;
  }
  return trimmed;
}

interface ScannedModelSlug {
  readonly proseEnd: number;
  readonly extendedEnds: ReadonlyArray<number>;
}

// Slugs like `foo(bar)`, `GPT-6.1-Sol[1m]`, `foo（bar）`, or `beta’preview` keep balanced brackets
// and interior apostrophes; prose wrapping them does not.
function scanModelSlug(
  text: string,
  slugStart: number,
  openingChar: string,
  expandForCatalog: boolean,
): ScannedModelSlug {
  let proseStop: number | undefined;
  const proseOpen: string[] = [];
  const asciiOpen: string[] = [];
  const candidates: number[] = [];
  const addCandidate = (index: number) => {
    if (index > slugStart && candidates.length < MAX_KNOWN_MODEL_CANDIDATES) {
      candidates.push(index);
    }
  };

  let rawEnd = text.length;
  for (let index = slugStart; index < text.length; index += 1) {
    const char = text[index]!;
    if (ASCII_SLUG_STOP_CHAR.test(char)) {
      rawEnd = index;
      break;
    }
    if (char === "(" || char === "[") {
      asciiOpen.push(char);
    } else if ((char === ")" || char === "]") && asciiOpen.pop() !== CLOSING_BRACKETS[char]) {
      rawEnd = index;
      break;
    }

    const isStop = SLUG_STOP_CHAR.test(char) || (char === "’" && openingChar === "‘");
    let isUnmatchedCloser = false;
    if (!isStop) {
      const opening = CLOSING_BRACKETS[char];
      if (OPENING_BRACKETS.includes(char)) {
        proseOpen.push(char);
      } else if (opening !== undefined) {
        if (proseOpen.length > 0 && proseOpen[proseOpen.length - 1] === opening) {
          proseOpen.pop();
        } else {
          isUnmatchedCloser = true;
        }
      }
    }

    if (isStop || isUnmatchedCloser) {
      if (proseStop === undefined) {
        proseStop = index;
        if (!expandForCatalog) {
          rawEnd = index;
          break;
        }
      }
      addCandidate(index);
    }

    // Stopping at the next mention keeps spaceless prose with many mentions linear.
    if (
      proseStop !== undefined &&
      index > proseStop &&
      text.startsWith("model:", index) &&
      isComposerModelMentionStartBoundary(text[index - 1] ?? "")
    ) {
      rawEnd = index;
      break;
    }
  }

  const proseEnd = trimTrailingChars(
    text,
    slugStart,
    proseStop ?? rawEnd,
    PROSE_TRAILING_PUNCTUATION,
  );

  if (!expandForCatalog) {
    return { proseEnd, extendedEnds: [] };
  }

  const ends = new Set<number>();
  const addTrimmedEnds = (stop: number) => {
    const trimmedAscii = trimTrailingChars(text, slugStart, stop, ASCII_SENTENCE_PUNCTUATION);
    if (trimmedAscii > proseEnd) ends.add(trimmedAscii);
    // Step through trailing `…` / `’` runs so an ID ending in `…` or `’` still matches before prose punctuation.
    let cursor = trimmedAscii;
    let steps = 0;
    while (
      cursor > proseEnd &&
      steps < MAX_KNOWN_MODEL_CANDIDATES &&
      PROSE_TRAILING_PUNCTUATION.includes(text[cursor - 1]!)
    ) {
      cursor -= 1;
      steps += 1;
      if (cursor > proseEnd) ends.add(cursor);
    }
    const trimmedProse = trimTrailingChars(text, slugStart, stop, PROSE_TRAILING_PUNCTUATION);
    if (trimmedProse > proseEnd) ends.add(trimmedProse);
  };
  addTrimmedEnds(rawEnd);
  for (const stop of candidates) addTrimmedEnds(stop);

  return { proseEnd, extendedEnds: [...ends].sort((left, right) => right - left) };
}

/** Finds the `model:<instance>/<model>` references that `formatComposerModelMention` writes. */
export function collectComposerModelMentions(
  text: string,
  options?: CollectComposerModelMentionsOptions,
): ReadonlyArray<ComposerModelMentionOccurrence> {
  if (!text.includes("model:")) return [];
  const occurrences: ComposerModelMentionOccurrence[] = [];
  const isKnownModel = options?.isKnownModel;
  const opener = new RegExp(MODEL_MENTION_OPENER);
  for (let match = opener.exec(text); match !== null; match = opener.exec(text)) {
    const instanceId = match[1]!;
    const start = match.index;
    const slugStart = start + match[0].length;
    const { proseEnd, extendedEnds } = scanModelSlug(
      text,
      slugStart,
      text[start - 1] ?? "",
      isKnownModel !== undefined,
    );
    let end = proseEnd;
    if (isKnownModel) {
      for (const candidateEnd of extendedEnds) {
        if (isKnownModel(instanceId, text.slice(slugStart, candidateEnd))) {
          end = candidateEnd;
          break;
        }
      }
    }
    opener.lastIndex = end;
    if (end <= slugStart) continue;
    occurrences.push({
      instanceId,
      model: text.slice(slugStart, end),
      source: text.slice(start, end),
      start,
      end,
    });
  }
  return occurrences;
}

/**
 * Sorted candidate `model:<instance>/<model>` sources in `text`, including bounded ASCII-span
 * candidates past CJK/curly-quote prose stops so catalog prefilters never drop configured custom IDs.
 */
export function collectComposerModelMentionCandidates(text: string): ReadonlyArray<string> {
  if (!text.includes("model:")) return [];
  const sources = new Set<string>();
  const opener = new RegExp(MODEL_MENTION_OPENER);
  for (let match = opener.exec(text); match !== null; match = opener.exec(text)) {
    const start = match.index;
    const slugStart = start + match[0].length;
    const { proseEnd, extendedEnds } = scanModelSlug(text, slugStart, text[start - 1] ?? "", true);
    if (proseEnd > slugStart) sources.add(text.slice(start, proseEnd));
    for (const end of extendedEnds) sources.add(text.slice(start, end));
    opener.lastIndex = proseEnd;
  }
  return [...sources].sort();
}

/**
 * Builds an `isKnownModel` predicate from provider options, or `undefined` when no models are
 * loaded yet so callers can fall back to catalog-free matching.
 */
export function composerKnownModelMatcher(
  providers:
    | ReadonlyArray<{
        readonly instanceId: string;
        readonly models: ReadonlyArray<{ readonly slug: string }>;
      }>
    | null
    | undefined,
): ((instanceId: string, model: string) => boolean) | undefined {
  if (!providers || providers.length === 0) return undefined;
  const known = new Set<string>();
  for (const provider of providers) {
    for (const model of provider.models) {
      known.add(`${provider.instanceId}\u0000${model.slug}`);
    }
  }
  return known.size === 0
    ? undefined
    : (instanceId, model) => known.has(`${instanceId}\u0000${model}`);
}

/**
 * Confirmed model-mention spans for `restoreTrailingTokenSpace`. Uses exact catalog matches when
 * `options.isKnownModel` is provided (distinguishing an exact model ID ending in `…` from prose
 * ellipsis after a shorter ID), and otherwise preserves trailing space restoration for custom IDs
 * containing non-ASCII punctuation while keeping prose-bounded chips confirmed in place.
 */
export function collectComposerModelMentionsForTrailingRestore(
  text: string,
  options?: CollectComposerModelMentionsOptions,
): ReadonlyArray<Pick<ComposerModelMentionOccurrence, "start" | "end">> {
  if (!text.includes("model:")) return [];
  if (options?.isKnownModel) {
    return collectComposerModelMentions(text, options).filter((mention) =>
      isComposerModelMentionConfirmed(text, mention),
    );
  }
  const spans: Array<{ readonly start: number; readonly end: number }> = [];
  const opener = new RegExp(MODEL_MENTION_OPENER);
  for (let match = opener.exec(text); match !== null; match = opener.exec(text)) {
    const start = match.index;
    const slugStart = start + match[0].length;
    const { proseEnd, extendedEnds } = scanModelSlug(text, slugStart, text[start - 1] ?? "", true);
    for (const end of extendedEnds) {
      if (isComposerModelMentionConfirmed(text, { start, end })) {
        spans.push({ start, end });
      }
    }
    if (proseEnd > slugStart && isComposerModelMentionConfirmed(text, { start, end: proseEnd })) {
      spans.push({ start, end: proseEnd });
    }
    opener.lastIndex = proseEnd;
  }
  return spans;
}

/**
 * Pattern matching known `model:<instance>/<model>` sources in prose, compatible with JavaScript,
 * ICU (iOS), and `java.util.regex` (Android).
 */
export function composerModelMentionLinkPattern(sources: ReadonlyArray<string>): string | null {
  if (sources.length === 0) return null;
  const alternatives = [...new Set(sources)]
    .sort((left, right) => right.length - left.length)
    .map(escapeRegExp)
    .join("|");
  const model = `(?:${alternatives})`;
  const end = `[${PROSE_TRAILING_PUNCTUATION}\\])]*(?:$|[${LINK_STOP_CHARS}])`;
  // Only a paired ‘ lets ’ end a mention directly before more text, as in ‘model:codex/beta’继续.
  const quoted = `(?<=‘)${model}(?=[${TRAILING_SENTENCE_PUNCTUATION}]*’|${end})`;
  return `(?:${quoted}|(?<![^${LINK_START_BOUNDARY_CHARS}])${model}(?=${end}))`;
}
