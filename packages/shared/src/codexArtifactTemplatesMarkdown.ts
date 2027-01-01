import type { M } from "gt-i18n";

import { codexArtifactTemplatePresentationLabel } from "./codexArtifactTemplatesCopy.ts";
import {
  codexArtifactTemplateOffsets,
  splitCodexArtifactTemplateMarkdown,
} from "./codexMarkdownDirectives.ts";

const TEMPLATE_LINE =
  /(?<=^|[\r\n])((?:[ \t]|>|[-*+][ \t]|\d{1,9}[.)][ \t])*)(::artifact-template\{[^\r\n]*\})[ \t]*(?=[\r\n]|$)/g;

// Entities, not backslashes: `\(` and `\[` open math in the native renderers.
const plainText = (text: string) =>
  text.replace(/[!-/:-@[-`{-~]/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * Writes each template Codex saved as its name and kind, for renderers with no card. The reply
 * stays one document, so its link references, image gallery and quotes still span the template.
 */
export function markdownWithCodexArtifactTemplateNames(markdown: string, resolve: M): string {
  const last = markdown.lastIndexOf("::artifact-template{");
  if (last < 0) return markdown;

  // Only HTML, fences and container prefixes need block context. Skip the streaming tail.
  const end = markdown.slice(last).search(/[\r\n]/);
  const source = end < 0 ? markdown : markdown.slice(0, last + end);
  const checkBlocks = /<|`{3}|~{3}/.test(source);
  let offsets: Set<number> | undefined;
  return markdown.replace(
    TEMPLATE_LINE,
    (line, prefix: string, directive: string, start: number) => {
      if (prefix || checkBlocks) {
        offsets ??= codexArtifactTemplateOffsets(source);
        if (!offsets.has(start + prefix.length)) return line;
      }
      const [segment] = splitCodexArtifactTemplateMarkdown(directive);
      if (segment?.kind !== "artifact-template") return line;
      const { displayName, artifactKind } = segment.template;
      // A directive ends the paragraph above it; the text that replaces it needs a blank line to.
      const gap = prefix.trim() === "" ? "\n" : "";
      const label = codexArtifactTemplatePresentationLabel(artifactKind, resolve);
      return `${gap}${prefix}**${plainText(displayName)}**  \n${label}${gap}`;
    },
  );
}
