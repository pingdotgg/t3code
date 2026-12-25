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
) {
  const options = { lang: language, theme };
  let shell: TokensResult | undefined;
  let tokenizer: ReturnType<DiffsHighlighter["createStreamTokenizer"]> | undefined;
  let previous = "";
  // Each stream tokenizer holds a WebAssembly instance, and browsers run out near a hundred. Most
  // fences arrive whole, so one gets a tokenizer only once its code changes, and `last` lets a
  // disposed fence keep returning its final document without creating a new tokenizer.
  let last: { code: string; document: ReturnType<typeof highlightCodeToHast> } | undefined;
  const completedLines: ReturnType<typeof renderTokenLines> = [];

  function dispose() {
    tokenizer?.dispose();
    tokenizer = undefined;
    previous = "";
    completedLines.length = 0;
  }

  return Object.assign(
    (code: string) => {
      if (last !== undefined && last.code === code) {
        return last.document;
      }
      // ANSI and partial CRLF sequences need the full-source normalization path.
      if (language === "ansi" || code.includes("\r")) {
        dispose();
        const document = highlightCodeToHast(highlighter, code, language, theme);
        last = { code, document };
        return document;
      }
      if (last === undefined) {
        const document = highlightCodeToHast(highlighter, code, language, theme);
        last = { code, document };
        return document;
      }
      // A streaming fence ends its open line with a newline the next chunk moves past, so the
      // tokenizer takes the text before it and a throwaway clone renders the newline.
      const input = code.endsWith("\n") ? code.slice(0, -1) : code;
      if (!input.startsWith(previous)) dispose();
      // Created on first use so an unknown language throws inside the caller's fallback.
      shell ??= highlighter.codeToTokens("", options);
      tokenizer ??= highlighter.createStreamTokenizer(options);
      const update = tokenizer.enqueue(input.slice(previous.length));
      if (update instanceof Promise) {
        dispose();
        void update.catch(() => {});
        const document = highlightCodeToHast(highlighter, code, language, theme);
        last = { code, document };
        return document;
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
          const document = highlightCodeToHast(highlighter, code, language, theme);
          last = { code, document };
          return document;
        }
        tail = [end.stable.slice(0, -1), end.unstable];
      }
      // Completed line nodes retain their identity while the final line changes.
      const document = highlightedDocument(shell, [
        ...completedLines,
        ...renderTokenLines(tail, {}),
      ]);
      last = { code, document };
      return document;
    },
    { dispose },
  );
}
