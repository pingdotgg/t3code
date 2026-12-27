import { type DefaultTreeAdapterTypes, parseFragment } from "parse5";

import { composerCodeBlockRanges } from "./composerEditor/codeFence.ts";
import {
  MAX_PASTED_HTML_DEPTH,
  pastedHtmlToMarkdown,
  type PastedHtmlNode,
} from "./richTextPaste.ts";

function parsePastedHtml(html: string): PastedHtmlNode | null {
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
  const root = read(parseFragment(html), 0);
  return tooDeep ? null : root;
}

/** The text a mobile composer inserts for a paste, with its formatting as Markdown outside code. */
export function richPasteText(paste: {
  readonly text: string;
  readonly html: string;
  readonly value: string;
  readonly selection: { readonly start: number; readonly end: number };
}): string {
  if (!paste.html) return paste.text;
  const { start } = paste.selection;
  const inCode = composerCodeBlockRanges(paste.value).some(
    (range) => start > range.start && start < range.end,
  );
  if (inCode) return paste.text;
  return (
    pastedHtmlToMarkdown({
      plain: paste.text.replace(/\r\n?/g, "\n"),
      html: paste.html,
      parse: parsePastedHtml,
      linksAlone: true,
    }) ?? paste.text
  );
}
