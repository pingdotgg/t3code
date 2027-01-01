import type { OrchestrationV2FileSearchResult } from "@t3tools/contracts/orchestrationV2";
import { groupFileSearchResults } from "@t3tools/client-runtime/work-log/item-detail";
import { splitSearchText, type SearchRange } from "@t3tools/shared/paletteSearch";
import { useGT, plural, part as gtPart } from "gt-react";

import { formatWorkspaceRelativePath } from "../../filePathDisplay";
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
  lines: ReadonlyArray<string>,
): RegExp | undefined {
  if (!pattern?.trim() || !backtracksSafely(pattern)) return undefined;
  try {
    const caseSensitive = compilePattern(pattern, "g");
    const ignoreCase = compilePattern(pattern, "gi");
    const ignoredCase = lines.some(
      (text) =>
        matchRanges(text, caseSensitive).length === 0 && matchRanges(text, ignoreCase).length > 0,
    );
    return ignoredCase ? ignoreCase : caseSensitive;
  } catch {
    return undefined;
  }
}

function visibleLine(line: string) {
  const trimmedStart = line.trimStart();
  return { text: trimmedStart.trimEnd(), offset: line.length - trimmedStart.length };
}

// Ranges are in the trimmed preview's coordinates. Matching the original line keeps anchors like
// `^ {2}` working; a line only over the limit because of indentation matches its visible text.
function matchRanges(line: string, matcher: RegExp | undefined): ReadonlyArray<SearchRange> {
  const { text, offset } = visibleLine(line);
  if (!matcher || text.length > MAX_HIGHLIGHTED_LINE_CHARS) return [];
  const [source, shift] = line.length > MAX_HIGHLIGHTED_LINE_CHARS ? [text, 0] : [line, offset];
  const ranges: SearchRange[] = [];
  for (const match of source.matchAll(matcher)) {
    const start = Math.max(0, match.index - shift);
    const end = Math.min(text.length, match.index + match[0].length - shift);
    if (start >= end) continue;
    ranges.push({ start, end });
    if (ranges.length === MAX_HIGHLIGHTS_PER_LINE) break;
  }
  return ranges;
}

function MatchedLine(props: { readonly text: string; readonly matcher: RegExp | undefined }) {
  const { text } = visibleLine(props.text);
  const ranges = matchRanges(props.text, props.matcher);
  if (ranges.length === 0) return text;
  return splitSearchText(text, ranges).map((part) =>
    part.highlighted ? (
      <mark key={part.start} className="rounded-xs bg-warning/20 text-foreground">
        {part.text}
      </mark>
    ) : (
      part.text
    ),
  );
}

const resultsClassName = cn("max-h-96 overflow-y-auto", fileToolResultTextClassName);

export function FileSearchResults(props: {
  readonly pattern: string | undefined;
  readonly results: ReadonlyArray<OrchestrationV2FileSearchResult>;
  readonly workspaceRoot: string | undefined;
}) {
  const gt = useGT();
  // Formatting can give config.py and demo/config.py the same label in a workspace named demo.
  // Show the original file names only for groups whose labels collide.
  const labelCounts = new Map<string, number>();
  const groups = groupFileSearchResults(props.results).map((group) => {
    const label = formatWorkspaceRelativePath(group.fileName, props.workspaceRoot);
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    return { ...group, label };
  });
  const displayPath = (group: (typeof groups)[number]) =>
    labelCounts.get(group.label) === 1 ? group.label : group.fileName;
  if (props.results.every((result) => result.line === undefined && !result.preview?.trim())) {
    return (
      <ul aria-keyshortcuts="Space Shift+Space" className={cn("list-none", resultsClassName)}>
        {groups.map((group) => (
          <li key={group.fileName} className="wrap-anywhere">
            <FileToolResultPath path={displayPath(group)} />
          </li>
        ))}
      </ul>
    );
  }

  const matcher = patternMatcher(
    props.pattern,
    props.results.flatMap((result) => (result.line === undefined ? [] : [result.preview ?? ""])),
  );
  return (
    <div
      aria-keyshortcuts="Space Shift+Space"
      className={cn("divide-y divide-border/60", fileToolResultFrameClassName, resultsClassName)}
    >
      {groups.map((group) => {
        const lines = group.results.filter((result) => result.line !== undefined);
        const notes = group.results.flatMap((result) =>
          result.line === undefined && result.preview?.trim() ? [result.preview.trimEnd()] : [],
        );
        const [firstNote] = notes;
        const inlineNote =
          lines.length === 0 &&
          notes.length === 1 &&
          firstNote !== undefined &&
          !firstNote.includes("\n");
        return (
          <section key={group.fileName} className="min-w-0 px-2.5 py-1.5">
            <div className="flex min-w-0 items-baseline gap-2">
              <FileToolResultPath
                path={displayPath(group)}
                className="min-w-0 truncate whitespace-pre"
              />
              {lines.length > 1 ? (
                <span className="shrink-0 text-muted-foreground/60 tabular-nums">
                  {gt`${plural(
                    { count: lines.length },
                    {
                      one: gtPart`${{ count: lines.length }} match`,
                      other: gtPart`${{ count: lines.length }} matches`,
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
                    <span
                      dir="ltr"
                      className="line-clamp-3 break-words whitespace-pre-wrap text-muted-foreground"
                    >
                      <MatchedLine text={result.preview ?? ""} matcher={matcher} />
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
    </div>
  );
}
