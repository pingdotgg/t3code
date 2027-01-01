import type { M } from "gt-i18n";
import { parse, preprocess } from "micromark";

import { codexArtifactTemplatePresentationLabel } from "./codexArtifactTemplatesCopy.ts";
import { splitCodexArtifactTemplateMarkdown } from "./codexMarkdownDirectives.ts";
import { visitMarkdownLines } from "./markdownLinks.ts";

const TEMPLATE_LINE =
  /^((?:[ \t]|>|[-*+][ \t]|\d{1,9}[.)][ \t])*)(::artifact-template\{.*\})[ \t\r]*$/;
const ANY_TEMPLATE_LINE = new RegExp(TEMPLATE_LINE, "m");
const HTML_LINE =
  /^(?:[ \t]|>|[-*+][ \t]|\d{1,9}[.)][ \t])*(<(?:\/?[a-z][a-z0-9-]*(?=[\s/>]|$)|[!?]).*)/i;

/** A null end means the block runs to the next blank line. */
interface HtmlBlock {
  readonly end: RegExp | null;
}

function openHtmlBlock(html: string, current: HtmlBlock | null): HtmlBlock | null {
  if (/^<(?:pre|script|style|textarea)(?:[\s>]|$)/i.test(html)) {
    return { end: /<\/(?:pre|script|style|textarea)>/i };
  }
  if (html.startsWith("<?")) return { end: /\?>/ };
  if (html.startsWith("<![CDATA[")) return { end: /\]\]>/ };
  if (html.startsWith("<!")) return { end: />/ };

  // Only a block with an explicit closing marker can outlast the current block.
  if (current) return current;
  // A standalone <span> opens a block, but <span>Saved</span> is paragraph text.
  const [first] = parse()
    .flow()
    .write(preprocess()(html, undefined, true));
  return first?.[1].type === "htmlFlow" ? { end: null } : null;
}

// Entities, not backslashes: `\(` and `\[` open math in the native renderers.
const plainText = (text: string) =>
  text.replace(/[!-/:-@[-`{-~]/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * Writes each template Codex saved as its name and kind, for renderers with no card. The reply
 * stays one document, so its link references, image gallery and quotes still span the template.
 * Runs on every streamed update, so only possible HTML openers and directive lines are parsed.
 */
export function markdownWithCodexArtifactTemplateNames(markdown: string, resolve: M): string {
  if (!markdown.includes("::artifact-template{") || !ANY_TEMPLATE_LINE.test(markdown)) {
    return markdown;
  }
  let result = "";
  let copied = 0;
  let html: HtmlBlock | null = null;
  let lineEnd = 0;
  visitMarkdownLines(
    markdown,
    (line, start, code) => {
      // Blank lines are not visited. One ends most HTML blocks, so none may be added inside.
      if (html?.end === null && start > lineEnd + 1) html = null;
      // Not `line`: a comment's closing line is visited only up to its `-->`.
      lineEnd = markdown.indexOf("\n", start);
      if (lineEnd < 0) lineEnd = markdown.length;
      const opener = code || html?.end ? undefined : HTML_LINE.exec(line)?.[1];
      if (opener) html = openHtmlBlock(opener, html);
      if (html) {
        // An outer block may still be open after a closing tag; only a blank line surely ends it.
        if (html.end?.test(line)) html = { end: null };
        return;
      }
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
