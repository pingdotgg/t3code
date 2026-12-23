import { getFiletypeFromFileName } from "@pierre/diffs";
import type { ProjectContentMatch } from "@t3tools/contracts/project";
import { splitMatchedLine } from "@t3tools/client-runtime/project-content-search";
import { memo, Suspense, use, type CSSProperties } from "react";

import { useDiffThemeName, type DiffThemeName } from "~/lib/diffRendering";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";

import { RenderErrorBoundary } from "../RenderErrorBoundary";

interface Range {
  readonly start: number;
  readonly end: number;
}

interface CodeToken {
  readonly content: string;
  readonly offset: number;
  readonly color?: string;
  readonly fontStyle?: number;
}

function tokenStyle(token: CodeToken): CSSProperties {
  const fontStyle = token.fontStyle ?? 0;
  return {
    ...(token.color ? { color: token.color } : {}),
    ...(fontStyle & 1 ? { fontStyle: "italic" } : {}),
    ...(fontStyle & 2 ? { fontWeight: 700 } : {}),
    ...(fontStyle & 4 ? { textDecoration: "underline" } : {}),
  };
}

function HighlightedTokens(props: {
  readonly line: string;
  readonly ranges: ReadonlyArray<Range>;
  readonly tokens: ReadonlyArray<CodeToken>;
}) {
  let previousToken: CodeToken | undefined;
  let start = 0;
  return splitMatchedLine(props.line, props.ranges, props.tokens).map((run) => {
    if (run.token !== previousToken) start = run.token.offset;
    previousToken = run.token;
    const key = `${start}:${run.matched ? "match" : "code"}`;
    start += run.text.length;
    return run.matched ? (
      <mark
        className="rounded-xs bg-primary/25 text-inherit"
        key={key}
        style={tokenStyle(run.token)}
      >
        {run.text}
      </mark>
    ) : (
      <span key={key} style={tokenStyle(run.token)}>
        {run.text}
      </span>
    );
  });
}

function firstLineTokens(
  highlighter: Awaited<ReturnType<typeof getSyntaxHighlighterPromise>>,
  line: string,
  language: string,
  theme: DiffThemeName,
) {
  try {
    return highlighter.codeToTokens(line, { lang: language, theme }).tokens[0];
  } catch {
    return undefined;
  }
}

function SyntaxHighlightedTokens(props: {
  readonly line: string;
  readonly language: string;
  readonly ranges: ReadonlyArray<Range>;
  readonly theme: "light" | "dark";
}) {
  const theme = useDiffThemeName(props.theme);
  const highlighter = use(getSyntaxHighlighterPromise(props.language));
  const tokens = firstLineTokens(highlighter, props.line, props.language, theme);

  return tokens ? (
    <HighlightedTokens line={props.line} ranges={props.ranges} tokens={tokens} />
  ) : (
    <HighlightedTokens
      line={props.line}
      ranges={props.ranges}
      tokens={[{ content: props.line, offset: 0 }]}
    />
  );
}

export const HighlightedSearchLine = memo(function HighlightedSearchLine(props: {
  readonly match: ProjectContentMatch;
  readonly path: string;
  readonly theme: "light" | "dark";
}) {
  const ranges = props.match.matchRanges;
  const fallback = (
    <HighlightedTokens
      line={props.match.lineContent}
      ranges={ranges}
      tokens={[{ content: props.match.lineContent, offset: 0 }]}
    />
  );

  return (
    <RenderErrorBoundary fallback={fallback}>
      <Suspense fallback={fallback}>
        <SyntaxHighlightedTokens
          line={props.match.lineContent}
          language={getFiletypeFromFileName(props.path)}
          ranges={ranges}
          theme={props.theme}
        />
      </Suspense>
    </RenderErrorBoundary>
  );
});
