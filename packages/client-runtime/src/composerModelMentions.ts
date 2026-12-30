import { excludeOverlappingRanges } from "@t3tools/shared/composerInlineTokens";
import { foldSearchText } from "@t3tools/shared/path";
import { composerCodeBlockRanges } from "@t3tools/shared/composerCodeFence";
import { rankModelPickerSearch, type ModelPickerSearchableModel } from "./modelSearch.ts";

const COMPOSER_MODEL_MENTION_LIMIT = 8;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Mentions can't contain spaces, so `:`, `/` and `-` split words, as in `@gpt:traex`. */
function mentionSearchQueries(query: string): ReadonlyArray<string> {
  const spaced = foldSearchText(query).replace(/[:/]+/gu, " ").trim();
  const unhyphenated = spaced.replace(/-+/gu, " ").trim();
  // One letter would fill the menu with models and push files out of it.
  if (unhyphenated.replace(/\s+/gu, "").length < 2) return [];
  return unhyphenated === spaced ? [spaced] : [spaced, unhyphenated];
}

// Every word must start a word of the model's names. Fuzzy hits would push files out of the `@` menu.
function everyWordMatcher(words: string): (searchText: string) => boolean {
  const tokens = words
    .split(/\s+/u)
    .map((token) => new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}])${escapeRegExp(token)}`, "u"));
  return (searchText) => tokens.every((token) => token.test(searchText));
}

/** Tests a match's `searchText` against another query by the rule `rankComposerModelMentions` uses. */
export function composerModelMentionMatcher(query: string): (searchText: string) => boolean {
  const matchers = mentionSearchQueries(query).map(everyWordMatcher);
  return (searchText) => matchers.some((matches) => matches(searchText));
}

/** Returns the models matching an `@` mention, best first. A bare `@` matches none. */
export function rankComposerModelMentions<T>(
  candidates: ReadonlyArray<T>,
  query: string,
  toSearchable: (candidate: T) => ModelPickerSearchableModel,
): Array<{ readonly candidate: T; readonly searchText: string }> {
  for (const words of mentionSearchQueries(query)) {
    const matches = everyWordMatcher(words);
    const literal = candidates.flatMap((candidate) => {
      const model = toSearchable(candidate);
      const searchText = foldSearchText(
        [
          model.name,
          model.shortName,
          model.slug,
          model.subProvider,
          model.driverKind,
          model.providerDisplayName,
        ].join(" "),
      );
      return matches(searchText) ? [{ candidate, searchText }] : [];
    });
    const ranked = rankModelPickerSearch(literal, words, ({ candidate }) =>
      toSearchable(candidate),
    );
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
const INSTANCE_ID = "([a-zA-Z][a-zA-Z0-9_-]*)";
// LRM and RLM can precede a mention that runs against the text direction.
const DIRECTION_MARK = "[\\u200E\\u200F]";
// A curly quote that opens a mention ends it too, as a straight one does. Elsewhere it may belong to a custom slug.
// `(?=model:)` keeps the unbounded lookbehinds from running at every character.
const MODEL_MENTION_PATTERN = new RegExp(
  `(?=model:)(?:(?<![^\\s,(["'\\u200E\\u200F]${DIRECTION_MARK}*)model:${INSTANCE_ID}\\/([^\\s,"']+)` +
    `|(?<=“${DIRECTION_MARK}*)model:${INSTANCE_ID}\\/([^\\s,"'”]+)` +
    `|(?<=‘${DIRECTION_MARK}*)model:${INSTANCE_ID}\\/([^\\s,"'’]+))`,
  "gu",
);
const CURLY_TAIL = /[.;:!?]*(?:’s|[”’])$/u;
// Emphasis closing around a mention (`**ask model:codex/gpt**`) is no more part of it than a period.
const SLUG_TRAILING_CHARS = ".;:!?*~";
const CLOSING_BRACKETS: Readonly<Record<string, string>> = { ")": "(", "]": "[" };

// Slugs like `foo(bar)` or `GPT-6.1-Sol[1m]` keep balanced brackets; prose wrapping them does not.
function trimModelSlug(slug: string): string {
  let end = slug.length;
  const open: string[] = [];
  for (let index = 0; index < end; index += 1) {
    const char = slug[index]!;
    const opening = CLOSING_BRACKETS[char];
    if (char === "(" || char === "[") open.push(char);
    else if (opening !== undefined && open.pop() !== opening) end = index;
  }
  while (end > 0 && SLUG_TRAILING_CHARS.includes(slug[end - 1]!)) end -= 1;
  return slug.slice(0, end);
}

/** Finds the `model:<instance>/<model>` references that `formatComposerModelMention` writes. */
export function collectComposerModelMentions(
  text: string,
): ReadonlyArray<ComposerModelMentionOccurrence> {
  if (!text.includes("model:")) return [];
  const occurrences: ComposerModelMentionOccurrence[] = [];
  for (const match of text.matchAll(MODEL_MENTION_PATTERN)) {
    const instanceId = (match[1] ?? match[3] ?? match[5])!;
    const model = trimModelSlug((match[2] ?? match[4] ?? match[6])!);
    if (model.length === 0) continue;
    const start = match.index;
    const end = start + "model:".length + instanceId.length + 1 + model.length;
    occurrences.push({ instanceId, model, source: text.slice(start, end), start, end });
  }
  return occurrences;
}

/**
 * Whether whitespace or closing emphasis follows a mention, so the composer may draw its chip.
 * Until then `gpt-6` may be on the way to `gpt-6.1`.
 */
export function isModelMentionConfirmed(text: string, mention: { readonly end: number }): boolean {
  return /^(?:\s|\*|~~)/.test(text.slice(mention.end, mention.end + 2));
}

/**
 * The slugs a mention may name, longest first: as written, then without each closing curly quote
 * or `’s` that ends it. Only a catalog can tell `team’s` the model from the possessive of `team`.
 */
export function modelMentionSlugCandidates(model: string): ReadonlyArray<string> {
  const candidates = [model];
  for (let slug = model; CURLY_TAIL.test(slug);) {
    slug = slug.replace(CURLY_TAIL, "");
    if (slug.length === 0) break;
    candidates.push(slug);
  }
  return candidates;
}

/** `mention` under each of `modelMentionSlugCandidates`; a caller takes the first that is a known model. */
export function composerModelMentionCandidates(
  mention: ComposerModelMentionOccurrence,
): ReadonlyArray<ComposerModelMentionOccurrence> {
  const slugs = modelMentionSlugCandidates(mention.model);
  if (slugs.length === 1) return [mention];
  return slugs.map((model) => {
    const end = mention.end - (mention.model.length - model.length);
    return { ...mention, model, source: mention.source.slice(0, end - mention.start), end };
  });
}

/** The sorted sources of every model `text` may name, for looking them up in a catalog. */
export function composerModelMentionSources(text: string): ReadonlyArray<string> {
  return [
    ...new Set(
      collectComposerModelMentions(text).flatMap((mention) =>
        composerModelMentionCandidates(mention).map((candidate) => candidate.source),
      ),
    ),
  ].sort();
}

const LINK_TAIL = "(?:’s|[.;:!?*~\\)\\]”’])";

/**
 * Regex source matching the known mention `sources` where `collectComposerModelMentions` and its
 * candidates find them. Native text views run it, so it keeps to syntax ICU and java.util.regex share.
 */
export function modelMentionLinkPattern(sources: ReadonlyArray<string>): string {
  const known = [...sources]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  // ICU and java.util.regex need a bounded lookbehind. Past the bound, a known mention links.
  const closed = (open: string, close: string) =>
    `${LINK_TAIL}*(?<=${open}${DIRECTION_MARK}{0,8}model:[^\\s,"'${open}${close}]{1,256})${close}`;
  // apps/mobile's renderer ignores a pattern with a quantifier in its first lookbehind.
  const inWord = `[^\\s,(\\["'“‘\\u200E\\u200F]`;
  return `(?<!${inWord})(?<!${inWord}${DIRECTION_MARK}{1,8})(?:${known})(?=$|[\\s,"']|${LINK_TAIL}+(?=$|[\\s,"'])|${closed("“", "”")}|${closed("‘", "’")})`;
}

/** Leaves out mentions in fenced code blocks, where the web composer and sent messages show plain code. */
export function collectModelMentionsOutsideCodeBlocks(
  text: string,
): ReadonlyArray<ComposerModelMentionOccurrence> {
  const mentions = collectComposerModelMentions(text);
  if (mentions.length === 0) return mentions;
  return excludeOverlappingRanges(mentions, composerCodeBlockRanges(text));
}

/** Writes each model mention as its label, for one-line plain text; an unknown model stays raw. */
export function composerModelMentionsToPlainText(
  text: string,
  labelFor: (source: string, mention: ComposerModelMentionOccurrence) => string | undefined,
): string {
  let result = "";
  let cursor = 0;
  for (const mention of collectModelMentionsOutsideCodeBlocks(text)) {
    const write = (candidate: ComposerModelMentionOccurrence) => {
      const label = labelFor(candidate.source, candidate);
      if (label === undefined) return false;
      result += text.slice(cursor, candidate.start) + label;
      cursor = candidate.end;
      return true;
    };
    // The shorter candidates are costly to list for a long curly tail, and rarely needed.
    if (!write(mention)) composerModelMentionCandidates(mention).slice(1).some(write);
  }
  return result + text.slice(cursor);
}
