import {
  renderTokenLines,
  type DiffsHighlighter,
  type DiffsThemeNames,
  type ThemedToken,
  type TokensResult,
} from "@pierre/diffs";

export type HighlightedLines = ReturnType<typeof renderTokenLines>;
export type HighlightedRoot = { type: "root"; children: HighlightedLines };

function resolveHighlightRootStyle(result: TokensResult): string | undefined {
  return result.rootStyle === false
    ? undefined
    : (result.rootStyle ??
        [
          result.fg != null ? `color:${result.fg}` : "",
          result.bg != null ? `background-color:${result.bg}` : "",
        ]
          .filter(Boolean)
          .join(";"));
}

export function buildHighlightedDocument(
  rootStyle: string | undefined,
  lines: HighlightedLines,
): HighlightedRoot {
  return {
    type: "root" as const,
    children: [
      {
        type: "element" as const,
        tagName: "pre",
        properties: {
          class: "diffs",
          style: rootStyle,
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

function highlightedDocument(
  result: TokensResult,
  lines = renderTokenLines(result.tokens, {}),
): HighlightedRoot {
  return buildHighlightedDocument(resolveHighlightRootStyle(result), lines);
}

export function highlightCodeToHast(
  highlighter: DiffsHighlighter,
  code: string,
  language: string,
  theme: DiffsThemeNames,
) {
  return highlightedDocument(highlighter.codeToTokens(code, { lang: language, theme }));
}

export interface IncrementalHighlightDelta {
  readonly reset: boolean;
  readonly rootStyle: string | undefined;
  readonly stableLines: HighlightedLines;
  readonly unstableLines: HighlightedLines;
}

export interface IncrementalHighlightStream {
  readonly update: (code: string) => IncrementalHighlightDelta;
  readonly dispose: () => void;
}

function fullHighlightLines(
  highlighter: DiffsHighlighter,
  code: string,
  language: string,
  theme: DiffsThemeNames,
  fallbackToPlainText: boolean,
): { readonly rootStyle: string | undefined; readonly lines: HighlightedLines } {
  let result: TokensResult;
  if (fallbackToPlainText) {
    try {
      result = highlighter.codeToTokens(code, { lang: language, theme });
    } catch {
      result = highlighter.codeToTokens(code, { lang: "text", theme });
    }
  } else {
    result = highlighter.codeToTokens(code, { lang: language, theme });
  }
  return {
    rootStyle: resolveHighlightRootStyle(result),
    lines: renderTokenLines(result.tokens, {}),
  };
}

export function createIncrementalHighlightStream(
  highlighter: DiffsHighlighter,
  language: string,
  theme: DiffsThemeNames,
  options: { readonly fallbackToPlainText?: boolean } = {},
): IncrementalHighlightStream {
  const fallbackToPlainText = options.fallbackToPlainText === true;
  const tokenizerOptions = { lang: language, theme };
  let rootStyle: string | undefined;
  let tokenizer: ReturnType<DiffsHighlighter["createStreamTokenizer"]> | undefined;
  let previous = "";

  function dispose() {
    tokenizer?.dispose();
    tokenizer = undefined;
    rootStyle = undefined;
    previous = "";
  }

  function update(code: string): IncrementalHighlightDelta {
    // ANSI and partial CRLF sequences need the full-source normalization path.
    if (language === "ansi" || code.includes("\r")) {
      dispose();
      const full = fullHighlightLines(highlighter, code, language, theme, fallbackToPlainText);
      return {
        reset: true,
        rootStyle: full.rootStyle,
        stableLines: full.lines,
        unstableLines: [],
      };
    }

    const needsReset = tokenizer === undefined || !code.startsWith(previous);
    if (needsReset) dispose();

    if (tokenizer === undefined) {
      let shell: TokensResult;
      if (fallbackToPlainText) {
        try {
          shell = highlighter.codeToTokens("", tokenizerOptions);
          tokenizer = highlighter.createStreamTokenizer(tokenizerOptions);
        } catch {
          const fallbackOptions = { lang: "text", theme };
          shell = highlighter.codeToTokens("", fallbackOptions);
          tokenizer = highlighter.createStreamTokenizer(fallbackOptions);
        }
      } else {
        // Created on first use so an unknown language throws inside the caller's fallback.
        shell = highlighter.codeToTokens("", tokenizerOptions);
        tokenizer = highlighter.createStreamTokenizer(tokenizerOptions);
      }
      rootStyle = resolveHighlightRootStyle(shell);
    }

    const tokenUpdate = tokenizer.enqueue(code.slice(previous.length));
    if (tokenUpdate instanceof Promise) {
      dispose();
      void tokenUpdate.catch(() => {});
      const full = fullHighlightLines(highlighter, code, language, theme, fallbackToPlainText);
      return {
        reset: true,
        rootStyle: full.rootStyle,
        stableLines: full.lines,
        unstableLines: [],
      };
    }

    previous = code;
    const stableLines: HighlightedLines = [];
    let line: ThemedToken[] = [];
    for (const token of tokenUpdate.stable) {
      if (token.content === "\n") {
        stableLines.push(...renderTokenLines([line], {}));
        line = [];
      } else {
        line.push(token);
      }
    }
    return {
      reset: needsReset,
      rootStyle,
      stableLines,
      unstableLines: renderTokenLines([tokenUpdate.unstable], {}),
    };
  }

  return { update, dispose };
}

export function createIncrementalHighlightedDocument(
  highlighter: DiffsHighlighter,
  language: string,
  theme: DiffsThemeNames,
) {
  const stream = createIncrementalHighlightStream(highlighter, language, theme);
  const completedLines: HighlightedLines = [];

  function dispose() {
    stream.dispose();
    completedLines.length = 0;
  }

  return Object.assign(
    (code: string) => {
      const delta = stream.update(code);
      if (delta.reset) completedLines.length = 0;
      completedLines.push(...delta.stableLines);
      // Completed line nodes retain their identity while the final line changes.
      return buildHighlightedDocument(delta.rootStyle, [...completedLines, ...delta.unstableLines]);
    },
    { dispose },
  );
}
