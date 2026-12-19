import { use, type CSSProperties } from "react";

import { keyedLines, wordsOf } from "@t3tools/client-runtime/work-log/syntax-tokens";
import type {
  EmbeddedScript,
  SyntaxToken,
} from "@t3tools/client-runtime/work-log/embedded-scripts";

import { useDiffThemeName } from "../../lib/diffRendering";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";

const NO_EMBEDDED_SCRIPTS: ReadonlyArray<EmbeddedScript> = [];

let embeddedScriptsModule:
  | Promise<typeof import("@t3tools/client-runtime/work-log/embedded-scripts")>
  | undefined;
// Any static import of this module bundles its shell parser into every chat chunk; keep it lazy.
export function loadEmbeddedScripts() {
  embeddedScriptsModule ??= import("@t3tools/client-runtime/work-log/embedded-scripts");
  return embeddedScriptsModule;
}

function syntaxTokenStyle(token: SyntaxToken): CSSProperties {
  const fontStyle = token.fontStyle ?? 0;
  return {
    ...(token.color ? { color: token.color } : {}),
    ...(fontStyle & 1 ? { fontStyle: "italic" } : {}),
    ...(fontStyle & 2 ? { fontWeight: 700 } : {}),
    ...(fontStyle & 4 ? { textDecoration: "underline" } : {}),
  };
}

/** Suspends during grammar loading; use plain text as the Suspense fallback. */
export function HighlightedTokens({
  code,
  language,
  embedded = NO_EMBEDDED_SCRIPTS,
  theme,
  wordClassName,
}: {
  code: string;
  language: string;
  embedded?: ReadonlyArray<EmbeddedScript>;
  theme: "light" | "dark";
  wordClassName?: string;
}) {
  const themeName = useDiffThemeName(theme);
  const highlighter = use(getSyntaxHighlighterPromise(language));
  for (const script of embedded) use(getSyntaxHighlighterPromise(script.language));
  const tokenize = (text: string, lang: string) =>
    highlighter.codeToTokens(text, { lang, theme: themeName }).tokens;
  const tokens = tokenize(code, language);
  const lines = keyedLines(
    code,
    embedded.length === 0
      ? tokens
      : use(loadEmbeddedScripts()).withEmbeddedScripts(code, tokens, embedded, tokenize),
  );

  // The compiler requires JSX to recognize this component; `use` alone does not suffice.
  return (
    <>
      {lines.map(({ key, tokens, ending }) => (
        <span key={key}>
          {wordClassName
            ? wordsOf(tokens).map((part) =>
                typeof part === "string" ? (
                  part
                ) : (
                  <span key={part.key} className={wordClassName}>
                    {part.pieces.map((piece) => (
                      <span key={piece.key} style={syntaxTokenStyle(piece.token)}>
                        {piece.text}
                      </span>
                    ))}
                  </span>
                ),
              )
            : tokens.map((token) => (
                <span key={`${token.offset}:${token.content}`} style={syntaxTokenStyle(token)}>
                  {token.content}
                </span>
              ))}
          {ending}
        </span>
      ))}
    </>
  );
}
