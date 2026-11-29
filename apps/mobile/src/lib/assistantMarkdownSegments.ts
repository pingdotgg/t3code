import {
  splitCodexArtifactTemplateMarkdown,
  type CodexArtifactTemplateMarkdownSegment,
} from "@t3tools/shared/codexMarkdownDirectives";
import { splitMarkdown } from "@t3tools/shared/markdownChunks";

// One native view lays out its whole document in a blocking measure that grows faster than its
// block count: ~30k blocks held the JS thread for 30 s. Splitting costs selection across pieces,
// so only replies with far more blocks than a real answer are split.
const MAX_BLOCKS_PER_VIEW = 2_000;
const BLOCK_BREAK = /\n[ \t]*\r?\n/g;

function exceedsBlockLimit(markdown: string): boolean {
  if (markdown.length < MAX_BLOCKS_PER_VIEW * 2) return false;
  let breaks = 0;
  BLOCK_BREAK.lastIndex = 0;
  while (BLOCK_BREAK.exec(markdown) !== null) {
    if (++breaks > MAX_BLOCKS_PER_VIEW) return true;
  }
  return false;
}

/** Artifact template cards and Markdown, with runaway Markdown cut at top-level block boundaries. */
export function splitAssistantMarkdownSegments(
  markdown: string,
): ReadonlyArray<CodexArtifactTemplateMarkdownSegment> {
  return splitCodexArtifactTemplateMarkdown(markdown).flatMap((segment) => {
    if (segment.kind !== "markdown" || !exceedsBlockLimit(segment.markdown)) return [segment];
    const { chunks, footnotes } = splitMarkdown(segment.markdown);
    // Footnote definitions only resolve inside the view that holds them.
    if (footnotes || chunks.length < 2) return [segment];
    let sourceOffset = segment.sourceOffset;
    return chunks.map((chunk) => {
      const piece = { kind: "markdown" as const, markdown: chunk.text, sourceOffset };
      sourceOffset += chunk.text.length + 1;
      return piece;
    });
  });
}
