import type { FileReadExcerpt } from "@t3tools/client-runtime/work-log/item-detail";
import { useGT } from "gt-react";
import { memo } from "react";

import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  FileToolResultPath,
  fileToolResultFrameClassName,
  fileToolResultGridClassName,
  fileToolResultLineNumberClassName,
  fileToolResultTextClassName,
} from "./FileToolResult";
import {
  FILE_READ_HIGHLIGHT_CHUNK_SIZE,
  useFileReadHighlighting,
  type FileReadHighlightedChunk,
} from "./useFileReadHighlighting";

const FileReadCodeChunk = memo(function FileReadCodeChunk({
  source,
  start,
  lineStart,
  highlighted,
}: {
  readonly source: ReadonlyArray<string>;
  readonly start: number;
  readonly lineStart: number | null;
  readonly highlighted: FileReadHighlightedChunk | undefined;
}) {
  const end = Math.min(source.length, start + FILE_READ_HIGHLIGHT_CHUNK_SIZE);
  return (
    <div data-file-read-chunk-end={end} className="col-span-full grid grid-cols-subgrid">
      {source.slice(start, end).map((text, index) => {
        const line = start + index;
        const tokens = highlighted?.[index];
        return (
          <div key={line} className="contents">
            {lineStart !== null ? (
              <span
                aria-hidden
                className={cn(fileToolResultLineNumberClassName, "text-muted-foreground/80")}
              >
                {lineStart + line}
              </span>
            ) : null}
            <code className="block min-h-[1lh] font-mono whitespace-pre-wrap wrap-anywhere text-foreground/90">
              {tokens
                ? tokens.map((token) => (
                    <span key={token.offset} style={{ color: token.color }}>
                      {token.content}
                    </span>
                  ))
                : text}
              {/* Copying skips an empty block, so a blank line needs its own break. */}
              {text === "" ? <br /> : null}
            </code>
          </div>
        );
      })}
    </div>
  );
});

export function FileReadResult({
  excerpt,
  workspaceRoot,
}: {
  readonly excerpt: FileReadExcerpt;
  readonly workspaceRoot: string | undefined;
}) {
  const gt = useGT();
  const { attachViewport, highlighted } = useFileReadHighlighting(excerpt);
  const lineStart = excerpt.startLine;
  const lineEnd = lineStart === null ? null : lineStart + excerpt.lines.length - 1;
  const isSingleLine = lineStart === lineEnd;
  const chunkSize = FILE_READ_HIGHLIGHT_CHUNK_SIZE;
  const chunkCount = Math.ceil(excerpt.lines.length / chunkSize);
  return (
    <section className={cn(fileToolResultFrameClassName, fileToolResultTextClassName)}>
      <div className="flex min-w-0 items-baseline justify-between gap-2 border-b border-border/60 px-2.5 py-1.5">
        <SharedTooltipTrigger
          render={<span className="min-w-0" />}
          label={excerpt.path}
          variant="path"
        >
          <FileToolResultPath
            path={formatWorkspaceRelativePath(excerpt.path, workspaceRoot)}
            keepFileName
          />
        </SharedTooltipTrigger>
        {lineStart !== null && lineEnd !== null ? (
          <span className="shrink-0 text-muted-foreground tabular-nums">
            <span aria-hidden>{isSingleLine ? `L${lineStart}` : `L${lineStart}-${lineEnd}`}</span>
            <span className="sr-only">
              {isSingleLine ? gt`Line ${{ lineStart }}` : gt`Lines ${{ lineStart }}–${{ lineEnd }}`}
            </span>
          </span>
        ) : null}
      </div>
      <div
        ref={attachViewport}
        role="region"
        aria-label={gt`File contents`}
        aria-keyshortcuts="Space Shift+Space"
        tabIndex={0}
        dir="ltr"
        className="max-h-64 cursor-text overflow-auto overscroll-contain rounded-b-md px-2.5 py-1.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        <div className={lineStart === null ? "grid grid-cols-1" : fileToolResultGridClassName}>
          {Array.from({ length: chunkCount }, (_, index) => (
            <FileReadCodeChunk
              key={index}
              source={excerpt.lines}
              start={index * chunkSize}
              lineStart={lineStart}
              highlighted={highlighted?.[index]}
            />
          ))}
        </div>
      </div>
      {excerpt.note ? (
        <p className="wrap-anywhere whitespace-pre-wrap border-t border-border/60 px-2.5 py-1.5 text-muted-foreground">
          {excerpt.note}
        </p>
      ) : null}
    </section>
  );
}
