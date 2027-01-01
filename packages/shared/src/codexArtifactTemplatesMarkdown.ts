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
  if (!markdown.includes("::artifact-template{")) return markdown;

  const candidates = [...markdown.matchAll(TEMPLATE_LINE)];
  const last = candidates.at(-1);
  if (!last) return markdown;

  // A flush-left directive can only be hidden by raw HTML or a code fence. Indented ones
  // also depend on the surrounding list and paragraph.
  const source = markdown.slice(0, last.index + last[0].length);
  const offsets =
    candidates.some((match) => match[1]) || /<|`{3}|~{3}/.test(source)
      ? codexArtifactTemplateOffsets(source)
      : undefined;

  let result = "";
  let copied = 0;
  for (const match of candidates) {
    const prefix = match[1]!;
    if (offsets && !offsets.has(match.index + prefix.length)) continue;
    const [segment] = splitCodexArtifactTemplateMarkdown(match[2]!);
    if (segment?.kind !== "artifact-template") continue;
    const { displayName, artifactKind } = segment.template;
    // A directive ends the paragraph above it; the text that replaces it needs a blank line to.
    const gap = prefix.trim() === "" ? "\n" : "";
    const label = codexArtifactTemplatePresentationLabel(artifactKind, resolve);
    result += `${markdown.slice(copied, match.index)}${gap}${prefix}**${plainText(displayName)}**  \n${label}${gap}`;
    copied = match.index + match[0].length;
  }
  return result + markdown.slice(copied);
}
