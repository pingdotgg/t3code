import { excludeOverlappingRanges } from "@t3tools/shared/composerInlineTokens";
import { foldSearchText } from "@t3tools/shared/path";
import { composerCodeBlockRanges } from "./composerEditor/codeFence.ts";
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

// Shared with patterns that ICU and java.util.regex read, so only syntax all three engines know.
const MENTION_OPENING = `\\s,(\\["'“‘`;
const MENTION_STOP = `[\\s,"'“”‘’]`;
// A custom slug may hold a curly quote, as in `team’s-model`: inside a word it ends nothing, unless it opens a possessive `’s`.
const CLOSING_CURLY_QUOTE = `[“”‘’](?:(?![A-Za-z0-9\\u00C0-\\u024F])|(?=s(?:$|${MENTION_STOP}|[.;:!?\\)\\]]+(?:$|${MENTION_STOP}))))`;

// Instance ids match ProviderInstanceId; model slugs may contain `/`, as in `opencode/anthropic/opus`.
const MODEL_MENTION_PATTERN = new RegExp(
  `(?<![^${MENTION_OPENING}])model:([a-zA-Z][a-zA-Z0-9_-]*)\\/((?:[^\\s,"'“”‘’]|(?!${CLOSING_CURLY_QUOTE})[“”‘’])+)`,
  "gu",
);
const SENTENCE_PUNCTUATION = ".;:!?";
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
  while (end > 0 && SENTENCE_PUNCTUATION.includes(slug[end - 1]!)) end -= 1;
  return slug.slice(0, end);
}

/** Regex source matching the known mention `sources` in message text, for native markdown renderers. */
export function modelMentionLinkPattern(sources: ReadonlyArray<string>): string {
  const alternatives = [...sources].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const end = `$|[\\s,"']|${CLOSING_CURLY_QUOTE}`;
  // LRM and RLM can open a paragraph whose first word runs against the text direction.
  return `(?<![^${MENTION_OPENING}\\u200E\\u200F])(?:${alternatives.join("|")})(?=${end}|[.;:!?\\)\\]]+(?=${end}))`;
}

/** Finds the `model:<instance>/<model>` references that `formatComposerModelMention` writes. */
export function collectComposerModelMentions(
  text: string,
): ReadonlyArray<ComposerModelMentionOccurrence> {
  if (!text.includes("model:")) return [];
  const occurrences: ComposerModelMentionOccurrence[] = [];
  for (const match of text.matchAll(MODEL_MENTION_PATTERN)) {
    const instanceId = match[1]!;
    const model = trimModelSlug(match[2]!);
    if (model.length === 0) continue;
    const start = match.index;
    const end = start + "model:".length + instanceId.length + 1 + model.length;
    occurrences.push({ instanceId, model, source: text.slice(start, end), start, end });
  }
  return occurrences;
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
    const label = labelFor(mention.source, mention);
    if (label === undefined) continue;
    result += text.slice(cursor, mention.start) + label;
    cursor = mention.end;
  }
  return result + text.slice(cursor);
}
