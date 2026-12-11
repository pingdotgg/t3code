import type { OrchestrationV2FileSearchResult } from "@t3tools/contracts";
import { groupFileSearchResults } from "@t3tools/client-runtime/work-log/item-detail";
import { splitSearchText, type SearchRange } from "@t3tools/shared/paletteSearch";
import { useGT, plural, part as gtPart } from "gt-react";
import { startTransition, useState } from "react";

import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { observeIntersection } from "../../lib/observeIntersection";
import { cn } from "../../lib/utils";
import {
  FileToolResultPath,
  fileToolResultFrameClassName,
  fileToolResultGridClassName,
  fileToolResultLineNumberClassName,
  fileToolResultTextClassName,
} from "./FileToolResult";

const MAX_HIGHLIGHTS_PER_LINE = 20;
const MAX_HIGHLIGHTED_LINE_CHARS = 1_000;
const MAX_CASE_DETECT_SAMPLE_LINES = 100;
const PROGRESSIVE_RESULTS_THRESHOLD = 150;
const INITIAL_VISIBLE_ROWS = 150;
const ROWS_PER_REVEAL = 100;
const SENTINEL_ROOT_MARGIN_PX = 240;

// JavaScript backtracks where ripgrep runs in linear time, and the work multiplies with every
// quantifier and alternation. One quantifier (not on a group) and three `|` keep a match within
// about 8·n² steps; other patterns could hang rendering, so they go unhighlighted.
function backtracksSafely(pattern: string) {
  const unescaped = pattern.replace(/\\./g, "");
  return (
    (unescaped.match(/[*+?{]/g) ?? []).length <= 1 &&
    (unescaped.match(/\|/g) ?? []).length <= 3 &&
    !/\)[*+{]/.test(unescaped)
  );
}

// ripgrep reads patterns by code point, as JavaScript's `u` flag does: `.` and classes keep an
// emoji whole and `\p{…}` works. Patterns only valid without it, like `\-`, still highlight.
function compilePattern(pattern: string, flags: string) {
  try {
    return new RegExp(pattern, `${flags}u`);
  } catch {
    return new RegExp(pattern, flags);
  }
}

// Provider patterns are ripgrep regexes; JavaScript reads most of them the same way. Every
// matched line is known to match, so when the case-sensitive form misses one the search
// was case-insensitive. A pattern JavaScript can't parse just goes unhighlighted.
function patternMatcher(
  pattern: string | undefined,
  visibleGroups: ReadonlyArray<VisibleSearchGroup>,
): RegExp | undefined {
  if (!pattern?.trim() || !backtracksSafely(pattern)) return undefined;
  try {
    const caseSensitive = compilePattern(pattern, "g");
    const ignoreCase = compilePattern(pattern, "gi");
    let sampled = 0;
    for (const group of visibleGroups) {
      for (const result of group.lines) {
        const text = result.preview?.trim() ?? "";
        if (text.length === 0 || text.length > MAX_HIGHLIGHTED_LINE_CHARS) continue;
        if (
          matchRanges(text, caseSensitive).length === 0 &&
          matchRanges(text, ignoreCase).length > 0
        ) {
          return ignoreCase;
        }
        sampled += 1;
        if (sampled >= MAX_CASE_DETECT_SAMPLE_LINES) return caseSensitive;
      }
    }
    return caseSensitive;
  } catch {
    return undefined;
  }
}

function matchRanges(text: string, matcher: RegExp | undefined): ReadonlyArray<SearchRange> {
  if (!matcher || text.length > MAX_HIGHLIGHTED_LINE_CHARS) return [];
  const ranges: SearchRange[] = [];
  for (const match of text.matchAll(matcher)) {
    if (match[0].length === 0) continue;
    ranges.push({ start: match.index, end: match.index + match[0].length });
    if (ranges.length === MAX_HIGHLIGHTS_PER_LINE) break;
  }
  return ranges;
}

function MatchedLine(props: { readonly text: string; readonly matcher: RegExp | undefined }) {
  const ranges = matchRanges(props.text, props.matcher);
  if (ranges.length === 0) return props.text;
  return splitSearchText(props.text, ranges).map((part) =>
    part.highlighted ? (
      <mark key={part.start} className="rounded-xs bg-warning/20 text-foreground">
        {part.text}
      </mark>
    ) : (
      part.text
    ),
  );
}

interface VisibleSearchGroup {
  readonly fileName: string;
  readonly totalLines: number;
  readonly lines: ReadonlyArray<OrchestrationV2FileSearchResult>;
  readonly notes: ReadonlyArray<string>;
}

function sliceVisibleGroups(
  groups: ReturnType<typeof groupFileSearchResults>,
  rowBudget: number | null,
): { readonly groups: ReadonlyArray<VisibleSearchGroup>; readonly hasMore: boolean } {
  const visible: VisibleSearchGroup[] = [];
  let remaining = rowBudget ?? Number.POSITIVE_INFINITY;
  let hasMore = false;

  for (let index = 0; index < groups.length; index += 1) {
    if (remaining <= 0) {
      hasMore = true;
      break;
    }
    const group = groups[index]!;
    const allLines = group.results.filter((result) => result.line !== undefined);
    const notes = group.results.flatMap((result) =>
      result.line === undefined && result.preview?.trim() ? [result.preview.trimEnd()] : [],
    );

    if (allLines.length === 0) {
      visible.push({ fileName: group.fileName, totalLines: 0, lines: allLines, notes });
      remaining -= Math.max(1, notes.length);
      continue;
    }

    if (allLines.length <= remaining) {
      visible.push({
        fileName: group.fileName,
        totalLines: allLines.length,
        lines: allLines,
        notes,
      });
      remaining -= allLines.length;
      continue;
    }

    visible.push({
      fileName: group.fileName,
      totalLines: allLines.length,
      lines: allLines.slice(0, remaining),
      notes: [],
    });
    remaining = 0;
    hasMore = true;
    break;
  }

  return { groups: visible, hasMore };
}

const resultsClassName = cn("max-h-96 overflow-y-auto", fileToolResultTextClassName);

export function FileSearchResults(props: {
  readonly pattern: string | undefined;
  readonly results: ReadonlyArray<OrchestrationV2FileSearchResult>;
  readonly workspaceRoot: string | undefined;
}) {
  const gt = useGT();
  const [revealed, setRevealed] = useState(() => ({
    results: props.results,
    count: INITIAL_VISIBLE_ROWS,
  }));

  const isProgressive = props.results.length > PROGRESSIVE_RESULTS_THRESHOLD;
  const visibleRowCount =
    revealed.results === props.results ? revealed.count : INITIAL_VISIBLE_ROWS;
  const groups = groupFileSearchResults(props.results);

  function revealMore() {
    const targetCount = Math.min(props.results.length, visibleRowCount + ROWS_PER_REVEAL);
    startTransition(() => {
      setRevealed((current) => {
        const base = current.results === props.results ? current.count : INITIAL_VISIBLE_ROWS;
        const next = Math.max(base, targetCount);
        return current.results === props.results && next === current.count
          ? current
          : { results: props.results, count: next };
      });
    });
  }

  function attachSentinel(node: HTMLElement | null) {
    const root = node?.parentElement;
    if (!node || !root) return;
    return observeIntersection(
      node,
      (entry) => {
        if (entry.isIntersecting) revealMore();
      },
      { root, rootMargin: `0px 0px ${SENTINEL_ROOT_MARGIN_PX}px 0px` },
    );
  }

  if (props.results.every((result) => result.line === undefined && !result.preview?.trim())) {
    const visibleFiles = isProgressive ? groups.slice(0, visibleRowCount) : groups;
    const hasMoreFiles = visibleFiles.length < groups.length;
    return (
      <ul
        className={cn("list-none", resultsClassName)}
        onScroll={
          hasMoreFiles
            ? (event) => {
                const element = event.currentTarget;
                if (
                  element.scrollHeight - element.scrollTop - element.clientHeight <=
                  SENTINEL_ROOT_MARGIN_PX
                ) {
                  revealMore();
                }
              }
            : undefined
        }
      >
        {visibleFiles.map(({ fileName }) => (
          <li key={fileName} className="wrap-anywhere">
            <FileToolResultPath path={formatWorkspaceRelativePath(fileName, props.workspaceRoot)} />
          </li>
        ))}
        {hasMoreFiles ? (
          <li key={visibleRowCount} ref={attachSentinel} aria-hidden className="h-px" />
        ) : null}
      </ul>
    );
  }

  const { groups: visibleGroups, hasMore } = sliceVisibleGroups(
    groups,
    isProgressive ? visibleRowCount : null,
  );
  const matcher = patternMatcher(props.pattern, visibleGroups);
  return (
    <div
      className={cn("divide-y divide-border/60", fileToolResultFrameClassName, resultsClassName)}
      onScroll={
        hasMore
          ? (event) => {
              const element = event.currentTarget;
              if (
                element.scrollHeight - element.scrollTop - element.clientHeight <=
                SENTINEL_ROOT_MARGIN_PX
              ) {
                revealMore();
              }
            }
          : undefined
      }
    >
      {visibleGroups.map((group) => {
        const { lines, notes, totalLines } = group;
        const [firstNote] = notes;
        const inlineNote =
          totalLines === 0 &&
          notes.length === 1 &&
          firstNote !== undefined &&
          !firstNote.includes("\n");
        return (
          <section key={group.fileName} className="min-w-0 px-2.5 py-1.5">
            <div className="flex min-w-0 items-baseline gap-2">
              <FileToolResultPath
                path={formatWorkspaceRelativePath(group.fileName, props.workspaceRoot)}
                className="min-w-0 truncate"
              />
              {totalLines > 1 ? (
                <span className="shrink-0 text-muted-foreground/60 tabular-nums">
                  {gt`${plural(
                    { count: totalLines },
                    {
                      one: gtPart`${{ count: totalLines }} match`,
                      other: gtPart`${{ count: totalLines }} matches`,
                    },
                  )}`}
                </span>
              ) : null}
              {inlineNote ? (
                <span className="shrink-0 text-muted-foreground/70">{firstNote}</span>
              ) : null}
            </div>
            {lines.length > 0 ? (
              <div className={cn("mt-0.5", fileToolResultGridClassName)}>
                {lines.map((result) => (
                  <div key={`${result.line}:${result.column ?? ""}`} className="contents">
                    <span
                      className={cn(fileToolResultLineNumberClassName, "text-muted-foreground/45")}
                    >
                      {result.line}
                    </span>
                    <span className="line-clamp-3 break-words whitespace-pre-wrap text-muted-foreground">
                      <MatchedLine text={result.preview?.trim() ?? ""} matcher={matcher} />
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
            {!inlineNote && notes.length > 0 ? (
              <pre className="mt-0.5 break-words whitespace-pre-wrap text-muted-foreground">
                {notes.join("\n")}
              </pre>
            ) : null}
          </section>
        );
      })}
      {hasMore ? (
        <div key={visibleRowCount} ref={attachSentinel} aria-hidden className="h-px" />
      ) : null}
    </div>
  );
}
