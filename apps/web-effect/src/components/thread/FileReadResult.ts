import type { FileReadExcerpt } from "@t3tools/client-runtime/work-log/item-detail";
import type * as Html from "effect/ui/html/Html";
import { msg, type M } from "gt-i18n";

import { formatWorkspaceRelativePath } from "../../domain/thread/timeline.ts";
import { FILE_READ_CHUNK_SIZE, MountFileReadHighlight } from "../../lib/fileReadHighlight.ts";

export const FILE_TOOL_RESULT_TEXT =
  "font-mono text-(length:--font-size-code,var(--text-2xs)) leading-relaxed select-text";
const LINE_NUMBER = "text-right tabular-nums select-none text-muted-foreground/80";

/**
 * apps/web FileToolResultPath: the folders muted before the file name. With `keepFileName` the
 * folders give way before the file name.
 */
export function FileToolResultPath<Msg>(
  h: Html.H<Msg>,
  path: string,
  className?: string,
  keepFileName = false,
) {
  const slash = path.lastIndexOf("/");
  return h.span
    .class(keepFileName && "flex min-w-0 items-baseline overflow-hidden", className)
    .children(
      slash >= 0 &&
        h.span
          .class("text-muted-foreground/70", keepFileName && "min-w-0 truncate [direction:rtl]")
          .children(h.bdi.attr("dir", "ltr").children(path.slice(0, slash + 1))),
      h.span
        .class("text-foreground/90", keepFileName && "max-w-full shrink-0 truncate")
        .children(path.slice(slash + 1)),
    );
}

/** apps/web FileReadResult: a read's lines with their numbers, coloured as they scroll in. */
export function FileReadResult<Msg>(
  h: Html.H<Msg>,
  m: M,
  options: {
    readonly excerpt: FileReadExcerpt;
    readonly workspaceRoot: string;
    readonly appearance: "dark" | "light";
  },
) {
  const { excerpt } = options;
  const lineStart = excerpt.startLine;
  const lineEnd = lineStart === null ? null : lineStart + excerpt.lines.length - 1;
  const chunkCount = Math.ceil(excerpt.lines.length / FILE_READ_CHUNK_SIZE);
  return h.section
    .key(`${excerpt.path}:${lineStart ?? ""}:${excerpt.lines.length}`)
    .class("rounded-md border border-border/70 bg-muted/45", FILE_TOOL_RESULT_TEXT)
    .children(
      h.div
        .class(
          "flex min-w-0 items-baseline justify-between gap-2 border-b border-border/60 px-2.5 py-1.5",
        )
        .children(
          h.span
            .class("min-w-0")
            .attr("title", excerpt.path)
            .children(
              FileToolResultPath(
                h,
                formatWorkspaceRelativePath(excerpt.path, options.workspaceRoot || undefined),
                undefined,
                true,
              ),
            ),
          lineStart !== null &&
            lineEnd !== null &&
            h.span
              .class("shrink-0 text-muted-foreground tabular-nums")
              .children(
                h.span
                  .attr("aria-hidden", "true")
                  .children(lineStart === lineEnd ? `L${lineStart}` : `L${lineStart}-${lineEnd}`),
                h.span
                  .class("sr-only")
                  .children(
                    lineStart === lineEnd
                      ? m(msg`Line ${{ lineStart }}`)
                      : m(msg`Lines ${{ lineStart }}–${{ lineEnd }}`),
                  ),
              ),
        ),
      h.div
        .attr("role", "region")
        .attr("aria-label", m(msg("File contents")))
        .attr("aria-keyshortcuts", "Space Shift+Space")
        .attr("tabindex", "0")
        .attr("dir", "ltr")
        .class(
          "max-h-64 cursor-text overflow-auto overscroll-contain rounded-b-md px-2.5 py-1.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        )
        .onMount(MountFileReadHighlight({ path: excerpt.path, appearance: options.appearance }))
        .children(
          h.div
            .class(
              lineStart === null
                ? "grid grid-cols-1"
                : "grid grid-cols-[auto_minmax(0,1fr)] gap-x-3",
            )
            .children(
              Array.from({ length: chunkCount }, (_, chunk) => {
                const start = chunk * FILE_READ_CHUNK_SIZE;
                const end = Math.min(excerpt.lines.length, start + FILE_READ_CHUNK_SIZE);
                return h.div
                  .key(String(chunk))
                  .attr("data-file-read-chunk-end", String(end))
                  .class("col-span-full grid grid-cols-subgrid")
                  .children(
                    excerpt.lines.slice(start, end).map((text, index) =>
                      h.div
                        .key(String(start + index))
                        .class("contents")
                        .children(
                          lineStart !== null &&
                            h.span
                              .attr("aria-hidden", "true")
                              .class(LINE_NUMBER)
                              .children(String(lineStart + start + index)),
                          h.code
                            .attr("data-file-read-line", "")
                            .class(
                              "block min-h-[1lh] font-mono whitespace-pre-wrap wrap-anywhere text-foreground/90",
                            )
                            // Copying skips an empty block, so a blank line needs its own break.
                            .children(text, text === "" && h.br),
                        ),
                    ),
                  );
              }),
            ),
        ),
      excerpt.note &&
        h.p
          .class(
            "wrap-anywhere whitespace-pre-wrap border-t border-border/60 px-2.5 py-1.5 text-muted-foreground",
          )
          .children(excerpt.note),
    );
}
