import type { Nodes } from "mdast";
import { visitMarkdownCode } from "./markdownLinks.ts";
import { scriptNumber } from "./scriptNumber.ts";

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

// One line's `<sup>` or `<sub>` pair around text that may be a number, or a backslash escape.
const SCRIPT_PAIR = /\\.|<(su[bp])(?:\s[^<>\r\n]*)?>([\d+−\s-]+)<\/\1\s*>/giu;

/**
 * Writes `10<sup>6</sup>` as `10⁶` for a renderer that shows inline HTML as text. Code keeps its
 * tags. A streaming reply runs this on every update, so it scans instead of parsing.
 */
export function markdownWithScriptNumbers(markdown: string): string {
  const scripted = (source: string) =>
    source.replace(SCRIPT_PAIR, (match, tag?: string, text?: string) =>
      tag && text ? (scriptNumber(tag, text) ?? match) : match,
    );
  // Most text has no pair, and only text with one needs its code found.
  if (!/<\/su[bp]/i.test(markdown) || scripted(markdown) === markdown) return markdown;
  let output = "";
  let cursor = 0;
  visitMarkdownCode(markdown, (start, end) => {
    output += scripted(markdown.slice(cursor, start)) + markdown.slice(start, end);
    cursor = end;
  });
  return output + scripted(markdown.slice(cursor));
}
