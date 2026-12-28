import type { M } from "gt-i18n";

import { codexArtifactTemplatePresentationLabel } from "./codexArtifactTemplatesCopy.ts";
import { splitCodexArtifactTemplateMarkdown } from "./codexMarkdownDirectives.ts";
import { visitMarkdownLines } from "./markdownLinks.ts";

const TEMPLATE_LINE =
  /^((?:[ \t]|>|[-*+][ \t]|\d{1,9}[.)][ \t])*)(::artifact-template\{.*\})[ \t\r]*$/;
const ANY_TEMPLATE_LINE = new RegExp(TEMPLATE_LINE, "m");

// Entities, not backslashes: `\(` and `\[` open math in the native renderers.
const plainText = (text: string) =>
  text.replace(/[!-/:-@[-`{-~]/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * Writes each template Codex saved as its name and kind, for renderers with no card. The reply
 * stays one document, so its link references, image gallery and quotes still span the template.
 * Runs on every streamed update, so only the directive's own line is parsed.
 */
export function markdownWithCodexArtifactTemplateNames(markdown: string, resolve: M): string {
  if (!markdown.includes("::artifact-template{") || !ANY_TEMPLATE_LINE.test(markdown)) {
    return markdown;
  }
  let result = "";
  let copied = 0;
  visitMarkdownLines(
    markdown,
    (line, start, code) => {
      const match = code ? null : TEMPLATE_LINE.exec(line);
      if (!match) return;
      const [segment] = splitCodexArtifactTemplateMarkdown(match[2]!);
      if (segment?.kind !== "artifact-template") return;
      const { displayName, artifactKind } = segment.template;
      const prefix = match[1]!;
      // A directive ends the paragraph above it; the text that replaces it needs a blank line to.
      const gap = prefix.trim() === "" ? "\n" : "";
      const label = codexArtifactTemplatePresentationLabel(artifactKind, resolve);
      result += `${markdown.slice(copied, start)}${gap}${prefix}**${plainText(displayName)}**  \n${label}${gap}`;
      copied = start + line.length;
    },
    true,
  );
  return result + markdown.slice(copied);
}
