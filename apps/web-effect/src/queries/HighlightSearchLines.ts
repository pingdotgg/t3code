import type { DiffsHighlighter, SupportedLanguages } from "@pierre/diffs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { DIFF_THEMES, diffThemesFor, loadDiffs, PREFERRED_HIGHLIGHTER } from "../lib/pierreDiff.ts";
import { themeSyntaxChanges } from "../lib/syntaxTheme.ts";

export const SearchLineToken = Schema.Struct({
  content: Schema.String,
  offset: Schema.Number,
  color: Schema.optional(Schema.String),
  fontStyle: Schema.optional(Schema.Number),
});
export type SearchLineToken = typeof SearchLineToken.Type;

/** A line's key in the answer: the same text in the same file colours the same. */
export const searchLineKey = (line: { readonly path: string; readonly text: string }) =>
  `${line.path}\n${line.text}`;

/**
 * apps/web's HighlightedSearchLine: each content-search row's line coloured in the diff
 * palettes (the applied theme's syntax colours included), keyed by `searchLineKey`. A line whose
 * language can't load comes back plain. The lines colour again whenever the applied syntax
 * colours change or their palette finishes loading.
 */
export class HighlightSearchLines extends Query.StreamService<HighlightSearchLines>()(
  "palette/HighlightSearchLines",
  {
    args: {
      appearance: Schema.Literals(["dark", "light"]),
      lines: Schema.Array(Schema.Struct({ path: Schema.String, text: Schema.String })),
    },
    success: Schema.ReadonlyMap(Schema.String, Schema.Array(SearchLineToken)),
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ appearance, lines }) =>
      // Merged, so the syntax listener is in place before the first colouring finishes.
      Stream.merge(Stream.succeed(undefined), themeSyntaxChanges).pipe(
        Stream.mapEffect(() => colourLines(appearance, lines)),
      ),
    ),
  );
}

const colourLines = Effect.fn("HighlightSearchLines.colourLines")(function* (
  appearance: "dark" | "light",
  lines: ReadonlyArray<{ readonly path: string; readonly text: string }>,
) {
  const diffs = yield* loadDiffs;
  const theme = diffThemesFor(diffs, appearance).name;
  const highlighter = (lang: string) =>
    Effect.tryPromise({
      try: () =>
        diffs.getSharedHighlighter({
          themes: [DIFF_THEMES.dark, DIFF_THEMES.light, theme],
          langs: [lang as SupportedLanguages],
          preferredHighlighter: PREFERRED_HIGHLIGHTER,
        }),
      // A language that can't load leaves its lines plain.
      catch: () => lang,
    }).pipe(Effect.option);
  const loaded = new Map<string, DiffsHighlighter | undefined>();
  const answer = new Map<string, ReadonlyArray<SearchLineToken>>();
  for (const line of lines) {
    const key = searchLineKey(line);
    if (answer.has(key)) continue;
    const lang = diffs.getFiletypeFromFileName(line.path);
    if (!loaded.has(lang)) {
      const found = yield* highlighter(lang);
      loaded.set(lang, found._tag === "Some" ? found.value : undefined);
    }
    const tokens = tokenize(loaded.get(lang), line.text, lang, theme);
    if (tokens !== undefined) answer.set(key, tokens);
  }
  return answer;
});

function tokenize(
  highlighter: DiffsHighlighter | undefined,
  text: string,
  lang: string,
  theme: string,
): ReadonlyArray<SearchLineToken> | undefined {
  if (highlighter === undefined) return undefined;
  try {
    return highlighter.codeToTokens(text, { lang, theme }).tokens[0]?.map((token) => ({
      content: token.content,
      offset: token.offset,
      ...(token.color === undefined ? {} : { color: token.color }),
      ...(token.fontStyle === undefined ? {} : { fontStyle: token.fontStyle }),
    }));
  } catch {
    return undefined;
  }
}
