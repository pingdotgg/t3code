import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { githubEmojiAliases } from "./pullRequestMarkdown.ts";
import type { ReferenceAutolinker } from "./pullRequestReferences.ts";

type MarkdownNode = {
  readonly type: string;
  readonly position?:
    | {
        readonly start: { readonly offset?: number | undefined };
        readonly end: { readonly offset?: number | undefined };
      }
    | undefined;
  readonly children?: readonly MarkdownNode[] | undefined;
};

const parser = unified().use(remarkParse).use(remarkGfm);
const HTML_BLOCK_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);
const UNLINKED_TYPES = new Set([
  "link",
  "linkReference",
  "image",
  "imageReference",
  "code",
  "inlineCode",
  "html",
  "definition",
]);

// Any text that could hold code, a link, an image, HTML or a definition. Without it, all is prose.
const MAY_HOLD_LITERAL = /[`<[@\t]|~~~| {4}|:\/\/|www\./iu;

/**
 * Rewrites the references `autolinks` finds in the markdown's prose as markdown links, and GitHub's
 * `:alias:` emoji as the emoji, because the native renderer takes markdown text. Text is searched
 * as written, escapes included. The result drops a leading BOM, which the native parser would read
 * as text. `sourceOffset` maps an offset in the result back to `markdown`.
 */
export function nativePullRequestMarkdown(
  markdown: string,
  autolinks: ReferenceAutolinker | null,
  githubEmoji: boolean,
): { readonly markdown: string; readonly sourceOffset: (offset: number) => number } {
  // remark-parse omits one initial BOM from its source offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const unchanged = { markdown: source, sourceOffset: (offset: number) => bom.length + offset };
  const mayLink = autolinks !== null && (autolinks.candidate?.test(source) ?? true);
  const mayExpand =
    githubEmoji && /:[^:\s]+:/u.test(source) && githubEmojiAliases(source).length > 0;
  if (!mayLink && !mayExpand) return unchanged;
  const edits: { start: number; end: number; value: string }[] = [];
  const visit = (node: MarkdownNode, inLink: boolean) => {
    // Only a bracketed label is prose; an autolink's text is its destination.
    const labelled = source[node.position?.start.offset ?? -1] === "[";
    if (node.type === "link" && labelled && !inLink) {
      node.children?.forEach((child) => visit(child, true));
      return;
    }
    if (UNLINKED_TYPES.has(node.type)) return;
    if (node.type === "text") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      const text = source.slice(start, end);
      const found: { start: number; end: number; value: string }[] = [];
      for (const link of inLink ? [] : (autolinks?.(text) ?? [])) {
        found.push({
          start: start + link.index,
          end: start + link.index + link.text.length,
          value: `[${link.label}](${link.url})`,
        });
      }
      for (const alias of githubEmoji ? githubEmojiAliases(text) : []) {
        // Keycap emoji start with `*`, which the native parser would read as emphasis.
        const value = alias.emoji.replaceAll("*", "\\*");
        found.push({
          start: start + alias.index,
          end: start + alias.index + alias.text.length,
          value,
        });
      }
      found.sort((left, right) => left.start - right.start);
      for (const edit of found) {
        if (edit.start >= (edits.at(-1)?.end ?? 0)) edits.push(edit);
      }
    } else if (node.children !== undefined) {
      let protectedHtmlDepth = 0;
      for (const child of node.children) {
        if (child.type === "html" && !HTML_BLOCK_PARENTS.has(node.type)) {
          const start = child.position?.start.offset;
          const end = child.position?.end.offset;
          const tag = start === undefined || end === undefined ? "" : source.slice(start, end);
          const match = /^<(\/)?(?:a|code|pre|script|style)(?=[\s>])/iu.exec(tag);
          if (match) {
            protectedHtmlDepth = Math.max(0, protectedHtmlDepth + (match[1] ? -1 : 1));
          }
        } else if (protectedHtmlDepth === 0) visit(child, inLink);
      }
    }
  };
  // Most comments are plain prose, and a parse for each would slow scrolling through them.
  const prose: MarkdownNode = {
    type: "text",
    position: { start: { offset: 0 }, end: { offset: source.length } },
  };
  visit(mayLink || MAY_HOLD_LITERAL.test(source) ? parser.parse(markdown) : prose, false);
  if (edits.length === 0) return unchanged;
  let rewritten = "";
  let cursor = 0;
  // Where each edit ends in the result, and how far `markdown` is ahead from there on.
  const shifts: { end: number; delta: number }[] = [];
  for (const edit of edits) {
    rewritten += source.slice(cursor, edit.start) + edit.value;
    cursor = edit.end;
    shifts.push({ end: rewritten.length, delta: bom.length + edit.end - rewritten.length });
  }
  rewritten += source.slice(cursor);
  return {
    markdown: rewritten,
    sourceOffset(offset) {
      let delta = bom.length;
      for (const shift of shifts) {
        if (shift.end > offset) break;
        delta = shift.delta;
      }
      return offset + delta;
    },
  };
}
