import type { DiffsHighlighter, SupportedLanguages } from "@pierre/diffs";
import { commandHighlightLanguage } from "@t3tools/client-runtime/work-log/command-label";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { DIFF_THEMES, diffThemesFor, loadDiffs, PREFERRED_HIGHLIGHTER } from "../lib/pierreDiff.ts";
import { themeSyntaxChanges } from "../lib/syntaxTheme.ts";

/** A highlighter token, as client-runtime's SyntaxToken. */
export const ShellToken = Schema.Struct({
  content: Schema.String,
  offset: Schema.Number,
  color: Schema.optionalKey(Schema.String),
  fontStyle: Schema.optionalKey(Schema.Number),
});
export type ShellToken = typeof ShellToken.Type;

/**
 * apps/web's ShellCommandBlock colouring: a command's lines of tokens in the diff palettes, with
 * the scripts it embeds (`python -c`, heredocs) in their own language. Null when the grammar
 * can't load, so the command stays plain. Colours again when the applied syntax colours change.
 */
export class HighlightShellCommand extends Query.StreamService<HighlightShellCommand>()(
  "thread/HighlightShellCommand",
  {
    args: { appearance: Schema.Literals(["dark", "light"]), code: Schema.String },
    success: Schema.NullOr(Schema.Array(Schema.Array(ShellToken))),
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ appearance, code }) =>
      // Merged, so the syntax listener is in place before the first colouring finishes.
      Stream.merge(Stream.succeed(undefined), themeSyntaxChanges).pipe(
        Stream.mapEffect(() => colourCommand(appearance, code)),
      ),
    ),
  );
}

// Its shell parser (unbash) is large and only a command block needs it, so it loads with the
// highlighter instead of at startup.
let embeddedScriptsModule:
  | Promise<typeof import("@t3tools/client-runtime/work-log/embedded-scripts")>
  | undefined;
const loadEmbeddedScripts = Effect.promise(
  () => (embeddedScriptsModule ??= import("@t3tools/client-runtime/work-log/embedded-scripts")),
);

const colourCommand = Effect.fn("HighlightShellCommand.colourCommand")(function* (
  appearance: "dark" | "light",
  code: string,
) {
  const diffs = yield* loadDiffs;
  const { embeddedScripts, withEmbeddedScripts } = yield* loadEmbeddedScripts;
  const theme = diffThemesFor(diffs, appearance).name;
  // apps/web's getSyntaxHighlighterPromise: a language that can't load falls back to plain text.
  const load = (lang: string) =>
    Effect.tryPromise({
      try: () =>
        diffs.getSharedHighlighter({
          themes: [DIFF_THEMES.dark, DIFF_THEMES.light, theme],
          langs: [lang as SupportedLanguages],
          preferredHighlighter: PREFERRED_HIGHLIGHTER,
        }),
      catch: () => lang,
    });
  const highlighterFor = (lang: string): Effect.Effect<DiffsHighlighter, string> =>
    load(lang).pipe(Effect.catch(() => (lang === "text" ? Effect.fail(lang) : load("text"))));
  const language = commandHighlightLanguage(code);
  const embedded = language === "shellscript" ? embeddedScripts(code) : [];
  const highlighter = yield* Effect.option(highlighterFor(language));
  if (Option.isNone(highlighter)) return null;
  // The shared highlighter takes each embedded language before tokenizing.
  for (const script of embedded) yield* Effect.ignore(highlighterFor(script.language));
  const tokenize = (text: string, lang: string) =>
    highlighter.value.codeToTokens(text, { lang, theme }).tokens;
  // A grammar that fails on this command leaves it plain, as apps/web's error boundary does.
  return yield* Effect.try({
    try: () =>
      withEmbeddedScripts(code, tokenize(code, language), embedded, tokenize).map((line) =>
        line.map((token): ShellToken => ({
          content: token.content,
          offset: token.offset,
          ...(token.color === undefined ? {} : { color: token.color }),
          ...(token.fontStyle === undefined ? {} : { fontStyle: token.fontStyle }),
        })),
      ),
    catch: () => language,
  }).pipe(Effect.orElseSucceed(() => null));
});
