import type { OrchestrationV2FileSearchResult } from "@t3tools/contracts/orchestrationV2";
import { groupFileSearchResults } from "@t3tools/client-runtime/work-log/item-detail";
import { splitSearchText, type SearchRange } from "@t3tools/shared/paletteSearch";
import type * as Html from "effect/ui/html/Html";
import { msg, plural, part as gtPart, type M } from "gt-i18n";

import { formatWorkspaceRelativePath } from "../../domain/thread/timeline.ts";
import { FileToolResultPath, FILE_TOOL_RESULT_TEXT } from "./FileReadResult.ts";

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

/**
 * apps/web FileSearchResults: provider patterns are ripgrep regexes, which JavaScript reads mostly
 * the same way. Every listed line matched, so when the case-sensitive form misses one the search
 * ignored case, for every line. A pattern JavaScript can't parse goes unhighlighted.
 */
export function fileSearchMatcher(
  pattern: string,
  lines: ReadonlyArray<string>,
): RegExp | undefined {
  if (!pattern.trim() || !backtracksSafely(pattern)) return undefined;
  try {
    const caseSensitive = compilePattern(pattern, "g");
    const ignoreCase = compilePattern(pattern, "gi");
    const ignoredCase = lines.some(
      (text) =>
        fileSearchRanges(text, caseSensitive).length === 0 &&
        fileSearchRanges(text, ignoreCase).length > 0,
    );
    return ignoredCase ? ignoreCase : caseSensitive;
  } catch {
    return undefined;
  }
}

const visibleLine = (line: string) => {
  const trimmedStart = line.trimStart();
  return { text: trimmedStart.trimEnd(), offset: line.length - trimmedStart.length };
};

/**
 * Ranges in the trimmed preview's coordinates. Matching the original line keeps anchors like
 * `^ {2}` working; a line only over the limit because of indentation matches its visible text.
 */
export function fileSearchRanges(
  line: string,
  matcher: RegExp | undefined,
): ReadonlyArray<SearchRange> {
  const { text, offset } = visibleLine(line);
  if (!matcher || text.length > MAX_HIGHLIGHTED_LINE_CHARS) return [];
  const [source, shift] = line.length > MAX_HIGHLIGHTED_LINE_CHARS ? [text, 0] : [line, offset];
  const ranges: Array<SearchRange> = [];
  for (const match of source.matchAll(matcher)) {
    const start = Math.max(0, match.index - shift);
    const end = Math.min(text.length, match.index + match[0].length - shift);
    if (start >= end) continue;
    ranges.push({ start, end });
    if (ranges.length === MAX_HIGHLIGHTS_PER_LINE) break;
  }
  return ranges;
}

/** Whether the results carry matched lines or notes, which apps/web lists under each file. */
export function hasFileSearchLines(results: ReadonlyArray<OrchestrationV2FileSearchResult>) {
  return results.some((result) => result.line !== undefined || Boolean(result.preview?.trim()));
}

function matchedLine<Msg>(h: Html.H<Msg>, line: string, matcher: RegExp | undefined) {
  const { text } = visibleLine(line);
  const ranges = fileSearchRanges(line, matcher);
  if (ranges.length === 0) return text;
  return splitSearchText(text, ranges).map((part) =>
    part.highlighted
      ? h.mark
          .key(String(part.start))
          .class("rounded-xs bg-warning/20 text-foreground")
          .children(part.text)
      : part.text,
  );
}

/**
 * Each file's shown path. Formatting can give config.py and demo/config.py the same label in a
 * workspace named demo, so files whose labels collide keep their original names.
 */
export function fileSearchDisplayPaths(
  fileNames: ReadonlyArray<string>,
  workspaceRoot: string | undefined,
): ReadonlyArray<string> {
  const labels = fileNames.map((fileName) => formatWorkspaceRelativePath(fileName, workspaceRoot));
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return labels.map((label, index) =>
    counts.get(label) === 1 ? label : (fileNames[index] ?? label),
  );
}

const RESULTS = `max-h-96 overflow-y-auto ${FILE_TOOL_RESULT_TEXT}`;

/** apps/web FileSearchResults: a search's matched lines under each file, the matches marked. */
export function FileSearchResults<Msg>(
  h: Html.H<Msg>,
  m: M,
  options: {
    readonly pattern: string;
    readonly results: ReadonlyArray<OrchestrationV2FileSearchResult>;
    readonly workspaceRoot: string;
  },
) {
  const root = options.workspaceRoot || undefined;
  const groups = groupFileSearchResults(options.results);
  const paths = fileSearchDisplayPaths(
    groups.map((group) => group.fileName),
    root,
  );
  if (!hasFileSearchLines(options.results)) {
    // apps/web: Space and Shift+Space scroll the focused results.
    return h.ul
      .attr("aria-keyshortcuts", "Space Shift+Space")
      .class("list-none", RESULTS)
      .children(
        groups.map(({ fileName }, index) =>
          h.li
            .key(fileName)
            .class("wrap-anywhere")
            .children(FileToolResultPath(h, paths[index] ?? fileName)),
        ),
      );
  }
  const matcher = fileSearchMatcher(
    options.pattern,
    options.results.flatMap((result) => (result.line === undefined ? [] : [result.preview ?? ""])),
  );
  return h.div
    .attr("data-file-search-results", "")
    .attr("aria-keyshortcuts", "Space Shift+Space")
    .class("divide-y divide-border/60 rounded-md border border-border/70 bg-muted/45", RESULTS)
    .children(
      groups.map((group, index) => {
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
        return h.section
          .key(group.fileName)
          .class("min-w-0 px-2.5 py-1.5")
          .children(
            h.div.class("flex min-w-0 items-baseline gap-2").children(
              FileToolResultPath(
                h,
                paths[index] ?? group.fileName,
                "min-w-0 truncate whitespace-pre",
              ),
              lines.length > 1 &&
                h.span.class("shrink-0 text-muted-foreground/60 tabular-nums").children(
                  m(
                    msg`${plural(
                      { count: lines.length },
                      {
                        one: gtPart`${{ count: lines.length }} match`,
                        other: gtPart`${{ count: lines.length }} matches`,
                      },
                    )}`,
                  ),
                ),
              inlineNote && h.span.class("shrink-0 text-muted-foreground/70").children(firstNote),
            ),
            lines.length > 0 &&
              h.div.class("mt-0.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3").children(
                lines.map((result) =>
                  h.div
                    .key(`${result.line}:${result.column ?? ""}`)
                    .class("contents")
                    .children(
                      h.span
                        .class("text-right tabular-nums select-none text-muted-foreground/45")
                        .children(String(result.line)),
                      h.span
                        .attr("dir", "ltr")
                        .class("line-clamp-3 break-words whitespace-pre-wrap text-muted-foreground")
                        .children(matchedLine(h, result.preview ?? "", matcher)),
                    ),
                ),
              ),
            !inlineNote &&
              notes.length > 0 &&
              h.pre
                .class("mt-0.5 break-words whitespace-pre-wrap text-muted-foreground")
                .children(notes.join("\n")),
          );
      }),
    );
}
