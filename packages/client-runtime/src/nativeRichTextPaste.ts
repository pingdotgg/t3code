import type { DefaultTreeAdapterTypes, parseFragment } from "parse5";

import { composerCodeBlockRanges } from "./composerEditor/codeFence.ts";
import {
  MAX_PASTED_HTML_DEPTH,
  type PastedElement,
  pastedHtmlToMarkdown,
  type PastedHtmlNode,
} from "./richTextPaste.ts";

function parsePastedHtml(html: string, parse: typeof parseFragment): PastedElement | null {
  let tooDeep = false;
  const read = (node: DefaultTreeAdapterTypes.Node, depth: number): PastedHtmlNode => {
    if (node.nodeName === "#text") return (node as DefaultTreeAdapterTypes.TextNode).value;
    if (depth > MAX_PASTED_HTML_DEPTH) tooDeep = true;
    if (tooDeep || !("childNodes" in node)) return "";
    const attributes = new Map(
      "attrs" in node ? node.attrs.map((attr) => [attr.name, attr.value]) : [],
    );
    return {
      tag: "tagName" in node ? node.tagName : "",
      attribute: (name) => attributes.get(name),
      children: node.childNodes.map((child) => read(child, depth + 1)),
    };
  };
  const root = read(parse(html), 0);
  return tooDeep || typeof root === "string" ? null : root;
}

/** The text a mobile composer inserts for a paste, with its formatting as Markdown outside code. */
export async function richPasteText(paste: {
  readonly text: string;
  readonly html: string;
  readonly value: string;
  readonly selection: { readonly start: number; readonly end: number };
}): Promise<string> {
  if (!paste.html) return paste.text;
  // A block still open at the caret takes in the line added after it.
  const throughCaret = `${paste.value.slice(0, paste.selection.start)}\n.`;
  const lastBlock = composerCodeBlockRanges(throughCaret).at(-1);
  if (lastBlock?.end === throughCaret.length) return paste.text;
  // Loaded by the first formatted paste, so that starting the app does not wait for it.
  const parser = await import("parse5").catch(() => null);
  if (!parser) return paste.text;
  return (
    pastedHtmlToMarkdown({
      plain: paste.text.replace(/\r\n?/g, "\n"),
      html: paste.html,
      parse: (html) => parsePastedHtml(html, parser.parseFragment),
      linksAlone: true,
    }) ?? paste.text
  );
}
