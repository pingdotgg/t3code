import {
  splitCodexArtifactTemplateMarkdown,
  type CodexArtifactTemplateMarkdownSegment,
} from "@t3tools/shared/codexMarkdownDirectives";
import { splitMarkdown } from "@t3tools/shared/markdownChunks";

// The native view lays out its whole document in one blocking measure whose cost grows faster
// than its block count, so one runaway reply could hold the JS thread for tens of seconds.
const SPLIT_MARKDOWN_ABOVE_CHARS = 16 * 1024;

/** Artifact template cards and Markdown, with long Markdown cut at top-level block boundaries. */
export function splitAssistantMarkdownSegments(
  markdown: string,
): ReadonlyArray<CodexArtifactTemplateMarkdownSegment> {
  return splitCodexArtifactTemplateMarkdown(markdown).flatMap((segment) => {
    if (segment.kind !== "markdown" || segment.markdown.length <= SPLIT_MARKDOWN_ABOVE_CHARS)
      return [segment];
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
