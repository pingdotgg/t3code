import {
  renderTokenLines,
  type DiffsHighlighter,
  type DiffsThemeNames,
  type ThemedToken,
  type TokensResult,
} from "@pierre/diffs";

function highlightedDocument(
  result: TokensResult,
  lines = renderTokenLines(result.tokens, {}),
): { type: "root"; children: ReturnType<typeof renderTokenLines> } {
  return {
    type: "root" as const,
    children: [
      {
        type: "element" as const,
        tagName: "pre",
        properties: {
          class: "diffs",
          style:
            result.rootStyle === false
              ? undefined
              : (result.rootStyle ??
                [
                  result.fg != null ? `color:${result.fg}` : "",
                  result.bg != null ? `background-color:${result.bg}` : "",
                ]
                  .filter(Boolean)
                  .join(";")),
          tabIndex: 0,
        },
        children: [
          {
            type: "element" as const,
            tagName: "code",
            properties: {},
            children: lines.flatMap((line, index) =>
              index === 0 ? [line] : [{ type: "text" as const, value: "\n" }, line],
            ),
          },
        ],
      },
    ],
  };
}

export function highlightCodeToHast(
  highlighter: DiffsHighlighter,
  code: string,
  language: string,
  theme: DiffsThemeNames,
) {
  return highlightedDocument(highlighter.codeToTokens(code, { lang: language, theme }));
}

/** Highlights' public entry, loaded lazily so streaming fences can edit their open line in place. */
export type HighlightsModule = typeof import("@pierre/highlights");

// Each live lexer retains its whole source, unlike the stream tokenizer's trimmed window.
const MAX_LIVE_SOURCE_LENGTH = 1 << 20;

export function createIncrementalHighlightedDocument(
  highlighter: DiffsHighlighter,
  language: string,
  theme: DiffsThemeNames,
  highlights?: HighlightsModule | null,
) {
  const options = { lang: language, theme };
  let shell: TokensResult | undefined;
  let tokenizer: ReturnType<DiffsHighlighter["createStreamTokenizer"]> | undefined;
  let previous = "";
  const completedLines: ReturnType<typeof renderTokenLines> = [];
  let lexer: InstanceType<HighlightsModule["LiveTokenizer"]> | undefined;
  let source = "";
  let lines: ReturnType<typeof renderTokenLines> = [];
  let document: ReturnType<typeof highlightedDocument> | undefined;

  function dispose() {
    tokenizer?.dispose();
    tokenizer = undefined;
    previous = "";
    completedLines.length = 0;
    lexer?.dispose();
    lexer = undefined;
    source = "";
    lines = [];
    document = undefined;
  }

  // A streaming fence ends its open line with a newline the next chunk moves past, so each
  // update replaces the text from the end of the previous source, minus that newline.
  function highlightLive(code: string, module: HighlightsModule, root: TokensResult) {
    if (lexer && document && code === source) return document;
    const base = source.endsWith("\n") ? source.slice(0, -1) : source;
    let firstLine = 0;
    if (lexer && code.startsWith(base)) {
      const last = lexer.lineCount - 1;
      const end = { line: last, character: lexer.getLineLength(last) };
      const start =
        base === source ? end : { line: last - 1, character: lexer.getLineLength(last - 1) };
      lexer.applyEdits([{ range: { start, end }, newText: code.slice(base.length) }]);
      firstLine = start.line;
    } else {
      const zed = highlighter.getTheme(theme).zed;
      if (zed == null) throw new Error(`Theme "${theme}" does not support Highlights`);
      lexer?.dispose();
      lexer = undefined;
      lexer = new module.LiveTokenizer({
        lang: module.isSupportedLanguage(language) ? language : "text",
        theme: zed,
        code,
      });
    }
    source = code;
    const changed: ThemedToken[][] = [];
    for (let line = firstLine; line < lexer.lineCount; line++) {
      changed.push(lexer.getLineTokens(line).tokens);
    }
    // Line nodes before the edited line retain their identity.
    lines = [...lines.slice(0, firstLine), ...renderTokenLines(changed, {})];
    document = highlightedDocument(root, lines);
    return document;
  }

  return Object.assign(
    (code: string) => {
      // ANSI and partial CRLF sequences need the full-source normalization path.
      if (language === "ansi" || code.includes("\r")) {
        dispose();
        return highlightCodeToHast(highlighter, code, language, theme);
      }
      // Created on first use so an unknown language throws inside the caller's fallback.
      shell ??= highlighter.codeToTokens("", options);
      if (
        highlights &&
        highlighter.name === "highlights" &&
        code.length <= MAX_LIVE_SOURCE_LENGTH
      ) {
        if (tokenizer) dispose();
        try {
          return highlightLive(code, highlights, shell);
        } catch (error) {
          dispose();
          throw error;
        }
      }
      if (lexer) dispose();
      // The tokenizer takes the text before the open line's newline and a throwaway clone
      // renders the newline.
      const input = code.endsWith("\n") ? code.slice(0, -1) : code;
      if (!input.startsWith(previous)) dispose();
      tokenizer ??= highlighter.createStreamTokenizer(options);
      const update = tokenizer.enqueue(input.slice(previous.length));
      if (update instanceof Promise) {
        dispose();
        void update.catch(() => {});
        return highlightCodeToHast(highlighter, code, language, theme);
      }
      previous = input;
      let line: ThemedToken[] = [];
      for (const token of update.stable) {
        if (token.content === "\n") {
          completedLines.push(...renderTokenLines([line], {}));
          line = [];
        } else line.push(token);
      }
      let tail = [update.unstable];
      if (input !== code) {
        const preview = tokenizer.clone();
        const end = preview.enqueue("\n");
        preview.dispose();
        if (end instanceof Promise) {
          void end.catch(() => {});
          return highlightCodeToHast(highlighter, code, language, theme);
        }
        tail = [end.stable.slice(0, -1), end.unstable];
      }
      // Completed line nodes retain their identity while the final line changes.
      return highlightedDocument(shell, [...completedLines, ...renderTokenLines(tail, {})]);
    },
    { dispose },
  );
}
