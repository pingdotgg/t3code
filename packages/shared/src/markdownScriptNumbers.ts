import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { scriptNumber } from "./scriptNumber.ts";

const parser = unified().use(remarkParse).use(remarkGfm);

/** `text` in script digits when the tags around it are one `<sup>` or `<sub>` pair, or null. */
export function scriptNumberInTags(open: string, text: string, close: string): string | null {
  const tag = /^<(su[bp])[\s>]/i.exec(open)?.[1]?.toLowerCase();
  return tag && /^<\/(su[bp])\s*>$/i.exec(close)?.[1]?.toLowerCase() === tag
    ? scriptNumber(tag, text)
    : null;
}

/** `scriptNumberInTags` for a text node; Markdown parses each inline tag as a sibling of its own. */
export function siblingScriptNumber(siblings: readonly Nodes[], index: number) {
  const open = siblings[index - 1];
  const text = siblings[index];
  const close = siblings[index + 1];
  return open?.type === "html" && text?.type === "text" && close?.type === "html"
    ? scriptNumberInTags(open.value, text.value, close.value)
    : null;
}

/**
 * Writes `10<sup>6</sup>` as `10⁶` for a renderer that shows inline HTML as text. Code keeps its
 * tags. Only text with a `<sup>` or `<sub>` is parsed.
 */
export function markdownWithScriptNumbers(markdown: string): string {
  if (!/<su[bp][\s>]/i.test(markdown)) return markdown;
  // remark-parse leaves one leading BOM out of its offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const parts = [bom];
  let cursor = 0;
  const visit = (node: Nodes) => {
    if (!("children" in node)) return;
    const children: readonly Nodes[] = node.children;
    children.forEach((child, index) => {
      const scripted = siblingScriptNumber(children, index);
      const start = children[index - 1]?.position?.start.offset;
      const end = children[index + 1]?.position?.end.offset;
      if (scripted === null || start === undefined || end === undefined) return visit(child);
      parts.push(source.slice(cursor, start), scripted);
      cursor = end;
    });
  };
  visit(parser.parse(source));
  return parts.join("") + source.slice(cursor);
}
