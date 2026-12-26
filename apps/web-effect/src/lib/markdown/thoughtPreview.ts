import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { markdownProseDirection, type TextDirection } from "@t3tools/shared/textDirection";

import { markdownMathRanges, renderWordsHtml } from "../wordsMarkdown.ts";

// apps/web's thought previews (TimelineWorkEntryRow.logic, wordsHast flattenPreview): a reasoning
// item's Markdown as one line of text, cut at 2,048 characters, with its formulas still drawn.

/** apps/web THOUGHT_PREVIEW_SOURCE_MAX_LENGTH: past the label, so long delimiters can close. */
const SOURCE_MAX_LENGTH = 8_192;
const MAX_LENGTH = 2_048;

/** apps/web sliceThoughtPreviewSource. */
export function thoughtPreviewSource(text: string): string {
  const splitsPair = /[\uD800-\uDBFF]/.test(text.charAt(SOURCE_MAX_LENGTH - 1));
  return text.slice(0, splitsPair ? SOURCE_MAX_LENGTH - 1 : SOURCE_MAX_LENGTH);
}

/**
 * apps/web thoughtPreviewDirection: reads only what the preview shows, so link targets and text
 * cut from it cannot turn it around.
 */
export function thoughtPreviewDirection(source: string): TextDirection | undefined {
  const shown = source.replace(/(?<=\])\([^()`\n]*\)/g, "").slice(0, MAX_LENGTH);
  return markdownProseDirection(shown, { flatten: true });
}

/** apps/web escapeAsterisksOutsideMath: emphasis already resolved, `*` stays literal. */
export function escapeAsterisksOutsideMath(text: string): string {
  if (!text.includes("*")) return text;
  let escaped = "";
  let from = 0;
  for (const { start, end } of markdownMathRanges(text)) {
    escaped += text.slice(from, start).replaceAll("*", "\\*") + text.slice(start, end);
    from = end;
  }
  return escaped + text.slice(from).replaceAll("*", "\\*");
}

const SEPARATED = new Set(["BLOCKQUOTE", "UL", "OL", "LI", "TABLE", "THEAD", "TBODY", "TR"]);
const FOOTNOTES = "[data-footnotes], [data-footnote-ref], .footnotes, .footnote-ref";

/** The preview's nodes: text, and each formula as Words draws it, display formulas inline. */
export function thoughtPreviewNodes(
  markdown: string,
  fallback: string,
  html?: "text",
): ReadonlyArray<Node> {
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(markdown, false, false, true, false, html ?? true);
  const nodes: Array<Node> = [];
  let remaining = MAX_LENGTH;
  let fragments: Array<string> = [];
  const flush = () => {
    if (fragments.length === 0) return;
    nodes.push(document.createTextNode(fragments.join("").replace(/\s+/g, " ")));
    fragments = [];
  };
  const take = (value: string) => {
    const text = value.slice(0, remaining);
    remaining = text.length < value.length ? 0 : remaining - text.length;
    // A cut must not leave half a surrogate pair.
    return text.replace(/[\uD800-\uDBFF]$/, "");
  };
  const visit = (node: Node, root: boolean) => {
    if (remaining === 0) return;
    if (node instanceof Text) {
      fragments.push(take(node.data));
      return;
    }
    if (!(node instanceof Element) && !root) return;
    if (node instanceof Element) {
      if (node.matches(FOOTNOTES)) return;
      if (node.localName === "svg") {
        flush();
        // One line has no room for display math, which a preview shows inline.
        if (node.getAttribute("style")?.includes("display:block")) {
          node.setAttribute("style", "display:inline;vertical-align:middle;overflow:visible");
        }
        nodes.push(node);
        return;
      }
      if (node.tagName === "IMG") {
        fragments.push(take(node.getAttribute("alt") ?? ""));
        return;
      }
      if (node.tagName === "BR") {
        fragments.push(take(" "));
        return;
      }
    }
    const separates = root || (node instanceof Element && SEPARATED.has(node.tagName));
    let first = true;
    for (const child of node.childNodes) {
      if (remaining === 0) break;
      if (child instanceof Text && child.data.trim() === "" && separates) continue;
      if (!first && separates) fragments.push(take(" "));
      first = false;
      visit(child, false);
    }
  };
  visit(template.content, true);
  flush();
  const head = nodes[0];
  const tail = nodes.at(-1);
  if (head instanceof Text) head.data = head.data.trimStart();
  if (tail instanceof Text) tail.data = tail.data.trimEnd();
  const visible = nodes.some((node) => !(node instanceof Text) || node.data !== "");
  return visible ? nodes : [document.createTextNode(fallback)];
}

/** Draws a thought's preview into its element, as apps/web's inline ChatMarkdown preview. */
export const MountThoughtPreview = Mount.make(
  "ThoughtPreview",
  {
    args: {
      markdown: Schema.String,
      fallback: Schema.String,
      /** Already-flattened text: raw HTML shows as its source instead of dropping. */
      html: Schema.optional(Schema.Literal("text")),
    },
  },
  (node: HTMLElement, initial, changes) => {
    const draw = (args: typeof initial) => {
      if (typeof window === "undefined" || !("replaceChildren" in node)) return;
      node.replaceChildren(...thoughtPreviewNodes(args.markdown, args.fallback, args.html));
    };
    // Drawn as the mount starts, before the browser paints, so the source never shows.
    draw(initial);
    return Stream.runForEach(changes, (args) => Effect.sync(() => draw(args))).pipe(
      Effect.as(Component.noop),
    );
  },
);
