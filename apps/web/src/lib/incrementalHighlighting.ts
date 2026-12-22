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

export function createIncrementalHighlightedDocument(
  highlighter: DiffsHighlighter,
  language: string,
  theme: DiffsThemeNames,
  mode: "stream" | "shared" = "stream",
) {
  const options = { lang: language, theme };
  let shell: TokensResult | undefined;
  let tokenizer: ReturnType<DiffsHighlighter["createStreamTokenizer"]> | undefined;
  let previous = "";
  let completedLines: ReturnType<typeof renderTokenLines> = [];

  function dispose() {
    tokenizer?.dispose();
    tokenizer = undefined;
    previous = "";
    completedLines.length = 0;
  }

  return Object.assign(
    (code: string) => {
      // ANSI and partial CRLF sequences need the full-source normalization path.
      if (language === "ansi" || code.includes("\r")) {
        dispose();
        return highlightCodeToHast(highlighter, code, language, theme);
      }
      // Markdown adds a newline to the open line. The next chunk can extend that line.
      const input = code.endsWith("\n") ? code.slice(0, -1) : code;
      if (!input.startsWith(previous)) dispose();

      // Creating and cloning a Highlights stream for each block is costly on WebKit.
      // The shared lexer reads the provisional newline directly and reuses finished lines.
      if (mode === "shared" && highlighter.name === "highlights") {
        const result = highlighter.codeToTokens(code, options);
        const lines = completedLines.concat(
          renderTokenLines(result.tokens.slice(completedLines.length), {}),
        );
        completedLines = lines.slice(0, input === code ? -1 : -2);
        previous = input;
        return highlightedDocument(result, lines);
      }

      // Created on first use so an unknown language throws inside the caller's fallback.
      shell ??= highlighter.codeToTokens("", options);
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
