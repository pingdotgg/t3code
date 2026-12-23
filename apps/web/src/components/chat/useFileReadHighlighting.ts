import { getFiletypeFromFileName } from "@pierre/diffs/utils/getFiletypeFromFileName";
import type { DiffsStreamTokenizer, ThemedToken } from "@pierre/diffs";
import type { FileReadExcerpt } from "@t3tools/client-runtime/work-log/item-detail";
import { startTransition, useState } from "react";

import { useRenderedAppearance } from "../../hooks/useTheme";
import { useDiffThemeName } from "../../lib/diffRendering";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";

export const FILE_READ_HIGHLIGHT_CHUNK_SIZE = 24;

export type FileReadHighlightedChunk = ReadonlyArray<ReadonlyArray<ThemedToken> | undefined>;

interface FileReadHighlight {
  readonly excerpt: FileReadExcerpt;
  readonly theme: string;
  readonly chunks: ReadonlyArray<FileReadHighlightedChunk>;
}

export function useFileReadHighlighting(excerpt: FileReadExcerpt) {
  const theme = useDiffThemeName(useRenderedAppearance());
  const [highlight, setHighlight] = useState<FileReadHighlight>();

  function attachViewport(root: HTMLDivElement | null) {
    const language = getFiletypeFromFileName(excerpt.path);
    if (!root || language === "text") return;

    const source = excerpt.lines;
    const chunkSize = FILE_READ_HIGHLIGHT_CHUNK_SIZE;
    const chunks: FileReadHighlightedChunk[] = [];
    let lineCount = 0;
    let requestedLineCount = Math.min(chunkSize, source.length);
    let frame: number | undefined;
    let tokenizer: DiffsStreamTokenizer | undefined;
    let stopped = false;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const end = Number(entry.target.getAttribute("data-file-read-chunk-end"));
          requestedLineCount = Math.max(requestedLineCount, end);
          observer.unobserve(entry.target);
        }
        schedule();
      },
      { root },
    );

    function stop() {
      if (stopped) return;
      stopped = true;
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
      tokenizer?.dispose();
    }

    function schedule() {
      const activeTokenizer = tokenizer;
      if (stopped || !activeTokenizer || frame !== undefined || lineCount >= requestedLineCount)
        return;
      frame = requestAnimationFrame(() => {
        void highlightChunk(activeTokenizer);
      });
    }

    async function highlightChunk(activeTokenizer: DiffsStreamTokenizer) {
      const start = lineCount;
      const end = Math.min(start + chunkSize, requestedLineCount);
      try {
        // Ending each batch with a newline gives us stable lines while retaining lexer state.
        const update = await activeTokenizer.enqueue(source.slice(start, end).join("\n") + "\n");
        if (stopped) return;
        const lines: Array<FileReadHighlightedChunk[number]> = [];
        let line: ThemedToken[] = [];
        for (const token of update.stable) {
          if (token.content === "\n") {
            lines.push(
              line.map((part) => part.content).join("") === source[start + lines.length]
                ? line
                : undefined,
            );
            line = [];
          } else {
            line.push(token);
          }
        }
        if (lines.length !== end - start) {
          stop();
          return;
        }
        lineCount = end;
        chunks.push(lines);
        const next = { excerpt, theme, chunks: chunks.slice() };
        startTransition(() => setHighlight(next));
        if (end === source.length) stop();
      } catch {
        stop();
        return;
      }
      frame = undefined;
      schedule();
    }

    for (const chunk of root.querySelectorAll("[data-file-read-chunk-end]")) {
      observer.observe(chunk);
    }
    void getSyntaxHighlighterPromise(language)
      .then((highlighter) => {
        if (stopped) return;
        tokenizer = highlighter.createStreamTokenizer({
          lang: language,
          theme,
          tokenizeMaxLineLength: 1_000,
        });
        schedule();
      })
      .catch(stop);
    return stop;
  }

  return {
    attachViewport,
    highlighted:
      highlight?.excerpt === excerpt && highlight.theme === theme ? highlight.chunks : undefined,
  };
}
